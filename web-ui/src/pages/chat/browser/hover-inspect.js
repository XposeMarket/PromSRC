// Live hover inspection.
import { wsSend } from '../../../ws.js';
import { persistActiveChat } from '../session/session-switch.js';
import { positionBrowserOverlayElement, renderBrowserCanvasSurface } from './surface.js';
import { resolveBrowserCanvasViewportPointFromClient } from './control.js';
import { normalizeBrowserInteractionMode, syncPendingBrowserTeachStepFromDraft } from './teach.js';
import { getBrowserCanvasState, isBrowserCanvasSurfaceActive, isBrowserDesignMode, isFollowingDetachedBrowserCanvasSession } from './session.js';

// ─── Live hover inspect ───────────────────────────────────────────────────────
// We keep a recent "interactable map" (selector packs + bounds) snapshot client-side
// and hit-test mousemoves locally — no round-trip per move. We still fall back to
// a throttled server inspect_point for elements that aren't in the local map.

const BROWSER_INTERACTABLE_MAP_TTL_MS = 1800;
const BROWSER_HOVER_FALLBACK_MIN_INTERVAL_MS = 140;
let browserHoverRafHandle = 0;
let browserHoverPendingPoint = null;
let browserLastHoverFallbackAt = 0;
let browserLastHoverFingerprint = '';

export function maybeRequestBrowserInteractableMap(state = getBrowserCanvasState(), options = {}) {
  if (!state) return;
  const sessionId = String(state.sessionId || '').trim();
  if (!sessionId) return;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  if (!isBrowserDesignMode(state) && mode !== 'teach' && mode !== 'copilot' && options.force !== true) return;
  const now = Date.now();
  if (!options.force && (now - Number(state.interactableMapRequestedAt || 0)) < BROWSER_INTERACTABLE_MAP_TTL_MS) return;
  state.interactableMapRequestedAt = now;
  state.interactableMapRequestId = `imap_${now}`;
  wsSend({
    type: 'browser:inspect_map',
    sessionId,
    requestId: state.interactableMapRequestId,
    limit: 240,
    includeStatic: isBrowserDesignMode(state),
  });
}

function hitTestBrowserInteractableMap(state, viewportX, viewportY) {
  const map = state?.interactableMap;
  if (!map || !Array.isArray(map.items) || !map.items.length) return null;
  if ((Date.now() - Number(map.capturedAt || 0)) > 5000) return null;
  // Prefer the smallest box that contains the point — that's the most specific element.
  let best = null;
  let bestArea = Infinity;
  for (const item of map.items) {
    const b = item?.bounds;
    if (!b) continue;
    const x = Number(b.x) || 0;
    const y = Number(b.y) || 0;
    const w = Number(b.width) || 0;
    const h = Number(b.height) || 0;
    if (viewportX < x || viewportY < y || viewportX > x + w || viewportY > y + h) continue;
    const area = Math.max(1, w * h);
    if (area < bestArea) {
      bestArea = area;
      best = item;
    }
  }
  return best;
}

function applyBrowserHoverFromLocalMap(state, viewportX, viewportY) {
  const hit = hitTestBrowserInteractableMap(state, viewportX, viewportY);
  if (!hit) {
    if (state.hoverElement) {
      state.hoverElement = null;
      updateBrowserHoverOverlay();
    }
    return false;
  }
  const fingerprint = `${hit.bounds?.x}|${hit.bounds?.y}|${hit.bounds?.width}|${hit.bounds?.height}|${hit.selector}`;
  if (fingerprint === browserLastHoverFingerprint && state.hoverElement) return true;
  browserLastHoverFingerprint = fingerprint;
  state.hoverElement = {
    selector: hit.selector,
    pack: hit.pack || null,
    tagName: hit.tagName || '',
    role: hit.role || '',
    text: hit.text || '',
    bounds: hit.bounds,
  };
  updateBrowserHoverOverlay();
  return true;
}

