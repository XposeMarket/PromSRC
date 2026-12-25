// Video composition timeline interface.
import { api } from '../../../api.js';
import { escHtml, showToast } from '../../../utils.js';
import { creativeSceneDoc, creativeTimelineMs, setCreativeSceneDoc, setCreativeTimelineMs } from './scene-state.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import {
  activeCreativeSequenceState, compositionAddClip, compositionAddTrack, compositionDeleteClip, compositionSplitClip,
  creativeComposition, creativeSequenceState, ensureCreativeComposition, persistCompositionState, recomputeCompositionDuration,
  rememberCompositionChange, setCreativeComposition, setCreativeCompositionOwnerSessionId, setCreativeSequenceState,
  summarizeComposition,
} from './composition.js';
import { creativeAssetsState } from './library.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

// ── Composition asset section (drag source for the timeline) ─────────────────
export function renderCompositionAssetSection() {
  const assets = Array.isArray(creativeAssetsState?.indexedAssets) ? creativeAssetsState.indexedAssets : [];
  const exports = Array.isArray(creativeAssetsState?.exports) ? creativeAssetsState.exports : [];
  const items = [
    ...assets.map((a) => ({ kind: 'asset', label: a.label || a.filename || a.path, path: a.path || a.absPath, mime: a.mimeType || '', durationMs: a.durationMs || 0, source: a })),
    ...exports.filter((e) => /\.(mp4|webm|mov|m4v)$/i.test(e.path || e.filename || '')).map((e) => ({ kind: 'export', label: e.filename || e.path, path: e.path, mime: 'video/mp4', durationMs: 0, source: e })),
  ];
  if (items.length === 0) {
    return `<div style="padding:14px 14px 6px"><div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">Drop on Timeline</div><div style="font-size:11px;color:#78716c;line-height:1.55">No indexed assets yet. Run creative_search_assets or attach media to populate this list.</div></div>`;
  }
  return `
    <div style="padding:14px 14px 6px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">Drop on Timeline</div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${items.slice(0, 30).map((item) => {
          const isVideo = /^video\//i.test(item.mime) || /\.(mp4|webm|mov|m4v)$/i.test(String(item.path || ''));
          const isAudio = /^audio\//i.test(item.mime) || /\.(mp3|wav|m4a|aac|ogg)$/i.test(String(item.path || ''));
          const lane = isAudio ? 'audio' : 'video';
          const accent = isVideo ? '#7dd3fc' : isAudio ? '#34d399' : '#fbbf24';
          return `
            <div
              draggable="true"
              ondragstart="canvasCompositionAssetDragStart(event, ${escHtml(JSON.stringify({ label: item.label, path: item.path, mime: item.mime, durationMs: item.durationMs, lane }))})"
              style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);cursor:grab">
              <span style="display:inline-block;width:6px;height:6px;border-radius:999px;background:${accent}"></span>
              <span style="font-size:11px;color:#f5f5f4;font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(String(item.label || '').slice(0, 36))}</span>
              <span style="font-size:9px;color:#a8a29e">${escHtml(isVideo ? 'video' : isAudio ? 'audio' : 'asset')}</span>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

window.canvasCompositionAssetDragStart = function(event, payload) {
  try {
    const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
    const isAudio = /^audio\//i.test(data.mime || '') || /\.(mp3|wav|m4a|aac|ogg)$/i.test(String(data.path || ''));
    const isVideo = /^video\//i.test(data.mime || '') || /\.(mp4|webm|mov|m4v)$/i.test(String(data.path || ''));
    const dropPayload = {
      label: data.label,
      path: data.path,
      mime: data.mime,
      durationMs: Math.max(1000, Number(data.durationMs) || 4000),
      lane: isAudio ? 'audio' : '',
    };
    event.dataTransfer?.setData('application/x-prom-asset', JSON.stringify(dropPayload));
    event.dataTransfer?.setData('text/plain', data.label || data.path || '');
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
  } catch (err) {
    console.error('asset drag failed', err);
  }
};

