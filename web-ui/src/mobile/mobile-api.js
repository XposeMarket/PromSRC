import { assertSafeChatRequest } from '../features/chat/secret-format-guard.js';
// Mobile API shim — adapts Prometheus gateway endpoints into the shapes
// expected by mobile-pages.js. Keep this layer thin; do not put rendering here.

import { api } from '../api.js';
import { renderAgentPet, rememberAgentPets } from '../components/agent-pets.js';
import { API } from '../state.js';
import { presentChatError } from '../chat-error-presentation.js';
import { createChatHistoryClient } from '../features/chat/runtime/history-client.js';
import { MOBILE_STREAM_IDLE_TIMEOUT_MS, readChunkWithIdleTimeout, isMobileStreamStallError, classifyMobileStreamFailure } from './mobile-turn-lifecycle.js';

/* ---------------- pairing / device token ---------------- */
// All mobile fetches go through `mfetch()` below which automatically attaches
// the device token from localStorage. If a server rejects the token (401), we
// clear it and let the router redirect to #mobile/pair.

const PM_TOKEN_KEY = 'pm_device_token';
const PM_DEVICE_KEY = 'pm_device_id';
const PM_MOBILE_PAGE_CACHE_KEY = 'pm_mobile_page_data_v1';
const _mobilePageMemoryCache = new Map();
const _mobilePageRequests = new Map();

function _readMobilePageCacheStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PM_MOBILE_PAGE_CACHE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function _mobileGatewayCacheScope() {
  try {
    const gatewayId = String(window.__pmMobileActiveGatewayId || '').trim();
    if (gatewayId) return `gateway:${gatewayId}`;
    const pageOrigin = String(window.location?.origin || '').trim() || 'http://localhost';
    const rawOrigin = String(window.__pmMobileActiveGatewayOrigin || API || pageOrigin).trim();
    return `origin:${new URL(rawOrigin || pageOrigin, pageOrigin).origin}`;
  } catch {
    return 'gateway:current';
  }
}

function _mobilePageCacheId(key, scope = _mobileGatewayCacheScope()) {
  const logicalId = String(key || '').trim();
  return logicalId ? `${scope}::${logicalId}` : '';
}

export function getCachedMobilePageData(key, maxAgeMs = 300_000, scope = _mobileGatewayCacheScope()) {
  const id = _mobilePageCacheId(key, scope);
  if (!id) return null;
  const memory = _mobilePageMemoryCache.get(id);
  if (memory && Date.now() - Number(memory.savedAt || 0) <= maxAgeMs) return memory.value;
  const entry = _readMobilePageCacheStore()[id];
  if (!entry || Date.now() - Number(entry.savedAt || 0) > maxAgeMs) return null;
  _mobilePageMemoryCache.set(id, entry);
  return entry.value;
}

function _saveMobilePageData(key, value, scope = _mobileGatewayCacheScope()) {
  const logicalId = String(key || '').trim();
  const id = _mobilePageCacheId(logicalId, scope);
  if (!id || value == null) return value;
  const entry = { savedAt: Date.now(), value };
  _mobilePageMemoryCache.set(id, entry);
  try {
    const store = _readMobilePageCacheStore();
    if (logicalId === 'tasks' && Date.now() - Number(store[id]?.savedAt || 0) < 20_000) return value;
    store[id] = entry;
    const keys = Object.keys(store).sort((a, b) => Number(store[b]?.savedAt || 0) - Number(store[a]?.savedAt || 0));
    keys.slice(24).forEach((oldKey) => delete store[oldKey]);
    localStorage.setItem(PM_MOBILE_PAGE_CACHE_KEY, JSON.stringify(store));
  } catch {}
  return value;
}

function _invalidateMobilePageData(key, scope = _mobileGatewayCacheScope()) {
  const id = _mobilePageCacheId(key, scope);
  if (!id) return;
  _mobilePageMemoryCache.delete(id);
  try {
    const store = _readMobilePageCacheStore();
    delete store[id];
    localStorage.setItem(PM_MOBILE_PAGE_CACHE_KEY, JSON.stringify(store));
  } catch {}
}

function _coalesceMobilePageRequest(key, factory, scope = _mobileGatewayCacheScope()) {
  const id = _mobilePageCacheId(key, scope);
  const existing = _mobilePageRequests.get(id);
  if (existing) return existing;
  const request = Promise.resolve().then(factory).finally(() => {
    if (_mobilePageRequests.get(id) === request) _mobilePageRequests.delete(id);
  });
  _mobilePageRequests.set(id, request);
  return request;
}

export function getDeviceToken() { try { return localStorage.getItem(PM_TOKEN_KEY) || ''; } catch { return ''; } }
export function setDeviceToken(token, deviceId) {
  try {
    if (token) localStorage.setItem(PM_TOKEN_KEY, token);
    else localStorage.removeItem(PM_TOKEN_KEY);
    if (deviceId) localStorage.setItem(PM_DEVICE_KEY, deviceId);
    else if (!token) localStorage.removeItem(PM_DEVICE_KEY);
  } catch {}
}
export function clearDeviceToken() { setDeviceToken('', ''); }

function _buildUrl(path) {
  const base = String(window.__pmMobileActiveGatewayOrigin || API || '').replace(/\/+$/, '');
  return base + path;
}

function _mobileRequestToken() {
  try {
    const targetToken = String(window.__pmMobileActiveGatewayToken || '').trim();
    if (targetToken) return targetToken;
    // Never fall back to the phone's legacy/current-gateway grant while a
    // different gateway is active. Each remote target must receive only its
    // own paired-device credential.
    if (!_isCurrentMobileRequestTarget()) return '';
    return getDeviceToken();
  } catch {
    return getDeviceToken();
  }
}

function _isCurrentMobileRequestTarget() {
  try {
    const target = new URL(_buildUrl('/'), window.location.origin).origin;
    const current = new URL(String(API || '') || window.location.origin, window.location.origin).origin;
    return target === current;
  } catch {
    return true;
  }
}

function _assertMobileRequestTarget() {
  if (_isCurrentMobileRequestTarget()) return;

  // A remote target is valid only after the catalog has admitted it as an
  // execution-capable gateway and set the target-scoped pairing grant. This
  // keeps a stale/legacy catalog entry from silently sending work to an
  // arbitrary origin while allowing the paired Mac/desktop gateways to run
  // their own chats directly.
  let executionEnabled = false;
  let token = '';
  try {
    executionEnabled = window.__pmMobileActiveGatewayExecutionEnabled === true;
    token = _mobileRequestToken();
  } catch {}
  if (executionEnabled && token) return;

  const error = new Error(token
    ? 'Remote execution is not enabled for this gateway target. Refresh the gateway connection and try again.'
    : 'This gateway is not paired on this phone. Reconnect it before sending a message.');
  error.code = token ? 'REMOTE_EXECUTION_NOT_ENABLED' : 'GATEWAY_NOT_PAIRED';
  throw error;
}

export function buildMobileGatewayWsUrl(path, params = {}) {
  const token = _mobileRequestToken();
  _assertMobileRequestTarget();
  const base = String(window.__pmMobileActiveGatewayOrigin || API || '').replace(/\/+$/, '') || location.origin;
  const httpUrl = new URL(path, base);
  httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  if (token) httpUrl.searchParams.set('pt', token);
  for (const [key, value] of Object.entries(params || {})) {
    if (value == null || value === '') continue;
    httpUrl.searchParams.set(key, String(value));
  }
  return httpUrl.toString();
}

// Only ordinary, identical metadata reads share work. Never share cancellation,
// deadlines, writes, retries, pinned requests or recovery payloads.
const mobileReads = new Map();
const metadataReads = new Set(['/api/settings/agent-model-defaults', '/api/settings/provider', '/api/projects', '/api/extensions/catalog?kind=provider',
  '/api/settings/credentialed-model-providers', '/api/usage/limits', '/api/external-agents', '/api/external-agents/session-map']);
function invalidateMobileReads() { mobileReads.clear(); }
if (typeof window !== 'undefined') {
  for (const event of ['pm-model-changed', 'pm-device-revoked', 'pageshow', 'online']) {
    window.addEventListener?.(event, invalidateMobileReads);
  }
}
export async function mfetch(path, opts = {}) {
  assertSafeChatRequest(path, opts.body);
  if (!opts._pinnedGateway) _assertMobileRequestTarget();
  if (String(opts.method || 'GET').toUpperCase() !== 'GET') {
    invalidateMobileReads();
    try { return await dispatchMobileRequest(path, opts); } finally { invalidateMobileReads(); }
  }
  const metadata = metadataReads.has(path);
  if (Object.keys(opts).length || !(metadata || path === '/api/mobile/chat/runs?view=ids'
      || /^\/api\/sessions(?:\?|$|\/[^/]+\/context-(?:pressure|window)$)/.test(path))) {
    return dispatchMobileRequest(path, opts);
  }
  const cacheKey = () => JSON.stringify([_mobileGatewayCacheScope(), _buildUrl(path)]);
  const key = cacheKey();
  const token = _mobileRequestToken();
  let entry = mobileReads.get(key);
  if (!entry || entry.token !== token || entry.until <= Date.now()) {
    const pinned = { token, stillActive: () => key === cacheKey(), local: _isCurrentMobileRequestTarget(), base: new URL(_buildUrl('/'), window.location.origin) };
    const read = { token, until: Infinity, pending: dispatchMobileRequest(path, { _pinnedGateway: pinned }) };
    mobileReads.set(key, read);
    const drop = () => { if (mobileReads.get(key) === read) mobileReads.delete(key); };
    read.pending.then(data => {
      if (!metadata || !data || data.success === false || key !== cacheKey() || token !== _mobileRequestToken()) return drop();
      read.until = Date.now() + 900;
      setTimeout(drop, 900);
    }, drop);
    entry = read;
  }
  // Callers decorate session and provider data independently.
  const result = await entry.pending;
  return result == null ? result : JSON.parse(JSON.stringify(result));
}

async function dispatchMobileRequest(path, opts) {
  const method = String(opts.method || 'GET').trim().toUpperCase() || 'GET';
  const canRetryGatewayRestart = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const gatewayRestartAttempt = Math.max(0, Math.floor(Number(opts._gatewayRestartAttempt || 0) || 0));
  const pinned = opts._pinnedGateway;
  // Refresh a retry's grant only while its pinned gateway identity and URL still match.
  const refreshGrant = pinned && gatewayRestartAttempt > 0 && pinned.stillActive();
  if (refreshGrant) _assertMobileRequestTarget();
  const token = pinned && !refreshGrant ? pinned.token : _mobileRequestToken();
  const localAtDispatch = pinned ? pinned.local : _isCurrentMobileRequestTarget();
  const headers = new Headers(opts.headers || {});
  if (!headers.has('Content-Type') && opts.body && !(opts.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  if (token) headers.set('X-Pairing-Token', token);
  const timeoutMs = Math.max(1000, Math.floor(Number(opts.timeoutMs || 15000) || 15000));
  // A timeout is a budget for the whole read, not a fresh budget per retry.
  const deadline = Number(opts._gatewayDeadline) || Date.now() + timeoutMs;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    const err = new Error('Gateway request timed out. Prometheus may still be starting.');
    err.retryable = true;
    throw err;
  }
  const controller = new AbortController();
  const parentSignal = opts.signal;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), remainingMs);
  const { timeoutMs: _timeoutMs, signal: _signal, _gatewayRestartAttempt: _restartAttempt, _gatewayDeadline: _deadline, _pinnedGateway: _pinned, ...fetchOpts } = opts;
  let res;
  let text;
  try {
    res = await fetch(pinned ? new URL(path, pinned.base) : _buildUrl(path), { ...fetchOpts, headers, signal: controller.signal });
    // Body consumption remains inside the same abort deadline.
    text = await res.text();
  } catch (err) {
    if (parentSignal?.aborted) throw err;
    const isAbort = err?.name === 'AbortError';
    const out = new Error(isAbort
      ? 'Gateway request timed out. Prometheus may still be starting.'
      : (err?.message || 'Gateway request failed.'));
    out.cause = err;
    out.retryable = true;
    // During an Electron worker replacement the stable relay should normally
    // return a visible 503. A mobile browser can still surface a transient
    // network/CORS error while its prior preflight is being refreshed, so
    // retry only safe reads and never replay a chat/tool mutation.
    if (!parentSignal?.aborted && !isAbort && canRetryGatewayRestart && gatewayRestartAttempt < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * (gatewayRestartAttempt + 1), Math.max(0, deadline - Date.now()))));
      return mfetch(path, { ...opts, _gatewayRestartAttempt: gatewayRestartAttempt + 1, _gatewayDeadline: deadline });
    }
    throw out;
  } finally {
    clearTimeout(timeout);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
  if (res.status === 401 && localAtDispatch && token && token === getDeviceToken()) {
    // Ignore late failures from an older identity or another PC. Only the exact
    // rejected local grant may invalidate this phone's current primary pairing.
    clearDeviceToken();
    window.dispatchEvent(new Event('pm-device-revoked'));
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new Error(json?.error || `HTTP ${res.status}`);
    err.status = res.status; err.body = json;
    if (json?.code) err.code = String(json.code);
    if (typeof json?.retryable === 'boolean') err.retryable = json.retryable;
    const restarting = res.status === 503
      && (json?.code === 'GATEWAY_RESTARTING' || res.headers.get('X-Prometheus-Gateway-State') === 'restarting');
    if (restarting) {
      err.code = 'GATEWAY_RESTARTING';
      err.retryable = true;
      if (!parentSignal?.aborted && canRetryGatewayRestart && gatewayRestartAttempt < 8 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * (gatewayRestartAttempt + 1), Math.max(0, deadline - Date.now()))));
        return mfetch(path, { ...opts, _gatewayRestartAttempt: gatewayRestartAttempt + 1, _gatewayDeadline: deadline });
      }
    }
    throw err;
  }
  return json;
}

async function mfetchWithRetry(path, opts = {}, retry = {}) {
  const attempts = Math.max(1, Math.floor(Number(retry.attempts || 2) || 2));
  const delayMs = Math.max(100, Math.floor(Number(retry.delayMs || 500) || 500));
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await mfetch(path, opts);
    } catch (err) {
      lastErr = err;
      if (opts.signal?.aborted) break;
      const status = Number(err?.status || 0);
      const retryable = err?.retryable === false
        ? false
        : (err?.retryable === true || status === 408 || status === 429 || status >= 500);
      if (!retryable || attempt >= attempts - 1) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
  throw lastErr;
}

