// Video composition model and edits.
import { assignCreativeSceneDoc, creativeSceneDoc, creativeTimelineMs } from './scene-state.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import { saveChatSessions } from '../session/session-storage.js';
import { creativeHtmlMotionClip } from './html-motion-clips.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

// Composition (multi-clip timeline). Video clips are HyperFrames, HTML Motion, or Remotion.
export let creativeComposition = null, creativeCompositionOwnerSessionId = null; // owner: chat whose session holds creativeComposition
export let creativeSequenceState = { id: null, variantId: null, title: '', status: 'draft', exportPath: null, qaReceiptPath: null };

// ── Composition (multi-clip timeline) ────────────────────────────────────────
export function compositionId(prefix = 'comp') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultCompositionTracks() {
  return [
    { id: compositionId('track'), kind: 'video', label: 'V1', index: 0, height: 56, muted: false, locked: false, hidden: false },
    { id: compositionId('track'), kind: 'audio', label: 'A1', index: 1, height: 44, muted: false, locked: false, hidden: false },
    { id: compositionId('track'), kind: 'caption', label: 'C1', index: 2, height: 36, muted: false, locked: false, hidden: false },
  ];
}

export function createVideoCompositionFromActiveClip(seed = {}) {
  const doc = seed.scene || creativeSceneDoc || {};
  const tracks = defaultCompositionTracks();
  const htmlClip = seed.htmlMotionClip || creativeHtmlMotionClip || null;
  const hyperframesClip = seed.hyperframesClip || (Array.isArray(doc.elements) ? doc.elements.find((el) => el?.type === 'hyperframes') : null);
  const videoTrack = tracks[0];
  const activeDurationMs = Number(hyperframesClip?.meta?.durationMs || hyperframesClip?.timing?.durationMs || htmlClip?.durationMs || doc.durationMs);
  const durationMs = Math.max(1000, activeDurationMs || 12000);
  const clips = [];
  if (hyperframesClip && (hyperframesClip?.meta?.html || hyperframesClip?.meta?.projectPath)) {
    clips.push({
      id: `clip_${hyperframesClip.id || 'hyperframes'}`,
      trackId: videoTrack.id,
      label: hyperframesClip.meta?.compositionId || hyperframesClip.title || 'HyperFrames',
      inMs: 0,
      outMs: durationMs,
      trimStartMs: 0,
      trimEndMs: 0,
      lane: 'hyperframes',
      source: {
        kind: 'hyperframes',
        html: hyperframesClip.meta?.html || '',
        projectPath: hyperframesClip.meta?.projectPath || null,
        entryFile: hyperframesClip.meta?.entryFile || null,
        elementId: hyperframesClip.id,
        compositionId: hyperframesClip.meta?.compositionId || null,
        variables: hyperframesClip.meta?.variables || {},
      },
      transitionIn: null,
      transitionOut: null,
      locked: false,
      meta: { sourceFormat: 'hyperframes' },
    });
  } else if (htmlClip?.path) {
    clips.push({
      id: `clip_${htmlClip.id || 'html_motion'}`,
      trackId: videoTrack.id,
      label: htmlClip.title || 'HTML Motion',
      inMs: 0,
      outMs: durationMs,
      trimStartMs: 0,
      trimEndMs: 0,
      lane: 'html-motion',
      source: { kind: 'html-motion', clipPath: htmlClip.path, compositionId: htmlClip.composition?.id || null },
      transitionIn: null,
      transitionOut: null,
      locked: false,
      meta: {},
    });
  }
  return {
    id: `comp_${hyperframesClip?.id || htmlClip?.id || doc.id || 'video'}`,
    version: 1,
    width: Number(hyperframesClip?.width || htmlClip?.width || doc.width) || 1920,
    height: Number(hyperframesClip?.height || htmlClip?.height || doc.height) || 1080,
    frameRate: Math.max(1, Number(htmlClip?.frameRate || doc.frameRate) || 60),
    durationMs,
    background: doc.background || '#000000',
    tracks,
    clips,
    audioTracks: doc.audioTrack && doc.audioTrack.source ? [doc.audioTrack] : [],
    captions: Array.isArray(doc.captions) ? doc.captions : [],
    brandKit: doc.brandKit || null,
    selectedClipId: clips[0]?.id || null,
    meta: { videoClipLanes: ['hyperframes', 'html-motion', 'remotion', 'source-video'] },
  };
}

