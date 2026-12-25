// Send locks and active-run tracking for reconnects.
import { DESKTOP_ACTIVE_CHAT_RUNS_KEY, DESKTOP_ACTIVE_CHAT_RUN_MAX_AGE_MS } from '../shared.js';

export function newChatClientRequestId(sessionId) {
  const suffix = crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  return `web:${String(sessionId || 'default').replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48)}:${suffix}`;
}

function normalizeChatSendFingerprint(message) {
  return String(message || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 600);
}

export function acquireChatSendLock(sessionId, message) {
  const sid = String(sessionId || 'default');
  const fingerprint = normalizeChatSendFingerprint(message);
  if (!fingerprint) return null;
  const now = Date.now();
  const locks = window._chatSendLocks || (window._chatSendLocks = {});
  const key = `${sid}::${fingerprint}`;
  const existing = locks[key];
  if (existing && now - Number(existing.at || 0) < 2500) return null;
  const lock = { key, at: now };
  locks[key] = lock;
  return lock;
}

export function releaseChatSendLock(lock) {
  if (!lock?.key) return;
  setTimeout(() => {
    const locks = window._chatSendLocks || {};
    if (locks[lock.key] === lock) delete locks[lock.key];
  }, 2500);
}

export function rememberLocalMainChatRequest(sessionId, clientRequestId) {
  const sid = String(sessionId || '').trim();
  const cid = String(clientRequestId || '').trim();
  if (!sid || !cid) return;
  const map = window._localMainChatClientRequestIds || (window._localMainChatClientRequestIds = {});
  const bySession = map[sid] && typeof map[sid] === 'object' ? map[sid] : {};
  bySession[cid] = Date.now();
  map[sid] = bySession;
}

export function forgetLocalMainChatRequest(sessionId, clientRequestId, options = {}) {
  const sid = String(sessionId || '').trim();
  const cid = String(clientRequestId || '').trim();
  if (!sid || !cid) return;
  const remove = () => {
    const bySession = window._localMainChatClientRequestIds?.[sid];
    if (bySession) delete bySession[cid];
  };
  if (options.immediate === true) {
    remove();
    return;
  }
  setTimeout(() => {
    remove();
  }, 15000);
}

export function isLocalMainChatRequest(sessionId, clientRequestId) {
  const sid = String(sessionId || '').trim();
  const cid = String(clientRequestId || '').trim();
  if (!sid || !cid) return false;
  return !!window._localMainChatClientRequestIds?.[sid]?.[cid];
}

function readDesktopActiveChatRuns() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DESKTOP_ACTIVE_CHAT_RUNS_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readDesktopActiveChatRun(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const memoryRun = window._desktopActiveChatRunMemory?.[sid];
  if (memoryRun && typeof memoryRun === 'object') return memoryRun;
  const run = readDesktopActiveChatRuns()[sid];
  if (run && typeof run === 'object') window._desktopActiveChatRunMemory[sid] = run;
  return run && typeof run === 'object' ? run : null;
}

export function rememberDesktopActiveChatRun(sessionId, patch = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const { forcePersist = false, ...runPatch } = patch || {};
  const previous = readDesktopActiveChatRun(sid) || {};
  const now = Date.now();
  const next = {
    ...previous,
    ...runPatch,
    sessionId: sid,
    updatedAt: now,
  };
  const shouldPersist = forcePersist === true
    || runPatch.disconnected === true
    || !Number(previous.persistedAt || 0)
    || now - Number(previous.persistedAt || 0) >= 750;
  window._desktopActiveChatRunMemory[sid] = next;
  if (shouldPersist) {
    const runs = readDesktopActiveChatRuns();
    const cutoff = now - DESKTOP_ACTIVE_CHAT_RUN_MAX_AGE_MS;
    Object.keys(runs).forEach((key) => {
      if (Number(runs[key]?.updatedAt || 0) > 0 && Number(runs[key].updatedAt) < cutoff) delete runs[key];
    });
    runs[sid] = next;
    next.persistedAt = now;
    try { localStorage.setItem(DESKTOP_ACTIVE_CHAT_RUNS_KEY, JSON.stringify(runs)); } catch {}
  }
  return next;
}

export function clearDesktopActiveChatRun(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  delete window._desktopActiveChatRunMemory?.[sid];
  const runs = readDesktopActiveChatRuns();
  if (!Object.prototype.hasOwnProperty.call(runs, sid)) return;
  delete runs[sid];
  try { localStorage.setItem(DESKTOP_ACTIVE_CHAT_RUNS_KEY, JSON.stringify(runs)); } catch {}
}

export function isDesktopChatTransportDisconnect(error) {
  if (error?.desktopStreamDisconnected === true) return true;
  const text = String(error?.message || error || '').trim();
  return /failed to fetch|load failed|network(?:error| error| request failed)|fetch failed|err_network_changed|connection reset|socket hang up|stream ended before completion|terminated/i.test(text);
}

export async function fetchJsonWithTimeout(url, timeoutMs = 2500, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  // Callers can cancel a superseded request (e.g. switching chats quickly).
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      if (options.throwOnHttpError === true) {
        const body = await res.json().catch(() => ({}));
        const error = new Error(String(body?.error || `HTTP ${res.status}`));
        error.status = res.status;
        error.statusCode = res.status;
        error.code = String(body?.code || res.headers.get('X-Prometheus-Gateway-State') || '').trim();
        error.retryable = body?.retryable === true;
        throw error;
      }
      return null;
    }
    return await res.json();
  } catch (error) {
    if (options.throwOnError === true) throw error;
    return null;
  } finally {
    clearTimeout(timeout);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}
