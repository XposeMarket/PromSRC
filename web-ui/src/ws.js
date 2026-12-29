/**
 * ws.js — F5 WebSocket Event Bus
 *
 * Replaces the 235-line if/else chain in the old connectWS().
 * Each page module registers its own handlers via wsEventBus.on().
 * connectWS() just connects, parses JSON, and dispatches.
 *
 * Usage:
 *   import { wsEventBus, connectWS } from './ws.js';
 *   wsEventBus.on('task_complete', (msg) => { ... });
 *   wsEventBus.on('team_*', (msg) => { ... });  // wildcard prefix
 *   connectWS();
 */

import { isReloadGuardActive, markReloadGuard, prepareServiceWorkerReload, requestAppReload } from './features/chat/app-reload-coordinator.js';

// ─── Event Bus ─────────────────────────────────────────────────

const _handlers = new Map();
const _prefixes = new Map();

function invokeWsHandler(fn, msg, type) {
  const report = (error) => console.error(`[WS] Error in '${type}' handler:`, error);
  try {
    // Observe async subscribers without delaying other exact/prefix listeners.
    const result = fn(msg);
    if (result && typeof result.then === 'function') Promise.resolve(result).catch(report);
  } catch (error) { report(error); }
}

export const wsEventBus = {
  on(type, fn) {
    if (type.endsWith('*')) {
      const prefix = type.slice(0, -1);
      if (!_prefixes.has(prefix)) _prefixes.set(prefix, new Set());
      _prefixes.get(prefix).add(fn);
    } else {
      if (!_handlers.has(type)) _handlers.set(type, new Set());
      _handlers.get(type).add(fn);
    }
  },

  off(type, fn) {
    if (type.endsWith('*')) {
      _prefixes.get(type.slice(0, -1))?.delete(fn);
    } else {
      _handlers.get(type)?.delete(fn);
    }
  },

  _dispatch(msg) {
    const type = msg.type;
    if (!type) return;

    const exact = _handlers.get(type);
    if (exact) exact.forEach(fn => invokeWsHandler(fn, msg, type));

    for (const [prefix, fns] of _prefixes) {
      if (type.startsWith(prefix)) {
        fns.forEach(fn => invokeWsHandler(fn, msg, `${prefix}*`));
      }
    }
  },
};

// ─── WebSocket Connection ──────────────────────────────────────

function buildWsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = new URL(`${proto}://${location.host}/ws`);
  try {
    const token = localStorage.getItem('pm_device_token');
    if (token) url.searchParams.set('pt', token);
  } catch {}
  return url.toString();
}

// ─── Reconnect state (exponential backoff + online awareness) ──
const _WS_BACKOFF_DELAYS = [1000, 2000, 4000, 8000, 16000, 30000]; // ms, capped at 30s
const _WS_CONNECT_TIMEOUT_MS = 10000;
const _WS_STALE_AFTER_MS = 35000;
const _WS_LIVENESS_CHECK_MS = 10000;
let _wsBackoffIdx = 0;
let _wsRecoveryUntil = 0;
let _wsFastRetries = 0;
let _wsReconnectTimer = null;
let _wsConnectTimer = null;
let _wsWaitingForOnline = false;
let _wsConnecting = false;
let _wsGeneration = 0;
let _wsLastResumeProbeAt = 0;
let _wsLastMessageAt = 0;
let _wsResumeGraceUntil = 0;
let _wsResumeGraceTimer = null;

function _wsNextDelay() {
  // Keep the normal first retry. A fast refusal during a restart should
  // not turn into a multi-second wait, or consume the long-outage backoff.
  if (_wsBackoffIdx === 1 && _wsFastRetries < 4 && Date.now() < _wsRecoveryUntil && document.visibilityState !== 'hidden') {
    _wsFastRetries++;
    return 400;
  }
  const d = _WS_BACKOFF_DELAYS[_wsBackoffIdx];
  _wsBackoffIdx = Math.min(_wsBackoffIdx + 1, _WS_BACKOFF_DELAYS.length - 1);
  return d;
}

function _wsResetBackoff() {
  _wsBackoffIdx = 0;
}

function _wsClearConnectTimer() {
  if (_wsConnectTimer) {
    clearTimeout(_wsConnectTimer);
    _wsConnectTimer = null;
  }
}

function _isCurrentWs(ws, generation) {
  return window.ws === ws && _wsGeneration === generation;
}

