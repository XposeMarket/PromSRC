// Forward mouse, wheel and keyboard input to the browser.
import { showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { renderBrowserCanvasSurface } from './surface.js';
import {
  createBrowserTeachKeyStep, createBrowserTeachScrollStep, createBrowserTeachTextStep, getBrowserTeachSession,
  isBrowserTeachRecording, isEditableBrowserTeachSelection, normalizeBrowserInteractionMode, upsertPendingBrowserTeachStep,
} from './teach.js';
import {
  getBrowserCanvasPrimarySessionId, getBrowserCanvasState, isBrowserCanvasInHouseProvider,
  isFollowingDetachedBrowserCanvasSession,
} from './session.js';

let browserQueuedTextFlushTimer = 0;
let browserQueuedWheelFlushTimer = 0;
let browserQueuedTextInput = '';
let browserQueuedWheelInput = null;

export function getBrowserCanvasControlSessionId() {
  return getBrowserCanvasPrimarySessionId();
}

function focusBrowserCanvasFrameWrap() {
  const frameWrap = document.getElementById('browser-canvas-frame-wrap');
  if (!frameWrap || typeof frameWrap.focus !== 'function') return;
  try {
    if (document.activeElement && document.activeElement !== frameWrap && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
  } catch {}
  try {
    frameWrap.focus({ preventScroll: true });
  } catch {
    try { frameWrap.focus(); } catch {}
  }
}

export function resolveBrowserCanvasViewportPointFromClient(clientX, clientY) {
  const state = getBrowserCanvasState();
  const frame = document.getElementById('browser-canvas-frame');
  const nativeProvider = isBrowserCanvasInHouseProvider(state);
  const targetEl = nativeProvider ? document.getElementById('browser-canvas-frame-stage') : frame;
  if (!targetEl || (!nativeProvider && !String(state.frameBase64 || '').trim() && !state.frameBlobUrl)) return null;
  const rect = targetEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const computed = window.getComputedStyle(targetEl);
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderTop = parseFloat(computed.borderTopWidth) || 0;
  const borderRight = parseFloat(computed.borderRightWidth) || 0;
  const borderBottom = parseFloat(computed.borderBottomWidth) || 0;
  const innerWidth = rect.width - borderLeft - borderRight;
  const innerHeight = rect.height - borderTop - borderBottom;
  const localX = Number(clientX || 0) - rect.left - borderLeft;
  const localY = Number(clientY || 0) - rect.top - borderTop;
  if (localX < 0 || localY < 0 || localX > innerWidth || localY > innerHeight) return null;
  const viewportWidth = Number(state.frameViewportWidth || state.frameWidth || innerWidth);
  const viewportHeight = Number(state.frameViewportHeight || state.frameHeight || innerHeight);
  // Subpixel coords — Playwright accepts floats and converts internally.
  return {
    x: (localX / innerWidth) * viewportWidth,
    y: (localY / innerHeight) * viewportHeight,
  };
}

function convertBrowserWheelDelta(event) {
  const deltaMode = Number(event?.deltaMode || 0);
  const factor = deltaMode === 1 ? 16 : (deltaMode === 2 ? 320 : 1);
  return {
    deltaX: Number(event?.deltaX || 0) * factor,
    deltaY: Number(event?.deltaY || 0) * factor,
  };
}

function normalizeBrowserForwardedKey(event) {
  const raw = String(event?.key || '').trim();
  if (!raw || raw === 'Dead' || raw === 'Process') return '';
  if (raw === ' ') return 'Space';
  return raw;
}

function flushQueuedBrowserWheelInput(options = {}) {
  if (browserQueuedWheelFlushTimer) {
    clearTimeout(browserQueuedWheelFlushTimer);
    browserQueuedWheelFlushTimer = 0;
  }
  const pending = browserQueuedWheelInput;
  browserQueuedWheelInput = null;
  if (!pending || options.clearOnly === true) return;
  const state = getBrowserCanvasState();
  if (isBrowserTeachRecording(state)) {
    upsertPendingBrowserTeachStep(
      createBrowserTeachScrollStep(pending, pending.deltaX, pending.deltaY, state),
      { merge: true },
    );
    return;
  }
  const sessionId = getBrowserCanvasControlSessionId();
  if (!sessionId || !(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  wsSend({
    type: 'browser:input',
    sessionId,
    action: 'wheel',
    x: pending.x,
    y: pending.y,
    deltaX: pending.deltaX,
    deltaY: pending.deltaY,
  });
}

function queueBrowserWheelInput(point, deltaX, deltaY) {
  if (!point) return;
  if (!browserQueuedWheelInput) {
    browserQueuedWheelInput = { x: point.x, y: point.y, deltaX: 0, deltaY: 0 };
  }
  browserQueuedWheelInput.x = point.x;
  browserQueuedWheelInput.y = point.y;
  browserQueuedWheelInput.deltaX += Number(deltaX || 0);
  browserQueuedWheelInput.deltaY += Number(deltaY || 0);
  if (browserQueuedWheelFlushTimer) clearTimeout(browserQueuedWheelFlushTimer);
  browserQueuedWheelFlushTimer = window.setTimeout(() => flushQueuedBrowserWheelInput(), 90);
}

function flushQueuedBrowserTextInput(options = {}) {
  if (browserQueuedTextFlushTimer) {
    clearTimeout(browserQueuedTextFlushTimer);
    browserQueuedTextFlushTimer = 0;
  }
  const text = browserQueuedTextInput;
  browserQueuedTextInput = '';
  if (!text || options.clearOnly === true) return;
  const state = getBrowserCanvasState();
  if (isBrowserTeachRecording(state)) {
    upsertPendingBrowserTeachStep(createBrowserTeachTextStep(text, state), { merge: true });
    return;
  }
  const sessionId = getBrowserCanvasControlSessionId();
  if (!sessionId || !(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  wsSend({
    type: 'browser:input',
    sessionId,
    action: 'text',
    text,
  });
}

function queueBrowserTextInput(text) {
  const value = String(text || '');
  if (!value) return;
  browserQueuedTextInput += value;
  if (browserQueuedTextFlushTimer) clearTimeout(browserQueuedTextFlushTimer);
  browserQueuedTextFlushTimer = window.setTimeout(() => flushQueuedBrowserTextInput(), 80);
}

export function clearQueuedBrowserControlInputs() {
  flushQueuedBrowserTextInput({ clearOnly: true });
  flushQueuedBrowserWheelInput({ clearOnly: true });
}

export function syncBrowserControlCapture(captured, options = {}) {
  const state = getBrowserCanvasState();
  const nextCaptured = captured === true;
  const nextOwner = nextCaptured ? (String(options.owner || '').trim().toLowerCase() === 'agent' ? 'agent' : 'user') : 'agent';
  state.controlCaptured = nextCaptured;
  state.controlOwner = nextOwner;
  if (nextCaptured) {
    state.statusLabel = String(options.statusLabel || state.statusLabel || 'You are controlling the browser.').trim();
    if (options.focusFrame !== false) focusBrowserCanvasFrameWrap();
  } else {
    if (options.flushPending !== false) {
      flushQueuedBrowserTextInput();
      flushQueuedBrowserWheelInput();
    } else {
      clearQueuedBrowserControlInputs();
    }
    if (options.statusLabel) {
      state.statusLabel = String(options.statusLabel || '').trim();
    }
  }
  if (options.render !== false) renderBrowserCanvasSurface();
  if (options.syncRemote === false) return;
  const sessionId = getBrowserCanvasControlSessionId();
  if (!sessionId || !(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  wsSend({
    type: 'browser:control:set',
    sessionId,
    captured: nextCaptured,
    owner: nextOwner,
    reason: String(options.reason || '').trim(),
  });
}

export function captureBrowserCanvasControl(reason = 'User clicked into the browser canvas.') {
  const state = getBrowserCanvasState();
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  if (mode !== 'copilot' && mode !== 'teach') return false;
  if (isFollowingDetachedBrowserCanvasSession(state)) {
    showToast('The canvas is following the detached Teach verifier tab. Return to Main Tab to control the live browser again.', 'info');
    return false;
  }
  syncBrowserControlCapture(true, {
    owner: 'user',
    reason,
    statusLabel: (mode === 'teach' && isBrowserTeachRecording(state))
      ? 'Teach mode is recording. Stage the next step, then continue it when you are ready.'
      : 'You are controlling the browser.',
    render: true,
    syncRemote: true,
    focusFrame: true,
  });
  return true;
}

export function releaseBrowserCanvasControl(options = {}) {
  const state = getBrowserCanvasState();
  if (!state.controlCaptured && options.force !== true) return false;
  syncBrowserControlCapture(false, {
    owner: 'agent',
    reason: String(options.reason || 'Browser control returned to Prometheus.').trim(),
    statusLabel: String(options.statusLabel || 'Browser control returned to Prometheus.').trim(),
    render: options.render !== false,
    syncRemote: options.syncRemote !== false,
    flushPending: options.flushPending !== false,
  });
  return true;
}

function handleCapturedBrowserKeydown(event) {
  const state = getBrowserCanvasState();
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  if (mode !== 'copilot' && mode !== 'teach') return;
  if (!state.controlCaptured || state.controlOwner !== 'user') return;
  if (event?.isComposing) return;
  const normalizedKey = normalizeBrowserForwardedKey(event);
  if (!normalizedKey) return;
  // Before "Start Teach" is pressed, forward all keys exactly like copilot mode.
  if (mode === 'teach' && !isBrowserTeachRecording(state) && normalizedKey === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    releaseBrowserCanvasControl({
      reason: 'User released browser control with Escape.',
      statusLabel: 'Browser control returned to Prometheus.',
    });
    return;
  }
  if (normalizedKey === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    releaseBrowserCanvasControl({
      reason: 'User released browser control with Escape.',
      statusLabel: 'Browser control returned to Prometheus.',
    });
    return;
  }
  const noModifiers = !event.ctrlKey && !event.altKey && !event.metaKey;
  const teachPlainText = mode === 'teach'
    && noModifiers
    && (normalizedKey.length === 1 || (normalizedKey === 'Space' && (isEditableBrowserTeachSelection(state.selectedElement) || ((getBrowserTeachSession(state).pendingStep?.kind === 'fill') || (getBrowserTeachSession(state).pendingStep?.kind === 'text')))));
  const isPlainText = normalizedKey.length === 1 && noModifiers;
  event.preventDefault();
  event.stopPropagation();
  if (isPlainText || teachPlainText) {
    queueBrowserTextInput(normalizedKey === 'Space' ? ' ' : event.key);
    return;
  }
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(normalizedKey)) return;
  if (mode === 'teach' && isBrowserTeachRecording(state)) {
    upsertPendingBrowserTeachStep(createBrowserTeachKeyStep(normalizedKey, {
      ctrlKey: event.ctrlKey === true,
      altKey: event.altKey === true,
      metaKey: event.metaKey === true,
      shiftKey: event.shiftKey === true,
    }, state));
    return;
  }
  flushQueuedBrowserTextInput();
  const sessionId = getBrowserCanvasControlSessionId();
  if (!sessionId || !(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  wsSend({
    type: 'browser:input',
    sessionId,
    action: 'key',
    key: normalizedKey,
    ctrlKey: event.ctrlKey === true,
    altKey: event.altKey === true,
    metaKey: event.metaKey === true,
    shiftKey: event.shiftKey === true,
  });
}

function handleCapturedBrowserWheel(event) {
  const state = getBrowserCanvasState();
  const mode = normalizeBrowserInteractionMode(state.interactionMode);
  if (mode !== 'copilot' && mode !== 'teach') return;
  // Before recording starts, scrolling works like copilot navigation.
  if (!state.controlCaptured || state.controlOwner !== 'user') return;
  const point = resolveBrowserCanvasViewportPointFromClient(event?.clientX, event?.clientY);
  if (!point) return;
  const { deltaX, deltaY } = convertBrowserWheelDelta(event);
  if (!deltaX && !deltaY) return;
  event.preventDefault();
  event.stopPropagation();
  queueBrowserWheelInput(point, deltaX, deltaY);
}

export function ensureBrowserCanvasControlBindings() {
  const frameWrap = document.getElementById('browser-canvas-frame-wrap');
  if (!frameWrap || frameWrap.dataset.browserControlBound === '1') return;
  frameWrap.addEventListener('keydown', handleCapturedBrowserKeydown);
  frameWrap.addEventListener('wheel', handleCapturedBrowserWheel, { passive: false });
  frameWrap.dataset.browserControlBound = '1';
}

export function ensureBrowserCanvasGlobalControlBindings() {
  if (window.__promBrowserControlGlobalsBound) return;
  document.addEventListener('pointerdown', (event) => {
    const state = getBrowserCanvasState();
    const mode = normalizeBrowserInteractionMode(state.interactionMode);
    if (mode !== 'copilot' && mode !== 'teach') return;
    if (!state.controlCaptured || state.controlOwner !== 'user') return;
    const target = event?.target instanceof Element ? event.target : null;
    const frameWrap = document.getElementById('browser-canvas-frame-wrap');
    if (target && frameWrap?.contains(target)) return;
    releaseBrowserCanvasControl({
      reason: 'Browser control released when focus moved back to the app.',
      statusLabel: 'Browser control returned to Prometheus.',
    });
  }, true);
  window.__promBrowserControlGlobalsBound = true;
}
window.releaseBrowserCanvasControl = releaseBrowserCanvasControl;