// Bind a queue operation (including uploads and read retries) to the gateway
// selected at the start. A route change must not redirect it or reuse its token.
export function pinMobileGatewayFetch(gatewayId) {
  if (!gatewayId || gatewayId !== window.__pmMobileActiveGatewayId) throw new Error('This chat’s gateway changed. Reopen the chat and retry.');
  _assertMobileRequestTarget();
  const token = _mobileRequestToken();
  if (!token) throw new Error('Pair this device before using the gateway queue.');
  const pinned = { token, local: _isCurrentMobileRequestTarget(), base: new URL(_buildUrl('/'), window.location.origin) };
  return (path, opts = {}) => {
    if (!path.startsWith('/api/') || new URL(path, pinned.base).origin !== pinned.base.origin) throw new Error('Invalid gateway API path.');
    return mfetch(path, { ...opts, _pinnedGateway: pinned });
  };
}

export async function mobileGatewayFetch(path, opts = {}) {
  return mfetch(path, opts);
}

// Persistent chat source operations intentionally return metadata only on
// mobile. Full snapshots remain on the gateway and are retrieved by the chat
// runtime when relevant; the phone does not turn its local cache into a second
// unbounded context store.
export function loadMobileChatResources(sessionId, query = '') {
  const sid = encodeURIComponent(String(sessionId || '').trim());
  const suffix = String(query || '').trim() ? `&q=${encodeURIComponent(String(query).trim())}` : '';
  return mfetch(`/api/sessions/${sid}/resources?limit=100${suffix}`);
}

export function loadMobileBrowserHistory(query = '', sessionId = '') {
  const queryValue = String(query || '').trim();
  const sid = String(sessionId || '').trim();
  const suffix = `${queryValue ? `&q=${encodeURIComponent(queryValue)}` : ''}${sid ? `&sessionId=${encodeURIComponent(sid)}` : ''}`;
  return mfetch(`/api/browser/history?limit=100${suffix}`);
}

export function saveMobileCurrentBrowserPage(sessionId, browserSessionId = sessionId) {
  const sid = encodeURIComponent(String(sessionId || '').trim());
  return mfetch(`/api/sessions/${sid}/resources/browser/current`, {
    method: 'POST',
    body: JSON.stringify({ browserSessionId: String(browserSessionId || sessionId || '').trim() }),
    timeoutMs: 30_000,
  });
}