function _wsScheduleReconnect(customDelay = null) {
  if (_wsReconnectTimer) { clearTimeout(_wsReconnectTimer); _wsReconnectTimer = null; }
  if (_wsWaitingForOnline) return; // already waiting for network

  // If the browser reports offline, wait for the 'online' event instead of
  // hammering the server with failed reconnects every few seconds.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    _wsWaitingForOnline = true;
    wsEventBus._dispatch({ type: 'ws:waiting_for_network', timestamp: Date.now() });
    return;
  }

  const delay = customDelay != null && Number.isFinite(Number(customDelay))
    ? Math.max(0, Number(customDelay)) : _wsNextDelay();
  wsEventBus._dispatch({ type: 'ws:reconnecting', timestamp: Date.now(), delayMs: delay, attempt: _wsBackoffIdx });
  _wsReconnectTimer = setTimeout(() => {
    _wsReconnectTimer = null;
    if (!_wsConnecting) connectWS();
  }, delay);
}

export function connectWS(options = {}) {
  const force = options.force === true;
  const timeoutMs = Math.max(1000, Math.floor(Number(options.timeoutMs || _WS_CONNECT_TIMEOUT_MS) || _WS_CONNECT_TIMEOUT_MS));
  const current = window.ws;
  if (!force && current && current.readyState === WebSocket.OPEN) return current;
  if (!force && current && current.readyState === WebSocket.CONNECTING) return current;

  if (_wsReconnectTimer) { clearTimeout(_wsReconnectTimer); _wsReconnectTimer = null; }
  _wsClearConnectTimer();

  if (force && current && (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)) {
    try { current.close(4001, 'reconnect requested'); } catch {}
  }

  const generation = ++_wsGeneration;
  _wsConnecting = true;
  const ws = new WebSocket(buildWsUrl());
  window.ws = ws;

  _wsConnectTimer = setTimeout(() => {
    if (!_isCurrentWs(ws, generation)) return;
    wsEventBus._dispatch({ type: 'ws:timeout', timestamp: Date.now(), timeoutMs });
    try {
      ws.close(4000, 'connection timeout');
    } catch {
      _wsConnecting = false;
      _wsScheduleReconnect(0);
    }
  }, timeoutMs);

  let opened = false;
  ws.onopen = () => {
    if (!_isCurrentWs(ws, generation)) return;
    _wsConnecting = false;
    _wsClearConnectTimer();
    opened = true;
    _wsRecoveryUntil = 0;
    _wsFastRetries = 0;
    _wsResetBackoff();
    _wsLastMessageAt = Date.now();
    wsEventBus._dispatch({ type: 'ws:open', timestamp: Date.now() });
  };

  ws.onmessage = (e) => {
    if (!_isCurrentWs(ws, generation)) return;
    _wsLastMessageAt = Date.now();
    _wsResumeGraceUntil = 0;
    try {
      const msg = JSON.parse(e.data);
      wsEventBus._dispatch(msg);
    } catch (err) {
      console.error('[WS] Parse error:', err);
    }
  };

  ws.onclose = (event) => {
    if (!_isCurrentWs(ws, generation)) return;
    _wsConnecting = false;
    _wsClearConnectTimer();
    if (opened && [1006, 1012].includes(event?.code)) _wsRecoveryUntil = Date.now() + 5000;
    wsEventBus._dispatch({ type: 'ws:close', timestamp: Date.now(), code: event?.code, reason: event?.reason || '' });
    _wsScheduleReconnect();
  };

  ws.onerror = (event) => {
    if (!_isCurrentWs(ws, generation)) return;
    _wsConnecting = false;
    wsEventBus._dispatch({ type: 'ws:error', timestamp: Date.now(), message: event?.message || 'WebSocket error' });
    // onclose fires after onerror for WebSockets — no need to close manually.
  };

  return ws;
}

export function ensureWSConnected(options = {}) {
  const current = window.ws;
  if (current && current.readyState === WebSocket.OPEN) return current;
  if (current && current.readyState === WebSocket.CONNECTING) return current;
  return connectWS({ ...options, reconnectDelayMs: 0 });
}

function isMobileSurface() {
  if (document.body?.classList?.contains('pm-mobile-active')) return true;
  if (location.hash && String(location.hash).startsWith('#mobile')) return true;
  const path = String(location.pathname || '');
  if (path === '/mobile' || path.startsWith('/mobile/')) return true;
  try {
    const params = new URLSearchParams(location.search || '');
    if (params.get('source') === 'pwa' || params.get('pair')) return true;
    if (localStorage.getItem('pm_force_mobile') === '1') return true;
    if (localStorage.getItem('pm_device_token')) return true;
  } catch {}
  return false;
}

