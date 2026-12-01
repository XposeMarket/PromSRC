// Regression (Dec 1 2026): after a pull + gateway restart the desktop app kept
// running the old web UI until Raul closed and reopened it, and Ctrl+R/F5 did
// nothing. Electron has no application menu (so no Reload accelerators) and no
// service worker (the mobile PWA's update path), and the gateway's restart
// reload notice only fires on some restart paths. Covers:
//  - the desktop build watch: baseline, unchanged, settled change -> one
//    reload through the coordinator, still-changing tree, unavailable gateway,
//    focus throttle, reload spacing, fetch parsing;
//  - the page's plain Ctrl/Cmd+R (skipped inside the in-app terminal);
//  - Electron main's F5 / Ctrl+F5 / Ctrl+Shift+R handling;
//  - the wiring (desktop entry, Electron window, gateway route).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const require = createRequire(import.meta.url);

const {
  WEB_UI_BUILD_URL,
  createWebUiBuildWatch,
  fetchWebUiBuildId,
  isPageReloadShortcut,
} = await import(pathToFileURL(path.join(root, 'web-ui/src/features/shell/desktop-ui-refresh.js')).href);
const { reloadActionForInput, installReloadShortcuts } = require(path.join(root, 'electron', 'reload-shortcuts.js'));

