// Browser tabs, address bar and page restore.
import { showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { persistActiveChat } from '../session/session-switch.js';
import { renderBrowserCanvasSurface, setBrowserCanvasSurface } from './surface.js';
import {
  announceNativeBrowserStateToGateway, applyNativeBrowserStateToCanvas, getDirectBrowserSessionId, getNativeBrowserSurfaceApi,
  normalizeBrowserAddressInput, queueNativeBrowserSurfaceSync,
} from './native-surface.js';
import {
  getBrowserCanvasPrimarySessionId, getBrowserCanvasState, getBrowserCanvasVisibleSessionId, isBrowserCanvasInHouseProvider,
  returnBrowserCanvasToPrimarySession, upsertBrowserSessionRecord,
} from './session.js';

export function getBrowserKnowledgeHost(url) {
  try {
    const raw = String(url || '').trim();
    if (!raw) return '';
    const parsed = new URL(raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`);
    return String(parsed.hostname || '').replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function isRestorableBrowserCanvasUrl(url) {
  const value = String(url || '').trim();
  if (!value) return false;
  if (/^(about|chrome|devtools):/i.test(value)) return false;
  return /^https?:\/\//i.test(value);
}

export function rememberBrowserCanvasRestorablePage(url, title = '', state = getBrowserCanvasState()) {
  const nextUrl = String(url || '').trim();
  if (!isRestorableBrowserCanvasUrl(nextUrl)) return false;
  state.lastRestorableUrl = nextUrl;
  const nextTitle = String(title || '').trim();
  if (nextTitle) state.lastRestorableTitle = nextTitle;
  return true;
}

export function getBrowserCanvasRestoreHint(state = getBrowserCanvasState()) {
  const currentUrl = String(state.url || '').trim();
  const currentTitle = String(state.title || '').trim();
  const savedUrl = String(state.lastRestorableUrl || '').trim();
  const savedTitle = String(state.lastRestorableTitle || '').trim();
  const restoreUrl = isRestorableBrowserCanvasUrl(currentUrl) ? currentUrl : savedUrl;
  const restoreTitle = isRestorableBrowserCanvasUrl(currentUrl) ? currentTitle : savedTitle;
  return { restoreUrl, restoreTitle };
}

export function isBrowserCanvasClosedStreamStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  if (!value) return false;
  return (
    value.includes('page closed')
    || value.includes('chrome session ended')
    || value.includes('browser tab closed')
    || value.includes('last browser tab closed')
  );
}

export function requestBrowserKnowledge(force = false) {
  const state = getBrowserCanvasState();
  const sessionId = getBrowserCanvasVisibleSessionId();
  const { restoreUrl, restoreTitle } = getBrowserCanvasRestoreHint(state);
  const host = getBrowserKnowledgeHost(state.url) || getBrowserKnowledgeHost(restoreUrl);
  if (!sessionId || !state.active || !host) return;
  if (!force && state.knowledgeRequestedFor === host) return;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  state.knowledgeRequestedFor = host;
  wsSend({
    type: 'browser:knowledge:request',
    sessionId,
    restoreUrl,
    restoreTitle,
  });
}

function reopenBrowserCanvasLastPage() {
  const state = getBrowserCanvasState();
  const sessionId = getBrowserCanvasPrimarySessionId();
  const { restoreUrl, restoreTitle } = getBrowserCanvasRestoreHint(state);
  if (!sessionId) {
    showToast('No chat session is available for browser reopen.', 'error');
    return false;
  }
  if (!isRestorableBrowserCanvasUrl(restoreUrl)) {
    showToast('No last browser page is saved for this chat yet.', 'info');
    return false;
  }
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    showToast('Browser connection is reconnecting. Try again in a second.', 'info');
    return false;
  }
  returnBrowserCanvasToPrimarySession({ render: false, requestData: false });
  state.active = true;
  state.statusLabel = `Reopening ${restoreTitle || restoreUrl}`;
  state.url = restoreUrl;
  if (restoreTitle) state.title = restoreTitle;
  setBrowserCanvasSurface('browser');
  renderBrowserCanvasSurface();
  wsSend({
    type: 'browser:reopen',
    sessionId,
    restoreUrl,
    restoreTitle,
  });
  return true;
}

async function sendNativeBrowserNavigation(action, url = '') {
  const api = getNativeBrowserSurfaceApi();
  const state = getBrowserCanvasState();
  const sessionId = getDirectBrowserSessionId(state);
  if (!api || typeof api.navigate !== 'function') return false;
  const normalizedAction = String(action || '').trim().toLowerCase();
  let address = '';
  try {
    if (normalizedAction === 'open') address = normalizeBrowserAddressInput(url);
  } catch (error) {
    state.lastError = String(error?.message || error || 'Invalid browser URL.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return true;
  }
  state.sessionId = sessionId;
  state.active = true;
  state.loading = true;
  state.lastError = '';
  state.statusLabel = normalizedAction === 'open' ? `Opening ${address}` : `${normalizedAction.charAt(0).toUpperCase()}${normalizedAction.slice(1)} requested.`;
  if (normalizedAction === 'open') state.url = address;
  renderBrowserCanvasSurface();
  try {
    const nativeState = await api.navigate({ sessionId, action: normalizedAction, url: address });
    if (nativeState && typeof nativeState === 'object') {
      applyNativeBrowserStateToCanvas(nativeState, state);
      state.url = String(nativeState.url || state.url || '').trim();
      state.title = String(nativeState.title || state.title || '').trim();
      state.loading = nativeState.loading === true;
      state.lastError = String(nativeState.lastError || '').trim();
      state.statusLabel = state.lastError
        ? `Browser error: ${state.lastError}`
        : (state.loading ? 'In-house browser loading.' : 'In-house browser active.');
    }
  } catch (error) {
    state.loading = false;
    state.lastError = String(error?.message || error || 'Browser navigation failed.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    showToast(state.lastError, 'error');
  }
  upsertBrowserSessionRecord({
    sessionId,
    active: true,
    url: state.url,
    title: state.title,
    statusLabel: state.statusLabel,
       profileKind: 'inhouse',
       browserTarget: 'inhouse',
       profileLabel: state.profileLabel || 'Prometheus in-house browser',
       inhouseProfile: state.inhouseProfile || 'main',
    timestamp: Date.now(),
   }, { copyToCanvas: true });
  announceNativeBrowserStateToGateway({
    sessionId,
    attached: true,
    profile: state.inhouseProfile,
    profileLabel: state.profileLabel,
    url: state.url,
    title: state.title,
    tabs: state.nativeTabs,
    activeTabId: state.activeNativeTabId,
  }, state, { immediate: true });
   renderBrowserCanvasSurface();
   persistActiveChat();
   return true;
 }

 function commitNativeBrowserTabState(nativeState, statusLabel = '') {
  const state = getBrowserCanvasState();
  if (nativeState && typeof nativeState === 'object') {
    applyNativeBrowserStateToCanvas(nativeState, state);
    state.active = nativeState.attached !== false;
    state.sessionId = String(nativeState.sessionId || state.sessionId || '').trim();
    state.url = String(nativeState.url || state.url || 'about:blank').trim();
    state.title = String(nativeState.title || state.title || '').trim();
    state.loading = nativeState.loading === true;
    state.lastError = String(nativeState.lastError || '').trim();
    state.statusLabel = state.lastError
      ? `Browser error: ${state.lastError}`
      : (statusLabel || (state.loading ? 'In-house browser loading.' : 'In-house browser active.'));
    upsertBrowserSessionRecord({
      sessionId: state.sessionId,
      active: state.active,
      url: state.url,
      title: state.title,
      statusLabel: state.statusLabel,
      profileKind: 'inhouse',
      browserTarget: 'inhouse',
       profileLabel: state.profileLabel || 'Prometheus in-house browser',
       inhouseProfile: state.inhouseProfile || 'main',
       nativeTabs: state.nativeTabs,
      activeNativeTabId: state.activeNativeTabId,
      timestamp: Date.now(),
     }, { copyToCanvas: true });
    announceNativeBrowserStateToGateway(nativeState, state, { immediate: true });
   }
  renderBrowserCanvasSurface();
  persistActiveChat();
  queueNativeBrowserSurfaceSync({ force: true });
  return nativeState;
}

async function selectNativeBrowserCanvasTab(tabId, event) {
  event?.stopPropagation?.();
  const api = getNativeBrowserSurfaceApi();
  const state = getBrowserCanvasState();
  const sessionId = getDirectBrowserSessionId(state);
  const requestedTabId = String(tabId || '').trim();
  if (!api || typeof api.selectTab !== 'function' || !sessionId || !requestedTabId) return false;
  try {
    const nativeState = await api.selectTab({ sessionId, tabId: requestedTabId });
    commitNativeBrowserTabState(nativeState, 'Switched browser tab.');
    return true;
  } catch (error) {
    state.lastError = String(error?.message || error || 'Could not switch browser tabs.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return false;
  }
}

async function newNativeBrowserCanvasTab(url = '') {
  const api = getNativeBrowserSurfaceApi();
  const state = getBrowserCanvasState();
  const sessionId = getDirectBrowserSessionId(state);
  if (!api || typeof api.newTab !== 'function' || !sessionId) return false;
  let targetUrl = '';
  try { targetUrl = String(url || '').trim() ? normalizeBrowserAddressInput(url) : 'about:blank'; }
  catch (error) {
    state.lastError = String(error?.message || error || 'Invalid browser URL.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return false;
  }
  try {
    const nativeState = await api.newTab({ sessionId, url: targetUrl });
    commitNativeBrowserTabState(nativeState, targetUrl === 'about:blank' ? 'New tab ready.' : 'Opened new browser tab.');
    if (targetUrl === 'about:blank') {
      requestAnimationFrame(() => {
        const input = document.getElementById('browser-canvas-address-input');
        if (input) { input.focus({ preventScroll: true }); input.select?.(); }
      });
    }
    return true;
  } catch (error) {
    state.lastError = String(error?.message || error || 'Could not open a new browser tab.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return false;
  }
}

async function closeNativeBrowserCanvasTab(tabId, event) {
  event?.stopPropagation?.();
  const api = getNativeBrowserSurfaceApi();
  const state = getBrowserCanvasState();
  const sessionId = getDirectBrowserSessionId(state);
  const requestedTabId = String(tabId || '').trim();
  if (!api || typeof api.closeTab !== 'function' || !sessionId || !requestedTabId) return false;
  try {
    const nativeState = await api.closeTab({ sessionId, tabId: requestedTabId });
    commitNativeBrowserTabState(nativeState, 'Closed browser tab.');
    return true;
  } catch (error) {
    state.lastError = String(error?.message || error || 'Could not close browser tab.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    showToast(state.lastError, 'error');
    return false;
  }
}

function sendBrowserCanvasNavigation(action, url = '') {
  const state = getBrowserCanvasState();
  const sessionId = getBrowserCanvasPrimarySessionId();
  if (!sessionId) {
    showToast('No chat session is available for browser navigation.', 'error');
    return false;
  }
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    showToast('Browser connection is reconnecting. Try again in a second.', 'info');
    return false;
  }
  const normalizedAction = String(action || '').trim().toLowerCase();
  let address = String(url || '').trim();
  if (normalizedAction === 'open') {
    try { address = normalizeBrowserAddressInput(address); }
    catch (error) {
      state.lastError = String(error?.message || error || 'Invalid browser URL.').trim();
      state.statusLabel = `Browser error: ${state.lastError}`;
      renderBrowserCanvasSurface();
      showToast(state.lastError, 'error');
      return false;
    }
  }
  if (isBrowserCanvasInHouseProvider(state)) {
    sendNativeBrowserNavigation(normalizedAction, address);
    return true;
  }
  const wasActive = state.active === true;
  returnBrowserCanvasToPrimarySession({ render: false, requestData: false });
  const hasActiveSession = state.active === true;
  if (normalizedAction !== 'open' || wasActive || hasActiveSession) {
    state.active = true;
  }
  if (normalizedAction === 'open' && state.active) {
    state.url = address;
  }
  state.statusLabel = normalizedAction === 'open'
    ? `Opening ${address}`
    : `${normalizedAction.charAt(0).toUpperCase()}${normalizedAction.slice(1)} requested.`;
  setBrowserCanvasSurface('browser');
  renderBrowserCanvasSurface();
  wsSend({
    type: 'browser:navigation',
    sessionId,
    action: normalizedAction,
    url: address,
  });
  return true;
}

function openBrowserCanvasAddress() {
  const input = document.getElementById('browser-canvas-address-input');
  return sendBrowserCanvasNavigation('open', input?.value || '');
}

function handleBrowserCanvasAddressKeydown(event) {
  if (event?.key !== 'Enter') return;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  openBrowserCanvasAddress();
}
window.reopenBrowserCanvasLastPage = reopenBrowserCanvasLastPage;
window.sendBrowserCanvasNavigation = sendBrowserCanvasNavigation;
window.selectNativeBrowserCanvasTab = selectNativeBrowserCanvasTab;
window.newNativeBrowserCanvasTab = newNativeBrowserCanvasTab;
window.closeNativeBrowserCanvasTab = closeNativeBrowserCanvasTab;
window.openBrowserCanvasAddress = openBrowserCanvasAddress;
window.handleBrowserCanvasAddressKeydown = handleBrowserCanvasAddressKeydown;