// ── Composition timeline strip (Premiere-style multi-track) ──────────────────
export function renderCompositionTimelineStrip() {
  const comp = ensureCreativeComposition();
  if (!comp) return '';
  const durationMs = Math.max(1000, Number(comp.durationMs) || 12000);
  const playheadLeft = Math.max(0, Math.min(100, (creativeTimelineMs / durationMs) * 100));
  const tracks = (comp.tracks || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));

  const tracksHtml = tracks.map((track) => {
    const clips = (comp.clips || []).filter((c) => c.trackId === track.id);
    const clipsHtml = clips.map((clip) => {
      const left = Math.max(0, (clip.inMs / durationMs) * 100);
      const width = Math.max(1.2, ((clip.outMs - clip.inMs) / durationMs) * 100);
      const isSelected = comp.selectedClipId === clip.id;
      const palette = track.kind === 'video'
        ? (isSelected ? 'linear-gradient(90deg,#38bdf8,#60a5fa)' : 'linear-gradient(90deg,#0ea5e9,#3b82f6)')
        : track.kind === 'audio'
          ? (isSelected ? 'linear-gradient(90deg,#34d399,#10b981)' : 'linear-gradient(90deg,#059669,#047857)')
          : (isSelected ? 'linear-gradient(90deg,#facc15,#f59e0b)' : 'linear-gradient(90deg,#d97706,#92400e)');
      return `
        <div
          data-comp-clip="${escHtml(clip.id)}"
          data-comp-track="${escHtml(track.id)}"
          onmousedown="canvasCompositionClipMouseDown(event,'${escHtml(clip.id)}')"
          style="position:absolute;left:${left}%;width:${width}%;top:4px;bottom:4px;border-radius:6px;background:${palette};cursor:grab;display:flex;align-items:center;padding:0 8px;color:#0b1220;font-size:10px;font-weight:800;box-shadow:${isSelected ? '0 0 0 2px #fff' : '0 1px 2px rgba(0,0,0,0.4)'};overflow:hidden">
          <div onmousedown="event.stopPropagation();canvasCompositionEdgeMouseDown(event,'${escHtml(clip.id)}','head')" style="position:absolute;left:0;top:0;bottom:0;width:6px;cursor:ew-resize;background:rgba(0,0,0,0.25)"></div>
          <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1">${escHtml(String(clip.label || clip.lane).slice(0, 24))}</span>
          <div onmousedown="event.stopPropagation();canvasCompositionEdgeMouseDown(event,'${escHtml(clip.id)}','tail')" style="position:absolute;right:0;top:0;bottom:0;width:6px;cursor:ew-resize;background:rgba(0,0,0,0.25)"></div>
        </div>
      `;
    }).join('');
    const trackBg = track.kind === 'video' ? 'rgba(56,189,248,0.05)' : track.kind === 'audio' ? 'rgba(16,185,129,0.05)' : 'rgba(245,158,11,0.05)';
    return `
      <div style="display:grid;grid-template-columns:120px minmax(0,1fr);gap:10px;align-items:center;margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:6px;font-size:10px;color:#a8a29e;font-weight:700">
          <span style="display:inline-block;width:24px;text-align:center;color:#7dd3fc">${escHtml(track.label)}</span>
          <button title="Mute lane" onclick="canvasCompositionToggleTrackFlag('${escHtml(track.id)}','muted')" style="border:1px solid rgba(255,255,255,0.12);background:${track.muted ? 'rgba(244,63,94,0.25)' : 'rgba(255,255,255,0.04)'};color:#fff;border-radius:5px;padding:2px 5px;font-size:9px;cursor:pointer">M</button>
          <button title="Lock lane" onclick="canvasCompositionToggleTrackFlag('${escHtml(track.id)}','locked')" style="border:1px solid rgba(255,255,255,0.12);background:${track.locked ? 'rgba(245,158,11,0.25)' : 'rgba(255,255,255,0.04)'};color:#fff;border-radius:5px;padding:2px 5px;font-size:9px;cursor:pointer">L</button>
        </div>
        <div
          data-comp-lane="${escHtml(track.id)}"
          ondragover="canvasCompositionLaneDragOver(event,'${escHtml(track.id)}')"
          ondragleave="canvasCompositionLaneDragLeave(event)"
          ondrop="canvasCompositionLaneDrop(event,'${escHtml(track.id)}')"
          style="position:relative;height:32px;border-radius:8px;background:${trackBg};border:1px solid rgba(255,255,255,0.06);overflow:hidden">
          ${clipsHtml}
          <div style="position:absolute;left:calc(${playheadLeft}% - 1px);top:0;bottom:0;width:2px;background:#f8fafc;opacity:0.85;pointer-events:none"></div>
        </div>
      </div>
    `;
  }).join('');

  const summary = summarizeComposition(comp);
  return `
    <div data-composition-strip="true" tabindex="0" onkeydown="canvasCompositionKeyDown(event)" style="margin-bottom:14px;padding:10px;border-radius:10px;border:1px solid rgba(56,189,248,0.18);background:rgba(8,12,24,0.6);outline:none">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#d6b35a;white-space:nowrap">${creativeSequenceState.id ? `Sequence · ${escHtml(creativeSequenceState.title || creativeSequenceState.id)} · ${escHtml(creativeSequenceState.status || 'draft')}` : `Composition · ${summary.clipCount} clips · ${summary.trackCount} tracks`}</div>
          ${creativeSequenceState.exportPath ? `<span title="${escHtml(creativeSequenceState.exportPath)}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:9px;color:#a8a29e">${escHtml(creativeSequenceState.exportPath)}</span>` : ''}
        </div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end">
          <button onclick="canvasSequenceOpen()" title="Open a persisted video sequence" style="border:1px solid rgba(214,179,90,0.45);background:rgba(214,179,90,0.1);color:#f0d98a;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">Open sequence</button>
          ${creativeSequenceState.id ? `<button onclick="canvasSequenceSave()" title="Save timeline edits back to this sequence" style="border:1px solid rgba(214,179,90,0.45);background:rgba(214,179,90,0.1);color:#f0d98a;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">Save sequence</button>` : ''}
          <button onclick="canvasCompositionAddTrack('video')" style="border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.1);color:#7dd3fc;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">+V</button>
          <button onclick="canvasCompositionAddTrack('audio')" style="border:1px solid rgba(16,185,129,0.35);background:rgba(16,185,129,0.1);color:#34d399;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">+A</button>
          <button onclick="canvasCompositionAddTrack('caption')" style="border:1px solid rgba(245,158,11,0.35);background:rgba(245,158,11,0.1);color:#fbbf24;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">+C</button>
          <button onclick="canvasCompositionSplitAtPlayhead()" title="Split selected clip at playhead (S)" style="border:1px solid rgba(255,255,255,0.14);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">✂ Split</button>
          <button onclick="canvasCompositionDeleteSelected()" title="Delete selected clip (Del)" style="border:1px solid rgba(244,63,94,0.35);background:rgba(244,63,94,0.1);color:#fca5a5;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">Del</button>
          <button onclick="canvasCompositionRender()" title="Render composition to MP4" style="border:1px solid rgba(168,85,247,0.35);background:rgba(168,85,247,0.1);color:#c4b5fd;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer">▶ Render</button>
        </div>
      </div>
      <div style="position:relative">
        ${tracksHtml}
      </div>
    </div>
  `;
}

