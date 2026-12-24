// Teach and design capture from the native browser.
import { showToast } from '../../../utils.js';
import { addProcessEntry } from '../runtime.js';
import { persistActiveChat } from '../session/session-switch.js';
import { renderBrowserCanvasSurface } from './surface.js';
import { getNativeBrowserSurfaceApi } from './native-surface.js';
import {
  createBrowserTeachClickStep, createBrowserTeachKeyStep, createBrowserTeachScrollStep, createBrowserTeachTextStep,
  getBrowserTeachSession, isBrowserTeachRecording, normalizeBrowserInteractionMode, refreshBrowserTeachStepMetadata,
  syncBrowserTeachSessionToBackend,
} from './teach.js';
import {
  getBrowserCanvasState, getBrowserCanvasVisibleSessionId, isBrowserCanvasInHouseProvider, isBrowserCanvasSurfaceActive,
  isBrowserDesignMode,
} from './session.js';
import { applyBrowserDesignSelection, cloneBrowserDesignSelection } from '../design/browser-design.js';
import { sendChat } from '../composer/send.js';

let nativeBrowserTeachUnsub = null;
let nativeBrowserTeachCaptureOn = false;
let nativeBrowserDesignUnsubscribers = [];
let nativeBrowserDesignModeOn = false;
let nativeBrowserDesignSessionId = '';

// ─── In-house browser Teach-mode capture ────────────────────────────────────
// The native WebContentsView sits on top of the canvas and eats clicks, so the
// normal renderer click recorder never fires. Instead we toggle a preload-based
// capture inside the native view and stage Teach steps from the clicks it relays.
function ensureNativeBrowserTeachListener() {
  const api = getNativeBrowserSurfaceApi();
  if (!api || nativeBrowserTeachUnsub || typeof api.onTeachClick !== 'function') return;
  nativeBrowserTeachUnsub = api.onTeachClick((payload) => handleNativeBrowserTeachClick(payload));
  if (typeof api.onTeachFill === 'function') api.onTeachFill((payload) => handleNativeBrowserTeachFill(payload));
  if (typeof api.onTeachKey === 'function') api.onTeachKey((payload) => handleNativeBrowserTeachKey(payload));
  if (typeof api.onTeachScroll === 'function') api.onTeachScroll((payload) => handleNativeBrowserTeachScroll(payload));
}

function ensureNativeBrowserDesignListener() {
  const api = getNativeBrowserSurfaceApi();
  if (!api || nativeBrowserDesignUnsubscribers.length || typeof api.onDesignHover !== 'function') return;
  nativeBrowserDesignUnsubscribers = [
    api.onDesignHover((payload) => handleNativeBrowserDesignHover(payload)),
    typeof api.onDesignSelect === 'function' ? api.onDesignSelect((payload) => handleNativeBrowserDesignSelect(payload)) : null,
    typeof api.onDesignChat === 'function' ? api.onDesignChat((payload) => handleNativeBrowserDesignChat(payload)) : null,
  ].filter((unsubscribe) => typeof unsubscribe === 'function');
}

function isNativeBrowserDesignEventForVisibleSession(payload) {
  const sid = String(payload?.sessionId || '').trim();
  return !sid || sid === getBrowserCanvasVisibleSessionId();
}

function nativeBrowserDesignSelectionFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return cloneBrowserDesignSelection({
    ...payload,
    ...payload.selection,
    bounds: payload.selection?.bounds || payload.bounds || null,
    liveBounds: payload.selection?.bounds || payload.bounds || null,
    viewport: payload.selection?.viewport || payload.viewport || null,
    url: payload.selection?.url || payload.url || '',
    title: payload.selection?.title || payload.title || '',
  });
}

function handleNativeBrowserDesignHover(payload) {
  if (!isNativeBrowserDesignEventForVisibleSession(payload)) return;
  const state = getBrowserCanvasState();
  if (!isBrowserDesignMode(state)) return;
  state.hoverElement = nativeBrowserDesignSelectionFromPayload(payload);
  renderBrowserCanvasSurface();
}

