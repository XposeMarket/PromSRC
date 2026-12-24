// In-app native browser surface: bounds, state and direct opening.
import { showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { renderSitePermissionBar } from '../../../features/browser-settings/site-permissions.js';
import { persistActiveChat } from '../session/session-switch.js';
import { renderBrowserCanvasSurface, setBrowserCanvasSurface } from './surface.js';
import { canvasOpen } from '../canvas/panel-layout.js';
import { normalizeBrowserInteractionMode } from './teach.js';
import {
  getBrowserCanvasPrimarySessionId, getBrowserCanvasState, getBrowserCanvasVisibleSessionId, getCurrentChatModeSessionId,
  isBrowserCanvasInHouseProvider, isBrowserCanvasSurfaceActive, returnBrowserCanvasToPrimarySession, subBrowserSid,
  upsertBrowserSessionRecord,
} from './session.js';
import { getBrowserCanvasRestoreHint, rememberBrowserCanvasRestorablePage } from './navigation.js';

let browserStreamHeartbeatTimer = 0;
let nativeBrowserBoundsObserver = null;
let nativeBrowserStateUnsubscribe = null;
let nativeBrowserLastBoundsKey = '';
let nativeBrowserSyncQueued = false;
let nativeBrowserAttachedSessionId = '';
let nativeBrowserLinkOpenInFlight = Promise.resolve();
const nativeBrowserGatewaySyncTimers = new Map();
const NATIVE_BROWSER_RESIZE_HANDLE_GUTTER = 8;

export function clearBrowserCanvasStreamHeartbeat() {
  if (!browserStreamHeartbeatTimer) return;
  clearInterval(browserStreamHeartbeatTimer);
  browserStreamHeartbeatTimer = 0;
}

function startBrowserCanvasStreamHeartbeat() {
  if (browserStreamHeartbeatTimer) return;
  browserStreamHeartbeatTimer = window.setInterval(() => {
    const desired = window.__promBrowserCanvasStreamDesired;
    if (!desired?.active || !desired?.sessionId) {
      clearBrowserCanvasStreamHeartbeat();
      return;
    }
    if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
    wsSend({
      type: 'browser:stream:set',
      sessionId: desired.sessionId,
      active: true,
      focus: desired.focus,
      preferCdp: true,
      restoreUrl: getBrowserCanvasRestoreHint(getBrowserCanvasState()).restoreUrl,
      restoreTitle: getBrowserCanvasRestoreHint(getBrowserCanvasState()).restoreTitle,
    });
  }, 5000);
}

export function syncBrowserCanvasStream(options = {}) {
  const state = getBrowserCanvasState();
  const currentMode = normalizeBrowserInteractionMode(state.interactionMode);
  const sessionId = getBrowserCanvasVisibleSessionId();
  const nativeProvider = isBrowserCanvasInHouseProvider(state);
  const desired = {
    sessionId: String(sessionId || '').trim(),
    active: !!(canvasOpen && isBrowserCanvasSurfaceActive() && state.active && sessionId && !nativeProvider),
    focus: isBrowserCanvasSurfaceActive() ? 'interactive' : ((currentMode === 'copilot' || currentMode === 'teach') ? 'interactive' : 'passive'),
  };
  const previous = window.__promBrowserCanvasStreamDesired || { sessionId: '', active: false, focus: 'passive' };
  window.__promBrowserCanvasStreamDesired = desired;
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
    clearBrowserCanvasStreamHeartbeat();
    return;
  }
  const shouldStopPrevious = previous.active && previous.sessionId && (
    !desired.active || previous.sessionId !== desired.sessionId
  );
  if (shouldStopPrevious) {
    wsSend({
      type: 'browser:stream:set',
      sessionId: previous.sessionId,
      active: false,
      reason: 'Browser canvas moved away from this session.',
    });
  }
  const shouldStartOrRefresh = desired.active && (
    options.force === true
    || !previous.active
    || previous.sessionId !== desired.sessionId
    || previous.focus !== desired.focus
  );
  if (shouldStartOrRefresh) {
    const { restoreUrl, restoreTitle } = getBrowserCanvasRestoreHint(state);
    wsSend({
      type: 'browser:stream:set',
      sessionId: desired.sessionId,
      active: true,
      focus: desired.focus,
      preferCdp: true,
      restoreUrl,
      restoreTitle,
    });
  }
  if (!desired.active) {
    clearBrowserCanvasStreamHeartbeat();
  } else {
    startBrowserCanvasStreamHeartbeat();
  }
}