let _compClipDrag = null;

window.canvasCompositionClipMouseDown = function(event, clipId) {
  event.preventDefault();
  const comp = ensureCreativeComposition();
  if (!comp) return;
  const clip = comp.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const lane = event.target instanceof Element ? event.target.closest('[data-comp-lane]') : null;
  const laneRect = lane?.getBoundingClientRect();
  if (!laneRect) return;
  comp.selectedClipId = clipId;
  enterClipForEditing(clip);
  persistCompositionState();
  _compClipDrag = {
    mode: 'move',
    clipId,
    startX: event.clientX,
    startInMs: clip.inMs,
    startOutMs: clip.outMs,
    durationMs: comp.durationMs,
    laneWidth: laneRect.width,
    document: comp, before: JSON.stringify(comp),
  };
  document.addEventListener('mousemove', _onCompMouseMove);
  document.addEventListener('mouseup', _onCompMouseUp);
  renderCreativeWorkspace?.();
};

window.canvasCompositionEdgeMouseDown = function(event, clipId, edge) {
  event.preventDefault();
  event.stopPropagation();
  const comp = ensureCreativeComposition();
  if (!comp) return;
  const clip = comp.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const lane = event.target instanceof Element ? event.target.closest('[data-comp-lane]') : null;
  const laneRect = lane?.getBoundingClientRect();
  if (!laneRect) return;
  comp.selectedClipId = clipId;
  _compClipDrag = {
    mode: 'trim',
    edge,
    clipId,
    startX: event.clientX,
    startInMs: clip.inMs,
    startOutMs: clip.outMs,
    durationMs: comp.durationMs,
    laneWidth: laneRect.width,
    document: comp, before: JSON.stringify(comp),
  };
  document.addEventListener('mousemove', _onCompMouseMove);
  document.addEventListener('mouseup', _onCompMouseUp);
};

