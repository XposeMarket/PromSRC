// Gateway events for the browser panel.
import { showToast } from '../../../utils.js';
import { wsEventBus, wsSend } from '../../../ws.js';
import { addProcessEntry } from '../runtime.js';
import { isCreativeModeLocked } from '../creative/mode.js';
import { persistActiveChat, scheduleHiddenBrowserEventPersist } from '../session/session-switch.js';
import {
  clearBrowserTransientHighlight, receiveBrowserAgentCursor, renderBrowserCanvasSurface, setBrowserCanvasSurface,
  triggerBrowserTransientHighlight,
} from './surface.js';
import { clearQueuedBrowserControlInputs } from './control.js';
import { clearBrowserCanvasStreamHeartbeat, normalizeNativeBrowserTabs, syncBrowserCanvasStream } from './native-surface.js';
import {
  createBrowserTeachClickStep, finalizeBrowserTeachExecution, getBrowserTeachSession, isBrowserTeachRecording,
  markBrowserTeachExecutionError, normalizeBrowserInteractionMode, normalizeBrowserTeachPhase, refreshBrowserTeachStepMetadata,
  syncBrowserTeachSessionToBackend,
} from './teach.js';
import {
  followBrowserCanvasSession, getBrowserCanvasPrimarySessionId, getBrowserCanvasState, getBrowserCanvasVisibleSessionId,
  getBrowserSessionRegistry, isBrowserCanvasInHouseProvider, isBrowserDesignMode, isFollowingDetachedBrowserCanvasSession,
  upsertBrowserSessionRecord,
} from './session.js';
import { applyBrowserDesignSelection } from '../design/browser-design.js';
import { maybeRequestBrowserInteractableMap } from './hover-inspect.js';
import {
  getBrowserKnowledgeHost, isBrowserCanvasClosedStreamStatus, rememberBrowserCanvasRestorablePage, requestBrowserKnowledge,
} from './navigation.js';

export function isBrowserEventForActiveSession(msg, options = {}) {
  const incoming = String(msg?.sessionId || '').trim();
  if (!incoming) return true;
  const scope = String(options.scope || 'visible').trim().toLowerCase() === 'primary' ? 'primary' : 'visible';
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  const visibleSessionId = getBrowserCanvasVisibleSessionId();
  if (scope === 'primary') return incoming === primarySessionId;
  return incoming === visibleSessionId || (!visibleSessionId && incoming === primarySessionId);
}

