// Drag, resize and timeline gestures.
import { clamp } from '../shared.js';
import {
  CREATIVE_HISTORY_LIMIT, applyCreativeAspectLockToRect, captureCreativeSnapshot, commitCreativeHistorySnapshot,
  creativeHistoryFuture, creativeHistoryPast, creativeSceneDoc, creativeSelectedId, creativeTimelineMs,
  ensureCreativeSceneForMode, getCreativeAudioTrackConfig, getStructuredCreativeModeLabel, isCreativePlaybackActive,
  isStructuredCreativeMode, pauseCreativePlayback, refreshCreativeCanvasPreview, restoreCreativeSnapshot,
  setCreativeHistoryFuture, setCreativeHistoryPast, setCreativeSceneDoc, setCreativeSelection, setCreativeTimelineMs,
  setCreativeTimelinePosition,
} from './scene-state.js';
import {
  CREATIVE_SIZE_PRESETS, applySceneGraphOps, buildTextFontSpec, createSceneDocument, executeSceneGraphOps, measureTextBlock,
  parseCreativeOpsFromText, resolveElementAtTime,
} from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { normalizeCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import { CREATIVE_STAGE_MIN_SIZE, CREATIVE_STAGE_ZOOM_MIN, creativeStageZoom } from './fabric-stage.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

export const CREATIVE_VIDEO_TIMELINE_KEYS = new Set(['x', 'y', 'width', 'height', 'rotation', 'opacity']);
export let activeCreativeStageGesture = null;
export let activeCreativeTimelineGesture = null;

export function getRenderedCreativeElement(element, mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  if (normalizedMode !== 'video') return element;
  return resolveElementAtTime(element, creativeTimelineMs);
}

export function createCreativeLocalId(prefix = 'kf') {
  const token = typeof crypto !== 'undefined' && crypto?.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
    : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${token}`;
}

export function findCreativeElementInDoc(doc, elementId) {
  if (!elementId || !Array.isArray(doc?.elements)) return null;
  return doc.elements.find((element) => element.id === elementId) || null;
}

function findCreativeKeyframeInElement(elementId, keyframeId) {
  const element = findCreativeElementInDoc(creativeSceneDoc, elementId);
  if (!element || !keyframeId) return null;
  const keyframes = Array.isArray(element.meta?.keyframes) ? element.meta.keyframes : [];
  const index = keyframes.findIndex((keyframe) => String(keyframe?.id || '').trim() === String(keyframeId || '').trim());
  if (index === -1) return null;
  return {
    element,
    keyframe: keyframes[index],
    index,
  };
}

export function getCreativeTimelineDurationMs() {
  return Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
}

export function getCreativeTimelineFrameRate() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  return Math.max(mode === 'video' ? 60 : 1, Number(creativeSceneDoc?.frameRate) || (mode === 'video' ? 60 : 60));
}

export function snapCreativeTimelineMs(rawValue, durationOverride = getCreativeTimelineDurationMs()) {
  const durationMs = Math.max(1000, Number(durationOverride) || 12000);
  const rawMs = Math.max(0, Math.min(durationMs, Number(rawValue) || 0));
  const frameRate = getCreativeTimelineFrameRate();
  const frameIndex = Math.round((rawMs * frameRate) / 1000);
  return Math.max(0, Math.min(durationMs, Math.round((frameIndex / frameRate) * 1000)));
}

function getCreativeTimelineMsFromLanePosition(clientX, laneRect, durationMs = getCreativeTimelineDurationMs()) {
  const width = Number(laneRect?.width) || 0;
  if (width <= 0) return 0;
  const left = Number(laneRect?.left) || 0;
  const ratio = clamp(((Number(clientX) || 0) - left) / width, 0, 1);
  return snapCreativeTimelineMs(ratio * durationMs, durationMs);
}

function measureCreativeTextHeight(element, width, fallbackHeight) {
  const meta = element?.meta || {};
  try {
    const fontSpec = buildTextFontSpec(meta);
    const measurement = measureTextBlock(
      meta.content || 'Text',
      fontSpec,
      Math.max(80, Number(width) || Number(element?.width) || 80),
      Number(meta.lineHeight) || 1.2,
      {
        fontSize: meta.fontSize,
        fontWeight: meta.fontWeight,
        fontFamily: meta.fontFamily,
        fontStyle: meta.fontStyle,
      }
    );
    return Math.max(CREATIVE_STAGE_MIN_SIZE, Math.ceil(Number(measurement?.height) || Number(fallbackHeight) || Number(element?.height) || CREATIVE_STAGE_MIN_SIZE));
  } catch {
    return Math.max(CREATIVE_STAGE_MIN_SIZE, Math.ceil(Number(fallbackHeight) || Number(element?.height) || CREATIVE_STAGE_MIN_SIZE));
  }
}

function normalizeCreativeStageRect(element, rect = {}) {
  const stageWidth = Math.max(120, Number(creativeSceneDoc?.width) || 120);
  const stageHeight = Math.max(120, Number(creativeSceneDoc?.height) || 120);
  const minWidth = element?.type === 'icon' ? 24 : CREATIVE_STAGE_MIN_SIZE;
  let width = Math.max(minWidth, Number(rect.width) || Number(element?.width) || minWidth);
  let height = Math.max(CREATIVE_STAGE_MIN_SIZE, Number(rect.height) || Number(element?.height) || CREATIVE_STAGE_MIN_SIZE);
  const shape = String(element?.meta?.shape || '').trim().toLowerCase();

  if (element?.type === 'text') {
    height = measureCreativeTextHeight(element, width, height);
  } else if (element?.type === 'icon' || (element?.type === 'shape' && shape === 'circle')) {
    const size = Math.max(width, height);
    width = size;
    height = size;
  } else if (element?.type === 'shape' && (shape === 'line' || shape === 'arrow')) {
    height = Math.max(2, Number(element?.meta?.strokeWidth) || 2, Number(rect.height) || 0);
  }

  const x = Math.min(Math.max(0, Number(rect.x) || 0), Math.max(0, stageWidth - width));
  const y = Math.min(Math.max(0, Number(rect.y) || 0), Math.max(0, stageHeight - height));
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function buildCreativeVideoKeyframeDoc(elementId, patch = {}, options = {}) {
  const sourceDoc = createSceneDocument(options.doc || creativeSceneDoc || {});
  const nextDoc = createSceneDocument(sourceDoc);
  const atMs = Math.max(0, Number(options.atMs ?? creativeTimelineMs) || 0);
  nextDoc.elements = nextDoc.elements.map((candidate) => {
    if (candidate.id !== elementId) return candidate;
    const rendered = getRenderedCreativeElement(candidate, 'video') || candidate;
    const existingKeyframes = Array.isArray(candidate.meta?.keyframes)
      ? candidate.meta.keyframes.map((keyframe) => ({ ...keyframe }))
      : [];
    const existingIndex = existingKeyframes.findIndex((keyframe) => Number(keyframe?.atMs) === atMs);
    if (existingIndex >= 0) {
      const current = existingKeyframes[existingIndex] || {};
      existingKeyframes[existingIndex] = {
        ...current,
        ...patch,
        id: current.id || createCreativeLocalId('kf'),
        atMs,
      };
    } else {
      existingKeyframes.push({
        id: createCreativeLocalId('kf'),
        atMs,
        x: rendered.x,
        y: rendered.y,
        width: rendered.width,
        height: rendered.height,
        opacity: rendered.opacity,
        rotation: rendered.rotation,
        ...patch,
      });
    }
    existingKeyframes.sort((left, right) => (left.atMs || 0) - (right.atMs || 0));
    return {
      ...candidate,
      meta: {
        ...(candidate.meta || {}),
        keyframes: existingKeyframes,
      },
    };
  });
  return createSceneDocument(nextDoc);
}

export function applyCreativeGeometryPatch(elementId, partialRect = {}, options = {}) {
  const sourceDoc = createSceneDocument(options.doc || creativeSceneDoc || {});
  const element = findCreativeElementInDoc(sourceDoc, elementId);
  if (!element) return null;
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  const source = getRenderedCreativeElement(element, mode) || element;
  const rawRect = {
    x: partialRect.x ?? source.x,
    y: partialRect.y ?? source.y,
    width: partialRect.width ?? source.width,
    height: partialRect.height ?? source.height,
  };
  const aspectLockedRect = options.aspectLock === true
    ? applyCreativeAspectLockToRect(element, source, rawRect, {
        prefer: options.prefer,
        mode: options.resizeMode,
      })
    : rawRect;
  const patch = normalizeCreativeStageRect(element, aspectLockedRect);
  if (mode === 'video') return buildCreativeVideoKeyframeDoc(elementId, patch, { ...options, doc: sourceDoc });
  return executeSceneGraphOps(sourceDoc, [{ op: 'set', id: elementId, patch }]);
}

export function applyCreativeTimelineScalarPatch(elementId, key, value, options = {}) {
  const sourceDoc = createSceneDocument(options.doc || creativeSceneDoc || {});
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (mode !== 'video' || !CREATIVE_VIDEO_TIMELINE_KEYS.has(String(key || '').trim())) {
    return executeSceneGraphOps(sourceDoc, [{ op: 'set', id: elementId, patch: { [key]: value } }]);
  }
  return buildCreativeVideoKeyframeDoc(elementId, { [key]: value }, { ...options, doc: sourceDoc });
}

export function endCreativeTimelineGesture(options = {}) {
  if (!activeCreativeTimelineGesture) return;
  document.removeEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.removeEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
  activeCreativeTimelineGesture = null;
  if (options.render !== false) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
}

function handleCreativeTimelineGestureMove(event) {
  const gesture = activeCreativeTimelineGesture;
  if (!gesture) return;
  event.preventDefault();
  const nextAtMs = getCreativeTimelineMsFromLanePosition(event.clientX, gesture.laneRect, gesture.durationMs);
  if (nextAtMs === gesture.lastAtMs) return;
  gesture.lastAtMs = nextAtMs;
  if (gesture.kind === 'scrub' || gesture.kind === 'scrub-audio') {
    setCreativeTimelinePosition(nextAtMs, { render: false, persist: false });
    renderCreativeWorkspace();
    return;
  }
  if (gesture.kind === 'trim-audio-start' || gesture.kind === 'trim-audio-end') {
    const track = getCreativeAudioTrackConfig();
    const totalMs = gesture.durationMs;
    let startMs = Math.max(0, Number(track.startMs) || 0);
    let durMs = Math.max(0, Number(track.durationMs) || 0) || Math.max(0, totalMs - startMs);
    if (gesture.kind === 'trim-audio-start') {
      const endMs = startMs + durMs;
      startMs = Math.max(0, Math.min(endMs - 100, nextAtMs));
      durMs = Math.max(100, endMs - startMs);
    } else {
      const endMs = Math.max(startMs + 100, Math.min(totalMs, nextAtMs));
      durMs = Math.max(100, endMs - startMs);
    }
    if (!gesture.historyCommitted) {
      commitCreativeHistorySnapshot(gesture.snapshotBefore);
      gesture.historyCommitted = true;
    }
    const nextDocAudio = createSceneDocument({
      ...creativeSceneDoc,
      audioTrack: {
        ...(creativeSceneDoc.audioTrack || {}),
        startMs,
        durationMs: durMs,
      },
    });
    setCreativeSceneDoc(nextDocAudio, { render: false, persist: false });
    renderCreativeWorkspace();
    return;
  }
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'move-keyframe',
    id: gesture.elementId,
    keyframeId: gesture.keyframeId,
    atMs: nextAtMs,
  }]);
  const updatedElement = findCreativeElementInDoc(nextDoc, gesture.elementId);
  const updatedKeyframes = Array.isArray(updatedElement?.meta?.keyframes) ? updatedElement.meta.keyframes : [];
  if (!updatedKeyframes.some((keyframe) => keyframe?.id === gesture.keyframeId)) return;
  if (!gesture.historyCommitted) {
    commitCreativeHistorySnapshot(gesture.snapshotBefore);
    gesture.historyCommitted = true;
  }
  setCreativeSceneDoc(nextDoc, { render: false, persist: false });
  setCreativeTimelinePosition(nextAtMs, { render: false, persist: false });
  renderCreativeWorkspace();
}

function handleCreativeTimelineGestureEnd(event) {
  if (event) event.preventDefault();
  endCreativeTimelineGesture({ persist: true });
}

function canvasHandleCreativeTimelineLanePointer(event, elementId, laneNode) {
  if (!event || event.button !== 0) return;
  const target = event.target;
  if (target instanceof Element && target.closest('.creative-timeline-keyframe')) return;
  const lane = laneNode instanceof Element
    ? laneNode
    : (target instanceof Element ? target.closest('.creative-timeline-track-lane') : null);
  if (!lane) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  const durationMs = getCreativeTimelineDurationMs();
  const nextAtMs = getCreativeTimelineMsFromLanePosition(event.clientX, lane.getBoundingClientRect(), durationMs);
  setCreativeSelection(elementId, { render: false, persist: false });
  setCreativeTimelinePosition(nextAtMs, { render: false, persist: false });
  activeCreativeTimelineGesture = {
    kind: 'scrub',
    elementId,
    durationMs,
    laneRect: lane.getBoundingClientRect(),
    lastAtMs: nextAtMs,
  };
  document.addEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.addEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'ew-resize';
  event.preventDefault();
  event.stopPropagation();
  renderCreativeWorkspace();
}

function canvasHandleCreativeAudioLanePointer(event, laneNode) {
  if (!event || event.button !== 0) return;
  const target = event.target;
  const lane = laneNode instanceof Element
    ? laneNode
    : (target instanceof Element ? target.closest('.creative-timeline-track-lane') : null);
  if (!lane) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  const durationMs = getCreativeTimelineDurationMs();
  const nextAtMs = getCreativeTimelineMsFromLanePosition(event.clientX, lane.getBoundingClientRect(), durationMs);
  setCreativeTimelinePosition(nextAtMs, { render: false, persist: false });
  activeCreativeTimelineGesture = {
    kind: 'scrub-audio',
    durationMs,
    laneRect: lane.getBoundingClientRect(),
    lastAtMs: nextAtMs,
  };
  document.addEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.addEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'ew-resize';
  event.preventDefault();
  event.stopPropagation();
  renderCreativeWorkspace();
}

function canvasBeginCreativeKeyframeDrag(event, elementId, keyframeId, laneNode) {
  if (!event || event.button !== 0) return;
  const lane = laneNode instanceof Element
    ? laneNode
    : (event.target instanceof Element ? event.target.closest('.creative-timeline-track-lane') : null);
  const match = findCreativeKeyframeInElement(elementId, keyframeId);
  if (!lane || !match?.keyframe) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  const startAtMs = Math.max(0, Number(match.keyframe.atMs) || 0);
  setCreativeSelection(elementId, { render: false, persist: false });
  setCreativeTimelinePosition(startAtMs, { render: false, persist: false });
  activeCreativeTimelineGesture = {
    kind: 'move-keyframe',
    elementId,
    keyframeId,
    durationMs: getCreativeTimelineDurationMs(),
    laneRect: lane.getBoundingClientRect(),
    lastAtMs: startAtMs,
    snapshotBefore: captureCreativeSnapshot(),
    historyCommitted: false,
  };
  document.addEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.addEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'ew-resize';
  event.preventDefault();
  event.stopPropagation();
  renderCreativeWorkspace();
}

function canvasBeginCreativeTrimGesture(event, elementId, keyframeId, edge, laneNode) {
  if (!event || event.button !== 0) return;
  const lane = laneNode instanceof Element
    ? laneNode
    : (event.target instanceof Element ? event.target.closest('.creative-timeline-track-lane') : null);
  const match = findCreativeKeyframeInElement(elementId, keyframeId);
  if (!lane || !match?.keyframe) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  const startAtMs = Math.max(0, Number(match.keyframe.atMs) || 0);
  setCreativeSelection(elementId, { render: false, persist: false });
  activeCreativeTimelineGesture = {
    kind: 'move-keyframe',
    elementId,
    keyframeId,
    durationMs: getCreativeTimelineDurationMs(),
    laneRect: lane.getBoundingClientRect(),
    lastAtMs: startAtMs,
    snapshotBefore: captureCreativeSnapshot(),
    historyCommitted: false,
  };
  document.addEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.addEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'ew-resize';
  event.preventDefault();
  event.stopPropagation();
  renderCreativeWorkspace();
}

function canvasBeginCreativeAudioTrimGesture(event, edge, laneNode) {
  if (!event || event.button !== 0) return;
  const lane = laneNode instanceof Element
    ? laneNode
    : (event.target instanceof Element ? event.target.closest('.creative-timeline-track-lane') : null);
  if (!lane) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  const durationMs = getCreativeTimelineDurationMs();
  activeCreativeTimelineGesture = {
    kind: edge === 'end' ? 'trim-audio-end' : 'trim-audio-start',
    durationMs,
    laneRect: lane.getBoundingClientRect(),
    lastAtMs: -1,
    snapshotBefore: captureCreativeSnapshot(),
    historyCommitted: false,
  };
  document.addEventListener('mousemove', handleCreativeTimelineGestureMove);
  document.addEventListener('mouseup', handleCreativeTimelineGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'ew-resize';
  event.preventDefault();
  event.stopPropagation();
  renderCreativeWorkspace();
}

function beginCreativeStageGesture(event, elementId, kind, mode) {
  const element = findCreativeElementInDoc(creativeSceneDoc, elementId);
  if (!element) return;
  if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
  if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
  const rendered = getRenderedCreativeElement(element, mode) || element;
  activeCreativeStageGesture = {
    kind,
    mode,
    elementId,
    startClientX: Number(event.clientX) || 0,
    startClientY: Number(event.clientY) || 0,
    initialRect: {
      x: Number(rendered.x) || 0,
      y: Number(rendered.y) || 0,
      width: Number(rendered.width) || Number(element.width) || 0,
      height: Number(rendered.height) || Number(element.height) || 0,
    },
    startZoom: Math.max(CREATIVE_STAGE_ZOOM_MIN, Number(creativeStageZoom) || 1),
    lastRect: null,
    snapshotBefore: captureCreativeSnapshot(),
    historyCommitted: false,
  };
  document.addEventListener('mousemove', handleCreativeStageGestureMove);
  document.addEventListener('mouseup', handleCreativeStageGestureEnd);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = kind === 'resize' ? 'nwse-resize' : 'grabbing';
}

function handleCreativeStageGestureMove(event) {
  const gesture = activeCreativeStageGesture;
  if (!gesture) return;
  event.preventDefault();
  const zoom = Math.max(CREATIVE_STAGE_ZOOM_MIN, Number(gesture.startZoom) || Number(creativeStageZoom) || 1);
  const deltaX = ((Number(event.clientX) || 0) - gesture.startClientX) / zoom;
  const deltaY = ((Number(event.clientY) || 0) - gesture.startClientY) / zoom;
  const nextRect = gesture.kind === 'resize'
    ? {
        x: gesture.initialRect.x,
        y: gesture.initialRect.y,
        width: gesture.initialRect.width + deltaX,
        height: gesture.initialRect.height + deltaY,
      }
    : {
        x: gesture.initialRect.x + deltaX,
        y: gesture.initialRect.y + deltaY,
        width: gesture.initialRect.width,
        height: gesture.initialRect.height,
      };
  const nextDoc = applyCreativeGeometryPatch(gesture.elementId, nextRect, {
    mode: gesture.mode,
    atMs: creativeTimelineMs,
    resizeMode: gesture.kind === 'resize' ? 'resize' : 'move',
    aspectLock: gesture.kind === 'resize',
  });
  const currentElement = findCreativeElementInDoc(nextDoc, gesture.elementId);
  const currentResolved = currentElement
    ? (gesture.mode === 'video' ? resolveElementAtTime(currentElement, creativeTimelineMs) : currentElement)
    : null;
  const currentRect = currentResolved ? normalizeCreativeStageRect(currentElement || currentResolved, currentResolved) : null;
  const previousRect = gesture.lastRect || gesture.initialRect;
  if (
    !currentRect
    || (
      currentRect.x === previousRect.x
      && currentRect.y === previousRect.y
      && currentRect.width === previousRect.width
      && currentRect.height === previousRect.height
    )
  ) {
    return;
  }
  if (!gesture.historyCommitted) {
    commitCreativeHistorySnapshot(gesture.snapshotBefore);
    gesture.historyCommitted = true;
  }
  gesture.lastRect = currentRect;
  setCreativeSceneDoc(nextDoc, { render: false, persist: false });
  renderCreativeWorkspace();
}

export function endCreativeStageGesture(options = {}) {
  if (!activeCreativeStageGesture) return;
  document.removeEventListener('mousemove', handleCreativeStageGestureMove);
  document.removeEventListener('mouseup', handleCreativeStageGestureEnd);
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
  activeCreativeStageGesture = null;
  if (options.render !== false) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
}

function handleCreativeStageGestureEnd(event) {
  if (event) event.preventDefault();
  endCreativeStageGesture({ persist: true });
}

export function bindCreativeStageInteractions(stage, mode) {
  if (!stage) return;
  stage.onmousedown = (event) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const elementNode = target.closest('[data-creative-element-id]');
    if (!elementNode || !stage.contains(elementNode)) return;
    const elementId = String(elementNode.getAttribute('data-creative-element-id') || '').trim();
    if (!elementId) return;
    const element = findCreativeElementInDoc(creativeSceneDoc, elementId);
    if (!element) return;
    const isResizeHandle = !!target.closest('[data-creative-resize-handle="true"]');
    setCreativeSelection(elementId, { render: false, persist: false });
    if (element.locked) {
      renderCreativeWorkspace();
      persistActiveChat();
      return;
    }
    if (mode === 'video' && isCreativePlaybackActive()) pauseCreativePlayback();
    event.preventDefault();
    event.stopPropagation();
    beginCreativeStageGesture(event, elementId, isResizeHandle ? 'resize' : 'move', mode);
    renderCreativeWorkspace();
  };
}

export function applyCreativeAssistantOps(replyText) {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (!isStructuredCreativeMode(mode)) return false;
  const parsed = parseCreativeOpsFromText(replyText);
  if (!parsed.matched || !Array.isArray(parsed.ops) || parsed.ops.length === 0) return false;
  ensureCreativeSceneForMode(mode);
  const beforeIds = new Set((creativeSceneDoc.elements || []).map((element) => element.id));
  const nextDoc = applySceneGraphOps(creativeSceneDoc, parsed.ops);
  const afterIds = nextDoc.elements.map((element) => element.id);
  const addedIds = afterIds.filter((id) => !beforeIds.has(id));
  const explicitTarget = parsed.ops
    .map((op) => String(op?.id || '').trim())
    .filter(Boolean)
    .reverse()
    .find((id) => afterIds.includes(id));
  const nextSelectedId = explicitTarget
    || addedIds[addedIds.length - 1]
    || (creativeSelectedId && afterIds.includes(creativeSelectedId) ? creativeSelectedId : null)
    || afterIds[afterIds.length - 1]
    || null;
  setCreativeSceneDoc(nextDoc, { render: false, persist: false, recordHistory: true });
  setCreativeSelection(nextSelectedId, { render: false, persist: false });
  setCreativeTimelineMs(Math.max(0, Math.min(Math.max(1000, Number(nextDoc.durationMs) || 12000), creativeTimelineMs)));
  const session = getActiveChatSessionRecord();
  if (session) session.creativeTimelineMs = creativeTimelineMs;
  renderCreativeWorkspace();
  persistActiveChat();
  const kinds = [...new Set(parsed.ops.map((op) => String(op?.op || '').trim()).filter(Boolean))];
  addProcessEntry('info', `${getStructuredCreativeModeLabel(mode)}: applied ${parsed.ops.length} scene op${parsed.ops.length === 1 ? '' : 's'}${kinds.length ? ` (${kinds.join(', ')})` : ''}.`);
  return true;
}

export function canvasUndoCreativeChange() {
  if (!creativeHistoryPast.length) return;
  const current = captureCreativeSnapshot();
  const previous = creativeHistoryPast.pop();
  creativeHistoryFuture.push(current);
  if (creativeHistoryFuture.length > CREATIVE_HISTORY_LIMIT) {
    setCreativeHistoryFuture(creativeHistoryFuture.slice(creativeHistoryFuture.length - CREATIVE_HISTORY_LIMIT));
  }
  restoreCreativeSnapshot(previous);
  refreshCreativeCanvasPreview({ reason: 'undo' });
}

export function canvasRedoCreativeChange() {
  if (!creativeHistoryFuture.length) return;
  const current = captureCreativeSnapshot();
  const next = creativeHistoryFuture.pop();
  creativeHistoryPast.push(current);
  if (creativeHistoryPast.length > CREATIVE_HISTORY_LIMIT) {
    setCreativeHistoryPast(creativeHistoryPast.slice(creativeHistoryPast.length - CREATIVE_HISTORY_LIMIT));
  }
  restoreCreativeSnapshot(next);
  refreshCreativeCanvasPreview({ reason: 'redo' });
}

function canvasApplyCreativeSizePreset(presetKey) {
  const preset = CREATIVE_SIZE_PRESETS[String(presetKey || '').trim()];
  if (!preset) return;
  const nextDoc = createSceneDocument({
    ...creativeSceneDoc,
    width: preset.width,
    height: preset.height,
  });
  commitCreativeHistorySnapshot(captureCreativeSnapshot());
  setCreativeSceneDoc(nextDoc, { render: false, persist: false });
  renderCreativeWorkspace();
  persistActiveChat();
  addProcessEntry('info', `Creative scene resized to ${preset.label} (${preset.width}x${preset.height}).`);
}
window.canvasUndoCreativeChange = canvasUndoCreativeChange;
window.canvasRedoCreativeChange = canvasRedoCreativeChange;
window.canvasApplyCreativeSizePreset = canvasApplyCreativeSizePreset;
window.canvasHandleCreativeTimelineLanePointer = canvasHandleCreativeTimelineLanePointer;
window.canvasHandleCreativeAudioLanePointer = canvasHandleCreativeAudioLanePointer;
window.canvasBeginCreativeTrimGesture = canvasBeginCreativeTrimGesture;
window.canvasBeginCreativeAudioTrimGesture = canvasBeginCreativeAudioTrimGesture;
window.canvasBeginCreativeKeyframeDrag = canvasBeginCreativeKeyframeDrag;