function handleNativeBrowserDesignSelect(payload) {
  if (!isNativeBrowserDesignEventForVisibleSession(payload)) return;
  const state = getBrowserCanvasState();
  if (!isBrowserDesignMode(state)) return;
  const selection = nativeBrowserDesignSelectionFromPayload(payload);
  if (!selection) return;
  applyBrowserDesignSelection(selection, { showPopover: false });
  addProcessEntry('info', `Design: selected ${selection.selector || selection.tagName || 'element'}.`);
}

function handleNativeBrowserDesignChat(payload) {
  if (!isNativeBrowserDesignEventForVisibleSession(payload)) return;
  const state = getBrowserCanvasState();
  if (!isBrowserDesignMode(state)) return;
  const selection = nativeBrowserDesignSelectionFromPayload(payload);
  if (selection) applyBrowserDesignSelection(selection, { showPopover: false });
  const text = String(payload?.text || '').trim();
  const input = document.getElementById('chat-input');
  if (!text || !input) return;
  input.value = text;
  void sendChat().catch((err) => showToast(`Send failed: ${err.message}`, 'error'));
}

export async function syncNativeBrowserDesignMode(state = getBrowserCanvasState()) {
  const api = getNativeBrowserSurfaceApi();
  if (!api || typeof api.setDesignMode !== 'function') return;
  ensureNativeBrowserDesignListener();
  const sessionId = getBrowserCanvasVisibleSessionId();
  const want = !!(
    isBrowserCanvasInHouseProvider(state)
    && isBrowserCanvasSurfaceActive()
    && state.browserDesignMode === true
    && sessionId
  );
  if (!want && !nativeBrowserDesignModeOn) return;
  if (want && nativeBrowserDesignModeOn && nativeBrowserDesignSessionId === sessionId) return;
  try {
    if (nativeBrowserDesignModeOn && nativeBrowserDesignSessionId && nativeBrowserDesignSessionId !== sessionId) {
      await api.setDesignMode({ sessionId: nativeBrowserDesignSessionId, enabled: false });
    }
    await api.setDesignMode({ sessionId, enabled: want });
    nativeBrowserDesignModeOn = want;
    nativeBrowserDesignSessionId = want ? sessionId : '';
  } catch (err) {
    nativeBrowserDesignModeOn = false;
    nativeBrowserDesignSessionId = '';
    console.warn('[Prometheus] Native browser Design mode sync failed:', err);
  }
}

function nativeTeachRecordingState() {
  const state = getBrowserCanvasState();
  if (!isBrowserCanvasInHouseProvider(state)) return null;
  if (normalizeBrowserInteractionMode(state.interactionMode) !== 'teach') return null;
  if (!isBrowserTeachRecording(state)) return null;
  return state;
}

function appendRecordedNativeTeachStep(state, step, label) {
  const teach = getBrowserTeachSession(state);
  const finalized = refreshBrowserTeachStepMetadata(step, state);
  finalized.status = 'recorded';
  finalized.executedAt = Date.now();
  teach.steps = [...(Array.isArray(teach.steps) ? teach.steps : []), finalized];
  teach.pendingStep = null;
  state.statusLabel = `Recorded step ${teach.steps.length}: ${finalized.summary || finalized.title || label}. Remove it below if unwanted.`;
  addProcessEntry('info', `Teach: recorded ${finalized.summary || label}.`);
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
}

export function syncNativeBrowserTeachCapture(state = getBrowserCanvasState()) {
  const api = getNativeBrowserSurfaceApi();
  if (!api || typeof api.setTeachCapture !== 'function') return;
  ensureNativeBrowserTeachListener();
  const sessionId = getBrowserCanvasVisibleSessionId();
  const teach = getBrowserTeachSession(state);
  // Capture only while actively recording AND no step is staged. Disabling capture
  // while a step is pending lets the "Continue" execution click pass through to the
  // page (and advance it) instead of being intercepted again.
  const wantCapture = !!(
    isBrowserCanvasInHouseProvider(state)
    && normalizeBrowserInteractionMode(state.interactionMode) === 'teach'
    && isBrowserTeachRecording(state)
    && sessionId
  );
  if (wantCapture === nativeBrowserTeachCaptureOn) return;
  nativeBrowserTeachCaptureOn = wantCapture;
  try { api.setTeachCapture({ sessionId, enabled: wantCapture }); } catch {}
}