function maybeRequestBrowserHoverFallback(state, viewportX, viewportY) {
  const now = Date.now();
  if (now - browserLastHoverFallbackAt < BROWSER_HOVER_FALLBACK_MIN_INTERVAL_MS) return;
  const sessionId = String(state.sessionId || '').trim();
  if (!sessionId) return;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  browserLastHoverFallbackAt = now;
  wsSend({
    type: 'browser:inspect_point',
    sessionId,
    x: viewportX,
    y: viewportY,
    purpose: 'hover',
    track: false,
    requestId: `hover_${now}`,
  });
}

function handleBrowserCanvasFramePointerMove(event) {
  const state = getBrowserCanvasState();
  if (!isBrowserCanvasSurfaceActive()) return;
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  if (!isBrowserDesignMode(state) && mode !== 'teach' && mode !== 'copilot') return;
  if (isFollowingDetachedBrowserCanvasSession(state)) return;
  // While the user has the browser captured (i.e. typing into the page), don't draw
  // hover overlays — the page itself should look "clicked into," not under inspection.
  if (state.controlCaptured && state.controlOwner === 'user' && mode === 'copilot') return;
  const point = resolveBrowserCanvasViewportPointFromClient(event?.clientX, event?.clientY);
  if (!point) {
    if (state.hoverElement) {
      state.hoverElement = null;
      updateBrowserHoverOverlay();
    }
    return;
  }
  browserHoverPendingPoint = point;
  if (browserHoverRafHandle) return;
  browserHoverRafHandle = requestAnimationFrame(() => {
    browserHoverRafHandle = 0;
    const pending = browserHoverPendingPoint;
    browserHoverPendingPoint = null;
    if (!pending) return;
    const ok = applyBrowserHoverFromLocalMap(state, pending.x, pending.y);
    if (!ok) {
      // Schedule a refreshed interactable map, and ask the server directly while we wait.
      maybeRequestBrowserInteractableMap(state);
      maybeRequestBrowserHoverFallback(state, pending.x, pending.y);
    }
  });
}

function handleBrowserCanvasFramePointerLeave() {
  const state = getBrowserCanvasState();
  if (!state.hoverElement) return;
  state.hoverElement = null;
  browserLastHoverFingerprint = '';
  updateBrowserHoverOverlay();
}

export function updateBrowserHoverOverlay() {
  const hoverEl = document.getElementById('browser-canvas-hover-box');
  const frameEl = document.getElementById('browser-canvas-frame');
  if (!hoverEl || !frameEl) return;
  const state = getBrowserCanvasState();
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  const hover = state.hoverElement;
   if (!hover?.bounds || (!isBrowserDesignMode(state) && mode !== 'teach' && mode !== 'copilot') || isFollowingDetachedBrowserCanvasSession(state)) {
    hoverEl.style.display = 'none';
    return;
  }
  if (!positionBrowserOverlayElement(hoverEl, frameEl, hover.bounds, { state })) {
    hoverEl.style.display = 'none';
    return;
  }
  hoverEl.style.display = 'block';
}

export function ensureBrowserCanvasHoverBindings() {
  const frameWrap = document.getElementById('browser-canvas-frame-wrap');
  if (!frameWrap || frameWrap.dataset.browserHoverBound === '1') return;
  frameWrap.addEventListener('pointermove', handleBrowserCanvasFramePointerMove);
  frameWrap.addEventListener('pointerleave', handleBrowserCanvasFramePointerLeave);
  frameWrap.dataset.browserHoverBound = '1';
}

function updateBrowserElementNameDraft(value) {
  const state = getBrowserCanvasState();
  state.elementNameDraft = String(value || '');
  syncPendingBrowserTeachStepFromDraft(state);
  renderBrowserCanvasSurface();
  persistActiveChat();
}
window.updateBrowserElementNameDraft = updateBrowserElementNameDraft;