// ── Fake clock and timers ────────────────────────────────────────────────
let clock = 5_000_000;
let timers = [];
const setTimer = (fn, ms = 0) => { const t = { fn, at: clock + Math.max(0, Number(ms) || 0) }; timers.push(t); return t; };
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function advance(ms) {
  const end = clock + ms;
  for (;;) {
    await flush();
    timers.sort((a, b) => a.at - b.at);
    const next = timers[0];
    if (!next || next.at > end) break;
    timers.shift();
    clock = next.at;
    next.fn();
  }
  clock = end;
  await flush();
}
function memoryStorage() {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

function harness({ ids = [], storage = memoryStorage() } = {}) {
  const state = { current: ids[0] ?? '', reads: 0, reloads: [] };
  timers = [];
  const watch = createWebUiBuildWatch({
    readBuildId: async () => { state.reads += 1; return state.current; },
    reload: (request) => { state.reloads.push(request); },
    prepare: async () => {},
    now: () => clock,
    setTimer,
    storage,
    settleMs: 4_000,
    minGapMs: 15_000,
    reloadSpacingMs: 60_000,
  });
  return { watch, state, storage };
}

// 1. Boot snapshot, then an unchanged gateway never reloads.
{
  const { watch, state } = harness({ ids: ['src-aaaa'] });
  assert.equal(await watch.check({ force: true }), 'baseline');
  assert.equal(watch.loadedId, 'src-aaaa');
  assert.equal(await watch.check({ force: true }), 'current');
  assert.equal(state.reloads.length, 0, 'an unchanged build must not reload');
}

// 2. A pull + restart: the id changes, holds across the settle read, and the
//    page reloads exactly once through the coordinator.
{
  const { watch, state, storage } = harness({ ids: ['src-aaaa'] });
  await watch.check({ force: true });
  state.current = 'src-bbbb';
  const pending = watch.check({ force: true });
  await advance(4_000);
  assert.equal(await pending, 'reload');
  assert.equal(state.reloads.length, 1, 'a settled new build reloads once');
  assert.equal(state.reloads[0].scopeId, 'web-ui-build:src-bbbb');
  assert.equal(typeof state.reloads[0].prepare, 'function', 'service-worker pages get their caches prepared');
  assert.match(storage.getItem('pm_webui_build_reload'), /src-bbbb/);
  assert.equal(await watch.check({ force: true }), 'reloading', 'no second reload while one is pending');
  assert.equal(state.reloads.length, 1);
}

// 3. A pull/sync still rewriting files: no reload until the id settles, then
//    the retry reloads without waiting for the slow poll.
{
  const { watch, state } = harness({ ids: ['src-aaaa'] });
  await watch.check({ force: true });
  state.current = 'src-bbbb';
  const first = watch.check({ force: true });
  await advance(2_000);
  state.current = 'src-cccc';
  await advance(2_000);
  assert.equal(await first, 'settling');
  assert.equal(state.reloads.length, 0, 'a still-changing tree must not reload');
  await advance(4_000 + 4_000);
  assert.equal(state.reloads.length, 1, 'the scheduled retry reloads once the id holds');
  assert.equal(state.reloads[0].scopeId, 'web-ui-build:src-cccc');
}

// 4. Gateway unreachable (mid-restart, or an older gateway without the route):
//    no baseline and no reload; the first real id becomes the baseline.
{
  const { watch, state } = harness({ ids: [''] });
  assert.equal(await watch.check({ force: true }), 'unavailable');
  assert.equal(watch.loadedId, '');
  state.current = 'src-dddd';
  assert.equal(await watch.check({ force: true }), 'baseline');
  assert.equal(state.reloads.length, 0);
}

// 5. Focus/visibility checks are throttled; forced checks (boot, reconnect) are not.
{
  const { watch, state } = harness({ ids: ['src-aaaa'] });
  await watch.check({ force: true });
  await advance(1_000);
  assert.equal(await watch.check(), 'throttled');
  assert.equal(state.reads, 1);
  await advance(15_000);
  assert.equal(await watch.check(), 'current');
  assert.equal(state.reads, 2);
}

// 6. Reload spacing: a tree that keeps changing cannot loop. A build reload in
//    the last minute (same tab, persisted in sessionStorage) defers the next.
{
  const storage = memoryStorage();
  storage.setItem('pm_webui_build_reload', JSON.stringify({ id: 'src-aaaa', at: clock - 10_000 }));
  const { watch, state } = harness({ ids: ['src-aaaa'], storage });
  await watch.check({ force: true });
  state.current = 'src-eeee';
  const pending = watch.check({ force: true });
  await advance(4_000);
  assert.equal(await pending, 'spaced');
  assert.equal(state.reloads.length, 0, 'a reload within a minute of the last one waits');
  await advance(60_000);
  assert.equal(state.reloads.length, 1, 'it reloads once the spacing has passed');
}

// 7. The real fetch reader: no-store request to the route, tolerant of errors.
{
  const calls = [];
  const okFetch = async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => ({ buildId: ' src-ffff ' }) }; };
  assert.equal(await fetchWebUiBuildId(okFetch), 'src-ffff');
  assert.equal(calls[0].url, WEB_UI_BUILD_URL);
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(await fetchWebUiBuildId(async () => ({ ok: false, json: async () => ({}) })), '');
  assert.equal(await fetchWebUiBuildId(async () => { throw new Error('ECONNREFUSED'); }), '');
  assert.equal(await fetchWebUiBuildId(async () => ({ ok: true, json: async () => ({ buildId: 42 }) })), '');
}

// 8. Page reload key: plain Ctrl+R (Cmd+R on macOS), never inside the terminal.
{
  const target = (inTerminal = false) => ({ closest: (selector) => (inTerminal && selector === '.xterm' ? {} : null) });
  const key = (over = {}) => ({ key: 'r', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, repeat: false, defaultPrevented: false, target: target(), ...over });
  assert.equal(isPageReloadShortcut(key()), true);
  assert.equal(isPageReloadShortcut(key({ key: 'R' })), true, 'caps lock still reloads');
  assert.equal(isPageReloadShortcut(key({ target: target(true) })), false, 'the terminal keeps Ctrl+R for history search');
  assert.equal(isPageReloadShortcut(key({ shiftKey: true })), false, 'Ctrl+Shift+R belongs to Electron main');
  assert.equal(isPageReloadShortcut(key({ defaultPrevented: true })), false);
  assert.equal(isPageReloadShortcut(key({ repeat: true })), false);
  assert.equal(isPageReloadShortcut(key({ key: 't' })), false);
  assert.equal(isPageReloadShortcut(key({ ctrlKey: false })), false);
  assert.equal(isPageReloadShortcut(key({ ctrlKey: false, metaKey: true }), { mac: true }), true);
  assert.equal(isPageReloadShortcut(key(), { mac: true }), false, 'Ctrl+R is not reload on macOS');
}