export function normalizeNativeBrowserTabs(tabs) {
  if (!Array.isArray(tabs)) return [];
  return tabs.map((tab, index) => ({
    id: String(tab?.id || tab?.tabId || `native-tab-${index + 1}`).trim(),
    title: String(tab?.title || '').trim() || 'New Tab',
    url: String(tab?.url || 'about:blank').trim() || 'about:blank',
    loading: tab?.loading === true,
    active: tab?.active === true,
    asleep: tab?.asleep === true,
    index: Number.isFinite(Number(tab?.index)) ? Number(tab.index) : index,
    canGoBack: tab?.canGoBack === true,
    canGoForward: tab?.canGoForward === true,
  })).filter((tab) => tab.id);
}

export function applyNativeBrowserStateToCanvas(nativeState, state = getBrowserCanvasState()) {
  if (!nativeState || typeof nativeState !== 'object') return state;
  if (nativeState.profile !== undefined) state.inhouseProfile = String(nativeState.profile || '').trim() || 'main';
  if (nativeState.profileLabel !== undefined) state.profileLabel = String(nativeState.profileLabel || '').trim() || state.profileLabel;
  if (Array.isArray(nativeState.tabs)) state.nativeTabs = normalizeNativeBrowserTabs(nativeState.tabs);
  if (nativeState.activeTabId !== undefined) state.activeNativeTabId = String(nativeState.activeTabId || '').trim();
  if (state.activeNativeTabId && state.nativeTabs.length) {
    state.nativeTabs = state.nativeTabs.map((tab) => ({
      ...tab,
      active: tab.id === state.activeNativeTabId,
    }));
  }
  return state;
}

function isSettingsSurfaceVisible() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return false;
  const style = window.getComputedStyle ? window.getComputedStyle(modal) : null;
  return modal.style.display !== 'none'
    && modal.getAttribute('aria-hidden') !== 'true'
    && style?.display !== 'none'
    && style?.visibility !== 'hidden';
}

export function getNativeBrowserSurfaceApi() {
  return window.prometheusBrowserSurface && typeof window.prometheusBrowserSurface === 'object'
    ? window.prometheusBrowserSurface
    : null;
}

function getPreferredInHouseProfileId(state = getBrowserCanvasState()) {
  const stored = (() => {
    try { return localStorage.getItem('prometheus.inhouse.profile') || ''; } catch { return ''; }
  })();
  // The settings choice is global to this desktop install. Prefer it over a
  // stale profile copied into a session snapshot so switching profiles while
  // the browser canvas is open takes effect on the next attach.
  return String(stored || state.inhouseProfile || 'main').trim() || 'main';
}