function handleNativeBrowserTeachClick(payload) {
  if (!payload || typeof payload !== 'object') return;
  const state = getBrowserCanvasState();
  if (!isBrowserCanvasInHouseProvider(state)) return;
  if (normalizeBrowserInteractionMode(state.interactionMode) !== 'teach') return;
  if (!isBrowserTeachRecording(state)) return;
  const teach = getBrowserTeachSession(state);
  const selection = {
    selector: String(payload.selector || '').trim(),
    pack: null,
    tagName: String(payload.tagName || '').trim(),
    id: String(payload.id || '').trim(),
    role: String(payload.role || '').trim(),
    text: String(payload.text || '').trim(),
    bounds: payload.bounds || null,
    liveBounds: payload.bounds || null,
  };
  if (!selection.selector && !selection.id && !selection.tagName) return;
  state.selectedElement = selection;
  state.elementNameDraftKey = '';
  // Live-macro model: the click already passed through to the page, so record it
  // straight into the steps list (visible + removable) — no pending/Continue.
  const intent = { action: 'click', x: Number(payload.x || 0), y: Number(payload.y || 0), button: 'left' };
  appendRecordedNativeTeachStep(state, createBrowserTeachClickStep(selection, intent, state), 'browser click step');
}

function handleNativeBrowserTeachFill(payload) {
  if (!payload || typeof payload !== 'object') return;
  const state = nativeTeachRecordingState();
  if (!state) return;
  const selector = String(payload.selector || '').trim();
  const text = String(payload.text || '');
  if (!selector || !text) return;
  const teach = getBrowserTeachSession(state);
  // If the last recorded step was a fill on the SAME field, replace it (so we keep
  // the final text rather than stacking partial edits from refocus/blur cycles).
  const selection = {
    selector,
    pack: null,
    tagName: String(payload.tagName || '').trim(),
    id: '',
    role: String(payload.role || '').trim(),
    text: String(payload.label || '').trim(),
    bounds: payload.bounds || null,
    liveBounds: payload.bounds || null,
  };
  state.selectedElement = selection;
  const steps = Array.isArray(teach.steps) ? teach.steps : [];
  const last = steps[steps.length - 1];
  if (last && last.kind === 'fill' && String(last?.selection?.selector || '') === selector) {
    teach.steps = steps.slice(0, -1);
  }
  appendRecordedNativeTeachStep(state, createBrowserTeachTextStep(text, state), 'text input');
}

function handleNativeBrowserTeachKey(payload) {
  if (!payload || typeof payload !== 'object') return;
  const state = nativeTeachRecordingState();
  if (!state) return;
  const key = String(payload.key || '').trim();
  if (!key) return;
  const modifiers = {
    ctrlKey: payload.ctrlKey === true,
    altKey: payload.altKey === true,
    metaKey: payload.metaKey === true,
    shiftKey: payload.shiftKey === true,
  };
  appendRecordedNativeTeachStep(state, createBrowserTeachKeyStep(key, modifiers, state), `press ${key}`);
}

function handleNativeBrowserTeachScroll(payload) {
  if (!payload || typeof payload !== 'object') return;
  const state = nativeTeachRecordingState();
  if (!state) return;
  const deltaX = Number(payload.deltaX || 0);
  const deltaY = Number(payload.deltaY || 0);
  if (Math.abs(deltaX) < 40 && Math.abs(deltaY) < 40) return;
  // The preload already debounces a scroll burst into one event, so record each
  // deliberate burst as its own step (preserves scroll distance on replay).
  const point = { x: 60, y: 200 };
  appendRecordedNativeTeachStep(state, createBrowserTeachScrollStep(point, deltaX, deltaY, state), 'scroll');
}