function _onCompMouseMove(event) {
  if (!_compClipDrag) return;
  const comp = creativeComposition;
  if (!comp) return;
  const clip = comp.clips.find((c) => c.id === _compClipDrag.clipId);
  if (!clip) return;
  const dx = event.clientX - _compClipDrag.startX;
  const msPerPx = _compClipDrag.durationMs / Math.max(1, _compClipDrag.laneWidth);
  const deltaMs = Math.round(dx * msPerPx);
  if (_compClipDrag.mode === 'move') {
    const dur = _compClipDrag.startOutMs - _compClipDrag.startInMs;
    clip.inMs = Math.max(0, _compClipDrag.startInMs + deltaMs);
    clip.outMs = clip.inMs + dur;
  } else if (_compClipDrag.mode === 'trim') {
    if (_compClipDrag.edge === 'head') {
      const target = Math.max(0, Math.min(_compClipDrag.startOutMs - 100, _compClipDrag.startInMs + deltaMs));
      const trimDelta = target - _compClipDrag.startInMs;
      clip.inMs = target;
      clip.trimStartMs = Math.max(0, (clip.trimStartMs || 0) + (trimDelta - (clip.inMs - _compClipDrag.startInMs)) * 0); // re-derive below
      // simpler: recompute trimStart from absolute change vs original startInMs
      clip.trimStartMs = Math.max(0, (clip.trimStartMs || 0));
    } else {
      const target = Math.max(_compClipDrag.startInMs + 100, _compClipDrag.startOutMs + deltaMs);
      clip.outMs = target;
    }
  }
  recomputeCompositionDuration(comp);
  renderCreativeWorkspace?.();
}

function _onCompMouseUp() {
  if (_compClipDrag) {
    if (_compClipDrag.document === creativeComposition) rememberCompositionChange(creativeComposition, _compClipDrag.before);
    persistCompositionState();
    _compClipDrag = null;
  }
  document.removeEventListener('mousemove', _onCompMouseMove);
  document.removeEventListener('mouseup', _onCompMouseUp);
}

window.canvasCompositionAddTrack = function(kind) {
  const comp = ensureCreativeComposition();
  if (!comp) return;
  compositionAddTrack(comp, kind);
  persistCompositionState();
  renderCreativeWorkspace?.();
};

window.canvasCompositionToggleTrackFlag = function(trackId, flag) {
  const comp = ensureCreativeComposition();
  const track = comp?.tracks.find((t) => t.id === trackId);
  if (!track) return;
  const before = JSON.stringify(comp);
  track[flag] = !track[flag];
  rememberCompositionChange(comp, before);
  persistCompositionState();
  renderCreativeWorkspace?.();
};

