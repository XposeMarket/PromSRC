// User edits to the scene: elements, layers, keyframes and properties.
import {
  applyCreativeAspectLockToRect, assignCreativeSceneDoc, captureCreativeSnapshot, commitCreativeHistorySnapshot,
  creativeAudioAnalysisRequestToken, creativeSceneDoc, creativeTimelineMs, ensureCreativeSceneForMode,
  getCreativeAudioTrackConfig, getDefaultCreativeScene, getSelectedCreativeElement, isCreativePlaybackActive,
  pauseCreativePlayback, setCreativeAudioAnalysisRequestToken, setCreativeHistoryFuture, setCreativeInspectorTab,
  setCreativeNestedValue, setCreativeSceneDoc, setCreativeSelectedId, setCreativeSelection, setCreativeTimelineMs,
  setCreativeTimelinePosition, stopCreativeAudioPreview, syncCreativeAudioTrackAnalysis,
} from './scene-state.js';
import { createSceneDocument, executeSceneGraphOps } from './scene-graph.js';
import { normalizeCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import { assignCreativeHtmlMotionClip } from './html-motion-clips.js';
import {
  CREATIVE_VIDEO_TIMELINE_KEYS, applyCreativeGeometryPatch, applyCreativeTimelineScalarPatch, findCreativeElementInDoc,
  getRenderedCreativeElement,
} from './stage-gestures.js';
import { getActiveCreativeAnimationPresetCatalog, getActiveCreativeElementLibrary } from './library.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

function canvasAddCreativeLibraryItem(section, kind) {
  const items = getActiveCreativeElementLibrary()[String(section || '').toLowerCase()] || [];
  const found = items.find((item) => item.kind === kind);
  if (!found) return;
  ensureCreativeSceneForMode(window.currentCreativeMode);
  const nextZ = creativeSceneDoc.elements.length;
  const baseX = 96 + (creativeSceneDoc.elements.length % 4) * 56;
  const baseY = 120 + (creativeSceneDoc.elements.length % 5) * 44;
  const defaultWidth = Number.isFinite(Number(found.defaultWidth))
    ? Math.max(12, Number(found.defaultWidth))
    : found.type === 'text'
    ? 420
    : found.type === 'icon'
      ? 84
      : found.type === 'group'
        ? (['button', 'badge', 'divider'].includes(found.kind) ? 240 : 300)
        : (['triangle', 'polygon'].includes(found.kind) ? 180 : 220);
  const defaultHeight = Number.isFinite(Number(found.defaultHeight))
    ? Math.max(12, Number(found.defaultHeight))
    : found.type === 'text'
    ? 96
    : found.type === 'icon'
      ? 84
      : found.type === 'group'
        ? (found.kind === 'button' ? 64 : found.kind === 'badge' ? 52 : found.kind === 'divider' ? 54 : 180)
        : (found.kind === 'line' || found.kind === 'arrow' ? 12 : 140);
  const patch = {
    op: 'add',
    type: found.type,
    x: baseX,
    y: baseY,
    width: defaultWidth,
    height: defaultHeight,
    zIndex: nextZ,
    meta: JSON.parse(JSON.stringify(found.meta || {})),
  };
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [patch]);
  const added = nextDoc.elements[nextDoc.elements.length - 1];
  setCreativeSceneDoc(nextDoc, { render: false, recordHistory: true });
  setCreativeSelection(added?.id || null, { render: false });
  renderCreativeWorkspace();
}