function probeWsOnResume() {
  if (!isMobileSurface()) return;
  const now = Date.now();
  if (now - _wsLastResumeProbeAt < 1000) return;
  _wsLastResumeProbeAt = now;
  const current = window.ws;
  const inboundAgeMs = _wsLastMessageAt > 0 ? now - _wsLastMessageAt : Number.POSITIVE_INFINITY;
  if (current && current.readyState === WebSocket.OPEN && inboundAgeMs <= _WS_STALE_AFTER_MS) {
    wsEventBus._dispatch({ type: 'ws:resume_probe_ok', timestamp: now });
    return;
  }
  if (current && current.readyState === WebSocket.OPEN) {
    // iOS suspends page timers in the background. A live socket can therefore
    // look stale on the first foreground tick, before its queued heartbeat is
    // delivered. Give it a full 10s heartbeat interval plus 2s jitter instead of creating a
    // visible reconnect on every ordinary app resume.
    _wsResumeGraceUntil = now + 12000;
    if (_wsResumeGraceTimer) clearTimeout(_wsResumeGraceTimer);
    _wsResumeGraceTimer = setTimeout(() => {
      _wsResumeGraceTimer = null;
      if (window.ws !== current || current.readyState !== WebSocket.OPEN) return;
      if (_wsLastMessageAt > now) return;
      wsEventBus._dispatch({ type: 'ws:stale', timestamp: Date.now(), inboundAgeMs: Date.now() - _wsLastMessageAt, source: 'resume' });
      connectWS({ force: true, timeoutMs: 6000, reconnectDelayMs: 0 });
    }, 12000);
    return;
  }
  ensureWSConnected({ timeoutMs: 6000 });
}

// readyState can remain OPEN after a mobile network handoff or an intermediary
// silently drops the route. The server sends gateway_heartbeat application
// frames every 10s; if none arrive, replace the socket instead of waiting for a
// close event that may never come.
const _wsLivenessTimer = setInterval(() => {
  if (document.visibilityState === 'hidden') return;
  const current = window.ws;
  if (!current || current.readyState !== WebSocket.OPEN || _wsLastMessageAt <= 0) return;
  const now = Date.now();
  if (now < _wsResumeGraceUntil) return;
  const inboundAgeMs = now - _wsLastMessageAt;
  if (inboundAgeMs <= _WS_STALE_AFTER_MS) return;
  wsEventBus._dispatch({ type: 'ws:stale', timestamp: now, inboundAgeMs, source: 'watchdog' });
  connectWS({ force: true, timeoutMs: 6000, reconnectDelayMs: 0 });
}, _WS_LIVENESS_CHECK_MS);
try { _wsLivenessTimer?.unref?.(); } catch {}

window.addEventListener('online', () => {
  _wsWaitingForOnline = false;
  _wsResetBackoff();
  ensureWSConnected({ timeoutMs: 6000 });
});
window.addEventListener('focus', probeWsOnResume);
window.addEventListener('pageshow', probeWsOnResume);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') probeWsOnResume();
});

function isMobileRoute() {
  return isMobileSurface();
}

async function prepareMobileReload() {
  if (!isMobileRoute()) return;
  await prepareServiceWorkerReload();
}

function reloadScopeId(msg = {}) {
  return String(msg?.batchId || msg?.notificationId || msg?.timestamp || msg?.reason || 'restart').trim();
}

// The guard format is owned by app-reload-coordinator.js so mobile-pwa.js and
// index.html read the same shape (a mismatch caused a double reload).
const isReloadPending = (scopeId) => isReloadGuardActive(scopeId);