export function announceNativeBrowserStateToGateway(nativeState, state = getBrowserCanvasState(), options = {}) {
  const sid = String(nativeState?.sessionId || state.sessionId || getDirectBrowserSessionId(state) || '').trim();
  if (!sid) return;
  const send = () => {
    nativeBrowserGatewaySyncTimers.delete(sid);
    if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
    const browserActive = nativeState?.active !== undefined
      ? nativeState.active !== false
      : nativeState?.attached !== false;
    wsSend({
      type: 'browser:native_state',
      sessionId: sid,
      active: browserActive,
      attached: nativeState?.attached !== false,
      profile: String(nativeState?.profile || state.inhouseProfile || 'main').trim() || 'main',
      profileLabel: String(nativeState?.profileLabel || state.profileLabel || '').trim(),
      url: String(nativeState?.url || state.url || '').trim(),
      title: String(nativeState?.title || state.title || '').trim(),
      activeTabId: String(nativeState?.activeTabId || state.activeNativeTabId || '').trim(),
      tabs: Array.isArray(nativeState?.tabs) ? nativeState.tabs : (Array.isArray(state.nativeTabs) ? state.nativeTabs : []),
      timestamp: Date.now(),
    });
  };
  const previous = nativeBrowserGatewaySyncTimers.get(sid);
  if (previous) clearTimeout(previous);
  if (options.immediate === true) send();
  else nativeBrowserGatewaySyncTimers.set(sid, setTimeout(send, 80));
}

// A DOM menu over the browser stage (tab-overflow.js) hides the native view,
// which is composited above the page, until the menu closes.
let nativeBrowserObscured = 0;
window.promObscureNativeBrowser = (on) => {
  nativeBrowserObscured = Math.max(0, nativeBrowserObscured + (on ? 1 : -1));
  queueNativeBrowserSurfaceSync({ force: true });
};

function getNativeBrowserBoundsElement() {
  return document.getElementById('browser-canvas-frame-stage') || document.getElementById('browser-canvas-frame-wrap');
}

export function queueNativeBrowserSurfaceSync(options = {}) {
  if (nativeBrowserSyncQueued && options.force !== true) return;
  nativeBrowserSyncQueued = true;
  requestAnimationFrame(() => {
    nativeBrowserSyncQueued = false;
    syncNativeBrowserSurface(options);
  });
}

export async function syncNativeBrowserSurface(options = {}) {
  const api = getNativeBrowserSurfaceApi();
  if (!api) return false;
  ensureNativeBrowserSurfaceStateListener();
  ensureNativeBrowserBoundsObserver();
  const state = getBrowserCanvasState();
  const sessionId = getBrowserCanvasVisibleSessionId();
  const shouldShow = !!(
    canvasOpen
    && isBrowserCanvasSurfaceActive()
     && state.active
     && sessionId
     && isBrowserCanvasInHouseProvider(state)
     && !isSettingsSurfaceVisible()
     && !nativeBrowserObscured
   );
  if (!shouldShow) {
    nativeBrowserLastBoundsKey = '';
    nativeBrowserAttachedSessionId = '';
    if (typeof api.detach === 'function') {
      try { await api.detach(); } catch {}
    } else {
      try { await api.setBounds?.({ x: 0, y: 0, width: 0, height: 0 }); } catch {}
    }
    return false;
  }
  const targetEl = getNativeBrowserBoundsElement();
  const rect = targetEl?.getBoundingClientRect?.();
  if (!rect || rect.width < 8 || rect.height < 8) {
    queueNativeBrowserSurfaceSync({ force: true });
    return false;
  }
  // The native WebContentsView is composited above the renderer, so a DOM
  // z-index cannot keep it from swallowing the panel's left-edge resize grip.
  // Reserve a few physical pixels for that grip in the native bounds.
  const resizeGutter = Math.min(
    NATIVE_BROWSER_RESIZE_HANDLE_GUTTER,
    Math.max(0, Math.floor(rect.width) - 8),
  );
  const bounds = {
    x: Math.round(rect.left + resizeGutter),
    y: Math.round(rect.top),
    width: Math.max(0, Math.round(rect.width - resizeGutter)),
    height: Math.round(rect.height),
  };
  const key = `${sessionId}:${String(state.activeNativeTabId || '').trim()}:${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}`;
  const profileId = getPreferredInHouseProfileId(state);
  const attachKey = `${sessionId}:${profileId}`;
  try {
    // Attach only when the session or selected profile changes. Re-attaching on
    // every render or resize would re-trigger a native state broadcast and
    // create an attach → state → render → attach echo loop. Bounds updates are
    // cheap and idempotent, so those run whenever the rect changes.
    if (nativeBrowserAttachedSessionId !== attachKey) {
      nativeBrowserAttachedSessionId = attachKey;
      await api.attach?.({
        sessionId,
        url: state.url || getBrowserCanvasRestoreHint(state).restoreUrl || 'about:blank',
        profile: profileId,
      });
    }
    if (key !== nativeBrowserLastBoundsKey || options.force === true) {
      nativeBrowserLastBoundsKey = key;
      await api.setBounds?.(bounds);
    }
    return true;
  } catch (err) {
    // Allow the next render/resize to retry a failed attach instead of leaving
    // a stale key that makes the detached view look permanently connected.
    if (nativeBrowserAttachedSessionId === attachKey) nativeBrowserAttachedSessionId = '';
    console.warn('[Prometheus] Native browser surface sync failed:', err);
    return false;
  }
}