export function attachMobileResource(sessionId, payload) {
  const sid = encodeURIComponent(String(sessionId || '').trim());
  return mfetch(`/api/sessions/${sid}/resources/attach`, {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function detachMobileResource(sessionId, resourceId) {
  const sid = encodeURIComponent(String(sessionId || '').trim());
  return mfetch(`/api/sessions/${sid}/resources/${encodeURIComponent(String(resourceId || '').trim())}`, { method: 'DELETE' });
}

export async function mobileGatewayTextFetch(path, opts = {}) {
  _assertMobileRequestTarget();
  const token = _mobileRequestToken();
  const headers = new Headers(opts.headers || {});
  if (!headers.has('Content-Type') && opts.body && !(opts.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  if (token) headers.set('X-Pairing-Token', token);
  const res = await fetch(_buildUrl(path), { ...opts, headers });
  if (res.status === 401 && token && _isCurrentMobileRequestTarget()) {
    clearDeviceToken();
    window.dispatchEvent(new Event('pm-device-revoked'));
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(text || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return text;
}

function _urlBase64ToUint8Array(value) {
  const padding = '='.repeat((4 - String(value || '').length % 4) % 4);
  const base64 = String(value || '').replace(/-/g, '+').replace(/_/g, '/') + padding;
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function _sameApplicationServerKey(left, right) {
  if (!left || !right) return true;
  const a = left instanceof Uint8Array ? left : new Uint8Array(left);
  const b = right instanceof Uint8Array ? right : new Uint8Array(right);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

async function _saveMobilePushSubscription(subscription) {
  const deviceName = navigator.userAgent.includes('iPhone') ? 'iPhone PWA' : navigator.userAgent.includes('iPad') ? 'iPad PWA' : 'Mobile PWA';
  return mfetch('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      subscription: subscription.toJSON ? subscription.toJSON() : subscription,
      deviceId: getDeviceToken(),
      deviceName,
    }),
  });
}

export async function reconcileMobileChatPushNotifications({ requestPermission = false, sendTest = false } = {}) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    throw new Error('Push notifications are not supported on this browser.');
  }
  let permission = Notification.permission;
  if (permission !== 'granted' && requestPermission) permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notification permission was not granted.');

  const reg = await navigator.serviceWorker.ready;
  try { await reg.update?.(); } catch {}
  const key = await mfetch('/api/push/public-key');
  const publicKey = String(key?.publicKey || '').trim();
  if (!publicKey) throw new Error('Push public key unavailable.');
  const applicationServerKey = _urlBase64ToUint8Array(publicKey);
  let subscription = await reg.pushManager.getSubscription();
  const subscribedKey = subscription?.options?.applicationServerKey;
  if (subscription && subscribedKey && !_sameApplicationServerKey(subscribedKey, applicationServerKey)) {
    if (window.__pmMobileActiveGatewayOrigin && new URL(window.__pmMobileActiveGatewayOrigin).origin !== location.origin) {
      throw new Error('Notifications here belong to another gateway. Open this gateway directly to enable its notifications.');
    }
    // The gateway's persisted VAPID key changed. A browser still reports the
    // old subscription as active, but that endpoint can no longer authenticate
    // deliveries, so rotate it without asking for notification permission again.
    try { await subscription.unsubscribe(); } catch {}
    subscription = null;
  }
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  }
  const saved = await _saveMobilePushSubscription(subscription);
  let test = null;
  if (sendTest) {
    test = await mfetch('/api/push/test', {
      method: 'POST',
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
    const delivery = test?.delivery;
    if (delivery && delivery.ok !== true) {
      throw new Error(String(delivery.error || 'Push delivery was rejected.'));
    }
  }
  return { ...saved, subscription, test };
}

export async function getMobilePushStatus() {
  const browserSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let permission = 'unsupported';
  try { permission = browserSupported ? Notification.permission : 'unsupported'; } catch {}
  let subscription = null;
  if (browserSupported) {
    try {
      const currentReg = await navigator.serviceWorker.getRegistration();
      await currentReg?.update?.();
      const reg = await navigator.serviceWorker.ready;
      subscription = await reg.pushManager.getSubscription();
    } catch {}
  }
  const endpoint = String(subscription?.endpoint || '').trim();
  const server = await mfetch(`/api/push/status${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ''}`).catch(() => null);
  return {
    browserSupported,
    permission,
    subscribed: !!subscription,
    registered: server?.currentSubscription?.registered === true,
    lastError: String(server?.currentSubscription?.lastError || ''),
    subscriptionCount: Number(server?.subscriptionCount || 0),
    server,
  };
}

export async function enableMobileChatPushNotifications() {
  return reconcileMobileChatPushNotifications({ requestPermission: true, sendTest: true });
}

export async function disableMobileChatPushNotifications() {
  let endpoint = '';
  try {
    const reg = await navigator.serviceWorker.ready;
    const subscription = await reg.pushManager.getSubscription();
    endpoint = subscription?.endpoint || '';
    if (subscription) await subscription.unsubscribe();
  } catch {}
  if (endpoint) {
    return mfetch('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    });
  }
  return { success: true, removed: false };
}

export async function loadMobileApprovals(status = 'pending') {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  const r = await mfetch(`/api/approvals${qs}`);
  return Array.isArray(r?.approvals) ? r.approvals : [];
}

export async function loadMobileQuestions(status = 'pending', sessionId = '') {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (sessionId) params.set('sessionId', String(sessionId));
  const qs = params.toString();
  const r = await mfetch(`/api/questions${qs ? `?${qs}` : ''}`);
  return Array.isArray(r?.questions) ? r.questions : [];
}

/** Aggregated items blocked on the user (GET /api/needs-you). */
export async function loadMobileNeedsYou() {
  return mfetch('/api/needs-you?history=1');
}

/** Cancels a pending Prometheus question through the same cancel endpoint chat uses. */
export async function cancelMobileQuestion(id) {
  return mfetch(`/api/questions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ resolvedBy: 'mobile' }) });
}

/** Answers a pending Prometheus question through the same submit endpoint chat uses. */
export async function submitMobileQuestion(id, answers = [], generalOther = '') {
  return mfetch(`/api/questions/${encodeURIComponent(id)}/submit`, {
    method: 'POST',
    body: JSON.stringify({ answers, generalOther, resolvedBy: 'mobile' }),
  });
}

export async function approveMobileApproval(id, grantScope = '', options = {}) {
  const scope = String(grantScope || '').trim();
  const source = String(options?.source || options?.resolvedBy || '').trim();
  const body = scope ? { grantScope: scope } : {};
  if (source) {
    body.source = source;
    body.resolvedBy = source;
  }
  return mfetch(`/api/approvals/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function denyMobileApproval(id, options = {}) {
  const source = String(options?.source || options?.resolvedBy || '').trim();
  return mfetch(`/api/approvals/${encodeURIComponent(id)}/deny`, {
    method: 'POST',
    body: JSON.stringify(source ? { source, resolvedBy: source } : {}),
  });
}

export async function loadMobileProcessRuns(limit = 100) {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const r = await mfetch(`/api/processes?limit=${encodeURIComponent(String(safeLimit))}`);
  return Array.isArray(r?.runs) ? r.runs : [];
}

export async function loadMobileProcessRunLog(runId, maxChars = 200000) {
  const id = encodeURIComponent(String(runId || ''));
  const safeMax = Math.max(1000, Math.min(1000000, Math.floor(Number(maxChars) || 200000)));
  return mfetch(`/api/processes/${id}/log?maxChars=${encodeURIComponent(String(safeMax))}`);
}

export async function rerunMobileProcessRun(runId) {
  return mfetch(`/api/processes/${encodeURIComponent(String(runId || ''))}/rerun`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function killMobileProcessRun(runId) {
  return mfetch(`/api/processes/${encodeURIComponent(String(runId || ''))}/kill`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function submitMobileProcessInput(runId, data) {
  return mfetch(`/api/processes/${encodeURIComponent(String(runId || ''))}/submit`, {
    method: 'POST',
    body: JSON.stringify({ data: String(data || '') }),
  });
}

export async function uploadMobileTextFile({ filename, content, signal }) {
  return mfetchWithRetry('/api/canvas/upload', {
    method: 'POST',
    body: JSON.stringify({ filename, content }),
    timeoutMs: 60000,
    signal,
  }, { attempts: 3, delayMs: 700 });
}

export async function uploadMobileBinaryFile({ filename, base64, mimeType, signal }) {
  return mfetchWithRetry('/api/canvas/upload-binary', {
    method: 'POST',
    body: JSON.stringify({ filename, base64, mimeType }),
    timeoutMs: 60000,
    signal,
  }, { attempts: 3, delayMs: 700 });
}

/* ---------------- pairing endpoints ---------------- */

export async function claimPairing({ code, deviceName, deviceFingerprint }) {
  return mfetch('/api/pairing/claim', {
    method: 'POST',
    body: JSON.stringify({ code, deviceName, deviceFingerprint }),
  });
}
export async function pollPairing(requestId, deviceFingerprint = '') {
  const headers = deviceFingerprint ? { 'X-Pairing-Device-Fingerprint': String(deviceFingerprint).slice(0, 120) } : undefined;
  return mfetch(`/api/pairing/poll/${encodeURIComponent(requestId)}`, headers ? { headers } : {});
}
export async function verifyPairingMe() {
  if (!getDeviceToken()) return null;
  try { return await mfetch('/api/pairing/me'); } catch { return null; }
}

export async function createVoiceInterruptionEvent(payload = {}) {
  throw new Error('The legacy voice-agent route was removed. Use OpenAI or xAI Realtime.');
}

// Streaming variant: POSTs with { stream: true } and consumes the SSE response,
// invoking onChunk(text) per sentence as the model generates the spokenReply.
// Returns a promise resolving with the full result payload from the `done` event.
export async function streamVoiceAgentInputMobile(payload = {}, onChunk) {
  throw new Error('The legacy voice-agent stream was removed. Use OpenAI or xAI Realtime.');
  /*
  const token = getDeviceToken();
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });
  if (token) headers.set('X-Pairing-Token', token);
  const body = JSON.stringify({
    ...(payload || {}),
    transcript: String(payload?.userInterruptionTranscript || payload?.transcript || '').trim(),
    source: String(payload?.source || 'mobile_voice_agent'),
    stream: true,
  });
  const res = await fetch(_buildUrl('/api/voice-agent/input'), { method: 'POST', headers, body });
  if (res.status === 401 && token) {
    clearDeviceToken();
    window.dispatchEvent(new Event('pm-device-revoked'));
    throw new Error('HTTP 401');
  }
  if (!res.ok || !res.body) throw new Error(`Voice agent stream failed (${res.status})`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let finalResult = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const rawEvent = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLine = rawEvent.split('\n').find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      const json = dataLine.slice(5).trim();
      if (!json) continue;
      let p = null;
      try { p = JSON.parse(json); } catch { continue; }
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'chunk' && p.text) {
        try { onChunk?.(String(p.text)); } catch {}
      } else if (p.type === 'done') {
        finalResult = p.result || null;
      } else if (p.type === 'error') {
        throw new Error(String(p.error || 'voice-agent stream error'));
      }
    }
  }
  return finalResult || {}; */
}

/* ---------------- helpers ---------------- */

function fmtAgo(value) {
  const ts = typeof value === 'number' ? value : new Date(value).getTime();
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function fmtDate(value) {
  if (!value) return null;
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleString();
  } catch { return null; }
}

function pickColor(name = '') {
  const n = String(name).toLowerCase();
  if (n.includes('brain')) return 'purple';
  if (n.includes('signal') || n.includes('radar') && n.includes('collector')) return 'green';
  if (n.includes('weekly') || n.includes('radar')) return 'orange';
  if (n.includes('telegram') || n.includes('chat')) return 'blue';
  return 'orange';
}

function pickEmoji(job) {
  const id = String(job.id || '').toLowerCase();
  const name = String(job.name || '').toLowerCase();
  if (id === 'brain_thought' || name.includes('thought')) return '🧠';
  if (id === 'brain_cleanup' || name.includes('cleanup')) return '🧹';
  if (id === 'brain_dream'   || name.includes('dream'))   return '💤';
  if (name.includes('collector') || name.includes('signal')) return '📡';
  if (name.includes('radar') || name.includes('opportunity')) return '🎯';
  if (name.includes('standup') || name.includes('team'))   return '';
  return '⏰';
}

/* ---------------- schedules ---------------- */

function _normalizeBrainJob(job, kind) {
  if (!job) return null;
  const enabled = job.enabled !== false;
  const running = job.running === true;
  const isThought = kind === 'thought';
  const isCleanup = kind === 'cleanup';
  const sessionId = String(job.lastOutputSessionId || job.last_output_session_id || '').trim() || null;
  return {
    id: isThought ? 'brain_thought' : (isCleanup ? 'brain_cleanup' : 'brain_dream'),
    kind: 'brain',
    brainType: kind,
    emoji: isThought ? '🧠' : (isCleanup ? '🧹' : '💤'),
    name: isThought ? 'Brain Thought' : (isCleanup ? 'Brain Cleanup' : 'Brain Dream'),
    color: 'purple',
    status: running ? 'running' : (enabled ? 'active' : 'disabled'),
    builtin: true,
    enabled,
    description: isThought
      ? 'Observes the last 6h of activity and writes a reflection.'
      : (isCleanup ? 'Second-pass memory cleanup after a Dream run.' : 'Nightly synthesis plus a second-pass memory cleanup 30m later.'),
    next: fmtDate(job.nextRun) || '—',
    last: fmtDate(job.lastRun) || 'Never',
    footLeft: isThought ? 'Every 6 hours' : (isCleanup ? 'After Brain Dream' : 'Nightly at 23:30 local, cleanup about 30m later'),
    footRight: isThought
      ? (job.todayCount !== undefined ? `Thoughts today: ${job.todayCount}` : '')
      : (isCleanup ? '' : (job.ranTonight ? 'Dream ran tonight: yes' : 'Dream ran tonight: not yet')),
    sessionId,
  };
}

function _normalizeCronJob(job) {
  const enabled = job.enabled !== false;
  const running = job.status === 'running';
  const paused = job.status === 'paused';
  const queued = job.status === 'queued';
  const subagentId = String(job.subagent_id || job.subagentId || '').trim() || null;
  const cron = String(job.cron || job.run_at || job.pattern || '').trim();
  const sessionId = String(job.last_output_session_id || job.lastOutputSessionId || '').trim() || null;
  return {
    id: job.id,
    kind: 'cron',
    emoji: pickEmoji(job),
    name: job.name || 'Schedule',
    color: pickColor(job.name),
    status: running ? 'running' : (!enabled ? 'disabled' : (paused ? 'paused' : (queued ? 'queued' : 'active'))),
    builtin: false,
    enabled,
    description: String(job.prompt || job.description || '').slice(0, 160),
    next: fmtDate(job.next_run || job.nextRun) || '—',
    last: fmtDate(job.last_run || job.lastRun) || 'Never',
    assignedTo: subagentId,
    cron,
    timezone: job.timezone || 'UTC',
    prompt: String(job.prompt || ''),
    deliveryChannel: job.delivery_channel || job.deliveryChannel || 'web',
    sessionId,
    lastResult: String(job.last_result || job.lastResult || '').trim(),
    queueReason: queued ? String(job.queue_reason || '').trim() : '',
    skillIds: Array.isArray(job.skillIds) ? job.skillIds.map(id => String(id || '').trim()).filter(Boolean) : [],
    contextRefs: Array.isArray(job.context_refs)
      ? job.context_refs
      : (Array.isArray(job.contextReferences) ? job.contextReferences : []),
    raw: job,
    footLeft: '',
    footRight: '',
  };
}

async function _resolveMobileScheduleSessionAvailability(items) {
  const rows = Array.isArray(items) ? items : [];
  const candidateIds = Array.from(new Set(rows
    .map((item) => String(item?.sessionId || '').trim())
    .filter(Boolean)));
  if (!candidateIds.length) return rows;

  const availability = new Map();
  await Promise.all(candidateIds.map(async (sessionId) => {
    try {
      const session = await loadMobileChatSession(sessionId, {
        historyLimit: 20,
        processLimit: 20,
        fullProcess: false,
      });
      const historyCount = Math.max(
        Number(session?.totalHistoryCount || 0) || 0,
        Array.isArray(session?.history) ? session.history.length : 0,
      );
      availability.set(sessionId, historyCount > 0);
    } catch (err) {
      // A 404 is authoritative: the scheduler points at a missing session.
      // Keep the link during transient gateway failures so a temporary network
      // problem does not erase a valid chat affordance from the cached card.
      availability.set(sessionId, Number(err?.status || 0) === 404 ? false : null);
    }
  }));

  return rows.map((item) => {
    const sessionId = String(item?.sessionId || '').trim();
    return availability.get(sessionId) === false
      ? { ...item, sessionId: null }
      : item;
  });
}

export async function loadMobileSchedules({ force = false } = {}) {
  const cacheScope = _mobileGatewayCacheScope();
  const cached = !force ? getCachedMobilePageData('schedules', 21_600_000, cacheScope) : null;
  if (cached) {
    const resolvedCached = await _resolveMobileScheduleSessionAvailability(cached);
    return _saveMobilePageData('schedules', resolvedCached, cacheScope);
  }
  return _coalesceMobilePageRequest('schedules', async () => {
  const [schedResult, brainResult] = await Promise.all([
    api('/api/schedules').catch(() => null),
    api('/api/brain/status').catch(() => null),
  ]);

  if (!schedResult && !brainResult) {
    const fallback = getCachedMobilePageData('schedules', 86_400_000, cacheScope);
    if (fallback) {
      const resolvedFallback = await _resolveMobileScheduleSessionAvailability(fallback);
      return _saveMobilePageData('schedules', resolvedFallback, cacheScope);
    }
  }

  const items = [];
  if (brainResult?.success) {
    const t = _normalizeBrainJob(brainResult.thought, 'thought');
    const d = _normalizeBrainJob(brainResult.dream,   'dream');
    const c = _normalizeBrainJob(brainResult.cleanup, 'cleanup');
    if (t) items.push(t);
    if (d) items.push(d);
    if (c) items.push(c);
  }
  if (schedResult?.success && Array.isArray(schedResult.schedules)) {
    for (const job of schedResult.schedules) items.push(_normalizeCronJob(job));
  }
  const resolvedItems = await _resolveMobileScheduleSessionAvailability(items);
  return _saveMobilePageData('schedules', resolvedItems, cacheScope);
  }, cacheScope);
}

export async function toggleSchedule(item, nextEnabled) {
  if (item.kind === 'brain') {
    const body = { [`${item.brainType}Enabled`]: !!nextEnabled };
    const result = await api('/api/brain/config', { method: 'PATCH', body: JSON.stringify(body) });
    _invalidateMobilePageData('schedules');
    return result;
  }
  const result = await api(`/api/schedules/${encodeURIComponent(item.id)}`, {
    method: 'PATCH', body: JSON.stringify({ enabled: !!nextEnabled }),
  });
  _invalidateMobilePageData('schedules');
  return result;
}

export async function runScheduleNow(item) {
  if (item.kind === 'brain') {
    if (item.brainType === 'cleanup') throw new Error('Brain Cleanup runs after Dream and cannot be run manually');
    return api('/api/brain/run', {
      method: 'POST', body: JSON.stringify({ type: item.brainType }),
    });
  }
  return api(`/api/schedules/${encodeURIComponent(item.id)}/run`, { method: 'POST' });
}

// item null = create (POST); otherwise update that cron schedule (PUT).
export async function updateMobileSchedule(item, fields) {
  if (item && item.kind !== 'cron') throw new Error('This schedule cannot be edited here');
  const result = await api(item ? `/api/schedules/${encodeURIComponent(item.id)}` : '/api/schedules', {
    method: item ? 'PUT' : 'POST',
    body: JSON.stringify(fields || {}),
  });
  _invalidateMobilePageData('schedules');
  return result;
}

export async function deleteMobileSchedule(item) {
  if (!item || item.kind !== 'cron') throw new Error('This schedule cannot be deleted here');
  const result = await api(`/api/schedules/${encodeURIComponent(item.id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ confirm: true }),
  });
  _invalidateMobilePageData('schedules');
  return result;
}

/* ---------------- teams ---------------- */

const MEMBER_COLORS = ['#2fae66','#c8851f','#d8473a','#a06bd6','#4a82d1','#ea6a1f'];
const MEMBER_AVATARS = ['🤖','👹','🍄','✨','🎯','🛰️'];

let _teamsCache = { scope: '', at: 0, list: null };

async function _fetchTeamsList(force = false) {
  const cacheScope = _mobileGatewayCacheScope();
  if (!force && _teamsCache.scope === cacheScope && _teamsCache.list && Date.now() - _teamsCache.at < 10_000) return _teamsCache.list;
  const diskCached = !force ? getCachedMobilePageData('teams_raw', 21_600_000, cacheScope) : null;
  if (diskCached) {
    _teamsCache = { scope: cacheScope, at: Date.now(), list: diskCached };
    return diskCached;
  }
  const r = await _coalesceMobilePageRequest('teams_raw', () => api('/api/teams'), cacheScope).catch(() => null);
  if (!r?.success) {
    const fallback = getCachedMobilePageData('teams_raw', 86_400_000, cacheScope);
    if (fallback) return fallback;
    throw new Error('Gateway unavailable. Reconnect to load teams.');
  }
  const list = (r?.success && Array.isArray(r.teams)) ? r.teams : [];
  _teamsCache = { scope: cacheScope, at: Date.now(), list };
  return _saveMobilePageData('teams_raw', list, cacheScope);
}

export function invalidateTeamsCache(cacheScope = _mobileGatewayCacheScope()) {
  if (_teamsCache.scope === cacheScope) _teamsCache = { scope: '', at: 0, list: null };
  _invalidateMobilePageData('teams_raw', cacheScope);
}

export async function loadMobileTeams({ force = false } = {}) {
  const list = await _fetchTeamsList(force);
  return list.map(t => ({
    id: t.id,
    name: t.name || t.id,
    agents: Array.isArray(t.subagentIds) ? t.subagentIds.length : 0,
    roster: t,
    leadId: (Array.isArray(t.subagentIds) && t.subagentIds[0]) || t.id,
    crewIds: Array.isArray(t.subagentIds) ? t.subagentIds.slice(1, 6) : [],
    running: t.running === true,
    lastRunAt: t.lastRunAt || 0,
    emoji: _teamEmoji(t),
  }));
}

// Readable fallback when an agent has no display name loaded yet:
// "tt_planner_mux03hty" -> "tt planner" (drops the random id suffix).
function _memberFallbackName(id) {
  const raw = String(id || '').trim();
  const parts = raw.split('_').filter(Boolean);
  if (parts.length > 1 && /^[a-z0-9]{6,}$/i.test(parts[parts.length - 1]) && /\d/.test(parts[parts.length - 1])) parts.pop();
  return parts.join(' ') || raw;
}

function _memberDisplayName(id) {
  const cached = getCachedMobilePageData('subagents', 86_400_000, _mobileGatewayCacheScope());
  const hit = Array.isArray(cached) ? cached.find((a) => a && a.id === id) : null;
  return String(hit?.name || '').trim() || _memberFallbackName(id);
}

// "team" is a legacy placeholder value some teams were created with; never
// render it as text in the house slot.
function _teamEmoji(t) {
  const e = String(t?.emoji || '').trim();
  return !e || e.toLowerCase() === 'team' ? '' : e;
}

function _normalizeTeam(t) {
  if (!t) return null;
  const subagentIds = Array.isArray(t.subagentIds) ? t.subagentIds : [];
  const lastRunAt = Math.max(
    Number(t.lastRunAt || 0),
    Number(t.lastActivityAt || 0),
    Number(t.manager?.lastReviewAt || 0),
  ) || 0;
  const purpose = String(t.purpose || t.mission || t.teamContext || t.description || '').trim();
  const currentTask = String(t.currentFocus || t.currentTask || '').trim();
  return {
    id: t.id,
    name: t.name || t.id,
    emoji: _teamEmoji(t),
    leadId: subagentIds[0] || t.id,
    subagents: subagentIds.length,
    totalRuns: t.totalRuns || 0,
    runsDone: t.recentRunsDone ?? Math.min(t.totalRuns || 0, 7),
    runsTotal: t.recentRunsTotal ?? 7,
    paused: t.manager?.paused === true,
    members: [
      { id: 'manager', name: 'Manager', color: '#7d6bd6', avatar: renderAgentPet('manager', { size: 22 }) },
      ...subagentIds.slice(0, 5).map((id, i) => ({
        id,
        name: _memberDisplayName(id),
        color: MEMBER_COLORS[i % MEMBER_COLORS.length],
        avatar: renderAgentPet(id, { size: 22 }),
      })),
    ],
    purpose:     purpose || 'No purpose set yet.',
    currentTask: currentTask || 'No current task.',
    lastRun:     lastRunAt ? (fmtAgo(lastRunAt) || fmtDate(lastRunAt)) : 'Never',
    memberStates: 'No member state updates yet.',
    dispatches:   'No active dispatches.',
    workspace:    t.workspaceFileCount ? `${t.workspaceFileCount} files` : 'No workspace files yet.',
  };
}

export async function loadMobileTeamDetail(teamId, { force = false } = {}) {
  // Warm the agents cache so member chips show display names (Rhea, Lyra)
  // instead of raw ids. Best effort; a miss falls back to a cleaned id.
  await loadMobileSubagents().catch(() => null);
  const list = await _fetchTeamsList(force);
  return _normalizeTeam(list.find(t => t.id === teamId));
}

export async function startTeamRun(teamId) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/start`, { method: 'POST' });
}
export async function pauseTeam(teamId) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/pause`, { method: 'POST' });
}
export async function resumeTeam(teamId) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/resume`, { method: 'POST' });
}
export async function triggerTeamReview(teamId) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/manager/trigger`, { method: 'POST' });
}
async function deleteRosterItem(collection, id) {
  const scope = _mobileGatewayCacheScope();
  const result = await api(`/api/${collection}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  _invalidateMobilePageData('subagents', scope);
  _invalidateMobilePageData('schedules', scope);
  invalidateTeamsCache(scope);
  return result;
}
export const deleteTeam = id => deleteRosterItem('teams', id);
export const deleteRosterAgent = id => deleteRosterItem('agents', id);
export async function loadTeamRoomState(teamId) {
  const r = await api(`/api/teams/${encodeURIComponent(teamId)}/room-state`).catch(() => null);
  if (!r?.success) return null;
  return r.roomState || null;
}

export async function loadTeamRuns(teamId, limit = 30) {
  const r = await api(`/api/teams/${encodeURIComponent(teamId)}/runs?limit=${limit}`).catch(() => null);
  if (!r?.success) return { runs: [], roomState: null };
  return { runs: Array.isArray(r.runs) ? r.runs : [], roomState: r.roomState || null };
}

export async function loadTeamChat(teamId, limit = 80) {
  const r = await mfetch(`/api/teams/${encodeURIComponent(teamId)}/chat?limit=${limit}`, { timeoutMs: 12000 });
  if (!r?.success) throw new Error(r?.error || 'Failed to load team chat');
  return Array.isArray(r.messages) ? r.messages : [];
}

export async function postTeamChat(teamId, text) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/chat`, {
    method: 'POST',
    body: JSON.stringify({ message: text, role: 'user' }),
  });
}

export async function loadTeamChatStreamReplay(teamId, after = 0) {
  const qs = Number(after || 0) > 0 ? `?after=${encodeURIComponent(Math.floor(Number(after)))}` : '';
  const r = await mfetch(`/api/teams/${encodeURIComponent(teamId)}/chat/stream${qs}`, { timeoutMs: 12000 }).catch(() => null);
  if (!r?.success) return { active: false, stream: null, events: [] };
  return {
    active: r.active === true,
    stream: r.stream || null,
    events: Array.isArray(r.events) ? r.events : [],
  };
}

export function streamTeamChat(teamId, { message, signal }, handlers = {}) {
  const ctrl = new AbortController();
  if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  _assertMobileRequestTarget();
  const token = _mobileRequestToken();
  const url = _buildUrl(`/api/teams/${encodeURIComponent(teamId)}/chat/stream`);
  const cb = (name, ...args) => { try { handlers[name]?.(...args); } catch (e) { console.error('[team stream]', name, e); } };
  const toChatStreamError = (err) => {
    if (err?.name === 'AbortError') return err;
    const raw = String(err?.message || err || '').trim();
    const normalized = new Error(/terminated|load failed|failed to fetch|networkerror/i.test(raw)
      ? 'Connection dropped. The team may still be working; reopening this chat will recover the latest state.'
      : (raw || 'Team chat stream failed.'));
    normalized.cause = err;
    normalized.mobileStreamDisconnected = /terminated|load failed|failed to fetch|networkerror/i.test(raw);
    return normalized;
  };

  (async () => {
    let res;
    try {
      const connectingEvent = { type: 'ui_preflight', message: 'Connecting to Prometheus...' };
      cb('onEvent', connectingEvent);
      cb('onInfo', connectingEvent.message);
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream',
          ...(token ? { 'X-Pairing-Token': token } : {}),
        },
        body: JSON.stringify({ message }),
        signal: ctrl.signal,
      });
    } catch (err) {
      cb('onError', toChatStreamError(err));
      cb('onDone');
      return;
    }
    if (!res.ok || !res.body) {
      cb('onError', new Error(`Team chat HTTP ${res.status}`));
      cb('onDone');
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let gotFinal = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          let evt; try { evt = JSON.parse(dataLines.join('\n')); } catch { continue; }
          cb('onEvent', evt);
          switch (evt.type) {
            case 'token':          if (evt.text) cb('onToken', String(evt.text)); break;
            case 'thinking_delta': if (evt.thinking || evt.text) cb('onThinking', String(evt.thinking || evt.text), { source: String(evt.source || '') }); break;
            case 'thinking':
            case 'agent_thought': {
              const thought = String(evt.thinking || evt.text || '').trim();
              if (thought) cb('onThought', thought, evt);
              break;
            }
            case 'info':
            case 'heartbeat':      if (evt.message || evt.state) cb('onInfo', String(evt.message || evt.state)); break;
            case 'progress_state': cb('onProgressState', evt); break;
            case 'tool_call':      cb('onToolCall', evt); break;
            case 'tool_result':    cb('onToolResult', evt); break;
            case 'tool_progress':  cb('onToolProgress', evt); break;
            case 'final':          gotFinal = true; cb('onFinal', String(evt.text || evt.reply || ''), evt); cb('onDone'); return;
            case 'done':
              if (!gotFinal && evt.reply) cb('onFinal', String(evt.reply), evt);
              cb('onDone');
              return;
            case 'error':
              cb('onError', new Error(String(evt.message || 'Team chat error')));
              cb('onDone');
              return;
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') cb('onError', toChatStreamError(err));
    } finally {
      cb('onDone');
    }
  })();

  return { abort: () => ctrl.abort() };
}

/* ---------------- workspace / memory / tasks / voice ---------------- */

export async function loadTeamWorkspace(teamId) {
  const r = await api(`/api/teams/${encodeURIComponent(teamId)}/workspace`).catch(() => null);
  if (!r?.success) return { files: [], tree: null, workspacePath: '' };
  return { files: r.files || [], tree: r.tree || null, workspacePath: r.workspacePath || '' };
}

export async function loadTeamWorkspaceFile(teamId, relpath) {
  const filename = encodeURIComponent(relpath.split('/').pop() || 'file');
  return api(`/api/teams/${encodeURIComponent(teamId)}/workspace/${filename}?relpath=${encodeURIComponent(relpath)}`);
}

export async function loadMemoryGraph() {
  return api('/api/memory/graph').catch(() => null);
}

/* ---------------- subagents ---------------- */

// Subagent identity is a pixel pet (web-ui/src/components/agent-pets.js). The emoji list is gone.


function _subagentStatus(agent) {
  if (agent?.liveStartedAt || agent?.lastRun?.inProgress) return 'running';
  if (agent?.isTeamMember) return 'team';
  if (agent?.cronSchedule) return 'scheduled';
  if (agent?.lastRun?.finishedAt) return 'idle';
  return 'idle';
}

export async function loadMobileSubagents({ force = false } = {}) {
  const cacheScope = _mobileGatewayCacheScope();
  const cached = !force ? getCachedMobilePageData('subagents', 21_600_000, cacheScope) : null;
  if (cached) return cached;
  const r = await _coalesceMobilePageRequest('subagents', () => api('/api/agents', { timeoutMs: 8000 }), cacheScope).catch(() => null);
  if (!r) {
    const fallback = getCachedMobilePageData('subagents', 86_400_000, cacheScope);
    if (fallback) return fallback;
  }
  const rawAgents = Array.isArray(r?.agents) ? r.agents : [];
  rememberAgentPets(rawAgents);
  // Match desktop: hide default and synthetic shells; show team members with a badge instead.
  const agents = rawAgents.filter(a => !a.default && !a.isSynthetic);
  const normalized = agents.map((a, idx) => {
    const avatar = renderAgentPet(a, { size: 22 });
    const color = '';
    return {
      id: a.id,
      name: a.name || a.id,
      description: String(a.description || '').trim(),
      model: a.model || '',
      effectiveModel: a.effectiveModel || '',
      effectiveModelSource: a.effectiveModelSource || '',
      reasoningEffort: a.reasoning_effort || a.reasoning || '',
      avatar,
      color,
      pet: a.pet || null,
      status: _subagentStatus(a),
      lastRunAt: Math.max(a.liveStartedAt || 0, a.lastRun?.finishedAt || 0, a.lastRun?.startedAt || 0) || null,
      isTeamMember: a.isTeamMember === true,
      cronSchedule: a.cronSchedule || null,
      voice: (a.voice && typeof a.voice === 'object') ? a.voice : null,
      tools: Array.isArray(a.allowed_tools) ? a.allowed_tools : [],
      mcpServers: Array.isArray(a.mcp_servers) ? a.mcp_servers : [],
      raw: a,
    };
  });
  return _saveMobilePageData('subagents', normalized, cacheScope);
}

export async function loadMobileSubagentDetail(agentId, { force = false } = {}) {
  const list = await loadMobileSubagents({ force });
  return list.find(a => a.id === agentId) || null;
}

export async function loadSubagentSystemPrompt(agentId) {
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/agent-md`).catch(() => null);
  return String(r?.content || '');
}

export async function loadSubagentMemory(agentId) {
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/memory-md`).catch(() => null);
  return { content: String(r?.content || ''), exists: r?.exists === true };
}

export async function loadSubagentHeartbeat(agentId) {
  const [status, md] = await Promise.all([
    api(`/api/heartbeat/agents/${encodeURIComponent(agentId)}`).catch(() => null),
    api(`/api/agents/${encodeURIComponent(agentId)}/heartbeat-md`).catch(() => null),
  ]);
  return {
    status: status || null,
    markdown: String(md?.content || ''),
  };
}

/** force: an explicit "Tick now" runs even when the heartbeat's run gate would skip. */
export async function tickSubagentHeartbeat(agentId, { force = true } = {}) {
  return api(`/api/heartbeat/agents/${encodeURIComponent(agentId)}/tick`, { method: 'POST', body: JSON.stringify({ force }) });
}

/** Saves a subagent heartbeat's run gate (null = Always). */
export async function saveSubagentHeartbeatGate(agentId, precheck) {
  return api(`/api/heartbeat/agents/${encodeURIComponent(agentId)}`, { method: 'PUT', body: JSON.stringify({ precheck }) });
}

export async function loadSubagentRuns(agentId, limit = 30) {
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/runs?limit=${limit}`).catch(() => null);
  return Array.isArray(r?.runs) ? r.runs : [];
}

export async function loadSubagentRunDetail(agentId, taskId) {
  return api(`/api/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(taskId)}`);
}

export async function sendSubagentRunRecovery(agentId, taskId, message, attachmentPreviews = [], options = {}) {
  return api(`/api/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(taskId)}/recovery`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      attachmentPreviews: Array.isArray(attachmentPreviews) ? attachmentPreviews : [],
    }),
    timeoutMs: 300000,
    signal: options?.signal,
  });
}

export async function loadSubagentChat(agentId, limit = 100) {
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/chat?limit=${limit}`).catch(() => null);
  return Array.isArray(r?.messages) ? r.messages : [];
}

export async function loadSubagentChatStreamReplay(agentId, after = 0) {
  const qs = Number(after || 0) > 0 ? `?after=${encodeURIComponent(Math.floor(Number(after)))}` : '';
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/chat/stream${qs}`).catch(() => null);
  if (!r?.success) return { active: false, stream: null, events: [] };
  return {
    active: r.active === true,
    stream: r.stream || null,
    events: Array.isArray(r.events) ? r.events : [],
  };
}

export async function loadSubagentContextRefs(agentId) {
  const r = await api(`/api/agents/${encodeURIComponent(agentId)}/context-refs`).catch(() => null);
  return Array.isArray(r?.refs) ? r.refs : [];
}

export async function spawnSubagentTask(agentId, task, timeoutMs = 180000) {
  return api(`/api/agents/${encodeURIComponent(agentId)}/spawn`, {
    method: 'POST',
    body: JSON.stringify({ task, timeoutMs }),
  });
}

// POST /api/agents/{id}/chat/stream — streams SSE events. Mirrors `streamChat()` shape.
export function streamSubagentChat(agentId, { message, signal, ...extra }, handlers = {}) {
  const ctrl = new AbortController();
  if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  _assertMobileRequestTarget();
  const token = _mobileRequestToken();
  const url = _buildUrl(`/api/agents/${encodeURIComponent(agentId)}/chat/stream`);
  const cb = (name, ...args) => { try { handlers[name]?.(...args); } catch (e) { console.error('[subagent stream]', name, e); } };
  let activeRuntimeId = '';
  let streamFinished = false;
  const finishOnce = () => {
    if (streamFinished) return;
    streamFinished = true;
    cb('onDone');
  };

  (async () => {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream',
          ...(token ? { 'X-Pairing-Token': token } : {}),
        },
        body: JSON.stringify({ message, timeoutMs: 300000, ...(extra || {}) }),
        signal: ctrl.signal,
      });
    } catch (err) {
      cb('onError', err);
      finishOnce();
      return;
    }
    if (!res.ok || !res.body) {
      let detail = '';
      try {
        const raw = await res.text();
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            detail = parsed?.error || parsed?.message || raw;
          } catch {
            detail = raw;
          }
        }
      } catch {}
      cb('onError', new Error(detail ? `Chat HTTP ${res.status}: ${detail}` : `Chat HTTP ${res.status}`));
      finishOnce();
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let gotFinal = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data: ')) continue;
          let evt; try { evt = JSON.parse(line.slice(6)); } catch { continue; }
          if (evt?.type === 'runtime_registered' && evt.runtimeId) activeRuntimeId = String(evt.runtimeId);
          cb('onEvent', evt);
          switch (evt.type) {
            case 'token':         if (evt.text) cb('onToken', String(evt.text)); break;
            case 'thinking_delta':if (evt.thinking || evt.text) cb('onThinking', String(evt.thinking || evt.text), { source: String(evt.source || '') }); break;
            case 'thinking':
            case 'agent_thought': {
              const thought = String(evt.thinking || evt.text || '').trim();
              if (thought) cb('onThought', thought, evt);
              break;
            }
            case 'info':
            case 'heartbeat':     if (evt.message) cb('onInfo', String(evt.message)); break;
            case 'voice_milestone': if (evt.text) cb('onVoiceMilestone', evt); break;
            case 'tool_call':     cb('onToolCall', evt); break;
            case 'tool_result':   cb('onToolResult', evt); break;
            case 'final':         gotFinal = true; cb('onFinal', String(evt.text || evt.content || ''), evt); finishOnce(); return;
            case 'done':
              if (!gotFinal && evt.reply) cb('onFinal', String(evt.reply), evt);
              finishOnce(); return;
            case 'error':         cb('onError', new Error(String(evt.message || 'Chat error'))); finishOnce(); return;
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') cb('onError', err);
    } finally {
      finishOnce();
    }
  })();

  return {
    abort: () => {
      const runtimeId = String(activeRuntimeId || '').trim();
      if (runtimeId) {
        mfetch('/api/mobile/commands/stop', {
          method: 'POST',
          body: JSON.stringify({ id: runtimeId, source: 'mobile_subagent_stream_abort' }),
        }).catch(() => {});
      }
      ctrl.abort();
    },
  };
}