function canvasAddCreativePreset() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [
    {
      op: 'add',
      type: 'shape',
      x: 120,
      y: mode === 'video' ? 420 : 360,
      width: 320,
      height: 180,
      zIndex: creativeSceneDoc.elements.length,
      meta: { shape: 'rect', fill: mode === 'video' ? '#1d4ed8' : '#fdba74', radius: 24 },
    },
    {
      op: 'add',
      type: 'text',
      x: 156,
      y: mode === 'video' ? 464 : 404,
      width: 260,
      height: 72,
      zIndex: creativeSceneDoc.elements.length + 1,
      meta: { content: mode === 'video' ? 'Motion Block' : 'Feature Card', fontSize: 32, fontWeight: 800, color: '#ffffff', lineHeight: 1.2 },
    },
  ]);
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasApplyCreativeAnimationPreset(preset) {
  const selected = getSelectedCreativeElement();
  if (!selected) return;
  const presetCatalog = getActiveCreativeAnimationPresetCatalog(selected?.type || '');
  const normalizedPresetId = String(preset || '').trim().toLowerCase().replace(/-/g, '_');
  const presetMeta = presetCatalog.find((entry) => String(entry?.id || '').trim().toLowerCase().replace(/-/g, '_') === normalizedPresetId);
  const defaultDurationMs = Math.max(100, Number(presetMeta?.defaultDurationMs) || 500);
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'add-animation-preset',
    id: selected.id,
    patch: {
      preset,
      startMs: creativeTimelineMs,
      durationMs: defaultDurationMs,
    },
  }]);
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasClearCreativeScene() {
  const ok = typeof confirm === 'function' ? confirm('Clear the current creative scene?') : true;
  if (!ok) return;
  commitCreativeHistorySnapshot(captureCreativeSnapshot());
  setCreativeHistoryFuture([]);
  assignCreativeSceneDoc(getDefaultCreativeScene(window.currentCreativeMode));
  setCreativeSelectedId(creativeSceneDoc.elements[creativeSceneDoc.elements.length - 1]?.id || null);
  setCreativeTimelineMs(0);
  assignCreativeHtmlMotionClip(null);
  stopCreativeAudioPreview({ reset: true, dispose: true });
  persistActiveChat();
  renderCreativeWorkspace();
}

function canvasSelectCreativeInspectorTab(tab) {
  setCreativeInspectorTab(tab);
}

function canvasSelectCreativeElement(id) {
  setCreativeSelection(id);
}

function canvasToggleCreativeLayerVisibility(elementId) {
  const element = findCreativeElementInDoc(creativeSceneDoc, elementId);
  if (!element) return;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'set',
    id: elementId,
    patch: { visible: element.visible === false },
  }]);
  setCreativeSelection(elementId, { render: false, persist: false });
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasToggleCreativeLayerLock(elementId) {
  const element = findCreativeElementInDoc(creativeSceneDoc, elementId);
  if (!element) return;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'set',
    id: elementId,
    patch: { locked: element.locked !== true },
  }]);
  setCreativeSelection(elementId, { render: false, persist: false });
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasMoveCreativeLayer(elementId, direction) {
  if (!elementId) return;
  setCreativeSelection(elementId, { render: false, persist: false });
  canvasNudgeCreativeZ(direction);
}

function canvasClearCreativeAudioTrack() {
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'video') return;
  setCreativeAudioAnalysisRequestToken(creativeAudioAnalysisRequestToken + (1));
  commitCreativeHistorySnapshot(captureCreativeSnapshot());
  const nextDoc = createSceneDocument({
    ...creativeSceneDoc,
    audioTrack: {
      source: '',
      label: '',
      startMs: 0,
      durationMs: 0,
      trimStartMs: 0,
      trimEndMs: 0,
      volume: 1,
      muted: false,
      fadeInMs: 0,
      fadeOutMs: 0,
      analysis: null,
    },
  });
  stopCreativeAudioPreview({ reset: true, dispose: true });
  setCreativeSceneDoc(nextDoc, { render: false, persist: false });
  renderCreativeWorkspace();
  persistActiveChat();
}