function applyBrowserEventState(msg, options = {}) {
  if (!msg) return;
  upsertBrowserSessionRecord(msg);
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) {
    renderBrowserCanvasSurface();
    scheduleHiddenBrowserEventPersist();
    return;
  }
  const state = getBrowserCanvasState();
  const creativeLocked = isCreativeModeLocked();
  const previousHost = getBrowserKnowledgeHost(state.url);
  const incomingSessionId = String(msg.sessionId || state.sessionId || '').trim();
  const allowInteractionSync = !isFollowingDetachedBrowserCanvasSession(state) || incomingSessionId === getBrowserCanvasPrimarySessionId();
  // Auto-open only on a real activation edge (idle -> active, or a different
  // browser session). Every browser tool emits a status event; re-running the
  // full open path per event re-opened a canvas the user closed and rebuilt
  // the canvas tabs/view on every click/type/scroll.
  const activationEdge = state.active !== true || String(state.sessionId || '').trim() !== incomingSessionId;
  state.sessionId = incomingSessionId;
  state.active = msg.active !== false;
  state.url = String(msg.url || state.url || '').trim();
  state.title = String(msg.title || state.title || '').trim();
  if (msg.profileKind) state.profileKind = String(msg.profileKind || '').trim();
  if (msg.inhouseProfile) state.inhouseProfile = String(msg.inhouseProfile || '').trim() || 'main';
  if (msg.browserTarget) state.browserTarget = String(msg.browserTarget || '').trim();
  if (msg.profileLabel) state.profileLabel = String(msg.profileLabel || '').trim();
  if (Array.isArray(msg.nativeTabs)) state.nativeTabs = normalizeNativeBrowserTabs(msg.nativeTabs);
  if (msg.activeNativeTabId !== undefined) state.activeNativeTabId = String(msg.activeNativeTabId || '').trim();
  rememberBrowserCanvasRestorablePage(state.url, state.title, state);
  state.lastTool = String(msg.tool || msg.lastTool || state.lastTool || '').trim();
  state.statusLabel = String(msg.statusLabel || state.statusLabel || '').trim() || (state.active ? 'Browser active' : 'Browser idle');
  if (allowInteractionSync && typeof msg.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (allowInteractionSync && msg.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  if (typeof msg.streamActive === 'boolean') state.streamActive = msg.streamActive === true;
  if (typeof msg.streamTransport === 'string') state.streamTransport = String(msg.streamTransport || '').trim().toLowerCase();
  if (typeof msg.streamFocus === 'string') state.streamFocus = String(msg.streamFocus || 'passive').trim().toLowerCase() === 'interactive' ? 'interactive' : 'passive';
  if (typeof msg.streamStatus === 'string') state.streamStatus = String(msg.streamStatus || '').trim();
  if (state.active === false) {
    clearBrowserTransientHighlight();
    clearQueuedBrowserControlInputs();
    clearBrowserCanvasStreamHeartbeat();
    state.frameBase64 = '';
    if (state.frameBlobUrl) { try { URL.revokeObjectURL(state.frameBlobUrl); } catch {} }
    state.frameBlobUrl = '';
    state.frameWidth = 0;
    state.frameHeight = 0;
    state.frameBitmapWidth = 0;
    state.frameBitmapHeight = 0;
    state.frameViewportWidth = 0;
    state.frameViewportHeight = 0;
    state.frameScrollX = 0;
    state.frameScrollY = 0;
    state.frameFormat = 'png';
    state.selectedElement = null;
    state.hoverElement = null;
    state.interactableMap = null;
    state.agentCursor = null;
    state.controlCaptured = false;
    state.controlOwner = 'agent';
    state.streamActive = false;
    state.streamTransport = '';
    state.streamFocus = 'passive';
    state.streamStatus = '';
    state.profileKind = '';
    state.browserTarget = '';
    state.profileLabel = '';
    state.streamLastFrameAt = 0;
    state.elementNameDraft = '';
    state.elementNameDraftKey = '';
    state.knowledgeRequestedFor = '';
    state.selectionPending = false;
  } else if (typeof msg.frameBase64 === 'string' && msg.frameBase64.trim()) {
    state.frameBase64 = msg.frameBase64;
    if (Number.isFinite(Number(msg.frameWidth))) state.frameWidth = Number(msg.frameWidth);
    if (Number.isFinite(Number(msg.frameHeight))) state.frameHeight = Number(msg.frameHeight);
    state.frameFormat = String(msg.frameFormat || 'png').trim().toLowerCase() === 'jpeg' ? 'jpeg' : 'png';
  }
  upsertBrowserSessionRecord(msg, { copyToCanvas: true });
  const nextHost = getBrowserKnowledgeHost(state.url);
  if (state.active && nextHost && nextHost !== previousHost) {
    clearBrowserTransientHighlight();
    state.namedElements = [];
    state.itemRoots = [];
    state.extractionSchemas = [];
    state.knowledgeSite = '';
    state.knowledgeRequestedFor = '';
  }
  state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
  if (allowInteractionSync && msg.mode) state.interactionMode = creativeLocked ? 'agent' : normalizeBrowserInteractionMode(msg.mode);
  if (state.interactionMode !== 'copilot' && state.interactionMode !== 'teach' && state.controlCaptured) {
    state.controlCaptured = false;
    state.controlOwner = 'agent';
    clearQueuedBrowserControlInputs();
  }
  persistActiveChat();
  if (state.active && nextHost) requestBrowserKnowledge();
  if (options.autoOpen && state.active && !creativeLocked && activationEdge) {
    setBrowserCanvasSurface('browser');
  } else {
    renderBrowserCanvasSurface();
  }
}

wsEventBus.on('browser:open', (msg) => {
  applyBrowserEventState(msg, { autoOpen: true });
});

wsEventBus.on('browser:status', (msg) => {
  if (msg?.linkNavigation && String(msg.requestedSessionId || '').trim() === getBrowserCanvasPrimarySessionId()) {
    const linkSessionId = String(msg.sessionId || '').trim();
    if (linkSessionId && linkSessionId !== getBrowserCanvasPrimarySessionId()) {
      followBrowserCanvasSession(linkSessionId, {
        statusLabel: String(msg.statusLabel || 'Opened from a Prometheus link.').trim(),
        render: false,
        requestData: false,
      });
    }
  }
  applyBrowserEventState(msg, { autoOpen: !!msg.active });
  if (msg?.source === 'user' && msg?.clickHighlight?.bounds && isBrowserEventForActiveSession(msg, { scope: 'visible' })) {
    triggerBrowserTransientHighlight(msg.clickHighlight);
  }
  if (msg?.source === 'user' && isBrowserEventForActiveSession(msg, { scope: 'visible' }) && normalizeBrowserInteractionMode(getBrowserCanvasState().interactionMode) === 'teach') {
    finalizeBrowserTeachExecution(msg);
  }
  if (msg?.source === 'user' && msg?.userAction?.summary && isBrowserEventForActiveSession(msg, { scope: 'visible' })) {
    addProcessEntry('info', `Browser: ${String(msg.userAction.summary || '').trim()}`);
  }
});

wsEventBus.on('browser:agent_registered', (msg) => {
  upsertBrowserSessionRecord(msg);
  renderBrowserCanvasSurface();
  persistActiveChat();
});

export function decodeBase64FrameToBlobUrl(base64, format) {
  if (!base64) return '';
  try {
    const mime = String(format || 'png').toLowerCase() === 'jpeg' ? 'image/jpeg' : 'image/png';
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    return URL.createObjectURL(blob);
  } catch {
    return '';
  }
}

function revokeBrowserFrameBlobUrl(url) {
  if (!url) return;
  try { URL.revokeObjectURL(url); } catch {}
}

wsEventBus.on('browser:frame', (msg) => {
  upsertBrowserSessionRecord({
    ...msg,
    active: true,
    streamActive: true,
    streamTransport: msg?.transport,
    streamFocus: msg?.focus,
  });
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) {
    renderBrowserCanvasSurface();
    scheduleHiddenBrowserEventPersist();
    return;
  }
  const state = getBrowserCanvasState();
  const allowInteractionSync = !isFollowingDetachedBrowserCanvasSession(state) || String(msg?.sessionId || '').trim() === getBrowserCanvasPrimarySessionId();
  state.sessionId = String(msg?.sessionId || state.sessionId || '').trim();
  if (typeof msg?.active === 'boolean') state.active = msg.active === true;
  if (msg?.url) state.url = String(msg.url || '').trim() || state.url;
  if (msg?.title) state.title = String(msg.title || '').trim() || state.title;
  rememberBrowserCanvasRestorablePage(state.url, state.title, state);
  if (allowInteractionSync && msg?.mode) state.interactionMode = normalizeBrowserInteractionMode(msg.mode);
  if (allowInteractionSync && typeof msg?.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (allowInteractionSync && msg?.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  if (typeof msg?.frameBase64 === 'string' && msg.frameBase64.trim()) {
    state.frameBase64 = msg.frameBase64;
    // Replace prior blob URL with a fresh one and revoke the old one.
    const newBlobUrl = decodeBase64FrameToBlobUrl(msg.frameBase64, msg?.frameFormat);
    if (newBlobUrl) {
      const previous = state.frameBlobUrl;
      state.frameBlobUrl = newBlobUrl;
      if (previous) setTimeout(() => revokeBrowserFrameBlobUrl(previous), 0);
    }
  }
  if (Number.isFinite(Number(msg?.frameWidth))) state.frameWidth = Number(msg.frameWidth);
  if (Number.isFinite(Number(msg?.frameHeight))) state.frameHeight = Number(msg.frameHeight);
  // New geometry from server — used by every overlay so the magic-nudge hack can stay dead.
  if (Number.isFinite(Number(msg?.bitmapWidth))) state.frameBitmapWidth = Number(msg.bitmapWidth);
  if (Number.isFinite(Number(msg?.bitmapHeight))) state.frameBitmapHeight = Number(msg.bitmapHeight);
  if (Number.isFinite(Number(msg?.viewportWidth))) state.frameViewportWidth = Number(msg.viewportWidth);
  if (Number.isFinite(Number(msg?.viewportHeight))) state.frameViewportHeight = Number(msg.viewportHeight);
  if (Number.isFinite(Number(msg?.scrollX))) state.frameScrollX = Number(msg.scrollX);
  if (Number.isFinite(Number(msg?.scrollY))) state.frameScrollY = Number(msg.scrollY);
  if (Number.isFinite(Number(msg?.devicePixelRatio))) state.frameDevicePixelRatio = Number(msg.devicePixelRatio) || 1;
  // Live selection bounds — server re-resolves the tracked element each frame so
  // the orange selection box stays glued to it through scroll / layout shifts.
  if (msg?.liveSelection && msg.liveSelection.bounds) {
    if (state.selectedElement) {
      state.selectedElement.liveBounds = msg.liveSelection.bounds;
    }
  } else if (state.selectedElement) {
    state.selectedElement.liveBounds = null;
  }
  state.frameFormat = String(msg?.frameFormat || state.frameFormat || 'png').trim().toLowerCase() === 'jpeg' ? 'jpeg' : 'png';
  state.streamActive = true;
  state.streamTransport = String(msg?.transport || state.streamTransport || 'snapshot').trim().toLowerCase();
  state.streamFocus = String(msg?.focus || state.streamFocus || 'passive').trim().toLowerCase() === 'interactive' ? 'interactive' : 'passive';
  state.streamStatus = `${String(state.streamTransport || 'stream').toUpperCase()} feed active`;
  state.streamLastFrameAt = Number(msg?.timestamp || Date.now()) || Date.now();
  // Refresh the interactable map every ~2s while the stream is interactive — lets
  // hover inspect work entirely client-side most of the time.
  maybeRequestBrowserInteractableMap(state);
  renderBrowserCanvasSurface();
});

wsEventBus.on('browser:agent_cursor', (msg) => {
  receiveBrowserAgentCursor(msg);
});

wsEventBus.on('browser:mode', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'primary' })) return;
  const state = getBrowserCanvasState();
  if (msg?.mode) state.interactionMode = normalizeBrowserInteractionMode(msg.mode);
  if (typeof msg?.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (msg?.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  state.updatedAt = Number(msg?.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  persistActiveChat();
});

wsEventBus.on('browser:stream_status', (msg) => {
  upsertBrowserSessionRecord({
    ...msg,
    active: msg?.active === true || undefined,
    streamActive: msg?.active === true,
  });
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  const allowInteractionSync = !isFollowingDetachedBrowserCanvasSession(state) || String(msg?.sessionId || '').trim() === getBrowserCanvasPrimarySessionId();
  state.sessionId = String(msg?.sessionId || state.sessionId || '').trim();
  if (allowInteractionSync && msg?.mode) state.interactionMode = normalizeBrowserInteractionMode(msg.mode);
  if (allowInteractionSync && typeof msg?.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (allowInteractionSync && msg?.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  state.streamActive = msg?.active === true;
  state.streamTransport = String(msg?.transport || '').trim().toLowerCase();
  state.streamFocus = String(msg?.focus || state.streamFocus || 'passive').trim().toLowerCase() === 'interactive' ? 'interactive' : 'passive';
  state.streamStatus = String(msg?.status || '').trim();
  if (!state.streamActive) {
    clearBrowserCanvasStreamHeartbeat();
    if (isBrowserCanvasClosedStreamStatus(state.streamStatus)) {
      state.active = false;
      state.statusLabel = state.streamStatus || 'Browser closed.';
      state.controlCaptured = false;
      state.controlOwner = 'agent';
      clearBrowserTransientHighlight();
      clearQueuedBrowserControlInputs();
      const registry = getBrowserSessionRegistry(state);
      const sid = String(msg?.sessionId || state.sessionId || '').trim();
      if (sid && registry[sid]) {
        registry[sid] = {
          ...registry[sid],
          active: false,
          streamActive: false,
          statusLabel: state.statusLabel,
          updatedAt: Number(msg?.timestamp || Date.now()) || Date.now(),
        };
      }
    }
  }
  renderBrowserCanvasSurface();
  persistActiveChat();
});

wsEventBus.on('browser:control', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'primary' })) return;
  const state = getBrowserCanvasState();
  if (msg?.mode) state.interactionMode = normalizeBrowserInteractionMode(msg.mode);
  if (typeof msg?.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (msg?.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  if (msg?.statusLabel) state.statusLabel = String(msg.statusLabel || '').trim();
  state.updatedAt = Number(msg?.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  persistActiveChat();
  if (msg?.waitingTool) {
    addProcessEntry('info', `Browser control: ${String(msg.statusLabel || `Prometheus is waiting before ${msg.waitingTool}.`).trim()}`);
  }
});

wsEventBus.on('browser:selection', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  const purpose = String(msg?.purpose || 'select').trim();
  // Hover inspects use purpose:'hover'. They populate state.hoverElement only and
  // never overwrite the persistent selection / teach pipeline.
  if (purpose === 'hover') {
    if (msg?.selection && typeof msg.selection === 'object') {
      state.hoverElement = {
        selector: String(msg.selection.selector || '').trim(),
        pack: msg.selection.pack || null,
        tagName: String(msg.selection.tagName || '').trim(),
        role: String(msg.selection.role || '').trim(),
        classList: Array.isArray(msg.selection.classList) ? msg.selection.classList : [],
        text: String(msg.selection.text || '').trim(),
        htmlSnippet: String(msg.selection.htmlSnippet || '').trim(),
        bounds: msg.selection.bounds || null,
      };
    } else {
      state.hoverElement = null;
    }
    renderBrowserCanvasSurface();
    return;
  }
  state.selectionPending = false;
  if (msg?.selection && typeof msg.selection === 'object') {
    state.selectedElement = {
      selector: String(msg.selection.selector || '').trim(),
      pack: msg.selection.pack || null,
      tagName: String(msg.selection.tagName || '').trim(),
      id: String(msg.selection.id || '').trim(),
      role: String(msg.selection.role || '').trim(),
      classList: Array.isArray(msg.selection.classList) ? msg.selection.classList : [],
      text: String(msg.selection.text || '').trim(),
      htmlSnippet: String(msg.selection.htmlSnippet || '').trim(),
      bounds: msg.selection.bounds || null,
      liveBounds: msg.selection.bounds || null,
      viewport: msg.selection.viewport || null,
      url: String(msg.selection.url || state.url || '').trim(),
      title: String(msg.selection.title || state.title || '').trim(),
    };
    state.elementNameDraftKey = '';
    // Tell the server to keep re-resolving the bounds of this selection so it
    // stays glued to the element through scroll/layout shifts.
    const sessionId = String(msg?.sessionId || state.sessionId || '').trim();
    if (sessionId && state.selectedElement.pack && window.ws && window.ws.readyState === WebSocket.OPEN) {
      wsSend({
        type: 'browser:track_selection',
        sessionId,
        pack: state.selectedElement.pack,
      });
    }
    if (isBrowserTeachRecording(state) && teach.pendingSelectionIntent?.action === 'click') {
      const staged = createBrowserTeachClickStep(state.selectedElement, teach.pendingSelectionIntent, state);
      teach.pendingSelectionIntent = null;
      teach.pendingStep = refreshBrowserTeachStepMetadata(staged, state);
      state.statusLabel = 'Teach step staged. Rename or save it if you want, then continue.';
      addProcessEntry('info', `Teach: staged ${teach.pendingStep.summary || 'browser click step'}.`);
    } else {
      teach.pendingSelectionIntent = null;
      if (isBrowserDesignMode(state) && purpose === 'design_select') {
        applyBrowserDesignSelection(state.selectedElement, { showPopover: !isBrowserCanvasInHouseProvider(state) });
        addProcessEntry('info', `Design: selected ${state.selectedElement.selector || state.selectedElement.tagName || 'element'}.`);
      } else {
        addProcessEntry('info', `Browser: selected ${state.selectedElement.selector || state.selectedElement.tagName || 'element'}.`);
      }
    }
  } else {
    state.selectedElement = null;
    state.elementNameDraft = '';
    state.elementNameDraftKey = '';
    teach.pendingSelectionIntent = null;
    // Stop tracking on the server.
    const sessionId = String(msg?.sessionId || state.sessionId || '').trim();
    if (sessionId && window.ws && window.ws.readyState === WebSocket.OPEN) {
      wsSend({ type: 'browser:clear_selection', sessionId });
    }
    addProcessEntry('warn', 'Browser: no selectable element found at that point.');
  }
  state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  persistActiveChat();
});

wsEventBus.on('browser:inspect_map_result', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  if (msg?.map && Array.isArray(msg.map.items)) {
    state.interactableMap = {
      items: msg.map.items,
      viewport: msg.map.viewport || null,
      scroll: msg.map.scroll || { x: 0, y: 0 },
      devicePixelRatio: Number(msg.map.devicePixelRatio || 1),
      capturedAt: Number(msg.map.capturedAt || Date.now()),
    };
  }
});