function _withTimeout(promise, fallback, timeoutMs = 3500) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);
}

function _nonMainAuditEntry(e) {
  const aid = String(e?.agentId || '').toLowerCase();
  if (aid && aid !== 'main' && aid !== 'unknown') return true;
  const sid = String(e?.sessionId || '');
  return /^(team_|task_|bg_|proposal_|cron_|schedule_|meta_)/i.test(sid);
}

function _titleCaseRun(value) {
  return String(value || 'Agent Run')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function _agentNameFromAudit(entry) {
  const aid = String(entry?.agentId || '').trim();
  if (aid && aid.toLowerCase() !== 'main' && aid.toLowerCase() !== 'unknown') return aid;
  const sid = String(entry?.sessionId || '').trim();
  if (sid.startsWith('team_dispatch_')) return sid.replace(/^team_dispatch_/, '').replace(/_\d+$/, '');
  if (sid.startsWith('team_coord_')) return sid.replace(/^team_coord_/, '').replace(/_\d+$/, '');
  if (sid.startsWith('meta_coordinator_')) return sid.replace(/^meta_coordinator_/, '').replace(/_\d+$/, '');
  if (sid.startsWith('proposal_')) return 'proposal_executor';
  if (sid.startsWith('cron_job_') || sid.startsWith('schedule_')) return 'scheduled_task';
  if (sid.startsWith('task_') || sid.startsWith('bg_')) return 'background_task';
  return aid || sid || 'agent';
}

function _runKindFromAudit(entry) {
  const sid = String(entry?.sessionId || '');
  const aid = String(entry?.agentId || '');
  if (sid.startsWith('brain_dream_')) return 'Brain Dream';
  if (sid.startsWith('brain_thought_')) return 'Brain Thought';
  if (sid.startsWith('brain_')) return 'Brain Run';
  if (sid.startsWith('team_dispatch_')) return `Subagent: ${_titleCaseRun(sid.replace(/^team_dispatch_/, '').replace(/_\d+$/, ''))}`;
  if (sid.startsWith('team_coord_')) return `${_titleCaseRun(sid.replace(/^team_coord_/, '').replace(/_\d+$/, ''))} Team Manager`;
  if (sid.startsWith('meta_coordinator_')) return `${_titleCaseRun(sid.replace(/^meta_coordinator_/, '').replace(/_\d+$/, ''))} Meta Coordinator`;
  if (sid.startsWith('proposal_')) return 'Proposal';
  if (sid.startsWith('cron_job_') || sid.startsWith('schedule_') || aid === 'scheduled_task') return 'Scheduled Task';
  if (sid.startsWith('task_') || sid.startsWith('bg_') || aid === 'background_task') return 'Background Task';
  if (aid === 'team_coordinator') return 'Team Manager';
  if (aid === 'meta_coordinator') return 'Meta Coordinator';
  return 'Agent Run';
}

function _auditRunStatus(tools) {
  const list = Array.isArray(tools) ? tools : [];
  if (list.some((t) => String(t?.approvalStatus || '').toLowerCase() === 'pending')) return 'running';
  if (list.some((t) => String(t?.approvalStatus || '').toLowerCase() === 'rejected' || t?.error)) return 'failed';
  return 'complete';
}

function _groupAuditRuns(entries) {
  const runs = new Map();
  for (const entry of (Array.isArray(entries) ? entries : []).filter(_nonMainAuditEntry)) {
    const sid = String(entry?.sessionId || '').trim();
    const key = sid || `${_agentNameFromAudit(entry)}:${String(entry?.timestamp || '').slice(0, 13)}`;
    if (!runs.has(key)) {
      runs.set(key, {
        key,
        sessionId: sid,
        agentId: _agentNameFromAudit(entry),
        kind: _runKindFromAudit(entry),
        startedAt: entry?.timestamp || '',
        endedAt: entry?.timestamp || '',
        tools: [],
      });
    }
    const run = runs.get(key);
    run.tools.push(entry);
    if (entry?.timestamp && (!run.startedAt || entry.timestamp < run.startedAt)) run.startedAt = entry.timestamp;
    if (entry?.timestamp && (!run.endedAt || entry.timestamp > run.endedAt)) run.endedAt = entry.timestamp;
  }
  return [...runs.values()]
    .map((run) => ({
      ...run,
      status: _auditRunStatus(run.tools),
      lastTool: run.tools.slice().sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))[0]?.toolName || '',
    }))
    .sort((a, b) => String(b.endedAt || '').localeCompare(String(a.endedAt || '')));
}