export function ensureCreativeComposition() {
  if (!creativeComposition) { creativeComposition = createVideoCompositionFromActiveClip(); creativeCompositionOwnerSessionId = window.activeChatSessionId || window.currentChatSessionId || null; }
  return creativeComposition;
}

// Composition + named-sequence identity are per chat: restore both from the session on chat switch.
export function restoreCreativeCompositionForSession(sess) {
  creativeComposition = sess?.creativeComposition || null;
  creativeCompositionOwnerSessionId = sess?.id || null;
  creativeSequenceState = sess && sess.creativeSequenceState?.ownerSessionId === sess.id ? sess.creativeSequenceState : { id: null, variantId: null, title: '', status: 'draft', exportPath: null, qaReceiptPath: null, ownerSessionId: sess?.id || null };
}

// Read-only: a named sequence belongs to the chat that opened it; any other chat saves/renders unnamed.
export function activeCreativeSequenceState() {
  const sid = window.activeChatSessionId || window.currentChatSessionId || null;
  return creativeSequenceState.id && creativeSequenceState.ownerSessionId !== sid ? { id: null, variantId: null, title: '', status: 'draft', exportPath: null, qaReceiptPath: null, ownerSessionId: sid } : creativeSequenceState;
}

// Transient history belongs to the open document, never to the global editor or a path.
const compositionHistories = new WeakMap();
function compositionHistory(comp) {
  let h = compositionHistories.get(comp);
  if (!h && comp) { h = { past: [], future: [], active: false }; compositionHistories.set(comp, h); }
  return h;
}
export function rememberCompositionChange(comp, before) {
  if (JSON.stringify(comp) === before) return;
  const h = compositionHistory(comp);
  h.past.push(before);
  if (h.past.length > 50) h.past.shift();
  h.future.length = 0;
  h.active = true;
}
function reversibleCompositionEdit(operation, comp, args) {
  const before = JSON.stringify(comp);
  const result = operation(comp, ...args);
  rememberCompositionChange(comp, before);
  return result;
}
export function compositionHistoryAction(action) {
  const comp = creativeComposition, h = compositionHistory(comp);
  if (action !== 'history') {
    const from = action === 'undo' ? h?.past : h?.future;
    if (!from?.length) throw new Error(`No timeline edit to ${action}.`);
    (action === 'undo' ? h.future : h.past).push(JSON.stringify(comp));
    Object.assign(comp, JSON.parse(from.pop()));
    h.active = true;
    persistCompositionState();
    renderCreativeWorkspace?.();
  }
  return { undoCount: h?.past.length || 0, redoCount: h?.future.length || 0, active: !!h?.active };
}
export function getCreativeCompositionBridge() {
  // The desktop editor and agent command handler must edit the same chat composition.
  function edit(operation, ...args) {
    const result = operation(ensureCreativeComposition(), ...args);
    persistCompositionState();
    renderCreativeWorkspace?.();
    return result;
  }
  const playhead = () => Number(window.prometheusCreativeEditor?.store?.getState?.()?.timeMs ?? creativeTimelineMs) || 0;
  return {
    addClip: (input) => edit(compositionAddClip, input),
    moveClip: (id, options) => edit(compositionMoveClip, id, options),
    trimClip: (id, edge, toMs) => edit(compositionTrimClip, id, edge, toMs),
    getComposition: () => creativeComposition,
    persistScene(doc) {
      const session = getActiveChatSessionRecord();
      if (!doc || !session) return;
      assignCreativeSceneDoc(doc);
      session.creativeSceneDoc = doc;
      session.videoSceneIntentionallyEmpty = !doc.elements?.length && !doc.captions?.length && !doc.audioTrack?.source;
      saveChatSessions();
    },
    getSequenceState: () => ({ ...activeCreativeSequenceState() }),
    ensureComposition: () => ensureCreativeComposition(),
    openSequence: () => window.canvasSequenceOpen?.(),
    saveSequence: () => window.canvasSequenceSave?.(),
    render: options => window.canvasCompositionRender?.(options),
    splitAtPlayhead: (atMs = playhead()) => window.canvasCompositionSplitAtPlayhead?.(atMs),
    deleteSelected: () => window.canvasCompositionDeleteSelected?.(),
    selectClip: (clipId) => {
      const comp = ensureCreativeComposition();
      if (!comp) return;
      comp.selectedClipId = clipId || null;
      persistCompositionState();
      renderCreativeWorkspace?.();
    },
    history: compositionHistoryAction,
    leaveHistory: () => { const h = compositionHistory(creativeComposition); if (h) h.active = false; },
    getPlayheadMs: playhead,
  };
}