wsEventBus.on('browser:knowledge', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  const allowInteractionSync = !isFollowingDetachedBrowserCanvasSession(state) || String(msg?.sessionId || '').trim() === getBrowserCanvasPrimarySessionId();
  const currentHost = getBrowserKnowledgeHost(state.url);
  const incomingHost = String(msg?.site || getBrowserKnowledgeHost(msg?.url)).trim().toLowerCase();
  if (currentHost && incomingHost && currentHost !== incomingHost) return;
  state.sessionId = String(msg?.sessionId || state.sessionId || '').trim();
  if (typeof msg?.active === 'boolean') state.active = msg.active === true;
  if (allowInteractionSync && msg?.mode) state.interactionMode = normalizeBrowserInteractionMode(msg.mode);
  if (allowInteractionSync && typeof msg?.captured === 'boolean') state.controlCaptured = msg.captured === true;
  if (allowInteractionSync && msg?.controlOwner) state.controlOwner = String(msg.controlOwner || '').trim().toLowerCase() === 'user' ? 'user' : 'agent';
  if (typeof msg?.streamActive === 'boolean') state.streamActive = msg.streamActive === true;
  if (typeof msg?.streamTransport === 'string') state.streamTransport = String(msg.streamTransport || '').trim().toLowerCase();
  if (typeof msg?.streamFocus === 'string') state.streamFocus = String(msg.streamFocus || 'passive').trim().toLowerCase() === 'interactive' ? 'interactive' : 'passive';
  if (state.interactionMode !== 'copilot' && state.interactionMode !== 'teach' && state.controlCaptured) {
    state.controlCaptured = false;
    state.controlOwner = 'agent';
    clearQueuedBrowserControlInputs();
  }
  if (msg?.url) state.url = String(msg.url || '').trim() || state.url;
  if (msg?.title) state.title = String(msg.title || '').trim() || state.title;
  rememberBrowserCanvasRestorablePage(state.url, state.title, state);
  if (typeof msg?.frameBase64 === 'string' && msg.frameBase64.trim()) {
    state.frameBase64 = msg.frameBase64;
    if (Number.isFinite(Number(msg?.frameWidth))) state.frameWidth = Number(msg.frameWidth);
    if (Number.isFinite(Number(msg?.frameHeight))) state.frameHeight = Number(msg.frameHeight);
    state.frameFormat = String(msg?.frameFormat || 'png').trim().toLowerCase() === 'jpeg' ? 'jpeg' : 'png';
  }
  const elements = Array.isArray(msg?.elements)
    ? msg.elements.map((entry) => ({
        name: String(entry?.name || '').trim(),
        selector: String(entry?.selector || '').trim(),
        tagName: String(entry?.tagName || '').trim(),
        id: String(entry?.id || '').trim(),
        text: String(entry?.text || '').trim(),
        url: String(entry?.url || '').trim(),
        savedAt: Number(entry?.savedAt || entry?.updatedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : (Array.isArray(state.namedElements) ? state.namedElements : []);
  const itemRoots = Array.isArray(msg?.itemRoots)
    ? msg.itemRoots.map((entry) => ({
        name: String(entry?.name || '').trim(),
        selector: String(entry?.selector || '').trim(),
        tagName: String(entry?.tagName || '').trim(),
        id: String(entry?.id || '').trim(),
        text: String(entry?.text || '').trim(),
        url: String(entry?.url || '').trim(),
        savedAt: Number(entry?.savedAt || entry?.updatedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : (Array.isArray(state.itemRoots) ? state.itemRoots : []);
  const extractionSchemas = Array.isArray(msg?.extractionSchemas)
    ? msg.extractionSchemas.map((entry) => ({
        name: String(entry?.name || '').trim(),
        itemRoot: String(entry?.itemRoot || '').trim(),
        containerSelector: String(entry?.containerSelector || '').trim(),
        dedupeKey: String(entry?.dedupeKey || '').trim(),
        limit: Number(entry?.limit || 0) || 0,
        fields: entry?.fields && typeof entry.fields === 'object' ? { ...entry.fields } : {},
        savedAt: Number(entry?.savedAt || entry?.updatedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : (Array.isArray(state.extractionSchemas) ? state.extractionSchemas : []);
  state.namedElements = elements;
  state.itemRoots = itemRoots;
  state.extractionSchemas = extractionSchemas;
  state.knowledgeSite = incomingHost || currentHost;
  state.knowledgeRequestedFor = incomingHost || currentHost;
  if (msg?.saved?.name) {
    const savedKindRaw = String(msg?.savedKind || 'element').trim().toLowerCase();
    const savedKind = savedKindRaw === 'item_root' ? 'item root' : (savedKindRaw === 'schema' ? 'schema' : 'element');
    state.statusLabel = `Saved "${String(msg.saved.name || '').trim()}" as a browser ${savedKind}`;
  }
  state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  persistActiveChat();
  if (msg?.saved?.name) {
    const savedName = String(msg.saved.name || '').trim();
    const savedKindRaw = String(msg?.savedKind || 'element').trim().toLowerCase();
    const savedKind = savedKindRaw === 'item_root' ? 'item root' : (savedKindRaw === 'schema' ? 'schema' : 'element');
    addProcessEntry('info', `Browser memory: saved ${savedKind} "${savedName}" for ${incomingHost || 'this site'}.`);
    showToast(`Saved browser ${savedKind}: ${savedName}`);
  }
});

wsEventBus.on('browser:knowledge:error', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  showToast(String(msg?.error || 'Browser memory action failed.'), 'error');
});

wsEventBus.on('browser:input:error', (msg) => {
  if (msg?.linkNavigation) {
    const state = getBrowserCanvasState();
    state.lastError = String(msg?.error || 'Browser link navigation failed.').trim();
    state.statusLabel = state.lastError;
    state.loading = false;
    state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return;
  }
  if (!isBrowserEventForActiveSession(msg, { scope: 'visible' })) return;
  const state = getBrowserCanvasState();
  if (normalizeBrowserInteractionMode(state.interactionMode) === 'teach') {
    markBrowserTeachExecutionError(String(msg?.error || 'Teach step failed.'));
  }
  state.updatedAt = Number(msg.timestamp || Date.now()) || Date.now();
  state.statusLabel = String(msg?.error || 'Browser input failed.');
  renderBrowserCanvasSurface();
  showToast(String(msg?.error || 'Browser input failed.'), 'error');
});

wsEventBus.on('browser:teach:verification_started', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'primary' })) return;
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!teach.active) return;
  teach.phase = 'verifying';
  teach.verification = null;
  state.active = true;
  state.url = String(msg?.url || state.url || '').trim();
  state.title = String(msg?.title || state.title || '').trim();
  state.statusLabel = String(msg?.statusLabel || 'Watching the detached Teach verifier tab.').trim();
  followBrowserCanvasSession(String(msg?.verifierSessionId || '').trim(), {
    statusLabel: state.statusLabel,
    render: false,
    requestData: false,
  });
  setBrowserCanvasSurface('browser');
  renderBrowserCanvasSurface();
  persistActiveChat();
  requestBrowserKnowledge(true);
  syncBrowserCanvasStream({ force: true });
  addProcessEntry('info', 'Teach: switched the browser canvas to the detached verifier tab.');
});

wsEventBus.on('browser:teach:verification', (msg) => {
  if (!isBrowserEventForActiveSession(msg, { scope: 'primary' })) return;
  const state = getBrowserCanvasState();
  const teach = getBrowserTeachSession(state);
  if (!teach.active) return;
  teach.phase = normalizeBrowserTeachPhase(msg?.phase || 'verified');
  teach.verification = msg?.verification && typeof msg.verification === 'object'
    ? {
        status: String(msg.verification.status || '').trim(),
        mode: String(msg.verification.mode || '').trim(),
        boundaryLabel: String(msg.verification.boundaryLabel || '').trim(),
        stopBeforeStep: Number(msg.verification.stopBeforeStep || 0) || 0,
        verifierSessionId: String(msg.verification.verifierSessionId || '').trim(),
        executedCount: Number(msg.verification.executedCount || 0) || 0,
        totalRecordedSteps: Number(msg.verification.totalRecordedSteps || 0) || 0,
        riskyStepIndexes: Array.isArray(msg.verification.riskyStepIndexes)
          ? msg.verification.riskyStepIndexes.map((value) => Number(value || 0) || 0).filter(Boolean)
          : [],
        failedStep: Number(msg.verification.failedStep || 0) || 0,
        failureSummary: String(msg.verification.failureSummary || '').trim(),
        finalUrl: String(msg.verification.finalUrl || '').trim(),
        finalTitle: String(msg.verification.finalTitle || '').trim(),
        startedAt: Number(msg.verification.startedAt || 0) || 0,
        completedAt: Number(msg.verification.completedAt || 0) || 0,
      }
    : null;
  state.statusLabel = teach.verification
    ? `Teach verification ${String(teach.verification.status || 'completed').trim().toLowerCase()}.`
    : 'Teach verification completed.';
  state.updatedAt = Number(msg?.timestamp || Date.now()) || Date.now();
  renderBrowserCanvasSurface();
  persistActiveChat();
  syncBrowserTeachSessionToBackend();
});
