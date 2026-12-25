// Browser canvas rendering, overlays and cursor.
import { escHtml, showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { normalizeCreativeMode, updateCreativeModeControls } from '../creative/mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import {
  captureBrowserCanvasControl, ensureBrowserCanvasControlBindings, ensureBrowserCanvasGlobalControlBindings,
  resolveBrowserCanvasViewportPointFromClient, syncBrowserControlCapture,
} from './control.js';
import {
  getNativeBrowserSurfaceApi, openDirectNativeBrowserSurface, queueNativeBrowserSurfaceSync, syncBrowserCanvasStream,
  syncNativeBrowserSurface,
} from './native-surface.js';
import { syncNativeBrowserDesignMode, syncNativeBrowserTeachCapture } from './native-capture.js';
import { canvasOpen, setBrowserCanvasPanelWidthMode, syncCanvasSurfaceWidthLock, toggleCanvas } from '../canvas/panel-layout.js';
import {
  getBrowserInteractionMeta, getBrowserTeachSession, hasActiveBrowserTeachSession, isBrowserTeachAwaitingApproval,
  isBrowserTeachRecording, isBrowserTeachVerified, normalizeBrowserInteractionMode, summarizeBrowserTeachTarget,
} from './teach.js';
import { applyCanvasViewMode, canvasRenderTabs, getActiveCanvasTab, rightPanelTabs } from '../canvas/editor.js';
import {
  exitCreativeModeForBrowserSwitch, getBrowserCanvasPrimarySessionId, getBrowserCanvasState, getBrowserCanvasVisibleSessionId,
  getBrowserSessionRecord, isBrowserCanvasInHouseProvider, isBrowserCanvasSurfaceActive, isBrowserDesignMode,
  isFollowingDetachedBrowserCanvasSession,
} from './session.js';
import { cloneBrowserDesignSelection, getBrowserDesignAnnotationSelections, hideBrowserDesignPopovers } from '../design/browser-design.js';
import { ensureBrowserCanvasHoverBindings, updateBrowserHoverOverlay } from './hover-inspect.js';
import { getBrowserCanvasRestoreHint, isRestorableBrowserCanvasUrl } from './navigation.js';
import { isBrowserEventForActiveSession } from './events.js';
import { renderSourcesMinimizedPanel } from '../sources/source-panel.js';
import { updateDesignSelectionChip } from '../design/design-popovers.js';

let browserTransientHighlightFadeTimer = 0;
let browserTransientHighlightCleanupTimer = 0;

function truncateBrowserPreview(value, max = 80) {
  const str = String(value ?? '');
  if (str.length <= max) return str;
  const parenIdx = str.indexOf('(');
  if (parenIdx > 0 && parenIdx < max) {
    const head = str.slice(0, parenIdx).trim();
    return `${head}(…)`;
  }
  return `${str.slice(0, max - 1).trim()}…`;
}