window.prometheusCreativeCompositionBridge = getCreativeCompositionBridge();

export function recomputeCompositionDuration(comp) {
  const computed = comp.clips.reduce((max, c) => Math.max(max, c.outMs || 0), 0);
  comp.durationMs = Math.max(1000, computed || comp.durationMs || 1000);
}

export function persistCompositionState() {
  window.prometheusCreativeEditor?.setCompositionBridge?.(window.prometheusCreativeCompositionBridge);
  const sid = window.activeChatSessionId || window.currentChatSessionId;
  if (!sid) return;
  creativeCompositionOwnerSessionId = sid;
  const idx = (window.chatSessions || []).findIndex((s) => s.id === sid);
  if (idx >= 0) Object.assign(window.chatSessions[idx], { creativeComposition, creativeSequenceState: creativeSequenceState?.ownerSessionId === sid ? creativeSequenceState : null, updatedAt: Date.now() });
  try { persistActiveChat?.(); } catch {}
}

export function summarizeComposition(comp) {
  const videoTrackIds = new Set(comp.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
  return {
    width: comp.width,
    height: comp.height,
    durationMs: comp.durationMs,
    frameRate: comp.frameRate,
    trackCount: comp.tracks.length,
    clipCount: comp.clips.length + (comp.meta?.editorScene?.elements || []).filter(el => el.type !== 'audio').length,
    videoClipCount: comp.clips.filter((c) => videoTrackIds.has(c.trackId)).length,
    audioTrackCount: (comp.audioTracks || []).length,
    captionTrackCount: (comp.captions || []).length,
  };
}

export function compositionAddTrack(comp, ...args) { return reversibleCompositionEdit(addTrackToComposition, comp, args); }
export function compositionAddClip(comp, ...args) { return reversibleCompositionEdit(addClipToComposition, comp, args); }
export function compositionMoveClip(comp, ...args) { return reversibleCompositionEdit(moveCompositionClip, comp, args); }
export function compositionTrimClip(comp, ...args) { return reversibleCompositionEdit(trimCompositionClip, comp, args); }
export function compositionSplitClip(comp, ...args) { return reversibleCompositionEdit(splitCompositionClip, comp, args); }
export function compositionDeleteClip(comp, ...args) { return reversibleCompositionEdit(deleteCompositionClip, comp, args); }
export function compositionSetTransition(comp, ...args) { return reversibleCompositionEdit(setCompositionTransition, comp, args); }

function addTrackToComposition(comp, kind, label) {
  const sameKindCount = comp.tracks.filter((t) => t.kind === kind).length;
  const track = {
    id: compositionId('track'),
    kind,
    label: label || (kind === 'video' ? `V${sameKindCount + 1}` : kind === 'audio' ? `A${sameKindCount + 1}` : `C${sameKindCount + 1}`),
    index: comp.tracks.length,
    height: kind === 'video' ? 56 : kind === 'audio' ? 44 : 36,
    muted: false, locked: false, hidden: false,
  };
  comp.tracks.push(track);
  return track;
}

function addClipToComposition(comp, input) {
  let trackId = input.trackId || '';
  if (!trackId) {
    const firstVideo = comp.tracks.find((t) => t.kind === 'video');
    if (!firstVideo) throw new Error('Composition has no video track to host the clip.');
    trackId = firstVideo.id;
  }
  const track = comp.tracks.find((t) => t.id === trackId);
  if (!track) throw new Error(`Unknown trackId: ${trackId}`);
  if (track.locked) throw new Error(`Track ${track.label} is locked.`);
  const inMs = Number.isFinite(Number(input.inMs)) ? Math.max(0, Number(input.inMs)) : Math.max(0, Number(input.atMs) || 0);
  const outMs = Number.isFinite(Number(input.outMs))
    ? Math.max(inMs + 1, Number(input.outMs))
    : inMs + Math.max(1, Number(input.durationMs) || 4000);
  const lane = ['hyperframes', 'html-motion', 'remotion', 'source-video'].includes(input.lane) ? input.lane : '';
  if (!lane) throw new Error('Choose a source-video, hyperframes, html-motion, or remotion lane.');
  if (lane === 'source-video') {
    const sourcePath = typeof input.source?.path === 'string' ? input.source.path.trim() : '';
    if (input.source?.kind !== lane || !sourcePath || /^([\\/]|[a-z]:)/i.test(sourcePath) || sourcePath.split(/[\\/]/).includes('..')) {
      throw new Error('source-video requires a workspace-relative video path.');
    }
    input = { ...input, source: { ...input.source, path: sourcePath } };
  }
  const clip = {
    id: compositionId('clip'),
    trackId,
    label: input.label || 'Clip',
    inMs,
    outMs,
    trimStartMs: Math.max(0, Number(input.trimStartMs) || 0),
    trimEndMs: Math.max(0, Number(input.trimEndMs) || 0),
    lane,
    source: input.source || (lane === 'hyperframes'
      ? { kind: 'hyperframes', html: '', elementId: '', compositionId: null, variables: {} }
      : lane === 'html-motion'
        ? { kind: 'html-motion', clipPath: '' }
        : { kind: 'remotion', templateId: '', input: {} }),
    transitionIn: null,
    transitionOut: null,
    locked: false,
    meta: {},
  };
  if (input.ripple === true) {
    const dur = clip.outMs - clip.inMs;
    for (const existing of comp.clips) {
      if (existing.trackId === trackId && existing.inMs >= clip.inMs) {
        existing.inMs += dur;
        existing.outMs += dur;
      }
    }
  }
  comp.clips.push(clip);
  recomputeCompositionDuration(comp);
  return clip;
}

function moveCompositionClip(comp, clipId, options) {
  const clip = comp.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error(`Unknown clipId: ${clipId}`);
  if (clip.locked) throw new Error('Clip is locked.');
  if (options.trackId && options.trackId !== clip.trackId) {
    const target = comp.tracks.find((t) => t.id === options.trackId);
    if (!target) throw new Error(`Unknown trackId: ${options.trackId}`);
    if (target.locked) throw new Error(`Track ${target.label} is locked.`);
    clip.trackId = options.trackId;
  }
  const dur = clip.outMs - clip.inMs;
  let newIn = clip.inMs;
  if (Number.isFinite(Number(options.atMs))) newIn = Math.max(0, Number(options.atMs));
  else if (Number.isFinite(Number(options.deltaMs))) newIn = Math.max(0, clip.inMs + Number(options.deltaMs));
  clip.inMs = newIn;
  clip.outMs = newIn + dur;
  recomputeCompositionDuration(comp);
  return clip;
}

function trimCompositionClip(comp, clipId, edge, toMs) {
  const clip = comp.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error(`Unknown clipId: ${clipId}`);
  if (clip.locked) throw new Error('Clip is locked.');
  const target = Math.max(0, Number(toMs) || 0);
  if (edge === 'head') {
    if (target >= clip.outMs) throw new Error('Head trim would zero out the clip.');
    const delta = target - clip.inMs;
    clip.inMs = target;
    clip.trimStartMs = Math.max(0, clip.trimStartMs + delta);
  } else {
    if (target <= clip.inMs) throw new Error('Tail trim would zero out the clip.');
    const delta = clip.outMs - target;
    clip.outMs = target;
    clip.trimEndMs = Math.max(0, clip.trimEndMs + delta);
  }
  recomputeCompositionDuration(comp);
  return clip;
}

function splitCompositionClip(comp, clipId, atMs) {
  const idx = comp.clips.findIndex((c) => c.id === clipId);
  if (idx < 0) throw new Error(`Unknown clipId: ${clipId}`);
  const clip = comp.clips[idx];
  if (clip.locked) throw new Error('Clip is locked.');
  if (atMs <= clip.inMs || atMs >= clip.outMs) throw new Error('Split point must be strictly inside the clip.');
  const originalOutMs = clip.outMs;
  const originalTrimEndMs = clip.trimEndMs;
  const localOffsetMs = atMs - clip.inMs;
  const rightDuration = originalOutMs - atMs;
  const right = JSON.parse(JSON.stringify(clip));
  right.id = compositionId('clip');
  right.inMs = atMs;
  right.outMs = originalOutMs;
  right.trimStartMs = clip.trimStartMs + localOffsetMs;
  right.trimEndMs = originalTrimEndMs;
  right.transitionIn = null;
  clip.outMs = atMs;
  clip.trimEndMs = originalTrimEndMs + rightDuration;
  clip.transitionOut = null;
  comp.clips.splice(idx + 1, 0, right);
  recomputeCompositionDuration(comp);
  return { left: clip, right };
}

function deleteCompositionClip(comp, clipId, options = {}) {
  const idx = comp.clips.findIndex((c) => c.id === clipId);
  if (idx < 0) return false;
  const clip = comp.clips[idx];
  const removedDuration = clip.outMs - clip.inMs;
  comp.clips.splice(idx, 1);
  if (options.ripple === true) {
    for (const other of comp.clips) {
      if (other.trackId === clip.trackId && other.inMs >= clip.outMs) {
        other.inMs = Math.max(0, other.inMs - removedDuration);
        other.outMs = Math.max(0, other.outMs - removedDuration);
      }
    }
  }
  if (comp.selectedClipId === clipId) comp.selectedClipId = null;
  recomputeCompositionDuration(comp);
  return true;
}

function setCompositionTransition(comp, clipId, edge, spec) {
  const clip = comp.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error(`Unknown clipId: ${clipId}`);
  if (edge === 'in') clip.transitionIn = spec || null;
  else clip.transitionOut = spec || null;
  return clip;
}

export function compositionLint(comp) {
  const issues = [];
  for (const track of comp.tracks) {
    const items = comp.clips.filter((c) => c.trackId === track.id).sort((a, b) => a.inMs - b.inMs);
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      if (a.outMs <= a.inMs) issues.push({ severity: 'error', code: 'clip_zero_duration', message: 'Clip has non-positive duration.', clipId: a.id, trackId: track.id });
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        if (a.inMs < b.outMs && b.inMs < a.outMs) issues.push({ severity: track.kind === 'video' ? 'warning' : 'info', code: 'clip_overlap', message: `Clips overlap on ${track.label}.`, clipId: a.id, trackId: track.id });
      }
    }
  }
  if (comp.tracks.filter((t) => t.kind === 'video').length === 0) issues.push({ severity: 'error', code: 'no_video_track', message: 'Composition has no video track.' });
  return { ok: issues.filter((i) => i.severity === 'error').length === 0, issues };
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCreativeComposition(value) { return (creativeComposition = value); }
export function setCreativeCompositionOwnerSessionId(value) { return (creativeCompositionOwnerSessionId = value); }
export function setCreativeSequenceState(value) { return (creativeSequenceState = value); }
