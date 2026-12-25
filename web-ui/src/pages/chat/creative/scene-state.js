// Scene document, history, selection, audio and playback.
import { applySceneGraphOps, createSceneDocument } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { requireCreativeFeatureRuntime } from './feature-loaders.js';
import { createBlankCreativeScene, normalizeCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import { canvasProjectRoot } from '../canvas/project.js';
import {
  assignCreativeHtmlMotionClip, creativeHtmlMotionClip, getCreativeHtmlMotionPreviewUrl, normalizeCreativeHtmlMotionClip,
} from './html-motion-clips.js';
import {
  CREATIVE_STAGE_MIN_SIZE, applyCreativeHtmlMotionPlayState, creativeFabricBridge, syncCreativeFabricSelectionFromState,
  syncCreativeHtmlMotionPlayState, syncCreativeVideoElementsToTimeline,
} from './fabric-stage.js';
import { findCreativeElementInDoc, getCreativeTimelineDurationMs, getRenderedCreativeElement } from './stage-gestures.js';
import { getActiveCreativeSessionId, isCreativeExportActive } from './export.js';
import { setupCreativeHtmlMotionPreviewSelection } from './html-motion-editor.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

export let creativeSceneDoc = createSceneDocument();
export let creativeSelectedId = null;
export let creativeTimelineMs = 0;
export let creativeHistoryPast = [];
export let creativeHistoryFuture = [];
export const CREATIVE_HISTORY_LIMIT = 80;
let creativePlaybackRaf = 0;
let creativePlaybackStartedAt = 0;
let creativePlaybackOriginMs = 0;
let creativePlaybackEnded = false;
export let creativeAudioAnalysisRequestToken = 0;
export let creativeInspectorTab = 'properties';
let creativeAudioPreview = null;

export function creativeMediaSourceUrl(source = '') {
  const value = String(source || '').trim();
  if (!value) return '';
  if (/^(?:data:|blob:|https?:|\/api\/)/i.test(value)) return value;
  return `/api/canvas/inline?path=${encodeURIComponent(normalizeCanvasPath(value))}`;
}

export function isStructuredCreativeMode(mode = window.currentCreativeMode) {
  const normalized = normalizeCreativeMode(mode);
  return normalized === 'image' || normalized === 'video';
}

export function getStructuredCreativeModeLabel(mode = window.currentCreativeMode) {
  const normalized = normalizeCreativeMode(mode);
  return normalized === 'video' ? 'Prometheus Video' : 'Prometheus Image';
}

  export function getDefaultCreativeScene(mode = window.currentCreativeMode) {
    const normalized = normalizeCreativeMode(mode);
    const base = createSceneDocument({
      width: 1280,
      height: normalized === 'video' ? 720 : 1080,
      background: normalized === 'video' ? '#0f172a' : '#fff7ed',
      frameRate: 60,
    });
  return applySceneGraphOps(base, [
    {
      op: 'add',
      type: 'shape',
      x: 72,
      y: 72,
      width: base.width - 144,
      height: normalized === 'video' ? 576 : 936,
      zIndex: 0,
      meta: {
        shape: 'rect',
        fill: normalized === 'video' ? '#111827' : '#fffaf5',
        radius: 28,
        stroke: normalized === 'video' ? '#1f2937' : '#fed7aa',
        strokeWidth: 2,
      },
    },
    {
      op: 'add',
      type: 'text',
      x: 120,
      y: 132,
      width: 760,
      height: 72,
      zIndex: 1,
      meta: {
        content: normalized === 'video' ? 'Opening Frame' : 'Creative Image',
        fontSize: normalized === 'video' ? 56 : 64,
        fontWeight: 800,
        color: normalized === 'video' ? '#f8fafc' : '#7c2d12',
        lineHeight: 1.1,
      },
    },
    {
      op: 'add',
      type: 'text',
      x: 124,
      y: 228,
      width: 660,
      height: 48,
      zIndex: 2,
      meta: {
        content: normalized === 'video' ? 'Shared scene graph, ready for motion.' : 'Shared scene graph, ready for composition.',
        fontSize: 24,
        fontWeight: 600,
        color: normalized === 'video' ? '#cbd5e1' : '#6d5a2b',
        lineHeight: 1.35,
      },
    },
    {
      op: 'add',
      type: 'icon',
      x: base.width - 264,
      y: 136,
      width: 112,
      height: 112,
      zIndex: 3,
      meta: {
        iconName: normalized === 'video' ? 'solar:clapperboard-play-bold-duotone' : 'solar:palette-round-bold-duotone',
        color: normalized === 'video' ? '#38bdf8' : '#d6b75e',
      },
    },
  ]);
}

export function ensureCreativeSceneForMode(mode = window.currentCreativeMode) {
  if (!isStructuredCreativeMode(mode)) return;
  if (!creativeSceneDoc || !Array.isArray(creativeSceneDoc.elements)) {
    creativeSceneDoc = createBlankCreativeScene(mode);
  }
  if (!creativeSelectedId && creativeSceneDoc.elements.length > 0) {
    creativeSelectedId = creativeSceneDoc.elements[creativeSceneDoc.elements.length - 1].id;
  }
}

export function captureCreativeSnapshot() {
  return {
    doc: JSON.parse(JSON.stringify(creativeSceneDoc || createSceneDocument())),
    selectedId: creativeSelectedId || null,
    timelineMs: Number.isFinite(Number(creativeTimelineMs)) ? Number(creativeTimelineMs) : 0,
    htmlMotionClip: creativeHtmlMotionClip ? JSON.parse(JSON.stringify(creativeHtmlMotionClip)) : null,
  };
}

function creativeSnapshotsEqual(left, right) {
  if (!left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

export function commitCreativeHistorySnapshot(snapshot) {
  if (!snapshot) return;
  const last = creativeHistoryPast[creativeHistoryPast.length - 1];
  if (last && creativeSnapshotsEqual(last, snapshot)) return;
  creativeHistoryPast.push(snapshot);
  if (creativeHistoryPast.length > CREATIVE_HISTORY_LIMIT) {
    creativeHistoryPast = creativeHistoryPast.slice(creativeHistoryPast.length - CREATIVE_HISTORY_LIMIT);
  }
  creativeHistoryFuture = [];
}

export function restoreCreativeSnapshot(snapshot, options = {}) {
  if (!snapshot) return;
  creativeSceneDoc = createSceneDocument(snapshot.doc || {});
  creativeSelectedId = snapshot.selectedId || null;
  creativeTimelineMs = Number.isFinite(Number(snapshot.timelineMs)) ? Number(snapshot.timelineMs) : 0;
  assignCreativeHtmlMotionClip(snapshot.htmlMotionClip || null);
  window.prometheusCreativeScene = creativeSceneDoc;
  window.prometheusCreativeSelectionId = creativeSelectedId;
  const session = getActiveChatSessionRecord();
  if (session) {
    session.creativeSceneDoc = creativeSceneDoc;
    session.creativeSelectedId = creativeSelectedId;
    session.creativeTimelineMs = creativeTimelineMs;
    session.creativeHtmlMotionClip = creativeHtmlMotionClip || null;
  }
  syncCreativeAudioPreviewToTimeline({ playing: false, forceSeek: true });
  if (options.render !== false) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
}

export function setCreativeSceneDoc(nextDoc, options = {}) {
  const previousSnapshot = options.recordHistory ? captureCreativeSnapshot() : null;
  const normalizedNextDoc = createSceneDocument(nextDoc || {});
  const currentElements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  const nextElements = Array.isArray(normalizedNextDoc?.elements) ? normalizedNextDoc.elements : [];
  const currentHasHyperframesSource = currentElements.some((element) => (
    element?.type === 'hyperframes'
    && (
      String(element?.meta?.html || '').trim()
      || String(element?.meta?.projectPath || '').trim()
    )
  ));
  const looksLikeDefaultBlankVideoScene = nextElements.length === 0
    && normalizeCreativeMode(window.currentCreativeMode) === 'video'
    && Math.round(Number(normalizedNextDoc?.durationMs) || 0) === 12000;
  if (
    options.allowBlankOverwrite !== true
    && currentHasHyperframesSource
    && looksLikeDefaultBlankVideoScene
  ) {
    console.warn('Refused stale blank Creative scene overwrite while HyperFrames source is active.', { nextDoc: normalizedNextDoc });
    try { addProcessEntry('warn', 'Creative scene sync ignored a stale blank snapshot while a HyperFrames clip is active.'); } catch {}
    if (options.render !== false) renderCreativeWorkspace();
    if (options.persist !== false) persistActiveChat();
    return;
  }
  creativeSceneDoc = normalizedNextDoc;
  window.prometheusCreativeScene = creativeSceneDoc;
  if (window.currentCreativeMode === 'video') window.prometheusCreativeEditor?.setScene?.(creativeSceneDoc);
  if (creativeSelectedId && !creativeSceneDoc.elements.some((element) => element.id === creativeSelectedId)) {
    creativeSelectedId = creativeSceneDoc.elements[creativeSceneDoc.elements.length - 1]?.id || null;
  }
  const session = getActiveChatSessionRecord();
  if (session) {
    session.creativeSceneDoc = creativeSceneDoc;
    session.creativeSelectedId = creativeSelectedId;
  }
  if (previousSnapshot) commitCreativeHistorySnapshot(previousSnapshot);
  syncCreativeAudioPreviewToTimeline({ playing: false, forceSeek: true });
  if (options.render !== false) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
}

export function setCreativeSelection(id, options = {}) {
  creativeSelectedId = id || null;
  window.prometheusCreativeSelectionId = creativeSelectedId;
  const session = getActiveChatSessionRecord();
  if (session) session.creativeSelectedId = creativeSelectedId;
  if (options.syncFabric !== false) syncCreativeFabricSelectionFromState({ render: options.render !== false });
  if (options.render !== false) renderCreativeWorkspace({ skipStageRender: canIncrementallyRenderCreativeChrome() });
  if (options.persist !== false) persistActiveChat();
}

export function getSelectedCreativeElement() {
  if (!creativeSelectedId || !creativeSceneDoc?.elements?.length) return null;
  return creativeSceneDoc.elements.find((element) => element.id === creativeSelectedId) || null;
}

export function setCreativeNestedValue(target, path, value) {
  const parts = String(path || '').split('.').filter(Boolean);
  if (!parts.length || !target || typeof target !== 'object') return target;
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!cursor[key] || typeof cursor[key] !== 'object') cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[parts[parts.length - 1]] = value;
  return target;
}

function canIncrementallyRenderCreativeChrome() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  return isStructuredCreativeMode(mode) && mode !== 'design' && !!creativeFabricBridge?.canvas;
}

export function setCreativeInspectorTab(tab = 'properties', options = {}) {
  creativeInspectorTab = String(tab || '').trim().toLowerCase() === 'layers' ? 'layers' : 'properties';
  if (options.render !== false) renderCreativeWorkspace({ skipStageRender: canIncrementallyRenderCreativeChrome() });
  if (options.persist !== false) persistActiveChat();
}

export function getCreativeAudioTrackConfig(doc = creativeSceneDoc) {
  const source = doc?.audioTrack && typeof doc.audioTrack === 'object' ? doc.audioTrack : doc;
  return requireCreativeFeatureRuntime().normalizeCreativeAudioTrackConfig(source || {});
}

export function hasCreativeAudioTrack(doc = creativeSceneDoc) {
  return requireCreativeFeatureRuntime().hasCreativeAudioTrackConfig(doc?.audioTrack || doc);
}

export function stopCreativeAudioPreview(options = {}) {
  requireCreativeFeatureRuntime().stopCreativeAudioPreview(options);
}

function ensureCreativeAudioPreviewElement(track = getCreativeAudioTrackConfig()) {
  return requireCreativeFeatureRuntime().ensureCreativeAudioPreviewElement(track);
}

function syncCreativeAudioPreviewToTimeline(options = {}) {
  requireCreativeFeatureRuntime().syncCreativeAudioPreviewToTimeline({
    mode: normalizeCreativeMode(window.currentCreativeMode),
    exportActive: isCreativeExportActive(),
    timelineMs: creativeTimelineMs,
    durationMs: getCreativeTimelineDurationMs(),
    track: getCreativeAudioTrackConfig(),
    playing: options.playing === true,
    forceSeek: options.forceSeek === true,
    resolveSourceUrl: (source) => creativeMediaSourceUrl(source),
  });
}

function getCreativeAudioTrackWindow(track = getCreativeAudioTrackConfig(), durationMs = getCreativeTimelineDurationMs()) {
  return requireCreativeFeatureRuntime().getCreativeAudioTrackWindow(track, durationMs);
}

function waitForCreativeMediaReady(media) {
  return requireCreativeFeatureRuntime().waitForCreativeMediaReady(media);
}

export async function createCreativeExportAudioSession(track = getCreativeAudioTrackConfig(), durationMs = getCreativeTimelineDurationMs()) {
  return requireCreativeFeatureRuntime().createCreativeExportAudioSession(track, durationMs, {
    resolveSourceUrl: (source) => creativeMediaSourceUrl(source),
  });
}

export async function syncCreativeAudioTrackAnalysis(doc = creativeSceneDoc, options = {}) {
  const track = getCreativeAudioTrackConfig(doc);
  if (!track.source) return null;
  const sessionId = getActiveCreativeSessionId();
  if (!sessionId) return null;
  const requestToken = ++creativeAudioAnalysisRequestToken;
  try {
    const nextTrack = await requireCreativeFeatureRuntime().fetchCreativeAudioAnalysis({
      sessionId,
      root: normalizeCanvasPath(canvasProjectRoot || ''),
      source: track.source,
      force: options.force === true,
    });
    if (requestToken !== creativeAudioAnalysisRequestToken || !nextTrack) return null;
    const normalizedTrack = getCreativeAudioTrackConfig(nextTrack);
    const currentTrack = getCreativeAudioTrackConfig(creativeSceneDoc);
    if (JSON.stringify(normalizedTrack.analysis || null) === JSON.stringify(currentTrack.analysis || null)) {
      return normalizedTrack.analysis || null;
    }
    const nextDoc = createSceneDocument({
      ...creativeSceneDoc,
      audioTrack: {
        ...creativeSceneDoc.audioTrack,
        ...normalizedTrack,
      },
    });
    setCreativeSceneDoc(nextDoc, { render: false, persist: false });
    renderCreativeWorkspace();
    persistActiveChat();
    return normalizedTrack.analysis || null;
  } catch (err) {
    if (options.silent !== true) {
      addProcessEntry('warn', `${getStructuredCreativeModeLabel('video')}: could not analyze audio track (${String(err?.message || err)}).`);
    }
    return null;
  }
}

export function getCreativeAspectLockEnabled(element) {
  if (!element) return false;
  if (element.type === 'icon') return true;
  const shape = String(element.meta?.shape || '').trim().toLowerCase();
  if (element.type === 'shape' && ['circle', 'triangle', 'polygon'].includes(shape)) return true;
  return element.meta?.aspectLocked === true;
}

function getCreativeAspectRatio(element, sourceRect = null) {
  const width = Math.max(1, Number(sourceRect?.width ?? element?.width) || 1);
  const height = Math.max(1, Number(sourceRect?.height ?? element?.height) || 1);
  return width / height;
}

export function applyCreativeAspectLockToRect(element, sourceRect, nextRect = {}, options = {}) {
  if (!getCreativeAspectLockEnabled(element)) return nextRect;
  const safeSource = {
    width: Math.max(CREATIVE_STAGE_MIN_SIZE, Number(sourceRect?.width ?? element?.width) || CREATIVE_STAGE_MIN_SIZE),
    height: Math.max(CREATIVE_STAGE_MIN_SIZE, Number(sourceRect?.height ?? element?.height) || CREATIVE_STAGE_MIN_SIZE),
  };
  const ratio = getCreativeAspectRatio(element, safeSource);
  if (!Number.isFinite(ratio) || ratio <= 0) return nextRect;
  const rect = { ...nextRect };
  const hasWidth = Number.isFinite(Number(rect.width));
  const hasHeight = Number.isFinite(Number(rect.height));
  if (!hasWidth && !hasHeight) return rect;

  if (options.mode === 'resize') {
    const widthScale = hasWidth ? (Math.max(CREATIVE_STAGE_MIN_SIZE, Number(rect.width) || safeSource.width) / safeSource.width) : 1;
    const heightScale = hasHeight ? (Math.max(CREATIVE_STAGE_MIN_SIZE, Number(rect.height) || safeSource.height) / safeSource.height) : 1;
    const scale = Math.max(widthScale, heightScale);
    rect.width = Math.max(CREATIVE_STAGE_MIN_SIZE, Math.round(safeSource.width * scale));
    rect.height = Math.max(CREATIVE_STAGE_MIN_SIZE, Math.round(safeSource.height * scale));
    return rect;
  }

  if (options.prefer === 'height' && hasHeight) {
    rect.height = Math.max(CREATIVE_STAGE_MIN_SIZE, Number(rect.height) || safeSource.height);
    rect.width = Math.max(CREATIVE_STAGE_MIN_SIZE, Math.round(rect.height * ratio));
    return rect;
  }

  if (hasWidth) {
    rect.width = Math.max(CREATIVE_STAGE_MIN_SIZE, Number(rect.width) || safeSource.width);
    rect.height = Math.max(CREATIVE_STAGE_MIN_SIZE, Math.round(rect.width / ratio));
  }
  return rect;
}

export function formatCreativeTimelineTime(ms) {
  const totalMs = Math.max(0, Number(ms) || 0);
  const totalSeconds = totalMs / 1000;
  return `${totalSeconds.toFixed(totalSeconds >= 10 ? 1 : 2)}s`;
}

export function setCreativeTimelinePosition(value, options = {}) {
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  creativeTimelineMs = Math.max(0, Math.min(durationMs, Number(value) || 0));
  creativePlaybackEnded = creativeTimelineMs >= durationMs;
  if (isCreativePlaybackActive() && options.restartPlaybackClock !== false) {
    creativePlaybackOriginMs = creativeTimelineMs;
    creativePlaybackStartedAt = 0;
  }
  const session = getActiveChatSessionRecord();
  if (session) session.creativeTimelineMs = creativeTimelineMs;
  syncCreativeAudioPreviewToTimeline({ playing: isCreativePlaybackActive(), forceSeek: options.forceSeek === true });
  if (options.render !== false) renderCreativeWorkspace();
  syncCreativeTimelinePreviewAtCurrentPosition({ forceSeek: options.forceSeek === true });
  if (options.persist !== false) persistActiveChat();
}

export function isCreativePlaybackActive() {
  return !!creativePlaybackRaf;
}

export function stopCreativePlayback(options = {}) {
  if (creativePlaybackRaf) cancelAnimationFrame(creativePlaybackRaf);
  creativePlaybackRaf = 0;
  creativePlaybackStartedAt = 0;
  creativePlaybackOriginMs = 0;
  creativePlaybackEnded = options.ended === true;
  stopCreativeAudioPreview({ reset: options.reset === true });
  if (options.reset) setCreativeTimelinePosition(0, { persist: options.persist !== false, forceSeek: true });
  else if (options.persist !== false) persistActiveChat();
  renderCreativeWorkspace();
  syncCreativeTimelinePreviewAtCurrentPosition({ forceSeek: options.reset === true || options.ended === true });
  syncCreativeHtmlMotionPlayState();
  if (options.reset === true && options.refresh !== false) {
    refreshCreativeCanvasPreview({ reason: 'reset' });
  }
}

export function pauseCreativePlayback() {
  if (!isCreativePlaybackActive()) return;
  stopCreativePlayback({ persist: true });
}

function syncCreativeFabricObjectsToTimelineLight() {
  const bridge = creativeFabricBridge;
  const canvas = bridge?.canvas;
  if (!canvas || typeof canvas.getObjects !== 'function') return false;
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (mode !== 'video') return false;
  const objects = canvas.getObjects();
  if (!objects.length) return false;
  bridge.mutingEvents = true;
  try {
    for (const object of objects) {
      const id = String(object.creativeElementId || '');
      if (!id) continue;
      const baseElement = findCreativeElementInDoc(creativeSceneDoc, id);
      if (!baseElement) continue;
      const rendered = getRenderedCreativeElement(baseElement, mode) || baseElement;
      const rawW = Number(rendered.width);
      const rawH = Number(rendered.height);
      const baseW = Math.max(1, Number(object.width) || 1);
      const baseH = Math.max(1, Number(object.height) || 1);
      object.set({
        left: Number(rendered.x) || 0,
        top: Number(rendered.y) || 0,
        angle: Number(rendered.rotation) || 0,
        opacity: Number.isFinite(Number(rendered.opacity)) ? Number(rendered.opacity) : 1,
      });
      if (Number.isFinite(rawW) && Number.isFinite(rawH) && rawW > 0 && rawH > 0) {
        try { object.set({ scaleX: rawW / baseW, scaleY: rawH / baseH }); } catch {}
      }
      object.setCoords?.();
    }
    canvas.requestRenderAll();
  } finally {
    bridge.mutingEvents = false;
  }
  return true;
}

function updateCreativeTimelinePlayheadDom() {
  const durationMs = Math.max(1, getCreativeTimelineDurationMs());
  const playheadLeft = Math.max(0, Math.min(100, (creativeTimelineMs / durationMs) * 100));
  document.querySelectorAll('input[data-creative-timeline-range="true"]').forEach((node) => {
    node.max = String(durationMs);
    if (document.activeElement !== node) node.value = String(Math.round(creativeTimelineMs));
  });
  const trackList = document.getElementById('canvas-video-track-list');
  if (trackList) {
    const heads = trackList.querySelectorAll('.creative-timeline-playhead');
    heads.forEach((node) => { node.style.left = `calc(${playheadLeft}% - 0.5px)`; });
  }
  const meta = document.getElementById('canvas-video-meta');
  if (meta && creativeSceneDoc) {
    const fps = Number(creativeSceneDoc.frameRate) || 60;
    const tracks = (creativeSceneDoc.elements || []).length;
    meta.textContent = `${tracks} tracks | ${formatCreativeTimelineTime(durationMs)} | ${fps} fps | playhead ${formatCreativeTimelineTime(creativeTimelineMs)}`;
  }
}

export function syncCreativeHtmlMotionTimelinePosition(atMs = creativeTimelineMs, options = {}) {
  const frame = document.getElementById('creative-html-motion-frame');
  const win = frame?.contentWindow;
  if (!frame || !win) return;
  const timeMs = Math.max(0, Number(atMs) || 0);
  try {
    win.postMessage({
      type: 'prometheus:html-motion-control',
      timeMs: Math.round(timeMs),
      playing: options.playing === true,
    }, '*');
  } catch {}
  let doc = null;
  try { doc = frame.contentDocument; } catch {}
  if (!doc) return;
  try {
    win.__PROMETHEUS_HTML_MOTION_TIME_MS__ = Math.round(timeMs);
    win.__PROMETHEUS_HTML_MOTION_TIME_SECONDS__ = timeMs / 1000;
    win.dispatchEvent(new win.CustomEvent('prometheus-html-motion-seek', {
      detail: {
        timeMs: Math.round(timeMs),
        timeSeconds: timeMs / 1000,
        playing: options.playing === true,
      },
    }));
  } catch {}
  try {
    if (typeof doc.getAnimations === 'function') {
      doc.getAnimations({ subtree: true }).forEach((animation) => {
        try {
          animation.currentTime = Math.round(timeMs);
          if (options.playing === true) animation.play();
          else animation.pause();
        } catch {}
      });
    }
  } catch {}
  applyCreativeHtmlMotionPlayState(frame, options.playing === true);
  if (options.forceSeek === true) {
    try { setupCreativeHtmlMotionPreviewSelection(frame); } catch {}
    try {
      if (typeof win.__PROMETHEUS_APPLY_HTML_MOTION_FLOW__ === 'function') {
        win.__PROMETHEUS_APPLY_HTML_MOTION_FLOW__();
      } else if (typeof win.__PROMETHEUS_SCHEDULE_HTML_MOTION_FLOW__ === 'function') {
        win.__PROMETHEUS_SCHEDULE_HTML_MOTION_FLOW__();
      }
    } catch {}
  }
}

function syncCreativeTimelinePreviewAtCurrentPosition(options = {}) {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  updateCreativeTimelinePlayheadDom();
  if (mode !== 'video') return;
  syncCreativeFabricObjectsToTimelineLight();
  void syncCreativeVideoElementsToTimeline({ atMs: creativeTimelineMs, forceSeek: options.forceSeek === true });
  syncCreativeHtmlMotionTimelinePosition(creativeTimelineMs, { playing: isCreativePlaybackActive(), forceSeek: options.forceSeek === true });
}

export function refreshCreativeCanvasPreview(options = {}) {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  updateCreativeTimelinePlayheadDom();
  if (mode === 'video' && creativeHtmlMotionClip) {
    const clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
    const previewUrl = getCreativeHtmlMotionPreviewUrl(clip);
    const frame = document.getElementById('creative-html-motion-frame');
    if (frame && previewUrl) {
      try { frame._htmlMotionFlowObserver?.disconnect?.(); } catch {}
      frame._htmlMotionSelectionReady = false;
      frame._htmlMotionFlowWatchersReady = false;
      const onReady = () => {
        setupCreativeHtmlMotionPreviewSelection(frame);
        syncCreativeHtmlMotionTimelinePosition(creativeTimelineMs, { playing: isCreativePlaybackActive(), forceSeek: true });
      };
      frame.addEventListener('load', onReady, { once: true });
      const separator = previewUrl.includes('?') ? '&' : '?';
      frame.setAttribute('data-clip-url', previewUrl);
      frame.src = `${previewUrl}${separator}_refresh=${Date.now()}`;
      setTimeout(onReady, 350);
      return true;
    }
  }
  renderCreativeWorkspace({ skipStageRender: false });
  syncCreativeTimelinePreviewAtCurrentPosition({ forceSeek: true });
  return true;
}

export function playCreativePlayback() {
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'video') return;
  if (isCreativePlaybackActive()) return;
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  if (creativeTimelineMs >= durationMs || creativePlaybackEnded) {
    setCreativeTimelinePosition(0, { render: false, persist: false, forceSeek: true, restartPlaybackClock: false });
  }
  creativePlaybackEnded = false;
  creativePlaybackOriginMs = creativeTimelineMs;
  creativePlaybackStartedAt = 0;
  const tick = (timestamp) => {
    if (!creativePlaybackStartedAt) creativePlaybackStartedAt = timestamp;
    const elapsedMs = Math.max(0, timestamp - creativePlaybackStartedAt);
    const nextMs = Math.min(durationMs, creativePlaybackOriginMs + elapsedMs);
    creativeTimelineMs = nextMs;
    creativePlaybackEnded = nextMs >= durationMs;
    const session = getActiveChatSessionRecord();
    if (session) session.creativeTimelineMs = creativeTimelineMs;
    updateCreativeTimelinePlayheadDom();
    syncCreativeFabricObjectsToTimelineLight();
    syncCreativeVideoElementsToTimeline({ atMs: nextMs });
    syncCreativeHtmlMotionTimelinePosition(nextMs, { playing: true });
    if (nextMs >= durationMs) {
      stopCreativePlayback({ persist: true, ended: true });
      return;
    }
    creativePlaybackRaf = requestAnimationFrame(tick);
  };
  syncCreativeAudioPreviewToTimeline({ playing: true, forceSeek: true });
  syncCreativeTimelinePreviewAtCurrentPosition({ forceSeek: true });
  creativePlaybackRaf = requestAnimationFrame(tick);
  renderCreativeWorkspace();
  syncCreativeHtmlMotionPlayState();
}

function toggleCreativePlayback() {
  if (isCreativePlaybackActive()) pauseCreativePlayback();
  else playCreativePlayback();
}
window.toggleCreativePlayback = toggleCreativePlayback;
window.stopCreativePlayback = stopCreativePlayback;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCreativeAudioAnalysisRequestToken(value) { return (creativeAudioAnalysisRequestToken = value); }
export function setCreativeHistoryFuture(value) { return (creativeHistoryFuture = value); }
export function setCreativeHistoryPast(value) { return (creativeHistoryPast = value); }
export function assignCreativeInspectorTab(value) { return (creativeInspectorTab = value); }
export function assignCreativeSceneDoc(value) { return (creativeSceneDoc = value); }
export function setCreativeSelectedId(value) { return (creativeSelectedId = value); }
export function setCreativeTimelineMs(value) { return (creativeTimelineMs = value); }