export function normalizeBrowserAddressInput(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Enter a URL to open.');
  if (raw === 'about:blank') return raw;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try { parsed = new URL(withScheme); } catch {
    throw new Error('Enter a valid HTTP or HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('The in-app browser accepts only HTTP or HTTPS URLs.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }
  return parsed.href;
}

export function getDirectBrowserSessionId(state = getBrowserCanvasState()) {
  return String(subBrowserSid() || getCurrentChatModeSessionId() || state.sessionId || 'default').trim() || 'default';
}

export async function openDirectNativeBrowserSurface(options = {}) {
  const api = getNativeBrowserSurfaceApi();
  if (!api || typeof api.available !== 'function' || typeof api.attach !== 'function') return false;
  if (!(await api.available())) return false;

  const state = getBrowserCanvasState();
  const sessionId = getDirectBrowserSessionId(state);
  const inhouseProfile = getPreferredInHouseProfileId(state);
  const restoreHint = getBrowserCanvasRestoreHint(state);
  const requestedUrl = String(options.url || state.url || restoreHint.restoreUrl || 'about:blank').trim() || 'about:blank';
  if (requestedUrl === 'about:blank' && !String(state.title || '').trim()) state.title = 'New Tab';
  state.sessionId = sessionId;
  state.active = true;
  state.profileKind = 'inhouse';
  state.inhouseProfile = inhouseProfile;
  state.browserTarget = 'inhouse';
  state.profileLabel = 'Prometheus in-house browser';
  state.loading = false;
  state.lastError = '';
  state.statusLabel = requestedUrl === 'about:blank' ? 'New tab ready. Enter a URL to browse.' : 'Browser ready.';
  const sub = /^subagent_chat_/i.test(sessionId);
  upsertBrowserSessionRecord({
    sessionId,
    browserOwnerType: sub ? 'background' : 'main',
    browserLabel: sub ? 'Subagent' : 'Main Agent',
    active: true,
    url: requestedUrl,
    title: state.title,
    statusLabel: state.statusLabel,
    profileKind: 'inhouse',
    browserTarget: 'inhouse',
    profileLabel: state.profileLabel,
    inhouseProfile,
    timestamp: Date.now(),
  }, { copyToCanvas: true });
  setBrowserCanvasSurface('browser');
  try {
     const nativeState = await api.attach({ sessionId, url: requestedUrl, profile: inhouseProfile });
    if (nativeState && typeof nativeState === 'object') {
      applyNativeBrowserStateToCanvas(nativeState, state);
      announceNativeBrowserStateToGateway(nativeState, state, { immediate: true });
      state.url = String(nativeState.url || state.url || 'about:blank').trim();
      state.title = String(nativeState.title || state.title || '').trim();
      state.loading = nativeState.loading === true;
      state.lastError = String(nativeState.lastError || '').trim();
      state.statusLabel = state.lastError
        ? `Browser error: ${state.lastError}`
        : (state.loading ? 'In-house browser loading.' : state.statusLabel);
    }
    announceNativeBrowserStateToGateway({
      sessionId,
      attached: true,
      profile: state.inhouseProfile,
      url: state.url,
      title: state.title,
      tabs: state.nativeTabs,
      activeTabId: state.activeNativeTabId,
    }, state, { immediate: true });
    renderBrowserCanvasSurface();
    persistActiveChat();
    window.requestAnimationFrame?.(() => {
      const input = document.getElementById('browser-canvas-address-input');
      if (input && document.activeElement !== input) {
        input.focus({ preventScroll: true });
        input.select?.();
      }
    });
    return true;
  } catch (error) {
    state.lastError = String(error?.message || error || 'Could not open the in-app browser.').trim();
    state.statusLabel = `Browser error: ${state.lastError}`;
    renderBrowserCanvasSurface();
    persistActiveChat();
    showToast(state.lastError, 'error');
    return true;
  }
}

function openPrometheusBrowserLink(url, options = {}) {
  const run = nativeBrowserLinkOpenInFlight.catch(() => false).then(async () => {
    const address = normalizeBrowserAddressInput(url);
    const api = getNativeBrowserSurfaceApi();
    if (api && typeof api.available === 'function' && typeof api.attach === 'function' && await api.available()) {
      // Electron always uses the in-house partition for UI links, even when a
      // user-Chrome target is selected for agent tools. This does not touch or
      // close the extension-owned personal tab.
      return openDirectNativeBrowserSurface({ url: address });
    }

    const state = getBrowserCanvasState();
    const sessionId = getBrowserCanvasPrimarySessionId() || getDirectBrowserSessionId(state);
    if (!sessionId) throw new Error('No chat session is available for browser navigation.');
    if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) {
      showToast('Browser connection is reconnecting. Try again in a second.', 'info');
      return false;
    }
    returnBrowserCanvasToPrimarySession({ render: false, requestData: false });
    state.active = true;
    state.url = address;
    state.loading = true;
    state.lastError = '';
    state.statusLabel = `Opening ${address}`;
    setBrowserCanvasSurface('browser');
    renderBrowserCanvasSurface();
    wsSend({
      type: 'browser:link_open',
      sessionId,
      url: address,
      source: String(options.source || 'desktop-link'),
      lane: String(options.lane || 'prometheus'),
      timestamp: Date.now(),
    });
    return true;
  });
  nativeBrowserLinkOpenInFlight = run.catch(() => false);
  return run;
}

