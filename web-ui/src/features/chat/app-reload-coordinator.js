// One owner for update-driven page reloads (gateway restart notice and
// service-worker swaps), shared by desktop web, Electron and the mobile PWA.
//
// Two problems this fixes:
// 1. ws.js wrote the reload guard as JSON while mobile-pwa.js / index.html read
//    it as a number, so one restart produced two reloads (restart notice, then
//    the service-worker claim on the freshly loaded page).
// 2. Reloads fired mid-dictation or mid-typing. Drafts are saved, but an active
//    speech session and its in-flight words were lost. Reloads now wait until
//    the composer is idle, the page is hidden, or dictation stops.
const GUARD_KEY = 'pm_reload_pending_until';
const IDLE_GRACE_MS = 1500;
const BUSY_POLL_MS = 1000;
const blockers = new Set();
let pendingReload = null;

function storage() {
  try { return globalThis.sessionStorage || null; } catch { return null; }
}

// Accepts the current JSON shape and the legacy numeric timestamp.
export function readReloadGuard() {
  try {
    const raw = storage()?.getItem(GUARD_KEY);
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (/^\d+$/.test(trimmed)) return { scopeId: '', until: Number(trimmed) };
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'number') return { scopeId: '', until: parsed };
    if (!parsed || typeof parsed !== 'object') return null;
    return { scopeId: String(parsed.scopeId || ''), until: Number(parsed.until || 0) };
  } catch {
    return null;
  }
}

export function markReloadGuard(scopeId = '', windowMs = 15000) {
  try {
    storage()?.setItem(GUARD_KEY, JSON.stringify({
      scopeId: String(scopeId || '').trim(),
      until: Date.now() + Math.max(1000, Number(windowMs) || 15000),
    }));
  } catch {}
}

// With a scope, only that scope counts; without one, any live guard does.
export function isReloadGuardActive(scopeId = '') {
  const guard = readReloadGuard();
  if (!guard || !(guard.until > Date.now())) return false;
  const wanted = String(scopeId || '').trim();
  return !wanted || guard.scopeId === wanted;
}

// A blocker returns true while it must not be interrupted (active dictation,
// live voice, recording). Returns an unregister function.
export function registerReloadBlocker(fn) {
  if (typeof fn !== 'function') return () => {};
  blockers.add(fn);
  return () => { blockers.delete(fn); };
}

function focusedTextHasContent() {
  const doc = globalThis.document;
  if (!doc) return false;
  if (doc.visibilityState === 'hidden') return false;
  if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return false;
  const el = doc.activeElement;
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  const type = String(el.type || 'text').toLowerCase();
  const editable = tag === 'TEXTAREA'
    || (tag === 'INPUT' && ['text', 'search', ''].includes(type))
    || el.isContentEditable === true;
  if (!editable) return false;
  const value = el.isContentEditable ? el.textContent : el.value;
  return String(value || '').trim().length > 0;
}

export function isComposerBusy() {
  for (const fn of blockers) {
    try { if (fn()) return true; } catch {}
  }
  return focusedTextHasContent();
}

function defaultNotify() {
  const text = 'Prometheus updated. It will refresh once you finish this message; your draft is saved.';
  try {
    const doc = globalThis.document;
    const mobile = !!doc?.getElementById?.('pm-composer') || !!doc?.body?.classList?.contains?.('pm-mobile-active');
    if (mobile) {
      import('../../mobile/mobile-feedback.js').then(({ pmToast }) => pmToast(text, 'info')).catch(() => {});
      return;
    }
    if (typeof globalThis.showToast === 'function') globalThis.showToast('Update ready', text, 'info');
  } catch {}
}

// Service-worker-controlled pages (mobile PWA, desktop in a browser) would
// serve /src modules from the worker's stale-while-revalidate cache on the next
// load. Before an update reload, activate a waiting worker, check for a newer
// one and drop the Prometheus caches so the reloaded page fetches the new
// module graph. Electron registers no worker, so this is a no-op there.
export async function prepareServiceWorkerReload({ nav = globalThis.navigator, cacheStorage = globalThis.caches } = {}) {
  try {
    const regs = await nav?.serviceWorker?.getRegistrations?.();
    for (const reg of regs || []) {
      try { reg.waiting?.postMessage?.('pm-skip-waiting'); } catch {}
      try { await reg.update?.(); } catch {}
    }
  } catch {}
  try {
    const keys = await cacheStorage?.keys?.();
    await Promise.all((keys || []).filter((key) => String(key).startsWith('prometheus-')).map((key) => cacheStorage.delete(key)));
  } catch {}
}

// Request a reload. Concurrent requests in one page share a single reload.
export function requestAppReload({ scopeId = 'update', reason = '', delayMs = 0, prepare = null, notify = defaultNotify } = {}) {
  if (pendingReload) return pendingReload.promise;
  const scope = String(scopeId || 'update').trim() || 'update';
  let resolveDone = () => {};
  const promise = new Promise((resolve) => { resolveDone = resolve; });
  const state = { scope, promise, timer: null, running: false, notified: false, idleSince: 0 };
  pendingReload = state;
  // Keep other reload paths (inline index.html listener, second tab of this
  // origin) from navigating while this one is deferred.
  markReloadGuard(scope, 60_000);

  const doc = globalThis.document;
  const onVisibility = () => {
    if (doc?.visibilityState !== 'hidden' || state.running) return;
    if (state.timer) clearTimeout(state.timer);
    tick();
  };

  const run = async () => {
    if (state.running) return;
    state.running = true;
    try { doc?.removeEventListener?.('visibilitychange', onVisibility); } catch {}
    // The page loaded by this reload must ignore the follow-up service-worker
    // claim; its assets already came from the network.
    markReloadGuard(scope, 20_000);
    try { globalThis.dispatchEvent?.(new CustomEvent('pm-before-app-reload', { detail: { reason, scopeId: scope } })); } catch {}
    try { await prepare?.(); } catch {}
    resolveDone(true);
    try { globalThis.location?.reload?.(); } catch {}
  };

  function tick() {
    state.timer = null;
    if (state.running) return;
    if (isComposerBusy()) {
      state.idleSince = 0;
      markReloadGuard(scope, 60_000);
      if (!state.notified) {
        state.notified = true;
        try { notify?.({ reason, scopeId: scope }); } catch {}
      }
      state.timer = setTimeout(tick, BUSY_POLL_MS);
      return;
    }
    const hidden = doc?.visibilityState === 'hidden';
    if (state.notified && !hidden) {
      if (!state.idleSince) state.idleSince = Date.now();
      if (Date.now() - state.idleSince < IDLE_GRACE_MS) {
        state.timer = setTimeout(tick, 500);
        return;
      }
    }
    run();
  }

  try { doc?.addEventListener?.('visibilitychange', onVisibility); } catch {}
  state.timer = setTimeout(tick, Math.max(0, Number(delayMs) || 0));
  return promise;
}

// Test hook: forget a pending request (never used by product code).
export function __resetAppReloadCoordinatorForTests() {
  if (pendingReload?.timer) clearTimeout(pendingReload.timer);
  pendingReload = null;
  blockers.clear();
}

try {
  globalThis.pmRequestAppReload = requestAppReload;
  globalThis.pmIsReloadGuardActive = isReloadGuardActive;
} catch {}