function formatBrowserCanvasTimestamp(value) {
  const timestamp = Number(value || 0);
  if (!timestamp) return 'Waiting for browser activity';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Waiting for browser activity';
  return `Updated ${date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
}

function suggestBrowserElementName(element) {
  if (!element || typeof element !== 'object') return '';
  const id = String(element.id || '').trim();
  if (id) return id.replace(/[-_]+/g, ' ').trim();
  const selector = String(element.selector || '').trim();
  const selectorMatch = selector.match(/([a-z0-9_-]+)(?::nth-of-type\(\d+\))?$/i);
  if (selectorMatch?.[1]) return selectorMatch[1].replace(/[-_]+/g, ' ').trim();
  const text = String(element.text || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 48);
  return String(element.tagName || 'element').trim();
}

export function getSelectedBrowserElementKey(element = getBrowserCanvasState().selectedElement) {
  if (!element || typeof element !== 'object') return '';
  return [
    String(element.selector || '').trim(),
    String(element.id || '').trim(),
    String(element.tagName || '').trim(),
    String(element.text || '').trim().slice(0, 80),
  ].join('|');
}

// In-app browser pages are tabs in the right panel's top strip (features/right-panel).
function renderNativeBrowserTabs() {
  rightPanelTabs.api?.syncBrowserTabs();
}

let browserSurfaceRendererModule = null;
let browserSurfaceRendererPromise = null;
let browserSurfaceRenderQueued = false;

function shouldLoadBrowserSurfaceRenderer() {
  const state = getBrowserCanvasState();
  const activeTab = getActiveCanvasTab();
  return !!(
    state?.active
    || state?.loading
    || state?.lastError
    || state?.url
    || state?.selectedElement
    || window.browserCanvasStream?.active
    || window.nativeBrowserSurface?.active
    || (canvasOpen && activeTab?.mode === 'browser')
  );
}

function loadBrowserSurfaceRenderer() {
  if (browserSurfaceRendererModule) return Promise.resolve(browserSurfaceRendererModule);
  if (!browserSurfaceRendererPromise) {
    browserSurfaceRendererPromise = import('../../../features/chat/optional/browser-surface-renderer.js')
      .then((module) => {
        browserSurfaceRendererModule = module;
        return module;
      })
      .catch((error) => {
        browserSurfaceRendererPromise = null;
        throw error;
      });
  }
  return browserSurfaceRendererPromise;
}

const browserSurfaceRendererContext = Object.freeze(Object.defineProperties({}, {
  "cloneBrowserDesignSelection": { enumerable: true, get: () => cloneBrowserDesignSelection },
  "ensureBrowserCanvasControlBindings": { enumerable: true, get: () => ensureBrowserCanvasControlBindings },
  "ensureBrowserCanvasFrameMetaResizeObserver": { enumerable: true, get: () => ensureBrowserCanvasFrameMetaResizeObserver },
  "ensureBrowserCanvasGlobalControlBindings": { enumerable: true, get: () => ensureBrowserCanvasGlobalControlBindings },
  "ensureBrowserCanvasHoverBindings": { enumerable: true, get: () => ensureBrowserCanvasHoverBindings },
  "escHtml": { enumerable: true, get: () => escHtml },
  "formatBrowserCanvasTimestamp": { enumerable: true, get: () => formatBrowserCanvasTimestamp },
  "getBrowserCanvasRestoreHint": { enumerable: true, get: () => getBrowserCanvasRestoreHint },
  "getBrowserCanvasState": { enumerable: true, get: () => getBrowserCanvasState },
  "getBrowserCanvasVisibleSessionId": { enumerable: true, get: () => getBrowserCanvasVisibleSessionId },
  "getBrowserDesignAnnotationSelections": { enumerable: true, get: () => getBrowserDesignAnnotationSelections },
  "getBrowserInteractionMeta": { enumerable: true, get: () => getBrowserInteractionMeta },
  "getBrowserSessionRecord": { enumerable: true, get: () => getBrowserSessionRecord },
  "getBrowserTeachSession": { enumerable: true, get: () => getBrowserTeachSession },
  "getSelectedBrowserElementKey": { enumerable: true, get: () => getSelectedBrowserElementKey },
  "hasActiveBrowserTeachSession": { enumerable: true, get: () => hasActiveBrowserTeachSession },
  "isBrowserCanvasInHouseProvider": { enumerable: true, get: () => isBrowserCanvasInHouseProvider },
  "isBrowserDesignMode": { enumerable: true, get: () => isBrowserDesignMode },
  "isBrowserTeachAwaitingApproval": { enumerable: true, get: () => isBrowserTeachAwaitingApproval },
  "isBrowserTeachRecording": { enumerable: true, get: () => isBrowserTeachRecording },
  "isBrowserTeachVerified": { enumerable: true, get: () => isBrowserTeachVerified },
  "isFollowingDetachedBrowserCanvasSession": { enumerable: true, get: () => isFollowingDetachedBrowserCanvasSession },
  "isRestorableBrowserCanvasUrl": { enumerable: true, get: () => isRestorableBrowserCanvasUrl },
  "normalizeBrowserInteractionMode": { enumerable: true, get: () => normalizeBrowserInteractionMode },
  "queueNativeBrowserSurfaceSync": { enumerable: true, get: () => queueNativeBrowserSurfaceSync },
  "renderNativeBrowserTabs": { enumerable: true, get: () => renderNativeBrowserTabs },
  "renderSourcesMinimizedPanel": { enumerable: true, get: () => renderSourcesMinimizedPanel },
  "suggestBrowserElementName": { enumerable: true, get: () => suggestBrowserElementName },
  "summarizeBrowserTeachTarget": { enumerable: true, get: () => summarizeBrowserTeachTarget },
  "syncBrowserCanvasFrameLayout": { enumerable: true, get: () => syncBrowserCanvasFrameLayout },
  "syncBrowserCanvasStream": { enumerable: true, get: () => syncBrowserCanvasStream },
  "syncNativeBrowserDesignMode": { enumerable: true, get: () => syncNativeBrowserDesignMode },
  "syncNativeBrowserTeachCapture": { enumerable: true, get: () => syncNativeBrowserTeachCapture },
  "truncateBrowserPreview": { enumerable: true, get: () => truncateBrowserPreview },
  "updateBrowserAgentCursorOverlay": { enumerable: true, get: () => updateBrowserAgentCursorOverlay },
  "updateBrowserHoverOverlay": { enumerable: true, get: () => updateBrowserHoverOverlay },
  "updateBrowserSelectionOverlay": { enumerable: true, get: () => updateBrowserSelectionOverlay },
  "updateBrowserTransientHighlight": { enumerable: true, get: () => updateBrowserTransientHighlight },
  "updateCreativeModeControls": { enumerable: true, get: () => updateCreativeModeControls },
  "updateDesignSelectionChip": { enumerable: true, get: () => updateDesignSelectionChip },
}));

export function renderBrowserCanvasSurface() {
  if (browserSurfaceRendererModule) {
    return browserSurfaceRendererModule.renderBrowserCanvasSurface(browserSurfaceRendererContext);
  }
  if (!shouldLoadBrowserSurfaceRenderer() || browserSurfaceRenderQueued) return undefined;
  browserSurfaceRenderQueued = true;
  void loadBrowserSurfaceRenderer()
    .then((module) => module.renderBrowserCanvasSurface(browserSurfaceRendererContext))
    .catch((error) => console.warn('[Browser Canvas] optional renderer failed to load:', error))
    .finally(() => { browserSurfaceRenderQueued = false; });
  return undefined;
}

export function setBrowserCanvasSurface(surface, options = {}) {
  const nextSurface = String(surface || '').trim().toLowerCase() === 'browser' ? 'browser' : 'files';
  const state = getBrowserCanvasState();
  const changed = state.surface !== nextSurface;
  state.surface = nextSurface;
  if (changed && nextSurface !== 'browser') setBrowserCanvasPanelWidthMode('');
  const wasCanvasOpen = !!canvasOpen;
  if (nextSurface === 'browser' && options.autoOpen !== false && !canvasOpen) {
    toggleCanvas(true, { force: true });
  }
  const activeTab = getActiveCanvasTab();
  if (!changed && wasCanvasOpen && nextSurface === 'browser' && options.forceLayout !== true) {
    // Already showing the browser: only repaint the browser surface. The
    // view-mode + tab rebuild is the expensive part and is a no-op here.
    renderBrowserCanvasSurface();
    return;
  }
  if (canvasOpen || nextSurface === 'browser') {
    applyCanvasViewMode(activeTab?.mode || 'code', activeTab || null);
    canvasRenderTabs();
  } else if (changed) {
    updateCreativeModeControls();
  }
  renderBrowserCanvasSurface();
  syncCanvasSurfaceWidthLock(activeTab || null);
}

export async function openBrowserCanvasSurface() {
  const preserveDesignIntent = normalizeCreativeMode(window.currentCreativeMode) === 'design';
  try {
    await exitCreativeModeForBrowserSwitch();
  } catch (err) {
    showToast(`Could not open Browser mode: ${err.message}`, 'error');
    return;
  }
  const browserState = getBrowserCanvasState();
  const nativeSurfaceAvailable = !!getNativeBrowserSurfaceApi();
  if (nativeSurfaceAvailable || !browserState.active || isBrowserCanvasInHouseProvider(browserState)) {
    try {
      if (await openDirectNativeBrowserSurface()) {
        if (preserveDesignIntent) setBrowserDesignMode(true, { persist: false });
        return;
      }
    } catch (err) {
      showToast(`Could not open Browser mode: ${String(err?.message || err || 'Electron browser unavailable.')}`, 'error');
      return;
    }
  }
  setBrowserCanvasSurface('browser');
  if (preserveDesignIntent) setBrowserDesignMode(true, { persist: false });
  window.requestAnimationFrame?.(() => document.getElementById('browser-canvas-address-input')?.focus?.({ preventScroll: true }));
}

async function toggleBrowserCanvasSurface() {
  if (isBrowserCanvasSurfaceActive()) {
    showCanvasFilesSurface();
    if (canvasOpen) toggleCanvas(false);
    else updateCreativeModeControls();
    return;
  }
  await openBrowserCanvasSurface();
}

export function showCanvasFilesSurface() {
  setBrowserCanvasSurface('files', { autoOpen: false });
}

function setBrowserDesignMode(enabled, options = {}) {
  const state = getBrowserCanvasState();
  const next = enabled === true;
  state.browserDesignMode = next;
  if (!next) {
    state.browserDesignSelectMode = false;
    state.browserDesignSelections = [];
    state.hoverElement = null;
    hideBrowserDesignPopovers();
  } else if (options.clearSelection === true) {
    state.selectedElement = null;
    state.browserDesignSelections = [];
  }
  if (next) state.statusLabel = 'Design mode is ready. Hover an element, then click to inspect it.';
  if (options.render !== false) renderBrowserCanvasSurface();
  if (options.persist !== false) persistActiveChat();
  void syncNativeBrowserDesignMode(state);
  return next;
}

export async function toggleBrowserDesignMode() {
  if (!isBrowserCanvasSurfaceActive()) {
    await openBrowserCanvasSurface();
    if (!isBrowserCanvasSurfaceActive()) return false;
  }
  const state = getBrowserCanvasState();
  const enabled = !isBrowserDesignMode(state);
  setBrowserDesignMode(enabled);
  showToast(enabled ? 'Browser Design mode enabled' : 'Browser Design mode closed', 'info', 2200);
  return enabled;
}

async function setBrowserInteractionMode(mode) {
  try {
    await exitCreativeModeForBrowserSwitch();
  } catch (err) {
    showToast(`Could not switch Browser mode: ${err.message}`, 'error');
    return;
  }
  const state = getBrowserCanvasState();
  const nextMode = normalizeBrowserInteractionMode(mode);
  if (state.browserDesignMode) setBrowserDesignMode(false, { persist: false, render: false });
  if (state.interactionMode === nextMode && isBrowserCanvasSurfaceActive()) {
    renderBrowserCanvasSurface();
    return;
  }
  state.interactionMode = nextMode;
  if (nextMode !== 'copilot' && nextMode !== 'teach' && state.controlCaptured) {
    syncBrowserControlCapture(false, {
      owner: 'agent',
      reason: `Browser interaction mode changed to ${nextMode}.`,
      statusLabel: `Browser interaction mode is now ${nextMode}.`,
      render: false,
      syncRemote: true,
      flushPending: false,
    });
  }
  renderBrowserCanvasSurface();
  if (!isBrowserCanvasSurfaceActive()) setBrowserCanvasSurface('browser');
  else syncCanvasSurfaceWidthLock(getActiveCanvasTab());
  const sessionId = getBrowserCanvasPrimarySessionId();
  if (sessionId) {
    wsSend({ type: 'browser:mode:set', sessionId, mode: nextMode });
  }
}

function syncBrowserCanvasFrameLayout(frameWrap, frameMeta, frameEl) {
  if (frameWrap) {
    frameWrap.style.flexDirection = 'column';
    frameWrap.style.alignItems = 'stretch';
    frameWrap.style.justifyContent = 'flex-start';
  }
  if (!frameMeta || !frameEl) return;
  const state = getBrowserCanvasState();
  const nativeProvider = isBrowserCanvasInHouseProvider(state);
  const stageEl = frameEl.parentElement;
  const viewportWidth = Math.max(1, Number(state.frameViewportWidth || state.frameWidth || frameEl.naturalWidth || 1280) || 1280);
  const viewportHeight = Math.max(1, Number(state.frameViewportHeight || state.frameHeight || frameEl.naturalHeight || 720) || 720);
  const wrapRectWidth = Number(frameWrap?.clientWidth || frameWrap?.getBoundingClientRect?.().width || 0);
  const surfaceInset = nativeProvider ? 0 : 24;
  const availableWidth = nativeProvider
    ? Math.max(1, Math.floor(wrapRectWidth) - surfaceInset)
    : Math.max(220, Math.floor(wrapRectWidth) - surfaceInset);
  const metaHeight = frameMeta.style.display === 'none' ? 0 : (Number(frameMeta.offsetHeight || 0) + 12);
  const availableHeight = nativeProvider
    ? Math.max(1, Number(frameWrap?.clientHeight || 0) - metaHeight - surfaceInset)
    : Math.max(160, Number(frameWrap?.clientHeight || 0) - metaHeight - surfaceInset);
  const widthFirstHeight = Math.floor(availableWidth * (viewportHeight / viewportWidth));
  const renderWidth = Math.max(220, Math.floor(availableWidth));
  const renderHeight = Math.max(124, Math.min(availableHeight, widthFirstHeight));
  if (stageEl) {
    if (nativeProvider) {
      // The native WebContentsView can render at any size, so let it fill the
      // whole card instead of locking to a screenshot's fixed aspect ratio.
      stageEl.style.width = `${Math.floor(availableWidth)}px`;
      stageEl.style.height = `${Math.floor(availableHeight)}px`;
      stageEl.style.maxWidth = '100%';
      stageEl.style.maxHeight = 'none';
      stageEl.style.margin = '0';
    } else {
      stageEl.style.width = `${renderWidth}px`;
      stageEl.style.height = `${renderHeight}px`;
      stageEl.style.maxWidth = '100%';
    }
  }
  const frameWidth = nativeProvider
    ? (stageEl?.getBoundingClientRect?.().width || stageEl?.clientWidth || 0)
    : (frameEl.getBoundingClientRect().width || frameEl.clientWidth || 0);
  if (frameWidth > 0) {
    frameMeta.style.width = `${frameWidth}px`;
    frameMeta.style.maxWidth = '100%';
  } else {
    frameMeta.style.width = '';
    frameMeta.style.maxWidth = '';
  }
}

// Keep the meta strip + every overlay aligned with the streamed <img> when the panel
// (or the window) is resized, even outside of full re-renders. Previously frameMeta
// only resynced inside renderBrowserCanvasSurface, so it drifted while idle.
let browserCanvasFrameMetaResizeObserver = null;
function ensureBrowserCanvasFrameMetaResizeObserver(frameWrap, frameMeta, frameEl) {
  if (!frameWrap || !frameMeta || !frameEl || typeof ResizeObserver === 'undefined') return;
  if (browserCanvasFrameMetaResizeObserver) return;
  browserCanvasFrameMetaResizeObserver = new ResizeObserver(() => {
    const wrap = document.getElementById('browser-canvas-frame-wrap');
    const meta = document.getElementById('browser-canvas-frame-meta');
    const img = document.getElementById('browser-canvas-frame');
    if (!wrap || !meta || !img) return;
    syncBrowserCanvasFrameLayout(wrap, meta, img);
    syncNativeBrowserSurface();
    const state = getBrowserCanvasState();
    updateBrowserSelectionOverlay(document.getElementById('browser-canvas-selection-box'), img, state);
    updateBrowserTransientHighlight(document.getElementById('browser-canvas-click-highlight'), img, state);
    updateBrowserHoverOverlay();
    updateBrowserAgentCursorOverlay(document.getElementById('browser-canvas-agent-cursor'), img, state);
  });
  try { browserCanvasFrameMetaResizeObserver.observe(frameWrap); } catch {}
  try { browserCanvasFrameMetaResizeObserver.observe(frameEl); } catch {}
}

export function positionBrowserOverlayElement(overlayEl, frameEl, bounds, options = {}) {
  if (!overlayEl || !frameEl || !bounds) return false;
  const state = options.state || getBrowserCanvasState();
  // Bounds arrive in CSS-px viewport coordinates from the page's getBoundingClientRect().
  // The streamed bitmap covers that same viewport box, so we map by:
  //   1. CSS-px viewport (state.frameViewportWidth/Height) → bitmap pixels (state.frameBitmapWidth/Height)
  //   2. bitmap pixels → on-screen rendered <img> size (frameRect inner box)
  // No magic nudge required — the prior 10/6 nudge was masking a missing DPR step.
  const viewportWidth = Number(state?.frameViewportWidth || state?.frameWidth || 0);
  const viewportHeight = Number(state?.frameViewportHeight || state?.frameHeight || 0);
  if (!viewportWidth || !viewportHeight) {
    overlayEl.style.display = 'none';
    return false;
  }
  const frameWrap = frameEl.parentElement;
  const frameRect = frameEl.getBoundingClientRect();
  const wrapRect = frameWrap?.getBoundingClientRect?.();
  if (!frameRect.width || !frameRect.height || !wrapRect?.width || !wrapRect?.height) {
    overlayEl.style.display = 'none';
    return false;
  }
  const computed = window.getComputedStyle(frameEl);
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderTop = parseFloat(computed.borderTopWidth) || 0;
  const borderRight = parseFloat(computed.borderRightWidth) || 0;
  const borderBottom = parseFloat(computed.borderBottomWidth) || 0;
  const innerWidth = frameRect.width - borderLeft - borderRight;
  const innerHeight = frameRect.height - borderTop - borderBottom;
  if (innerWidth <= 0 || innerHeight <= 0) {
    overlayEl.style.display = 'none';
    return false;
  }
  // bounds.x/y are already in CSS-px viewport-relative coords. We map directly to the inner <img> box.
  const scaleX = innerWidth / viewportWidth;
  const scaleY = innerHeight / viewportHeight;
  const originLeft = frameRect.left - wrapRect.left + borderLeft;
  const originTop = frameRect.top - wrapRect.top + borderTop;
  const boundX = Number(bounds.x) || 0;
  const boundY = Number(bounds.y) || 0;
  const boundW = Number(bounds.width) || 0;
  const boundH = Number(bounds.height) || 0;
  // Use subpixel CSS — the browser handles rendering crisp lines at fractional positions.
  // No Math.max floor: small elements get small boxes. Optional padding can expand the visible
  // outline if the caller really needs minimum size, but we don't impose it by default.
  const padding = Number(options.padding) || 0;
  overlayEl.style.left = `${originLeft + boundX * scaleX - padding}px`;
  overlayEl.style.top = `${originTop + boundY * scaleY - padding}px`;
  overlayEl.style.width = `${Math.max(0, boundW * scaleX + padding * 2)}px`;
  overlayEl.style.height = `${Math.max(0, boundH * scaleY + padding * 2)}px`;
  return true;
}

function updateBrowserSelectionOverlay(selectionBox, frameEl, state = getBrowserCanvasState()) {
  if (!selectionBox || !frameEl) return;
  const mode = normalizeBrowserInteractionMode(state?.interactionMode);
  if (isFollowingDetachedBrowserCanvasSession(state) || (!isBrowserDesignMode(state) && mode !== 'teach' && mode !== 'copilot')) {
    selectionBox.style.display = 'none';
    return;
  }
  // Prefer the live-tracked bounds (re-resolved by the server every frame) so the box
  // sticks to the element through scroll/layout shifts. Fall back to the snapshot
  // captured at click time.
  const live = state?.selectedElement?.liveBounds;
  const bounds = (live && Number.isFinite(live.width) && live.width > 0) ? live : state?.selectedElement?.bounds;
  if (!bounds || !positionBrowserOverlayElement(selectionBox, frameEl, bounds, { state })) {
    selectionBox.style.display = 'none';
    return;
  }
  selectionBox.style.display = 'block';
}

function updateBrowserTransientHighlight(highlightEl, frameEl, state = getBrowserCanvasState()) {
  if (!highlightEl || !frameEl) return;
  if (isFollowingDetachedBrowserCanvasSession(state)) {
    highlightEl.style.display = 'none';
    return;
  }
  const highlight = state?.transientHighlight;
  if (!highlight?.bounds || Number(highlight?.expiresAt || 0) <= Date.now()) {
    highlightEl.style.display = 'none';
    return;
  }
  if (!positionBrowserOverlayElement(highlightEl, frameEl, highlight.bounds)) {
    highlightEl.style.display = 'none';
    return;
  }
  highlightEl.style.display = 'block';
}

function updateBrowserAgentCursorOverlay(cursorEl, frameEl, state = getBrowserCanvasState()) {
  if (!cursorEl || !frameEl) return;
  const cursor = state?.agentCursor;
  const viewportWidth = Number(cursor?.viewportWidth || state?.frameViewportWidth || state?.frameWidth || 0);
  const viewportHeight = Number(cursor?.viewportHeight || state?.frameViewportHeight || state?.frameHeight || 0);
  const x = Number(cursor?.x);
  const y = Number(cursor?.y);
  if (!cursor || !Number.isFinite(x) || !Number.isFinite(y) || !viewportWidth || !viewportHeight) {
    cursorEl.style.display = 'none';
    return;
  }
  if (Number(cursor.expiresAt || 0) <= Date.now()) {
    cursorEl.style.opacity = '0';
    return;
  }
  const frameWrap = frameEl.parentElement;
  const frameRect = frameEl.getBoundingClientRect();
  const wrapRect = frameWrap?.getBoundingClientRect?.();
  if (!frameRect.width || !frameRect.height || !wrapRect?.width || !wrapRect?.height) {
    cursorEl.style.display = 'none';
    return;
  }
  const computed = window.getComputedStyle(frameEl);
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderTop = parseFloat(computed.borderTopWidth) || 0;
  const borderRight = parseFloat(computed.borderRightWidth) || 0;
  const borderBottom = parseFloat(computed.borderBottomWidth) || 0;
  const innerWidth = frameRect.width - borderLeft - borderRight;
  const innerHeight = frameRect.height - borderTop - borderBottom;
  const originLeft = frameRect.left - wrapRect.left + borderLeft;
  const originTop = frameRect.top - wrapRect.top + borderTop;
  const left = originLeft + (x * (innerWidth / viewportWidth));
  const top = originTop + (y * (innerHeight / viewportHeight));
  cursorEl.style.display = 'block';
  cursorEl.style.left = `${left}px`;
  cursorEl.style.top = `${top}px`;
  cursorEl.style.opacity = '1';
  cursorEl.dataset.kind = String(cursor.kind || 'move');
  cursorEl.dataset.phase = String(cursor.phase || 'active');
}

export function receiveBrowserAgentCursor(msg) {
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  const now = Date.now();
  state.agentCursor = {
    x: Math.round(Number(msg?.x || 0)),
    y: Math.round(Number(msg?.y || 0)),
    viewportWidth: Number(msg?.viewportWidth || state.frameWidth || 0) || 0,
    viewportHeight: Number(msg?.viewportHeight || state.frameHeight || 0) || 0,
    kind: String(msg?.kind || 'move').trim(),
    phase: String(msg?.phase || 'active').trim(),
    label: String(msg?.label || '').trim(),
    updatedAt: Number(msg?.timestamp || now) || now,
    expiresAt: now + 2200,
  };
  const cursorEl = document.getElementById('browser-canvas-agent-cursor');
  const frameEl = document.getElementById('browser-canvas-frame');
  updateBrowserAgentCursorOverlay(cursorEl, frameEl, state);
  window.clearTimeout(window.__browserAgentCursorFadeTimer || 0);
  window.__browserAgentCursorFadeTimer = window.setTimeout(() => {
    const latest = getBrowserCanvasState().agentCursor;
    if (!latest || latest.updatedAt !== state.agentCursor?.updatedAt) return;
    const el = document.getElementById('browser-canvas-agent-cursor');
    if (el) el.style.opacity = '0';
  }, 1800);
}

export function clearBrowserTransientHighlight(options = {}) {
  const state = getBrowserCanvasState();
  if (browserTransientHighlightFadeTimer) {
    clearTimeout(browserTransientHighlightFadeTimer);
    browserTransientHighlightFadeTimer = 0;
  }
  if (browserTransientHighlightCleanupTimer) {
    clearTimeout(browserTransientHighlightCleanupTimer);
    browserTransientHighlightCleanupTimer = 0;
  }
  state.transientHighlight = null;
  const highlightEl = document.getElementById('browser-canvas-click-highlight');
  if (highlightEl) {
    highlightEl.style.opacity = '0';
    highlightEl.style.transform = 'scale(1)';
    highlightEl.style.display = 'none';
  }
  if (options.render === true) renderBrowserCanvasSurface();
}

export function triggerBrowserTransientHighlight(selection) {
  if (!selection?.bounds) return;
  const state = getBrowserCanvasState();
  const now = Date.now();
  state.transientHighlight = {
    selector: String(selection.selector || '').trim(),
    tagName: String(selection.tagName || '').trim(),
    id: String(selection.id || '').trim(),
    text: String(selection.text || '').trim(),
    bounds: selection.bounds,
    startedAt: now,
    expiresAt: now + 720,
  };
  const highlightEl = document.getElementById('browser-canvas-click-highlight');
  const frameEl = document.getElementById('browser-canvas-frame');
  if (!highlightEl || !frameEl) {
    renderBrowserCanvasSurface();
    return;
  }
  if (browserTransientHighlightFadeTimer) clearTimeout(browserTransientHighlightFadeTimer);
  if (browserTransientHighlightCleanupTimer) clearTimeout(browserTransientHighlightCleanupTimer);
  updateBrowserTransientHighlight(highlightEl, frameEl, state);
  highlightEl.style.opacity = '0';
  highlightEl.style.transform = 'scale(0.985)';
  requestAnimationFrame(() => {
    updateBrowserTransientHighlight(highlightEl, frameEl, state);
    highlightEl.style.opacity = '1';
    highlightEl.style.transform = 'scale(1)';
  });
  browserTransientHighlightFadeTimer = window.setTimeout(() => {
    highlightEl.style.opacity = '0';
    highlightEl.style.transform = 'scale(1.012)';
  }, 360);
  browserTransientHighlightCleanupTimer = window.setTimeout(() => {
    clearBrowserTransientHighlight();
  }, 760);
}

function handleBrowserCanvasFrameLoad() {
  const selectionBox = document.getElementById('browser-canvas-selection-box');
  const clickHighlight = document.getElementById('browser-canvas-click-highlight');
  const agentCursor = document.getElementById('browser-canvas-agent-cursor');
  const frameEl = document.getElementById('browser-canvas-frame');
  const frameWrap = document.getElementById('browser-canvas-frame-wrap');
  const frameMeta = document.getElementById('browser-canvas-frame-meta');
  syncBrowserCanvasFrameLayout(frameWrap, frameMeta, frameEl);
  updateBrowserSelectionOverlay(selectionBox, frameEl, getBrowserCanvasState());
  updateBrowserTransientHighlight(clickHighlight, frameEl, getBrowserCanvasState());
  updateBrowserAgentCursorOverlay(agentCursor, frameEl, getBrowserCanvasState());
}

function inspectBrowserCanvasPoint(event) {
  const state = getBrowserCanvasState();
  if (event?.button && Number(event.button) !== 0) return;
  if (!isBrowserCanvasSurfaceActive()) return;
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  const designMode = isBrowserDesignMode(state);
  if (!designMode && mode !== 'teach' && mode !== 'copilot') return;
  if (isFollowingDetachedBrowserCanvasSession(state)) {
    showToast('The canvas is currently following the detached Teach verifier tab. Return to Main Tab before controlling or selecting the live browser.', 'info');
    return;
  }
  if (typeof event?.preventDefault === 'function') event.preventDefault();
  if (typeof event?.stopPropagation === 'function') event.stopPropagation();
  const point = resolveBrowserCanvasViewportPointFromClient(event?.clientX, event?.clientY);
  if (!point) return;
  const viewportX = point.x;
  const viewportY = point.y;
  const sessionId = getBrowserCanvasPrimarySessionId();
  if (!sessionId) return;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    showToast('Browser connection is reconnecting. Try again in a second.', 'info');
    return;
  }
  if (designMode) {
    state.selectionPending = true;
    state.statusLabel = 'Inspecting browser element for Design mode...';
    renderBrowserCanvasSurface();
    wsSend({
      type: 'browser:inspect_point',
      sessionId,
      x: viewportX,
      y: viewportY,
      purpose: 'design_select',
      track: true,
    });
    return;
  }
  const teach = getBrowserTeachSession(state);
  // Copilot mode, or teach mode before "Start Teach" — navigate freely like copilot.
  if (mode === 'copilot' || (mode === 'teach' && !isBrowserTeachRecording(state))) {
    captureBrowserCanvasControl('User clicked into the browser canvas.');
    state.statusLabel = 'Sending click to browser...';
    renderBrowserCanvasSurface();
    wsSend({
      type: 'browser:input',
      sessionId,
      action: 'click',
      x: viewportX,
      y: viewportY,
      button: 'left',
    });
    return;
  }
  if (isBrowserTeachRecording(state) && teach.pendingStep) {
    showToast('Continue or discard the current teach step first.', 'info');
    return;
  }
  if (isBrowserTeachRecording(state)) {
    captureBrowserCanvasControl('Teach mode is capturing the next browser step.');
    teach.pendingSelectionIntent = {
      action: 'click',
      x: viewportX,
      y: viewportY,
      button: 'left',
      createdAt: Date.now(),
    };
    state.statusLabel = 'Inspecting the next teach step...';
  } else {
    teach.pendingSelectionIntent = null;
    state.statusLabel = 'Inspecting browser element...';
  }
  state.selectionPending = true;
  renderBrowserCanvasSurface();
  wsSend({
    type: 'browser:inspect_point',
    sessionId,
    x: viewportX,
    y: viewportY,
    purpose: 'select',
    track: true,
  });
}
window.openBrowserCanvasSurface = openBrowserCanvasSurface;
window.toggleBrowserCanvasSurface = toggleBrowserCanvasSurface;
window.showCanvasFilesSurface = showCanvasFilesSurface;
window.setBrowserInteractionMode = setBrowserInteractionMode;
window.setBrowserDesignMode = setBrowserDesignMode;
window.toggleBrowserDesignMode = toggleBrowserDesignMode;
window.handleBrowserCanvasFrameLoad = handleBrowserCanvasFrameLoad;
window.inspectBrowserCanvasPoint = inspectBrowserCanvasPoint;