wsEventBus.on('dev_reload_requested', (msg) => {
  const target = String(msg?.target || 'all').toLowerCase();
  const mobile = isMobileRoute();
  if (target && target !== 'all' && target !== 'web') {
    if (mobile && target !== 'mobile') return;
    if (!mobile && target !== 'desktop') return;
  }
  // A restart notification can be delivered again while the page is waiting
  // for its async session recovery to finish. A stable id makes the reload
  // idempotent across navigations, and the immediate ack prevents the gateway
  // from retrying the same notification on the next page load.
  const notificationId = String(msg?.notificationId || '').trim();
  if (notificationId) {
    wsSend({
      type: 'startup_notification_ack',
      notificationId,
      surface: mobile ? 'mobile' : 'web',
    });
  }
  // Collapse duplicate notifications from the same gateway restart while still
  // allowing a genuinely separate restart to request another reload immediately.
  // batchId identifies a restart batch; notificationId is the safe fallback.
  const scopeId = reloadScopeId(msg);
  if (isReloadPending(scopeId)) return;
  const id = notificationId || String(msg?.batchId || msg?.timestamp || msg?.reason || Date.now());
  const key = `prom_dev_reload_${id}`;
  try {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
  } catch {}
  const delayMs = Number.isFinite(Number(msg?.delayMs)) ? Math.max(250, Number(msg.delayMs)) : 900;
  // A service-worker update can emit controllerchange while this explicit
  // reload is being prepared. Share a cross-module guard so both paths do not
  // reload the PWA one after the other. The coordinator also waits while the
  // user is dictating or typing, so a restart cannot cut off a message.
  markReloadGuard(scopeId, delayMs + 15000);
  requestAppReload({ scopeId, reason: String(msg?.reason || ''), delayMs, prepare: prepareMobileReload });
});

export function wsSend(msg) {
  if (window.ws && window.ws.readyState === WebSocket.OPEN) {
    window.ws.send(JSON.stringify(msg));
  }
}

// Tell the gateway which sessions this window is actually viewing so it only
// streams per-token frames for those (structural frames always arrive). Before
// this, every window received and processed every token of every thread.
let _wsStreamFocusSent = '';
function _currentStreamFocusIds() {
  const ids = new Set();
  const add = (value) => { const id = String(value || '').trim(); if (id) ids.add(id); };
  if (!document.body?.classList?.contains('pm-mobile-active')) {
    add(window.activeChatSessionId);
    if (window.sideChatSplitOpen) add(window.activeSideChatId);
  }
  add(window.__pmChat?.activeSessionId);
  add(window.__pmVoice?.targetSessionId);
  try { (window.__promExtraStreamFocusSessionIds || []).forEach(add); } catch {}
  return [...ids].sort();
}
export function syncWsStreamFocus(force = false) {
  if (!(window.ws && window.ws.readyState === WebSocket.OPEN)) return;
  const ids = _currentStreamFocusIds();
  const key = ids.join('|');
  if (!force && key === _wsStreamFocusSent) return;
  _wsStreamFocusSent = key;
  try { window.ws.send(JSON.stringify({ type: 'focus_sessions', sessionIds: ids })); } catch {}
}
wsEventBus.on('ws:open', () => { _wsStreamFocusSent = ''; syncWsStreamFocus(true); });
// Session changes are event-driven. Voice/legacy callers retain a slow fallback
// only while this document is active. Keep existing subscriptions while suspended:
// dropping them would lose token deltas before a pane resumes.
let _wsStreamFocusTimer = null;
let _wsStreamFocusTimerMs = 0;
// Voice page (body.pm-mobile-voice-snap) gets a 2s fallback so streamed text and
// target switches land quickly; other visible views keep the 15s fallback.
function _wsStreamFocusIntervalMs() {
  return document.body?.classList?.contains('pm-mobile-voice-snap') ? 2000 : 15000;
}
function syncWsStreamFocusActivity() {
  if (document.hidden || window.__promSidePaneSuspended) {
    if (_wsStreamFocusTimer != null) clearInterval(_wsStreamFocusTimer);
    _wsStreamFocusTimer = null;
    _wsStreamFocusTimerMs = 0;
    return;
  }
  syncWsStreamFocus(false);
  const ms = _wsStreamFocusIntervalMs();
  if (_wsStreamFocusTimer != null && _wsStreamFocusTimerMs !== ms) {
    clearInterval(_wsStreamFocusTimer);
    _wsStreamFocusTimer = null;
  }
  if (_wsStreamFocusTimer == null) {
    _wsStreamFocusTimer = setInterval(() => syncWsStreamFocus(false), ms);
    _wsStreamFocusTimerMs = ms;
  }
}
window.syncWsStreamFocusActivity = syncWsStreamFocusActivity;
window.addEventListener('focus', syncWsStreamFocusActivity);
window.addEventListener('prometheus:chat-session-activated', syncWsStreamFocusActivity);
window.addEventListener('prometheus:pane-activity', syncWsStreamFocusActivity);
window.addEventListener('prometheus:side-chat-state', syncWsStreamFocusActivity);
document.addEventListener('visibilitychange', syncWsStreamFocusActivity);
syncWsStreamFocusActivity();
window.syncWsStreamFocus = syncWsStreamFocus;

// Expose on window
window.connectWS = connectWS;
window.ensureWSConnected = ensureWSConnected;
window.wsEventBus = wsEventBus;