// 9. Electron main: F5, Ctrl+F5 and Ctrl/Cmd+Shift+R reload the renderer.
{
  const down = (over = {}) => ({ type: 'keyDown', key: 'F5', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false, ...over });
  assert.equal(reloadActionForInput(down(), 'win32'), 'reload');
  assert.equal(reloadActionForInput(down({ control: true }), 'win32'), 'reload-ignoring-cache');
  assert.equal(reloadActionForInput(down({ shift: true }), 'win32'), 'reload-ignoring-cache');
  assert.equal(reloadActionForInput(down({ key: 'R', control: true, shift: true }), 'win32'), 'reload-ignoring-cache');
  assert.equal(reloadActionForInput(down({ key: 'R', meta: true, shift: true }), 'darwin'), 'reload-ignoring-cache');
  assert.equal(reloadActionForInput(down({ key: 'r', control: true }), 'win32'), null, 'plain Ctrl+R is the page\'s (terminal-aware)');
  assert.equal(reloadActionForInput(down({ type: 'keyUp' }), 'win32'), null);
  assert.equal(reloadActionForInput(down({ isAutoRepeat: true }), 'win32'), null);
  assert.equal(reloadActionForInput(down({ alt: true }), 'win32'), null);
  assert.equal(reloadActionForInput(down({ key: 'a' }), 'win32'), null);

  const calls = [];
  let handler = null;
  const webContents = {
    on: (name, fn) => { if (name === 'before-input-event') handler = fn; },
    reload: () => calls.push('reload'),
    reloadIgnoringCache: () => calls.push('reloadIgnoringCache'),
  };
  const logged = [];
  assert.equal(installReloadShortcuts(webContents, { platform: 'win32', onReload: (action) => logged.push(action) }), true);
  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  handler(event, down());
  handler(event, down({ key: 'R', control: true, shift: true }));
  handler(event, down({ key: 'a' }));
  assert.deepEqual(calls, ['reload', 'reloadIgnoringCache']);
  assert.equal(prevented, 2, 'only reload keys are consumed');
  assert.deepEqual(logged, ['reload', 'reload-ignoring-cache']);
}

// 10. Wiring: the desktop entry installs it (not on mobile or in creative
//     render windows), the Electron main window installs the keys, and the
//     gateway serves the id uncached. Electron still skips the service worker,
//     which is why this path exists.
{
  const entry = read('web-ui/src/desktop-entry.js');
  assert.match(entry, /import \{ installDesktopUiRefresh \} from '\.\/features\/shell\/desktop-ui-refresh\.js';/);
  assert.match(entry, /\} else \{[\s\S]*?if \(!window\.__PROM_CREATIVE_RENDER_CONTEXT\?\.enabled\) installDesktopUiRefresh\(window\);[\s\S]*?\n\}/,
    'installed only in the desktop (non-mobile) branch and never in creative render windows');
  const main = read('electron/main.js');
  assert.match(main, /require\('\.\/reload-shortcuts'\)/);
  assert.match(main, /installReloadShortcuts\(mainWindow\.webContents,/);
  assert.match(main, /Menu\.setApplicationMenu\(null\)/, 'premise: the app runs without menu accelerators');
  const app = read('src/gateway/core/app.ts');
  assert.match(app, /app\.get\('\/api\/web-ui\/build', \(_req, res\) => \{\s*res\.setHeader\('Cache-Control', 'no-store'\);\s*res\.json\(\{ buildId: resolveWebUiBuildId\(webUiPath\) \}\);/);
  assert.match(read('web-ui/index.html'), /if \(window\.navigator\.userAgent\.includes\('Electron'\)\) return;/,
    'premise: Electron registers no service worker');
}

console.log('PASS desktop UI refresh: build watch (baseline/unchanged/settled reload/settling/unavailable/throttle/spacing/fetch), page Ctrl+R terminal-aware, Electron F5/Ctrl+Shift+R, wiring');