window.canvasCompositionSplitAtPlayhead = function(atMs = creativeTimelineMs) {
  const comp = ensureCreativeComposition();
  if (!comp || !comp.selectedClipId) return;
  try {
    compositionSplitClip(comp, comp.selectedClipId, atMs);
    persistCompositionState();
    renderCreativeWorkspace?.();
  } catch (err) {
    showToast?.('Split failed', String(err?.message || err), 'error');
  }
};

window.canvasCompositionDeleteSelected = function() {
  const comp = ensureCreativeComposition();
  if (!comp || !comp.selectedClipId) return;
  compositionDeleteClip(comp, comp.selectedClipId, { ripple: false });
  persistCompositionState();
  renderCreativeWorkspace?.();
};

export async function restoreSavedVideoOnEntry(sid) {
  // The chat's local record can be only an index (e.g. a fresh browser). A
  // checkpoint can restore a blank editor, but must never replace a newer edit.
  const session = getActiveChatSessionRecord();
  const hasContent = () => creativeSceneDoc?.elements?.length || creativeSceneDoc?.captions?.length || creativeSceneDoc?.audioTrack?.source;
  if (!session || session.id !== sid || hasContent() || session.videoSceneIntentionallyEmpty || creativeComposition?.clips?.length) return;
  const saved = await api(`/api/canvas/composition?sessionId=${encodeURIComponent(sid)}`, { cache:'no-store', dedupe:false });
  if (!saved?.saved || !saved.composition || window.activeChatSessionId !== sid || window.currentCreativeMode !== 'video' || session.videoSceneIntentionallyEmpty || hasContent() || creativeComposition?.clips?.length) return;
  setCreativeComposition(saved.composition);
  if (creativeComposition.meta?.editorScene) setCreativeSceneDoc(creativeComposition.meta.editorScene, {render:false});
  persistCompositionState();
}

window.canvasSequenceOpen = async function() {
  try {
    const sid = window.activeChatSessionId || window.currentChatSessionId;
    if (!sid) throw new Error('Open a chat before using the video timeline.');
    const root = (window.canvasProjectRoot || '').toString();
    // Load named sequences and the chat checkpoint independently so one failure doesn't hide the other.
    const [named, saved] = await Promise.allSettled([
      fetch(`/api/canvas/sequences?sessionId=${encodeURIComponent(sid)}&root=${encodeURIComponent(root)}`).then(async (response) => {
        const json = await response.json().catch(() => null);
        if (!response.ok || json?.success === false || !Array.isArray(json?.sequences)) throw new Error(json?.error || `HTTP ${response.status}: unexpected sequence list`);
        return [...json.sequences];
      }),
      api(`/api/canvas/composition?sessionId=${encodeURIComponent(sid)}`, { cache: 'no-store', dedupe: false }),
    ]);
    if ((window.activeChatSessionId || window.currentChatSessionId) !== sid) return;
    const failed = [named, saved].filter((result) => result.status === 'rejected');
    if (failed.length === 2) throw failed[0].reason;
    if (failed.length) showToast?.('Some saved timelines could not load', String(failed[0].reason?.message || failed[0].reason), 'warning');
    const sequences = named.status === 'fulfilled' ? named.value : [];
    if (saved.value?.saved && Array.isArray(saved.value.composition?.tracks) && Array.isArray(saved.value.composition.clips)) sequences.unshift({ id: null, title: 'Saved chat timeline', composition: saved.value.composition, summary: summarizeComposition(saved.value.composition) });
    if (!sequences.length) throw new Error('No saved timeline yet. Add footage and choose Save sequence.');
    const labels = sequences.map((sequence, index) => `${index + 1}. ${sequence.title} (${sequence.summary?.clipCount || 0} clips, ${sequence.masterRender?.status || 'draft'})`).join('\n');
    const choice = window.prompt(`Open which sequence?\n${labels}`, '1');
    if (choice === null) return;
    const selected = sequences[Math.max(0, Math.min(sequences.length - 1, Number(choice) - 1))];
    if (!selected) throw new Error('Invalid sequence selection.');
    setCreativeComposition(selected.composition); setCreativeCompositionOwnerSessionId(sid);
    if (creativeComposition?.meta?.editorScene) setCreativeSceneDoc(creativeComposition.meta.editorScene, {render:false, persist:true});
    setCreativeSequenceState({ id: selected.id, variantId: null, title: selected.title, status: selected.masterRender?.status || 'draft', exportPath: selected.masterRender?.exportPath || null, qaReceiptPath: selected.masterRender?.qaReceiptPath || null, ownerSessionId: sid });
    if (creativeSceneDoc) {
      creativeSceneDoc.durationMs = Math.max(1000, Number(selected.summary?.durationMs) || Number(selected.composition?.durationMs) || 12000);
      creativeSceneDoc.frameRate = Math.max(1, Number(selected.summary?.frameRate) || Number(selected.composition?.frameRate) || 30);
      setCreativeTimelineMs(Math.max(0, Math.min(creativeSceneDoc.durationMs, creativeTimelineMs)));
    }
    persistCompositionState();
    renderCreativeWorkspace?.();
    showToast?.('Sequence opened', `${selected.title} · ${selected.summary?.clipCount || 0} clips`, 'success');
  } catch (err) {
    showToast?.('Could not open sequence', String(err?.message || err), 'error');
  }
};