function ensureNativeBrowserBoundsObserver() {
  if (nativeBrowserBoundsObserver || typeof ResizeObserver === 'undefined') return;
  const targetEl = getNativeBrowserBoundsElement();
  if (!targetEl) return;
  nativeBrowserBoundsObserver = new ResizeObserver(() => queueNativeBrowserSurfaceSync());
  [
    targetEl,
    document.getElementById('browser-canvas-frame-wrap'),
    document.getElementById('browser-canvas-live-card'),
    document.getElementById('browser-canvas-layout'),
    document.getElementById('right-panel'),
    document.getElementById('canvas-panel'),
  ].filter(Boolean).forEach((element) => {
    try { nativeBrowserBoundsObserver.observe(element); } catch {}
  });
  window.addEventListener('resize', () => queueNativeBrowserSurfaceSync({ force: true }), { passive: true });
  // Only a scroll of the page or of an ancestor can move the browser stage. The
  // chat scroller fires every frame while a reply streams, and forcing a native
  // setBounds for each one cost a main-process round trip per frame (re-present
  // every tab view, then broadcast state back). Unchanged bounds dedupe by key.
  window.addEventListener('scroll', (event) => {
    const target = event.target;
    const stage = getNativeBrowserBoundsElement();
    if (stage && target && target !== document && typeof target.contains === 'function' && !target.contains(stage)) return;
    queueNativeBrowserSurfaceSync();
  }, { passive: true, capture: true });
  window.visualViewport?.addEventListener('resize', () => queueNativeBrowserSurfaceSync({ force: true }), { passive: true });
}

