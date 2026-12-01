// Desktop app refresh: reload keys, and picking up a newer web UI by itself.
//
// Electron runs without an application menu, which also removes Chromium's
// Reload accelerators, and it never registers the service worker that keeps
// the mobile PWA current. So after a pull + gateway restart the desktop app
// kept running the old UI, and Ctrl+R/F5 did nothing, until it was closed and
// reopened. The gateway's restart reload notice (ws `dev_reload_requested`)
// only fires on some restart paths, so it cannot be the only signal.
//
// GET /api/web-ui/build returns the id of the web UI the gateway serves (the
// same id stamped into the service worker, src/gateway/core/web-ui-build-id.ts).
// This module snapshots it at boot and reads it again when the socket
// reconnects (gateway restart), when the window comes back, and on a slow poll
// (UI-only deploys without a restart). A changed id must hold across two reads,
// because a pull or sync rewrites files for a while. Then the shared reload
// coordinator reloads once the composer is idle and dictation has stopped.
//
// F5, Ctrl+F5 and Ctrl/Cmd+Shift+R are handled by Electron main
// (electron/reload-shortcuts.js), so they work even if this page failed to
// boot. Plain Ctrl/Cmd+R is handled here so the in-app terminal keeps it for
// shell history search.
import { prepareServiceWorkerReload, requestAppReload } from '../chat/app-reload-coordinator.js';

export const WEB_UI_BUILD_URL = '/api/web-ui/build';
export const WEB_UI_BUILD_POLL_MS = 120_000;
const SETTLE_MS = 4_000;
const MIN_CHECK_GAP_MS = 15_000;
// A source tree that keeps changing (a long sync, a watcher writing files)
// must not turn into a reload loop: at most one build reload per minute.
const RELOAD_SPACING_MS = 60_000;
const LAST_RELOAD_KEY = 'pm_webui_build_reload';

function sessionStore() {
  try { return globalThis.sessionStorage || null; } catch { return null; }
}

export async function fetchWebUiBuildId(fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(WEB_UI_BUILD_URL, { cache: 'no-store', credentials: 'same-origin' });
    if (!response?.ok) return '';
    const body = await response.json();
    return typeof body?.buildId === 'string' ? body.buildId.trim() : '';
  } catch {
    return '';
  }
}

export function createWebUiBuildWatch({
  readBuildId = () => fetchWebUiBuildId(),
  reload = (request) => requestAppReload(request),
  prepare = () => prepareServiceWorkerReload(),
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  storage = sessionStore(),
  settleMs = SETTLE_MS,
  minGapMs = MIN_CHECK_GAP_MS,
  reloadSpacingMs = RELOAD_SPACING_MS,
} = {}) {
  let loadedId = '';
  let lastCheckAt = -Infinity;
  let inFlight = null;
  let retryTimer = null;
  let reloading = false;

  const wait = (ms) => new Promise((resolve) => { setTimer(resolve, ms); });

  function lastReloadAt() {
    try { return Number(JSON.parse(storage?.getItem(LAST_RELOAD_KEY) || 'null')?.at) || 0; } catch { return 0; }
  }

  function retryIn(ms) {
    if (retryTimer) return;
    retryTimer = setTimer(() => { retryTimer = null; void check({ force: true }); }, Math.max(250, ms));
  }

  async function compare() {
    const current = await readBuildId();
    if (!current) return 'unavailable';
    if (!loadedId) { loadedId = current; return 'baseline'; }
    if (current === loadedId) return 'current';
    await wait(settleMs);
    const settled = await readBuildId();
    if (settled !== current) { retryIn(settleMs); return 'settling'; }
    const spacingLeft = lastReloadAt() + reloadSpacingMs - now();
    if (spacingLeft > 0) { retryIn(spacingLeft); return 'spaced'; }
    reloading = true;
    try { storage?.setItem(LAST_RELOAD_KEY, JSON.stringify({ id: settled, at: now() })); } catch {}
    reload({ scopeId: `web-ui-build:${settled}`, reason: 'Prometheus web UI updated', prepare });
    return 'reload';
  }

  // force skips the focus/visibility throttle (boot, socket reconnect, retries).
  function check({ force = false } = {}) {
    if (reloading) return Promise.resolve('reloading');
    if (inFlight) return inFlight;
    const at = now();
    if (!force && at - lastCheckAt < minGapMs) return Promise.resolve('throttled');
    lastCheckAt = at;
    inFlight = compare().catch(() => 'error').finally(() => { inFlight = null; });
    return inFlight;
  }

  return {
    check,
    get loadedId() { return loadedId; },
  };
}

// Plain Ctrl+R (Cmd+R on macOS). Shift variants belong to Electron main.
export function isPageReloadShortcut(event, { mac = false } = {}) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (event.altKey || event.shiftKey) return false;
  const accel = mac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey);
  if (!accel || String(event.key || '').toLowerCase() !== 'r') return false;
  // The in-app terminal (xterm) uses Ctrl+R for shell reverse history search.
  if (event.target?.closest?.('.xterm')) return false;
  return true;
}

export function installDesktopUiRefresh(win = globalThis.window) {
  if (!win) return null;
  if (win.__pmDesktopUiRefresh) return win.__pmDesktopUiRefresh;
  const doc = win.document;
  const watch = createWebUiBuildWatch();
  win.__pmDesktopUiRefresh = watch;

  void watch.check({ force: true });
  const soft = () => { void watch.check(); };
  win.addEventListener('focus', soft);
  win.addEventListener('online', soft);
  doc?.addEventListener?.('visibilitychange', () => { if (doc.visibilityState === 'visible') soft(); });
  win.setInterval(soft, WEB_UI_BUILD_POLL_MS);
  // A reconnect usually means the gateway restarted: compare right away.
  Promise.resolve(win.__PROM_DESKTOP_MODULES_READY)
    .then(() => win.wsEventBus?.on?.('ws:open', () => { void watch.check({ force: true }); }))
    .catch(() => {});

  if (/Electron/i.test(String(win.navigator?.userAgent || ''))) {
    const mac = /Mac/i.test(String(win.navigator?.platform || ''));
    win.addEventListener('keydown', (event) => {
      if (!isPageReloadShortcut(event, { mac })) return;
      event.preventDefault();
      win.location.reload();
    });
  }
  return watch;
}