// Returns true when saved; failures are toasted because toolbar callers don't await.
window.canvasSequenceSave = async function() {
  if (!creativeComposition && !ensureCreativeComposition()) return false;
  try {
    const sid = window.activeChatSessionId || window.currentChatSessionId;
    if (!sid) throw new Error('Open a chat before using the video timeline.');
    const root = (window.canvasProjectRoot || '').toString();
    const seq = activeCreativeSequenceState();
    // Save the mixed snapshot (clips + editor audio/captions) that the editor renders.
    const composition = window.prometheusCreativeEditor?.snapshotTimeline?.(creativeComposition) || creativeComposition;
    if (!seq.id) {
      await api('/api/canvas/composition', { method: 'POST', body: { sessionId: sid, action: 'save', composition } });
      showToast?.('Timeline saved', 'Use Open sequence to reopen this chat timeline.', 'success');
      return true;
    }
    const response = await fetch(`/api/canvas/sequences/${encodeURIComponent(seq.id)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, root, variantId: seq.variantId, composition }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json || typeof json !== 'object' || json.success === false) throw new Error(json?.error || `HTTP ${response.status}: unexpected save response`);
    seq.status = 'draft';
    seq.exportPath = null;
    seq.qaReceiptPath = null;
    renderCreativeWorkspace?.();
    showToast?.('Sequence saved', json.path || seq.title, 'success');
    return true;
  } catch (err) {
    showToast?.('Could not save timeline', String(err?.message || err), 'error');
    return false;
  }
};

window.canvasCompositionRender = async function(options = {}) {
  const current = ensureCreativeComposition();
  const comp = window.prometheusCreativeEditor?.snapshotTimeline?.(current) || current;
  if (!comp) return;
  const sid = window.activeChatSessionId || window.currentChatSessionId;
  if (!sid) return showToast?.('Render failed', 'Open a chat before using the video timeline.', 'error');
  const root = (window.canvasProjectRoot || '').toString();
  const seq = activeCreativeSequenceState();
  showToast?.('Rendering composition…', seq.id ? 'Saving, rendering, decoding, and QA checking this sequence.' : 'Encoding frames + muxing audio. Watch progress in the toast log.', 'info');
  try {
    let response;
    if (seq.id) {
      if ((await canvasSequenceSave()) !== true) return;
      response = await fetch(`/api/canvas/sequences/${encodeURIComponent(seq.id)}/render`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, root, variantId: seq.variantId, format: 'mp4' }),
      });
    } else {
      response = await fetch('/api/canvas/composition/render', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, root, composition: comp, format: 'mp4' }),
      });
    }
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json?.success === false) throw new Error(json?.error || `HTTP ${response.status}`);
    const outputPath = json?.render?.outputPath || json?.path || '';
    if (seq.id) {
      seq.status = json?.qa?.passed ? 'qa_passed' : 'qa_failed';
      seq.exportPath = outputPath;
      seq.qaReceiptPath = json?.sequence?.masterRender?.qaReceiptPath || null;
      renderCreativeWorkspace?.();
    }
    if (options.download && outputPath) {
      const a = document.createElement('a');
      a.href = `/api/canvas/inline?path=${encodeURIComponent(outputPath)}`;
      a.download = outputPath.split(/[\\/]/).pop() || 'timeline.mp4';
      a.click();
    }
    showToast?.(json?.qa?.passed === false ? 'Render completed with QA failures' : 'Render complete', `${outputPath}${json?.qa ? ` · QA ${json.qa.passed ? 'passed' : 'failed'}` : ''}`, json?.qa?.passed === false ? 'error' : 'success');
  } catch (err) {
    showToast?.('Render failed', String(err?.message || err), 'error');
  }
};

window.canvasCompositionKeyDown = function(event) {
  const key = String(event.key || '').toLowerCase();
  if (key === 's') { event.preventDefault(); canvasCompositionSplitAtPlayhead(); }
  else if (key === 'delete' || key === 'backspace') { event.preventDefault(); canvasCompositionDeleteSelected(); }
  else if (key === 'escape') { event.preventDefault(); exitClipEditing(); }
};

function enterClipForEditing(clip) {
  if (!clip || !clip.source) return;
  showToast?.('Edit source clip', `${clip.lane} clips are edited through HTML Motion, HyperFrames, or Remotion source tools.`, 'info');
}

function exitClipEditing() {
  const comp = creativeComposition;
  if (!comp) return;
  comp.selectedClipId = null;
  persistCompositionState();
  renderCreativeWorkspace?.();
}

window.canvasCompositionLaneDragOver = function(event, trackId) {
  event.preventDefault();
  if (event.currentTarget instanceof Element) {
    event.currentTarget.style.outline = '2px dashed #38bdf8';
  }
};
window.canvasCompositionLaneDragLeave = function(event) {
  if (event.currentTarget instanceof Element) {
    event.currentTarget.style.outline = '';
  }
};
window.canvasCompositionLaneDrop = function(event, trackId) {
  event.preventDefault();
  if (event.currentTarget instanceof Element) {
    event.currentTarget.style.outline = '';
  }
  const comp = ensureCreativeComposition();
  if (!comp) return;
  const lane = event.currentTarget;
  const rect = lane.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
  const atMs = Math.round(ratio * comp.durationMs);
  // application/x-prom-asset payload (Phase 2.2 format)
  let payload = null;
  try {
    const json = event.dataTransfer?.getData('application/x-prom-asset');
    if (json) payload = JSON.parse(json);
  } catch {}
  if (!payload) {
    showToast?.('Unsupported drop', 'Only assets from the Prometheus library are accepted today.', 'warning');
    return;
  }
  const track = comp.tracks.find((t) => t.id === trackId);
  if (!track) return;
  if (!payload.lane || !['hyperframes', 'html-motion', 'remotion'].includes(payload.lane)) {
    showToast?.('Use HyperFrames', 'Assets now go into HyperFrames, HTML Motion, or Remotion clips instead of raw timeline layers.', 'warning');
    return;
  }
  try {
    compositionAddClip(comp, {
      trackId,
      atMs,
      durationMs: payload.durationMs || 4000,
      lane: payload.lane,
      label: payload.label || 'Asset',
      source: payload.source,
    });
    persistCompositionState();
    renderCreativeWorkspace?.();
  } catch (err) {
    showToast?.('Drop failed', String(err?.message || err), 'error');
  }
};