function _isRegularChatMemoryNode(node) {
  const text = `${node?.id || ''} ${node?.sourceType || ''} ${node?.sourcePath || ''} ${node?.label || ''}`.toLowerCase();
  if (/memory\/files|memory_note|note|file|document|workspace|skill|project/.test(text)) return false;
  return /\b(chat|session|conversation|transcript)\b/.test(text) || /audit\/chats|sessions\//.test(text);
}

function _recentMemoryItems(graph, limit = 3) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  return nodes
    .filter((node) => !_isRegularChatMemoryNode(node))
    .sort((a, b) => Date.parse(b?.timestamp || 0) - Date.parse(a?.timestamp || 0))
    .slice(0, limit)
    .map((node) => ({
      id: String(node?.id || ''),
      title: String(node?.label || node?.title || node?.sourcePath || 'Memory'),
      type: String(node?.sourceTypeLabel || node?.sourceType || 'Memory'),
      sourcePath: String(node?.sourcePath || ''),
      timestamp: String(node?.timestamp || ''),
      summary: String(node?.summary || ''),
      degree: Number(node?.degree || 0),
    }));
}

export async function loadMobileMoreSummary() {
  const [models, tools, goals, audit, memory] = await Promise.all([
    _withTimeout(api('/api/hub/models/overview?range=all', { timeoutMs: 4500 }), null, 4800),
    _withTimeout(api('/api/hub/tools/overview?range=30d', { timeoutMs: 4500 }), null, 4800),
    _withTimeout(api('/api/hub/goals', { timeoutMs: 3500 }), null, 3800),
    _withTimeout(api('/api/audit-log?limit=80&offset=0&nonMainOnly=1', { timeoutMs: 4500 }), null, 4800),
    _withTimeout(api('/api/memory/graph', { timeoutMs: 3000 }).catch(() => null), null, 3300),
  ]);
  const goalList = Array.isArray(goals?.goals) ? goals.goals.slice() : [];
  goalList.sort((a, b) => Date.parse(b?.updatedAt || b?.completedAt || b?.createdAt || 0) - Date.parse(a?.updatedAt || a?.completedAt || a?.createdAt || 0));
  const auditRuns = _groupAuditRuns(audit?.entries || []);
  return {
    hub: {
      models: models?.stats || {},
      tools: tools?.stats || {},
      latestGoal: goalList[0] || null,
      goalsCount: goalList.length,
    },
    audit: { runs: auditRuns.slice(0, 3), total: auditRuns.length },
    memory: {
      stats: memory?.stats || { nodes: 0, edges: 0 },
      recent: _recentMemoryItems(memory, 3),
    },
  };
}

export async function loadMobileHubOverview() {
  // First paint is intentionally limited to the two compact analytics calls
  // actually visible in the profile. Goals, skill curation, and the richer
  // token endpoint can each be much slower on an established workspace.
  const [models, tools] = await Promise.all([
    _withTimeout(api('/api/hub/models/overview?range=all', { timeoutMs: 3500 }), null, 3800),
    _withTimeout(api('/api/hub/tools/overview?range=30d', { timeoutMs: 3500 }), null, 3800),
  ]);
  // The model overview already carries the per-day model-token series. Build
  // a complete six-month calendar from it immediately; sparse raw records
  // must not collapse the calendar into stretched rectangles.
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
  sixMonthsAgo.setHours(0, 0, 0, 0);
  const tokensByDate = new Map((Array.isArray(models?.daily) ? models.daily : []).map((row) => [
    String(row?.date || ''), Math.max(0, Number(row?.tokens ?? row?.count ?? 0)),
  ]));
  const fallbackDaily = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (const day = new Date(sixMonthsAgo); day <= today; day.setDate(day.getDate() + 1)) {
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const tokens = tokensByDate.get(date) || 0;
    fallbackDaily.push({ date, tokens, count: tokens });
  }
  const fallbackPeakTokens = fallbackDaily.reduce((peak, row) => Math.max(peak, row.tokens), 0);
  const activityStats = {
    ...(models?.stats || {}),
    totalTokens: Number(models?.stats?.totalTokens || models?.stats?.total || 0),
    peakTokens: fallbackPeakTokens,
    activeDays: Number(models?.stats?.activeDays || fallbackDaily.filter((row) => row.tokens > 0).length),
  };
  return {
    models: models?.stats || {},
    modelDaily: Array.isArray(models?.daily) ? models.daily : [],
    topModels: Array.isArray(models?.topModels) ? models.topModels : [],
    tools: tools?.stats || {},
    toolDaily: Array.isArray(tools?.daily) ? tools.daily : [],
    topTools: Array.isArray(tools?.topTools) ? tools.topTools : [],
    tokenActivity: {
      daily: fallbackDaily,
      stats: activityStats,
    },
    goals: [],
    goalsLoaded: false,
    goalCounts: {},
    skills: [],
    curator: { suggestions: [], activity: [], pending: 0, quarantined: 0, appliedActivity: 0, observedActivity: 0 },
  };
}

export async function loadMobileHubGoals() {
  const goals = await api('/api/hub/goals', { timeoutMs: 20_000 });
  const list = Array.isArray(goals?.goals) ? goals.goals.slice() : [];
  list.sort((a, b) => Date.parse(b?.updatedAt || b?.completedAt || b?.createdAt || 0) - Date.parse(a?.updatedAt || a?.completedAt || a?.createdAt || 0));
  return list;
}

export async function applyMobileSkillCuratorSuggestion(id) {
  return api(`/api/hub/skills/review/${encodeURIComponent(id)}/apply`, {
    method: 'POST',
    body: '{}',
    timeoutMs: 30000,
  });
}

export async function denyMobileSkillCuratorSuggestion(id) {
  return api(`/api/hub/skills/review/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    body: '{}',
    timeoutMs: 30000,
  });
}

export async function loadMobileAuditRuns(limit = 100) {
  const safeLimit = Math.max(20, Math.min(300, Math.floor(Number(limit) || 100)));
  const audit = await api(`/api/audit-log?limit=${encodeURIComponent(safeLimit)}&offset=0&nonMainOnly=1`, { timeoutMs: 7000 });
  return _groupAuditRuns(audit?.entries || []);
}

export async function loadMobileMemoryOverview() {
  const graph = await loadMemoryGraph();
  return {
    stats: graph?.stats || { nodes: 0, edges: 0 },
    nodes: Array.isArray(graph?.nodes) ? graph.nodes : [],
    edges: Array.isArray(graph?.edges) ? graph.edges : [],
    recent: _recentMemoryItems(graph, 30),
  };
}

export async function loadMobileProposals(status = 'pending') {
  const filter = String(status || 'pending');
  const r = await api(`/api/proposals?status=${encodeURIComponent(filter)}`);
  return r?.success && Array.isArray(r.proposals) ? r.proposals : [];
}

export async function loadMobileProposal(id) {
  return api(`/api/proposals/${encodeURIComponent(id)}`);
}

export async function approveMobileProposal(id) {
  return api(`/api/proposals/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: '{}',
  });
}

export async function denyMobileProposal(id) {
  return api(`/api/proposals/${encodeURIComponent(id)}/deny`, {
    method: 'POST',
    body: '{}',
  });
}

// Finished history is windowed by the gateway (?finished=N): unfinished work always
// arrives in full, finished rows newest-first, with exact finished totals saved
// under 'tasks-meta' for the tab counts. The Tasks page grows N on "Show more".
export const MOBILE_FINISHED_TASK_PAGE = 60;
const MOBILE_FINISHED_TASK_MAX = 2000;

function _bgTaskListMeta(response, requested) {
  // Older gateways ignore ?finished and return every task without totals.
  if (typeof response?.finishedTotal !== 'number' || !response?.finishedCounts || typeof response.finishedCounts !== 'object') {
    return { windowed: false, finishedWindow: requested };
  }
  return {
    windowed: true,
    finishedWindow: Number(response.finishedWindow) || requested,
    finishedTotal: response.finishedTotal,
    finishedCounts: response.finishedCounts,
    hasMoreFinished: response.hasMoreFinished === true,
  };
}

export function getCachedBgTasksMeta(maxAgeMs = 21_600_000) {
  return getCachedMobilePageData('tasks-meta', maxAgeMs);
}

export async function loadBgTasks({ force = false, finished = MOBILE_FINISHED_TASK_PAGE } = {}) {
  const requested = Math.max(1, Math.min(MOBILE_FINISHED_TASK_MAX, Math.floor(Number(finished) || MOBILE_FINISHED_TASK_PAGE)));
  const cacheScope = _mobileGatewayCacheScope();
  if (!force) {
    const cached = getCachedMobilePageData('tasks', 8_000, cacheScope);
    const meta = getCachedMobilePageData('tasks-meta', 8_000, cacheScope);
    if (cached && (!meta?.windowed || Number(meta.finishedWindow || 0) >= requested)) return cached;
  }
  return _coalesceMobilePageRequest(`tasks:${requested}`, async () => {
    const r = await api(`/api/bg-tasks?mobile=1&finished=${requested}`, { timeoutMs: 9000 });
    if (!r?.success || !Array.isArray(r.tasks)) throw new Error(r?.error || 'Invalid tasks response');
    _saveMobilePageData('tasks-meta', _bgTaskListMeta(r, requested), cacheScope);
    return _saveMobilePageData('tasks', r.tasks, cacheScope);
  }, cacheScope);
}