function ensureNativeBrowserSurfaceStateListener() {
  const api = getNativeBrowserSurfaceApi();
  if (!api || nativeBrowserStateUnsubscribe || typeof api.onState !== 'function') return;
  nativeBrowserStateUnsubscribe = api.onState((nativeState) => {
    if (!nativeState || typeof nativeState !== 'object') return;
    const sid = String(nativeState.sessionId || '').trim();
    if (!sid || sid !== getBrowserCanvasVisibleSessionId()) return;
    // Site permission requests for the tab on screen: a bar above the page;
    // the native page moves down under it.
    renderSitePermissionBar(nativeState.permissionPrompts, { onLayout: () => queueNativeBrowserSurfaceSync({ force: true }) });
    const state = getBrowserCanvasState();
    // Hiding the native view should not erase this session's browser context
    // while tabs still exist. Closing the last tab sends an empty tab list and
    // still makes the browser inactive.
    const nativeTabs = Array.isArray(nativeState.tabs) ? nativeState.tabs : [];
    const nextActive = nativeState.attached !== false
      || (state.active === true && nativeTabs.length > 0);
    const nextUrl = String(nativeState.url || state.url || '').trim();
    const nextTitle = String(nativeState.title || state.title || '').trim();
    const nextError = String(nativeState.lastError || '').trim();
    const nextStatus = nextError
      ? `Browser error: ${nextError}`
      : (nextActive
        ? (nativeState.loading ? 'In-house browser loading.' : 'In-house browser active.')
        : 'In-house browser idle.');
     const previousNativeTabsKey = JSON.stringify(state.nativeTabs || []);
     const previousActiveNativeTabId = String(state.activeNativeTabId || '').trim();
     applyNativeBrowserStateToCanvas(nativeState, state);
     const nextTabsKey = JSON.stringify(state.nativeTabs || []);
    announceNativeBrowserStateToGateway({ ...nativeState, active: nextActive }, state);
    // Skip churn when nothing meaningful changed — native state broadcasts fire on
    // every loading toggle, so avoid redundant render + persist cycles.
    const unchanged = state.active === nextActive
      && state.url === nextUrl
      && state.title === nextTitle
      && state.statusLabel === nextStatus
      && state.loading === (nativeState.loading === true)
      && state.lastError === nextError
      && previousActiveNativeTabId === String(nativeState.activeTabId || '').trim()
      && previousNativeTabsKey === nextTabsKey
      && state.profileKind === 'inhouse';
    if (unchanged) return;
     state.active = nextActive;
     state.profileKind = 'inhouse';
     state.browserTarget = 'inhouse';
     state.profileLabel = String(nativeState.profileLabel || state.profileLabel || 'Prometheus in-house browser').trim();
    state.url = nextUrl;
    state.title = nextTitle;
    state.loading = nativeState.loading === true;
    state.lastError = nextError;
    state.statusLabel = nextStatus;
    state.streamActive = false;
    state.streamTransport = 'native';
    state.updatedAt = Date.now();
    rememberBrowserCanvasRestorablePage(state.url, state.title, state);
    upsertBrowserSessionRecord({
      sessionId: sid,
      active: nextActive,
      url: state.url,
      title: state.title,
      statusLabel: state.statusLabel,
       profileKind: 'inhouse',
       browserTarget: 'inhouse',
       profileLabel: state.profileLabel,
       inhouseProfile: state.inhouseProfile,
      streamActive: false,
      nativeTabs: state.nativeTabs,
      activeNativeTabId: state.activeNativeTabId,
      timestamp: state.updatedAt,
    });
    renderBrowserCanvasSurface();
    persistActiveChat();
  });
}
window.openPrometheusBrowserLink = openPrometheusBrowserLink;
window.queueNativeBrowserSurfaceSync = queueNativeBrowserSurfaceSync;