function coerceCreativeValue(raw, type) {
  if (type === 'color' || type === 'text') return String(raw ?? '');
  if (type === 'boolean') return raw === true || raw === 'true' || raw === '1' || raw === 'on';
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function canvasUpdateCreativeProperty(key, rawValue, type = 'number') {
  const selected = getSelectedCreativeElement();
  if (!selected) return;
  const normalizedKey = String(key || '').trim();
  const value = coerceCreativeValue(rawValue, type);
  const extraPatch = normalizedKey === 'meta.content' && selected.meta?.motionEffects?.typewriter
    ? { 'meta.motionEffects.typewriter.sourceContent': String(value ?? '') }
    : null;
  let nextDoc = null;
  if (normalizeCreativeMode(window.currentCreativeMode) === 'video' && CREATIVE_VIDEO_TIMELINE_KEYS.has(normalizedKey)) {
    if (normalizedKey === 'x' || normalizedKey === 'y' || normalizedKey === 'width' || normalizedKey === 'height') {
      const rendered = getRenderedCreativeElement(selected, 'video') || selected;
      const rawPatch = {
        x: normalizedKey === 'x' ? value : rendered.x,
        y: normalizedKey === 'y' ? value : rendered.y,
        width: normalizedKey === 'width' ? value : rendered.width,
        height: normalizedKey === 'height' ? value : rendered.height,
      };
      const aspectPatch = normalizedKey === 'width' || normalizedKey === 'height'
        ? applyCreativeAspectLockToRect(selected, rendered, rawPatch, {
            prefer: normalizedKey === 'height' ? 'height' : 'width',
          })
        : rawPatch;
      nextDoc = applyCreativeGeometryPatch(selected.id, aspectPatch, {
        mode: 'video',
        atMs: creativeTimelineMs,
        aspectLock: normalizedKey === 'width' || normalizedKey === 'height',
        prefer: normalizedKey === 'height' ? 'height' : 'width',
      });
    } else {
      const nextValue = normalizedKey === 'opacity'
        ? Math.max(0, Math.min(1, Number(value) || 0))
        : Number(value) || 0;
      nextDoc = applyCreativeTimelineScalarPatch(selected.id, normalizedKey, nextValue, { mode: 'video', atMs: creativeTimelineMs });
    }
  } else {
    if (normalizedKey === 'width' || normalizedKey === 'height' || normalizedKey === 'x' || normalizedKey === 'y') {
      const rawPatch = {
        x: normalizedKey === 'x' ? value : selected.x,
        y: normalizedKey === 'y' ? value : selected.y,
        width: normalizedKey === 'width' ? value : selected.width,
        height: normalizedKey === 'height' ? value : selected.height,
      };
      const aspectPatch = normalizedKey === 'width' || normalizedKey === 'height'
        ? applyCreativeAspectLockToRect(selected, selected, rawPatch, {
            prefer: normalizedKey === 'height' ? 'height' : 'width',
          })
        : rawPatch;
      nextDoc = applyCreativeGeometryPatch(selected.id, aspectPatch, {
        mode: window.currentCreativeMode,
        aspectLock: normalizedKey === 'width' || normalizedKey === 'height',
        prefer: normalizedKey === 'height' ? 'height' : 'width',
      });
    } else {
      nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
        op: 'set',
        id: selected.id,
        patch: extraPatch ? { [key]: value, ...extraPatch } : { [key]: value },
      }]);
    }
  }
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasUpdateCreativeDocumentProperty(key, rawValue, type = 'number') {
  const value = coerceCreativeValue(rawValue, type);
  commitCreativeHistorySnapshot(captureCreativeSnapshot());
  const nextDoc = (() => {
    const clone = JSON.parse(JSON.stringify(creativeSceneDoc || createSceneDocument()));
    if (String(key || '').includes('.')) setCreativeNestedValue(clone, key, value);
    else clone[key] = value;
    return createSceneDocument(clone);
  })();
  setCreativeSceneDoc(nextDoc, { render: false, persist: false });
  setCreativeTimelineMs(Math.max(0, Math.min(Math.max(1000, Number(nextDoc.durationMs) || 12000), creativeTimelineMs)));
  const session = getActiveChatSessionRecord();
  if (session) session.creativeTimelineMs = creativeTimelineMs;
  renderCreativeWorkspace();
  persistActiveChat();
  const normalizedKey = String(key || '').trim();
  if (normalizedKey.startsWith('audioTrack.')) {
    const track = getCreativeAudioTrackConfig(nextDoc);
    setCreativeAudioAnalysisRequestToken(creativeAudioAnalysisRequestToken + (1));
    if (track.source) {
      void syncCreativeAudioTrackAnalysis(nextDoc, {
        force: normalizedKey === 'audioTrack.source',
        silent: true,
      });
    }
  }
}