export async function loadBgTaskDetail(taskId) {
  return api(`/api/bg-tasks/${encodeURIComponent(taskId)}`);
}

export async function loadBgTaskEvidence(taskId) {
  const r = await api(`/api/bg-tasks/${encodeURIComponent(taskId)}/evidence`).catch(() => null);
  return r?.success && Array.isArray(r.entries) ? r.entries : [];
}

export async function sendBgTaskMessage(taskId, message) {
  return api(`/api/bg-tasks/${encodeURIComponent(taskId)}/message`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
}

export async function runBgTaskAction(taskId, action) {
  if (action === 'delete') {
    return api(`/api/bg-tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
    });
  }
  return api(`/api/bg-tasks/${encodeURIComponent(taskId)}/${encodeURIComponent(action)}`, {
    method: 'POST',
  });
}

export async function loadVoiceStatus() {
  const registry = await mfetch('/api/voice/providers').catch(() => null);
  const providers = Array.isArray(registry?.providers) ? registry.providers : [];
  const defaults = registry?.defaults && typeof registry.defaults === 'object' ? registry.defaults : {};
  const selectedId = String(defaults.provider || '').trim();
  const selected = providers.find((provider) => String(provider?.id || '') === selectedId) || providers[0] || null;
  const selectedProtocol = String(selected?.protocol || '').trim();
  const selectedConnected = selected?.connected === true;
  return {
    registry: { providers, defaults },
    // Keep the established mobile status shape while making connected state
    // authoritative from the realtime provider registry.
    realtime: {
      configured: selectedConnected,
      provider: selected?.id || '',
      protocol: selectedProtocol,
      model: defaults.model || selected?.defaultModel || '',
      voice: defaults.voice || selected?.defaultVoice || '',
    },
    voice: {
      providers,
      defaults,
      sttProviders: providers.map((provider) => ({ id: provider.id, label: provider.label || provider.id, configured: provider.connected === true })),
      ttsProviders: providers.map((provider) => ({ id: provider.id, label: provider.label || provider.id, configured: provider.connected === true })),
      voiceCatalogs: Object.fromEntries(providers.map((provider) => [provider.id, Array.isArray(provider.voices) ? provider.voices : []])),
    },
    providers,
  };
}

export async function transcribeVoiceAudio({ provider, audioBase64, mimeType, filename, language }) {
  return mfetch('/api/voice/transcribe', {
    method: 'POST',
    body: JSON.stringify({ provider, audioBase64, mimeType, filename, language }),
  });
}


export async function saveTeamContextReference(teamId, title, body) {
  return api(`/api/teams/${encodeURIComponent(teamId)}/context-references`, {
    method: 'POST',
    body: JSON.stringify({ title, body }),
  });
}

/* ---------------- chat (SSE streaming) ---------------- */

export const MOBILE_CHAT_SESSION_ID = 'mobile_default';

export function createMobileChatSessionId() {
  const rand = Math.random().toString(36).slice(2, 8);
  return `mobile_${Date.now().toString(36)}_${rand}`;
}

function _normalizeSessionSummary(s) {
  return {
    id: String(s?.id || '').trim(),
    channel: String(s?.channel || 'web').trim() || 'web',
    title: String(s?.title || s?.preview || s?.id || 'New chat').trim() || 'New chat',
    preview: String(s?.preview || s?.title || '').trim(),
    messageCount: Number(s?.messageCount || 0),
    createdAt: Number(s?.createdAt || Date.now()),
    lastMessageAt: Number(s?.lastMessageAt || s?.lastActiveAt || s?.updatedAt || s?.createdAt || Date.now()),
    lastActiveAt: Number(s?.lastActiveAt || s?.updatedAt || Date.now()),
    lastAssistantAt: Number(s?.lastAssistantAt || 0) || null,
    pinnedAt: Number(s?.pinnedAt || 0) || null,
    // Server drag rank. Dropping it made every refreshed list fall back to
    // recency alone, so a pinned or regular drag reverted on the next fetch.
    sidebarOrder: s?.sidebarOrder != null && s?.sidebarOrder !== '' && Number.isFinite(Number(s.sidebarOrder)) ? Number(s.sidebarOrder) : null,
    // Project membership is attached by the gateway list routes. Keep it so the
    // drawer can file a project chat under its project only (and never also in
    // the plain chat list while the cached project list is still stale).
    projectId: String(s?.projectId || '').trim() || null,
    projectName: String(s?.projectName || '').trim() || null,
    executionDeviceId: String(s?.executionDeviceId || s?.computer?.id || ''),

    computerName: String(s?.computerName || ''),
    settledAt: Number(s?.settledAt || 0) || null,
    settled: s?.settled === true || Number(s?.settledAt || 0) > 0,
    mobileLastReadAt: Number(s?.mobileLastReadAt || 0) || null,
    mobileUnread: s?.mobileUnread === true,
    activeRun: s?.activeRun === true,
    needsYou: s?.needsYou === true,
    attentionReason: s?.attentionReason || null,
    chatModelRoute: s?.chatModelRoute && typeof s.chatModelRoute === 'object' ? s.chatModelRoute : null,
    // Drawer provider logo source (the model that answered last). Dropping it
    // made logos vanish on every paged drawer refresh after the first paint.
    lastModel: s?.lastModel && typeof s.lastModel === 'object' && String(s.lastModel.providerId || '').trim()
      ? { providerId: String(s.lastModel.providerId).trim(), model: String(s.lastModel.model || '').trim() }
      : null,
    lastOrigin: s?.lastOrigin && typeof s.lastOrigin === 'object' ? {
      channel: String(s.lastOrigin.channel || '').trim(),
      surface: String(s.lastOrigin.surface || '').trim() || undefined,
      device: String(s.lastOrigin.device || '').trim() || undefined,
      label: String(s.lastOrigin.label || '').trim() || undefined,
    } : null,
    voiceRoom: s?.voiceRoom && typeof s.voiceRoom === 'object' ? s.voiceRoom : null,
    externalImport: s?.externalImport && typeof s.externalImport === 'object' ? {
      version: Number(s.externalImport.version || 1) || 1,
      source: s.externalImport.source && typeof s.externalImport.source === 'object' ? {
        provider: String(s.externalImport.source.provider || '').trim(),
        adapter: String(s.externalImport.source.adapter || '').trim(),
        sourceLabel: String(s.externalImport.source.sourceLabel || '').trim(),
        sourceAccountId: String(s.externalImport.source.sourceAccountId || '').trim() || undefined,
      } : null,
      continuation: String(s.externalImport.continuation || 'prometheus'),
      sourceResume: String(s.externalImport.sourceResume || 'unsupported'),
      importedAt: Number(s.externalImport.importedAt || 0) || 0,
    } : null,
  };
}

export async function createMobileChatSession(sessionId, { title = 'New Chat' } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Session id required');
  // Set while a new chat is meant for another computer. Refused there means no chat, never one here instead.
  const computer = window.__pmMobileNewChatComputer || undefined;
  const made = await mfetch('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ id: sid, channel: 'mobile', title, computer }),
  });
  // An older Prometheus does not know this and makes an ordinary chat.
  if (computer && made?.session?.computer !== computer) throw new Error('Update Prometheus on the main computer first.');
  window.__pmMobileNewChatComputer = '';
  return made;
}

export async function createMobileProject(name, workspacePath = '', request = mfetch) {
  const projectName = String(name || '').trim();
  if (!projectName) throw new Error('Project name required');
  // A folder on another computer is { computer, folder }.
  const folder = workspacePath && typeof workspacePath === 'object' ? workspacePath : String(workspacePath || '').trim();
  return request('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: projectName, ...(folder ? { workspacePath: folder } : {}) }),
  });
}

/** Update a project's Instructions and/or linked folder (folder '' unlinks). */
export async function updateMobileProject(projectId, updates = {}, request = mfetch) {
  const pid = String(projectId || '').trim();
  if (!pid) throw new Error('Project id required');
  return request(`/api/projects/${encodeURIComponent(pid)}`, { method: 'PATCH', body: JSON.stringify(updates) });
}

export async function createMobileProjectChatSession(projectId, { title = 'New Chat' } = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) throw new Error('Project id required');
  return mfetch(`/api/projects/${encodeURIComponent(pid)}/sessions`, {
    method: 'POST',
    body: JSON.stringify({ title, isOnboarding: false }),
  });
}

// Moves an EXISTING chat into a project (leaves any other project). Membership only.
export async function attachMobileSessionToProject(projectId, sessionId, request = mfetch) {
  const pid = String(projectId || '').trim();
  const sid = String(sessionId || '').trim();
  if (!pid) throw new Error('Project id required');
  if (!sid) throw new Error('Session id required');
  return request(`/api/projects/${encodeURIComponent(pid)}/sessions/attach`, {
    method: 'POST',
    body: JSON.stringify({ sessionId: sid }),
  });
}

// Removes project membership only. The chat is kept (deleteChat=false).
export async function detachMobileSessionFromProject(projectId, sessionId, request = mfetch) {
  const pid = String(projectId || '').trim();
  const sid = String(sessionId || '').trim();
  if (!pid) throw new Error('Project id required');
  if (!sid) throw new Error('Session id required');
  return request(`/api/projects/${encodeURIComponent(pid)}/sessions/${encodeURIComponent(sid)}?deleteChat=false`, {
    method: 'DELETE',
  });
}

export async function resolveMobileVoiceRoom(participants = []) {
  return mfetch('/api/voice-rooms/resolve', {
    method: 'POST',
    body: JSON.stringify({ participants }),
  });
}

export async function appendMobileVoiceRoomTranscript(sessionId, entry = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Voice Room session id required');
  return mfetch(`/api/voice-rooms/${encodeURIComponent(sid)}/transcript`, {
    method: 'POST',
    body: JSON.stringify(entry),
  });
}

const MOBILE_SESSION_PAGE_SIZE = 20;
function _normalizeSessionPageResponse(r, { scope = 'all', limit = MOBILE_SESSION_PAGE_SIZE, offset = 0 } = {}) {
  const sessions = Array.isArray(r?.sessions) ? r.sessions.map(_normalizeSessionSummary).filter(s => s.id) : [];
  const safeLimit = Math.max(1, Math.floor(Number(r?.limit || limit) || limit));
  const safeOffset = Math.max(0, Math.floor(Number(r?.offset || offset) || offset));
  const total = Math.max(safeOffset + sessions.length, Math.floor(Number(r?.total || sessions.length) || sessions.length));
  return {
    scope: String(scope || 'all').trim(),
    sessions,
    total,
    limit: safeLimit,
    offset: safeOffset,
    hasMore: r?.hasMore === true || safeOffset + sessions.length < total,
  };
}

export async function loadMobileSessionPage({ limit = MOBILE_SESSION_PAGE_SIZE, offset = 0, state = 'active' } = {}) {
  const requestedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || MOBILE_SESSION_PAGE_SIZE)));
  const requestedOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const params = new URLSearchParams({
    scope: 'all',
    limit: String(requestedLimit),
    offset: String(requestedOffset),
    includeAutomated: '1',
    state: ['active', 'settled', 'all'].includes(String(state)) ? String(state) : 'active',
  });
  const [r, runStatus] = await Promise.all([
    mfetch(`/api/sessions?${params.toString()}`),
    loadMobileChatRunStatuses().catch(() => null),
  ]);
  const page = _normalizeSessionPageResponse(r, { scope: 'all', limit: requestedLimit, offset: requestedOffset });
  const activeSessionIds = new Set(
    (Array.isArray(runStatus?.activeSessionIds) ? runStatus.activeSessionIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );
  const activeRunKnown = Array.isArray(runStatus?.activeSessionIds);
  page.activeSessionIds = activeRunKnown ? activeSessionIds : null;
  page.sessions = page.sessions.map((session) => ({
    ...session,
    activeRun: session.activeRun === true || activeSessionIds.has(String(session.id || '')),
    activeRunKnown,
  }));
  return page;
}

// Pinned chats are intentionally loaded through a server-side filtered page.
// They may be far beyond the first page of the unified session timeline, so a
// drawer render must not infer the pinned section from whichever 20 chats were
// loaded for the ordinary list.
export async function loadMobilePinnedSessions({ state = 'active' } = {}) {
  const safeState = ['active', 'settled', 'all'].includes(String(state)) ? String(state) : 'active';
  const params = new URLSearchParams({
    scope: 'all',
    limit: '200',
    offset: '0',
    includeAutomated: '1',
    state: safeState,
    pinned: '1',
  });
  const r = await mfetch(`/api/sessions?${params.toString()}`);
  return _normalizeSessionPageResponse(r, { scope: 'all', limit: 200, offset: 0 }).sessions
    .filter((session) => Number(session?.pinnedAt || 0) > 0);
}

export async function loadMobileSessionGroups(options = {}) {
  const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit) || MOBILE_SESSION_PAGE_SIZE)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const state = ['active', 'settled', 'all'].includes(String(options.state)) ? String(options.state) : 'active';
  const page = await loadMobileSessionPage({ limit, offset, state });
  return {
    sessions: page.sessions,
    // Retained briefly for callers outside the drawer while they migrate to
    // the explicit unified `sessions` field.
    mobile: page.sessions,
    mobilePage: page,
    channels: [],
    pageSize: limit,
    activePage: page,
    state,
    activeChannel: 'all',
  };
}
loadMobileSessionGroups.loadPage = loadMobileSessionPage;


export async function searchMobileChatSessions(query, { limit = 100, mode = 'content', state = 'active' } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const params = new URLSearchParams({ q, limit: String(limit), mode: mode === 'title' ? 'title' : 'content', scope: 'all', includeAutomated: '1', state: ['active', 'settled', 'all'].includes(String(state)) ? String(state) : 'active' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  let r;
  try {
    r = await mfetch(`/api/sessions/search?${params.toString()}`, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
  return Array.isArray(r?.sessions) ? r.sessions.map(_normalizeSessionSummary).filter(s => s.id).map((s, idx) => {
    const raw = r.sessions[idx] || {};
    return {
      ...s,
      activeRunKnown: raw.activeRun === true,
      mobileUnreadKnown: Object.prototype.hasOwnProperty.call(raw, 'mobileUnread'),
      matchedRole: String(raw.matchedRole || ''),
      matchedContent: String(raw.matchedContent || ''),
      matchedIndex: Number.isFinite(Number(raw.matchedIndex)) ? Number(raw.matchedIndex) : -1,
      projectName: String(raw.projectName || ''),
    };
  }) : [];
}

// ── Session cache (30s TTL, invalidated on history writes) ────────────────────
const _sessionCache = new Map(); // scoped session id → { session, expiresAt }
const _sessionRequests = new Map(); // scoped session/detail → in-flight Promise
const _mobileHistoryWriteQueues = new Map(); // scoped session id → serialized write Promise
const _SESSION_CACHE_TTL = 30_000; // ms
const _mobileHistoryClients = new Map();
// A request can outlive a history write (or a reconnect invalidation). Keep a
// generation beside the memory cache so that an older response cannot refill
// the cache after it was explicitly invalidated. The request itself may still
// resolve for its original caller, but it must not become the next hydration
// source for the chat.
let _sessionCacheGeneration = 0;
const _sessionCacheSessionGenerations = new Map();

function _sessionCacheKey(sid, scope = _mobileGatewayCacheScope()) {
  return `${scope}::${String(sid || '').trim()}`;
}

function _sessionCacheGet(sid, scope = _mobileGatewayCacheScope()) {
  const key = _sessionCacheKey(sid, scope);
  const entry = _sessionCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { _sessionCache.delete(key); return null; }
  return entry.session;
}

function _sessionCacheSet(sid, session, scope = _mobileGatewayCacheScope()) {
  const key = _sessionCacheKey(sid, scope);
  _sessionCache.set(key, { session, expiresAt: Date.now() + _SESSION_CACHE_TTL });
  // Evict oldest entries if cache grows large (keep ≤ 40 across gateways).
  if (_sessionCache.size > 40) {
    const oldest = _sessionCache.keys().next().value;
    _sessionCache.delete(oldest);
  }
}

function _sessionCacheGenerationFor(sid, scope = _mobileGatewayCacheScope()) {
  const key = _sessionCacheKey(sid, scope);
  return `${_sessionCacheGeneration}:${Number(_sessionCacheSessionGenerations.get(key) || 0) || 0}`;
}

export function invalidateMobileChatSessionCache(sessionId) {
  if (sessionId) {
    const sid = String(sessionId || '').trim();
    const scope = _mobileGatewayCacheScope();
    const cacheKey = _sessionCacheKey(sid, scope);
    _sessionCache.delete(cacheKey);
    _sessionCacheSessionGenerations.set(
      cacheKey,
      (Number(_sessionCacheSessionGenerations.get(cacheKey) || 0) || 0) + 1,
    );
    // Do not let a new caller coalesce onto a request that started before the
    // invalidation. Existing holders still receive that request's result, but
    // the next caller gets a new read against the current gateway state.
    const requestPrefix = `${scope}:${sid}:`;
    Array.from(_sessionRequests.keys()).forEach((key) => {
      if (String(key).startsWith(requestPrefix)) _sessionRequests.delete(key);
    });
  } else {
    _sessionCache.clear();
    _sessionCacheGeneration += 1;
    _sessionCacheSessionGenerations.clear();
    _sessionRequests.clear();
  }
}

export async function loadMobileChatSession(sessionId, options = {}) {
  const { force = false } = options;
  const sid = String(sessionId || '').trim();
  const gatewayScope = _mobileGatewayCacheScope();
  if (!sid) return null;
  const requestedHistoryLimit = Number.isFinite(Number(options.historyLimit))
    ? Math.max(20, Math.min(180, Math.floor(Number(options.historyLimit))))
    : null;
  const requestedProcessLimit = Number.isFinite(Number(options.processLimit))
    ? Math.max(20, Math.min(500, Math.floor(Number(options.processLimit))))
    : null;
  const fullProcess = options.fullProcess === undefined ? force : options.fullProcess === true;
  const isBoundedPageRequest = requestedHistoryLimit !== null || requestedProcessLimit !== null || options.fullProcess !== undefined;
  if (!force && !isBoundedPageRequest) {
    const cached = _sessionCacheGet(sid, gatewayScope);
    if (cached) return cached;
  }
  const historyLimit = requestedHistoryLimit ?? (force ? 180 : 70);
  const processLimit = requestedProcessLimit ?? (force ? 500 : 120);
  const requestKey = `${gatewayScope}:${sid}:${force ? 'recovery' : 'normal'}:${historyLimit}:${processLimit}:${fullProcess ? 'full-process' : 'compact-process'}`;
  const existingRequest = _sessionRequests.get(requestKey);
  if (existingRequest) return existingRequest;
  const cacheGeneration = _sessionCacheGenerationFor(sid, gatewayScope);
  const request = mfetch(`/api/sessions/${encodeURIComponent(sid)}?mobile=1&historyLimit=${historyLimit}&processLimit=${processLimit}&includeToolLog=0${fullProcess ? '&fullProcess=1' : ''}${force ? '&_fresh=1' : ''}`, {
    timeoutMs: force ? 30000 : 20000,
  }).then((r) => {
    const session = r?.session || null;
    if (
      session
      && !isBoundedPageRequest
      && cacheGeneration === _sessionCacheGenerationFor(sid, gatewayScope)
    ) {
      _sessionCacheSet(sid, session, gatewayScope);
    }
    return session;
  }).finally(() => {
    if (_sessionRequests.get(requestKey) === request) _sessionRequests.delete(requestKey);
  });
  _sessionRequests.set(requestKey, request);
  return request;
}

export async function loadMobileChatHistoryPage(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Session id required');
  const gatewayScope = _mobileGatewayCacheScope();
  if (!_mobileHistoryClients.has(gatewayScope)) {
    _mobileHistoryClients.set(gatewayScope, createChatHistoryClient({
      mobile: true,
      request: (path, requestOptions = {}) => mfetch(path, {
        ...requestOptions,
        timeoutMs: 20_000,
      }),
    }));
  }
  return _mobileHistoryClients.get(gatewayScope).loadOlder({
    sessionId: sid,
    before: String(options.before || '').trim(),
    limit: Math.max(1, Math.min(180, Math.floor(Number(options.limit) || 40))),
    signal: options.signal,
  });
}


export async function loadMobileChatRunStatuses() {
  return mfetch('/api/mobile/chat/runs?view=ids');
}

export async function markMobileChatSessionRead(sessionId, readAt = Date.now()) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return mfetch(`/api/sessions/${encodeURIComponent(sid)}/mobile-read`, {
    method: 'POST',
    body: JSON.stringify({ readAt }),
  });
}

export async function settleMobileChatSession(sessionId, { confirmPinned = false } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Session id required');
  invalidateMobileChatSessionCache(sid);
  return mfetch(`/api/sessions/${encodeURIComponent(sid)}/settle`, {
    method: 'POST',
    body: JSON.stringify({ confirmPinned: confirmPinned === true }),
  });
}

export async function unsettleMobileChatSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Session id required');
  invalidateMobileChatSessionCache(sid);
  return mfetch(`/api/sessions/${encodeURIComponent(sid)}/unsettle`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function loadMobileChatRunStatus(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return mfetch(`/api/mobile/chat/runs/${encodeURIComponent(sid)}`);
}

export async function reconcileMobileChatTurn(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return mfetch(`/api/mobile/chat/reconcile/${encodeURIComponent(sid)}`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function updateMobileChatSessionHistory(sessionId, history = [], options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('Session id required');
  const scope = _mobileGatewayCacheScope();
  const queueKey = `${scope}::${sid}`;
  const previous = _mobileHistoryWriteQueues.get(queueKey) || Promise.resolve();
  invalidateMobileChatSessionCache(sid); // stale after write
  const write = previous
    .catch(() => null)
    .then(() => mfetch(`/api/sessions/${encodeURIComponent(sid)}/history`, {
      method: 'POST',
      body: JSON.stringify({
        history: Array.isArray(history) ? history : [],
        resetCompaction: options.resetCompaction === true,
        // The chat this one comes from. It works on the same computer.
        from: options.from,
        origin: {
          channel: 'mobile',
          surface: 'mobile_app',
          device: 'phone',
          source: 'mobile_history_sync',
          ...(String(options.originReason || '').trim() ? { reason: String(options.originReason).trim() } : {}),
        },
      }),
    }))
    .finally(() => {
      if (_mobileHistoryWriteQueues.get(queueKey) === write) _mobileHistoryWriteQueues.delete(queueKey);
    });
  _mobileHistoryWriteQueues.set(queueKey, write);
  return write;
}

export async function markMobileEditRerunReset(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return mfetch(`/api/sessions/${encodeURIComponent(sid)}/edit-rerun-reset`, { method: 'POST' });
}

export async function loadMobileChatStreamReplay(sessionId, after = 0) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const seq = Math.max(0, Math.floor(Number(after || 0)) || 0);
  // journal=0: replay reads the frames only. The run's checkpoint journal comes
  // from loadMobileChatRunStatus, once per recovery, not with every poll.
  const qs = `?${seq ? `after=${encodeURIComponent(seq)}&` : ''}journal=0`;
  return mfetch(`/api/mobile/chat/stream/${encodeURIComponent(sid)}${qs}`);
}

export async function loadMobileBackgroundStatuses(sessionId = '') {
  const sid = String(sessionId || '').trim();
  const qs = sid ? `?sessionId=${encodeURIComponent(sid)}` : '';
  return mfetch(`/api/background${qs}`);
}

export async function loadMobileBackgroundStatus(backgroundId) {
  const id = String(backgroundId || '').trim();
  if (!id) return null;
  return mfetch(`/api/background/${encodeURIComponent(id)}/status`);
}

export async function loadMobileBackgroundStreamReplay(backgroundId, after = 0) {
  const id = String(backgroundId || '').trim();
  if (!id) return null;
  const seq = Math.max(0, Math.floor(Number(after || 0)) || 0);
  const qs = seq ? `?after=${encodeURIComponent(seq)}` : '';
  return mfetch(`/api/background/${encodeURIComponent(id)}/stream${qs}`);
}

export async function sendMobileBackgroundSteer(backgroundId, message) {
  const id = String(backgroundId || '').trim();
  const text = String(message || '').trim();
  if (!id || !text) return null;
  return mfetch('/api/background-agents/steer', {
    method: 'POST',
    body: JSON.stringify({
      backgroundId: id,
      message: text,
      source: 'web_background_agent_chat',
      kind: 'constraint',
    }),
  });
}

export async function loadGatewayStatus(opts = {}) {
  const timeoutMs = Math.max(5000, Math.floor(Number(opts.timeoutMs || 30000) || 30000));
  const status = await mfetch('/api/status', { method: 'GET', timeoutMs });
  try { window.__PROM_PERF_MARK?.('mobile_gateway_ready', { surface: 'mobile' }); } catch {}
  return status;
}

export async function loadMobileCommandModels() {
  return mfetch('/api/mobile/commands/models');
}

export async function loadMobileStopTargets() {
  return mfetch('/api/mobile/commands/stop-targets');
}

export async function loadMobileWorkspaceFiles(root = '') {
  const qs = new URLSearchParams();
  if (root) qs.set('root', root);
  qs.set('shallow', '1');
  return mfetch(`/api/canvas/files?${qs.toString()}`);
}

/* ---------------- creative ---------------- */

// GET a workspace file (images returned as base64).
export async function loadCanvasFile(relPath) {
  return mfetch(`/api/canvas/file?path=${encodeURIComponent(relPath)}`);
}

function appendPairingQuery(url) {
  const token = _mobileRequestToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}pt=${encodeURIComponent(token)}`;
}

function isMobileVisionPreviewPath(pathname, searchParams) {
  const path = String(pathname || '').trim();
  if (path.startsWith('/api/chat/desktop-screenshot-preview/')) return true;
  if (path === '/api/canvas/inline') return searchParams?.has('path') === true;
  if (path === '/api/canvas/generated-image-preview') return searchParams?.has('cache') === true;
  return false;
}

// Streamed vision events carry either a data URL (browser captures) or a
// gateway-relative route (desktop/canvas captures). Mobile can be pointed at
// a paired remote gateway, so a raw relative route would incorrectly resolve
// against the page origin and silently leave the live image blank. Rebuild
// supported routes against the active gateway and attach the media token.
// Sent attachments keep only their workspace path once uploaded (the inline
// data URL is dropped to keep session JSON small). A bare relative route has
// no gateway origin or pairing token, so it 401s over a paired/Funnel gateway
// and renders as a broken image. Route it like every other mobile media URL.
export function buildMobileAttachmentInlineUrl(workspacePath) {
  const route = `/api/canvas/inline?path=${encodeURIComponent(String(workspacePath || ''))}`;
  return buildMobileVisionPreviewUrl(route) || route;
}

export function buildMobileVisionPreviewUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^data:image\//i.test(raw)) return raw;

  const pageOrigin = typeof window !== 'undefined'
    ? String(window.location?.origin || '').trim()
    : '';
  const activeGatewayOrigin = typeof window !== 'undefined'
    ? String(window.__pmMobileActiveGatewayOrigin || '').trim()
    : '';
  const gatewayOrigin = String(activeGatewayOrigin || API || pageOrigin)
    .trim()
    .replace(/\/+$/, '');
  if (!gatewayOrigin) return '';

  try {
    const parsed = new URL(raw, gatewayOrigin || pageOrigin);
    if (!isMobileVisionPreviewPath(parsed.pathname, parsed.searchParams)) return '';
    const target = new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, gatewayOrigin);
    if (target.searchParams.has('pt')) return target.toString();
    return appendPairingQuery(target.toString());
  } catch {
    return '';
  }
}

// Live HTML/JS/CSS assets under a workspace project (correct base URL for relative paths).
export function buildWorkspaceCanvasUrl(relPath) {
  const path = String(relPath || '').trim().replace(/^\/+/, '');
  if (!path) return '';
  const base = String(window.__pmMobileActiveGatewayOrigin || API || '').replace(/\/+$/, '');
  const segments = path.split('/').map(encodeURIComponent).join('/');
  const url = appendPairingQuery(`${base}/api/canvas/workspace/${segments}`);
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}pmcv=${Date.now().toString(36)}`;
}

// Build an authenticated streaming URL for <video src> / <img src>.
// Canvas routes accept the paired-device token via `?pt=<token>` (iframes/media cannot set headers).
export function buildInlineMediaUrl(relPath) {
  if (!relPath) return '';
  const base = String(window.__pmMobileActiveGatewayOrigin || API || '').replace(/\/+$/, '');
  const qs = new URLSearchParams({ path: relPath });
  return appendPairingQuery(`${base}/api/canvas/inline?${qs.toString()}`);
}

// Markdown images in chat replies (renderMd in utils.js) resolve workspace
// paths through this hook so they carry the gateway origin + pairing token.
if (typeof window !== 'undefined') {
  window.__promResolveWorkspaceMediaUrl = (relPath) => buildInlineMediaUrl(relPath);
  // Chat video-project cards (components/video-project-card.js) call the
  // paired gateway through this so they carry the pairing token.
  window.__promVideoProjectFetch = (path, opts = {}) => mfetch(path, opts);
}

export function buildDownloadMediaUrl(relPath) {
  if (!relPath) return '';
  const base = String(window.__pmMobileActiveGatewayOrigin || API || '').replace(/\/+$/, '');
  const qs = new URLSearchParams({ path: relPath });
  return appendPairingQuery(`${base}/api/canvas/download?${qs.toString()}`);
}

// Resolve a workspace-relative path to a base64 data URL for <img src>.
export async function loadCanvasImageDataUrl(relPath) {
  try {
    const r = await loadCanvasFile(relPath);
    if (r?.success && r.isImage && r.base64 && r.mimeType) {
      return `data:${r.mimeType};base64,${r.base64}`;
    }
  } catch {}
  return '';
}

// Kick off the multi-stage extract-layers pipeline. Server streams progress via
// the `creative_extract_layers_progress` WebSocket event (subscribe through
// window.wsEventBus); this promise resolves with the final scene.
export async function creativeExtractLayers({ sessionId, source, mode = 'balanced', prompt = '', requestId = '', saveLayerAssets = false, layerAssetBatchName = '' } = {}) {
  return mfetch('/api/canvas/creative-extract-layers', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: sessionId || MOBILE_CHAT_SESSION_ID,
      source,
      mode,
      prompt: prompt || undefined,
      requestId: requestId || undefined,
      saveLayerAssets: saveLayerAssets === true,
      autoSaveLayerAssets: saveLayerAssets === true,
      layerAssetBatchName: layerAssetBatchName || undefined,
      textEditable: true,
      extractObjects: true,
      preserveOriginal: true,
      copySource: true,
      useVision: true,
      useOcr: false,
      useSam: true,
      inpaintBackground: true,
      vectorTraceShapes: true,
    }),
  });
}

import { galleryTree } from '../features/right-panel/canvas-list-pages.js';
// List generated media for the gallery. Returns an array of { name, path, kind }.
export async function loadCreativeGallery({ kind = 'image' } = {}) {
  const root = kind === 'video' ? 'generated/videos' : 'generated/images';
  try {
    const nodes = await galleryTree(root, mfetch);
    const flat = [];
    const walk = (nodes) => {
      if (!Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (n?.type === 'file' && n?.path) {
          flat.push({
            name: n.name || n.path.split('/').pop(),
            path: n.path,
            relPath: n.path,
            size: n.size || 0,
            mtime: n.mtime || 0,
          });
        }
        if (Array.isArray(n?.children)) walk(n.children);
      }
    };
    walk(nodes);
    flat.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    return flat;
  } catch {
    return [];
  }
}

export async function loadMobileFileScreenshot(path) {
  return mfetch(`/api/preview/screenshot?path=${encodeURIComponent(path)}`);
}

export async function stopMobileMainChat(sessionId, options = {}) {
  const body = { sessionId };
  if (options && typeof options === 'object') {
    if (options.runtimeId) body.runtimeId = String(options.runtimeId);
    if (options.source) body.source = String(options.source);
  } else if (typeof options === 'string' && options) {
    body.source = options;
  }
  return mfetch('/api/mobile/commands/stop-now', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function stopMobileRuntime(id, options = {}) {
  const body = { id };
  if (options && typeof options === 'object' && options.source) body.source = String(options.source);
  return mfetch('/api/mobile/commands/stop', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function runMobileScreenshotCommand({ sessionId, target = 'desktop', id = '' } = {}) {
  return mfetch('/api/mobile/commands/screenshot', {
    method: 'POST',
    body: JSON.stringify({ sessionId, target, id }),
  });
}

export async function restartMobileGateway({ rebuild = false, sessionId = '', origin = null } = {}) {
  try {
    const sid = String(sessionId || '').trim();
    return await mfetch('/api/lifecycle/restart', {
      method: 'POST',
      headers: sid ? { 'X-Prometheus-Session-Id': sid } : undefined,
      body: JSON.stringify({
        rebuild: rebuild === true,
        sessionId: sid,
        previousSessionId: sid,
        origin: origin || {
          channel: 'mobile',
          surface: 'mobile_app',
          device: 'phone',
          source: 'mobile_slash_command',
        },
      }),
    });
  } catch (err) {
    const message = rebuild === true
      ? 'Full build + restart was requested. Prometheus may disconnect while the gateway rebuilds.'
      : 'Quick restart was requested. Prometheus may disconnect for a moment.';
    return { ok: true, rebuild: rebuild === true, message, reconnecting: true };
  }
}

export async function requestMobileUpdate({ action = 'check', confirm = false, source = 'mobile' } = {}) {
  const normalizedAction = action === 'apply' ? 'apply' : 'check';
  return mfetch('/api/lifecycle/update', {
    method: 'POST',
    body: JSON.stringify({
      action: normalizedAction,
      confirm: confirm === true,
      source: String(source || 'mobile').slice(0, 64),
    }),
    timeoutMs: normalizedAction === 'check' ? 12_000 : 8_000,
  });
}

/**
 * POST /api/chat and stream back SSE events.
 *
 * Calls handlers as events arrive:
 *   - onToken(text)       — incremental text chunk
 *   - onThinking(text, meta?) — incremental reasoning chunk (optional; meta.source may be reasoning_summary)
 *   - onThought(text)     — complete thought block (thinking / agent_thought)
 *   - onInfo(message)     — progress info line
 *   - onFinal(text)       — final assistant text (single string)
 *   - onError(err)        — fatal error
 *   - onAccepted()        — server accepted the chat request
 *   - onDone()            — turn complete
 *
 * Returns an { abort } controller.
 */
export function streamChat({ message, reasoning, expectedLocation, sessionId = MOBILE_CHAT_SESSION_ID, attachments, attachmentPreviews, signal, callerContext, clientRequestId, excludedSkillIds, selectedSkillIds, agent, idleTimeoutMs = MOBILE_STREAM_IDLE_TIMEOUT_MS }, handlers = {}) {
  const ctrl = new AbortController();
  // A caller/Stop abort is a stop. The idle watchdog's internal abort is a
  // transport stall and must reach onError as a recoverable disconnect.
  let userAborted = false;
  let stalled = false;
  if (signal) signal.addEventListener('abort', () => { userAborted = true; ctrl.abort(); }, { once: true });

  const url = _buildUrl('/api/chat');
  const cb = (name, ...args) => { try { handlers[name]?.(...args); } catch (e) { console.error('[mobile chat handler]', name, e); } };
  const toChatStreamError = (err) => {
    if (isMobileStreamStallError(err)) {
      err.chatPresentation = presentChatError({ message: err.message, mobileStreamDisconnected: true, rawBody: 'stream stalled' });
      return err;
    }
    if (err?.name === 'AbortError') return err;
    const raw = String(err?.message || err || '').trim();
    const disconnected = /terminated|load failed|failed to fetch|networkerror|stream ended before completion/i.test(raw);
    const message = disconnected
      ? 'Connection dropped. Prometheus may still be working — reopen this chat and I’ll recover the latest result automatically.'
      : (raw || 'Mobile chat stream failed.');
    const normalized = new Error(message);
    normalized.cause = err;
    normalized.mobileStreamDisconnected = disconnected;
    normalized.chatPresentation = presentChatError({ message, mobileStreamDisconnected: disconnected, rawBody: raw });
    return normalized;
  };

  (async () => {
    let res;
    let recoveryRetried = false;
    const requestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        ...(_mobileRequestToken() ? { 'X-Pairing-Token': _mobileRequestToken() } : {}),
      },
      body: JSON.stringify({
        message,
        sessionId,
        clientRequestId: typeof clientRequestId === 'string' && clientRequestId.trim() ? clientRequestId.trim() : undefined,
        expectedLocation,
        origin: {
          channel: 'mobile',
          surface: 'mobile_app',
          device: 'phone',
          label: 'Mobile app',
          source: 'mobile_web_ui',
        },
        attachments: Array.isArray(attachments) && attachments.length ? attachments : undefined,
        attachmentPreviews: Array.isArray(attachmentPreviews) && attachmentPreviews.length ? attachmentPreviews : undefined,
        callerContext: typeof callerContext === 'string' && callerContext.trim() ? callerContext.trim() : undefined,
        reasoning,
        excludedSkillIds: Array.isArray(excludedSkillIds) && excludedSkillIds.length ? excludedSkillIds : undefined,
        selectedSkillIds: Array.isArray(selectedSkillIds) && selectedSkillIds.length ? selectedSkillIds : undefined,
        // Live connected agent chosen on the new-chat dock (first message only).
        agent: agent && typeof agent === 'object' && agent.id ? agent : undefined,
      }),
      signal: ctrl.signal,
    };
    try {
      _assertMobileRequestTarget();
      res = await fetch(url, requestInit);
    } catch (err) {
      cb('onError', toChatStreamError(err));
      cb('onDone');
      return;
    }

    if (!res.ok || !res.body) {
      let body = await res.text?.().catch(() => '') || '';
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      // A 409 can be a leftover in-memory stream/lease after a reconnect. Ask
      // the server to reconcile once, then replay this exact idempotent request.
      // Never loop: a real active runtime remains a normal recoverable error.
      if (!String(clientRequestId || '').startsWith('spoken:') && !recoveryRetried && res.status === 409 && String(payload?.code || '') === 'SESSION_TURN_ACTIVE') {
        recoveryRetried = true;
        const reconciliation = await reconcileMobileChatTurn(sessionId).catch(() => null);
        if (reconciliation?.success && reconciliation.active !== true) {
          try {
            res = await fetch(url, requestInit);
            if (res.ok && res.body) {
              // Continue below with the successful replacement response.
            } else {
              body = await res.text?.().catch(() => '') || body;
              try { payload = JSON.parse(body); } catch {}
            }
          } catch (err) {
            cb('onError', toChatStreamError(err));
            cb('onDone');
            return;
          }
        }
      }
      if (res.ok && res.body) {
        // Reconciliation succeeded and the idempotent retry was admitted.
      } else {
      const presentation = presentChatError({ rawBody: body, httpStatus: res.status, message: `Chat HTTP ${res.status}: ${body}` });
      const normalized = new Error(presentation.summary);
      normalized.chatPresentation = presentation;
      normalized.rawBody = body;
      normalized.code = payload?.code;
      cb('onError', normalized);
      cb('onDone');
      return;
      }
    }

    cb('onAccepted');
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let gotFinal = false;
    let gotDone = false;

    try {
      while (true) {
        // Any received bytes (data, `: ping`, heartbeat) re-arm the watchdog.
        const { value, done } = await readChunkWithIdleTimeout(reader, { idleMs: idleTimeoutMs });
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        // SSE: events are separated by blank lines. Each event has data: lines.
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart());
          if (!dataLines.length) continue;
          const json = dataLines.join('\n');
          let evt; try { evt = JSON.parse(json); } catch { continue; }
          cb('onEvent', evt);
          switch (evt.type) {
            case 'token':         if (evt.text)     cb('onToken', String(evt.text)); break;
            case 'thinking_delta':if (evt.thinking || evt.text) cb('onThinking', String(evt.thinking || evt.text), { source: String(evt.source || '') }); break;
            case 'thinking':
            case 'agent_thought': {
              const thought = String(evt.thinking || evt.text || '').trim();
              if (thought) cb('onThought', thought, evt);
              break;
            }
            case 'info':          if (evt.message)  cb('onInfo', String(evt.message)); break;
            case 'ui_preflight':  if (evt.message)  cb('onInfo', String(evt.message)); break;
            case 'voice_milestone': if (evt.text) cb('onVoiceMilestone', evt); break;
            case 'tool_call':     cb('onToolCall', evt); break;
            case 'tool_result':   cb('onToolResult', evt); break;
            case 'tool_progress': cb('onToolProgress', evt); break;
            case 'canvas_present':cb('onCanvasPresent', evt); break;
            case 'model_stream_event':
              cb('onModelEvent', evt);
              break;
            case 'model_switched':
            case 'main_model_changed':
            case 'model_reverted':
              cb('onModelEvent', evt);
              break;
            case 'final':         gotFinal = true; cb('onFinal', String(evt.text || ''), evt); cb('onDone'); return;
            case 'done':
              gotDone = true;
              if (!gotFinal && evt.reply) cb('onFinal', String(evt.reply), evt);
              cb('onDone'); return;
            case 'error':         cb('onError', new Error(String(evt.message || 'Chat error'))); cb('onDone'); return;
          }
        }
      }
      if (!gotDone && !gotFinal && !ctrl.signal.aborted) {
        cb('onError', toChatStreamError(new Error('stream ended before completion')));
      }
    } catch (err) {
      const failure = classifyMobileStreamFailure(err, { userAborted });
      if (failure === 'stalled') {
        // Silent Funnel stall: tear the request down, then hand the existing
        // disconnect recovery a flagged error (never the AbortError branch).
        stalled = true;
        try { reader.cancel?.().catch?.(() => {}); } catch {}
        try { ctrl.abort(); } catch {}
        if (!gotFinal) cb('onError', toChatStreamError(err));
        return;
      }
      if (failure === 'user_abort' && !stalled) { cb('onDone'); return; }
      // A final frame is the durable answer. Some mobile browsers report a
      // transport error while the server is closing an otherwise-complete SSE
      // response; surfacing that late error would replace the answer with the
      // recovery UI even though nothing remains to recover.
      if (!gotFinal) cb('onError', toChatStreamError(err));
    } finally {
      cb('onDone');
    }
  })();

  return { abort: () => { userAborted = true; ctrl.abort(); } };
}