function canvasSetCreativeTimeline(rawValue) {
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  setCreativeTimelinePosition(rawValue, { render: false, forceSeek: true });
}

function canvasAddCreativeKeyframe() {
  const selected = getSelectedCreativeElement();
  if (!selected) return;
  const rendered = getRenderedCreativeElement(selected, window.currentCreativeMode) || selected;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'add-keyframe',
    id: selected.id,
    patch: {
      atMs: creativeTimelineMs,
      x: rendered.x,
      y: rendered.y,
      width: rendered.width,
      height: rendered.height,
      opacity: rendered.opacity,
      rotation: rendered.rotation,
    },
  }]);
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasDeleteCreativeKeyframe(keyframeId) {
  const selected = getSelectedCreativeElement();
  if (!selected || !keyframeId) return;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'delete-keyframe',
    id: selected.id,
    keyframeId,
  }]);
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasSetCreativeKeyframeEase(ease) {
  const selected = getSelectedCreativeElement();
  if (!selected || !ease) return;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'set-ease',
    id: selected.id,
    patch: {
      atMs: creativeTimelineMs,
      ease,
    },
  }]);
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function canvasDeleteCreativeSelection() {
  const selected = getSelectedCreativeElement();
  if (!selected) return;
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{ op: 'delete', id: selected.id }]);
  setCreativeSceneDoc(nextDoc, { render: false, recordHistory: true });
  const fallback = nextDoc.elements[nextDoc.elements.length - 1]?.id || null;
  setCreativeSelection(fallback, { render: false });
  renderCreativeWorkspace();
}

function canvasNudgeCreativeZ(direction) {
  const selected = getSelectedCreativeElement();
  if (!selected) return;
  const sorted = creativeSceneDoc.elements.slice().sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  const index = sorted.findIndex((element) => element.id === selected.id);
  if (index === -1) return;
  const swapIndex = index + (direction > 0 ? 1 : -1);
  if (swapIndex < 0 || swapIndex >= sorted.length) return;
  const next = sorted.slice();
  const tmp = next[index];
  next[index] = next[swapIndex];
  next[swapIndex] = tmp;
  const normalized = next.map((element, idx) => ({ ...element, zIndex: idx }));
  setCreativeSceneDoc({ ...creativeSceneDoc, elements: normalized }, { recordHistory: true });
}
window.canvasAddCreativeLibraryItem = canvasAddCreativeLibraryItem;
window.canvasAddCreativePreset = canvasAddCreativePreset;
window.canvasClearCreativeScene = canvasClearCreativeScene;
window.canvasApplyCreativeAnimationPreset = canvasApplyCreativeAnimationPreset;
window.canvasSelectCreativeElement = canvasSelectCreativeElement;
window.canvasSelectCreativeInspectorTab = canvasSelectCreativeInspectorTab;
window.canvasUpdateCreativeProperty = canvasUpdateCreativeProperty;
window.canvasUpdateCreativeDocumentProperty = canvasUpdateCreativeDocumentProperty;
window.canvasSetCreativeTimeline = canvasSetCreativeTimeline;
window.canvasAddCreativeKeyframe = canvasAddCreativeKeyframe;
window.canvasDeleteCreativeKeyframe = canvasDeleteCreativeKeyframe;
window.canvasSetCreativeKeyframeEase = canvasSetCreativeKeyframeEase;
window.canvasDeleteCreativeSelection = canvasDeleteCreativeSelection;
window.canvasNudgeCreativeZ = canvasNudgeCreativeZ;
window.canvasToggleCreativeLayerVisibility = canvasToggleCreativeLayerVisibility;
window.canvasToggleCreativeLayerLock = canvasToggleCreativeLayerLock;
window.canvasMoveCreativeLayer = canvasMoveCreativeLayer;
window.canvasClearCreativeAudioTrack = canvasClearCreativeAudioTrack;
