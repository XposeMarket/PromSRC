// Mobile boot on slow networks.
// 1) web-ui/mobile.html's inline boot watchdog used to wipe every prometheus-* cache and
//    reload at a fixed 12 s, so a Slow 3G cold load (~55 s, still downloading) was thrown
//    away and reloaded. It must repair only when the load stops making progress (or the app
//    module fails), and still self-repair a stalled installed PWA (stale service worker).
// 2) mobile-pages.js reconciled pending approvals with Object.values(_mobileBackgroundSpawnLanes())
//    before the lazy chat renderer loaded; the proxy returned undefined and every retry threw.
// Runs the real inline script and the real functions in node:vm with fake time and network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'web-ui/mobile.html'), 'utf8');
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('pmMobileBootWatchdogDecision'));
assert.ok(inline, 'mobile.html inline boot watchdog with pmMobileBootWatchdogDecision');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const store = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

function bootEnv({ online = true, session = {} } = {}) {
  let now = 0;
  const timers = [];
  const env = { replaced: [], deleted: [], unregistered: false, rendered: false, screens: [], resources: [], errorListener: null };
  const rootEl = {
    _html: '<div class="pm-mobile-startup">Loading Prometheus…</div>',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; env.screens.push(v.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()); },
    get firstElementChild() { return { className: env.rendered ? 'pm-app' : 'pm-mobile-startup' }; },
    querySelector: () => (env.rendered ? {} : null),
  };
  const ctx = {
    document: { readyState: 'interactive', getElementById: (id) => (id === 'mobile-root' ? rootEl : id === 'pm-mobile-startup-repair' ? { addEventListener() {} } : null) },
    performance: { now: () => now, getEntriesByType: () => env.resources, setResourceTimingBufferSize() {} },
    navigator: { onLine: online, serviceWorker: { getRegistration: async () => ({ unregister: async () => { env.unregistered = true; return true; } }) } },
    caches: { keys: async () => ['prometheus-shell-v9', 'third-party'], delete: async (k) => { env.deleted.push(k); return true; } },
    location: { href: 'https://gw.test/mobile/', replace: (u) => env.replaced.push({ at: now, url: u }) },
    sessionStorage: store(session),
    localStorage: store(),
    setTimeout: (fn, ms) => { timers.push({ at: now + (ms || 0), fn }); return timers.length; },
    URL, console,
  };
  ctx.window = ctx;
  ctx.addEventListener = (type, fn) => { if (type === 'error') env.errorListener = fn; };
  vm.createContext(ctx);
  vm.runInContext(inline, ctx);
  env.ctx = ctx;
  env.now = () => now;
  env.resource = (bytes = 20000) => env.resources.push({ transferSize: bytes });
  // Advance fake time, firing due timers in order; onTick(t) runs every 500 ms of fake time.
  env.run = async (untilMs, onTick = () => {}) => {
    while (now < untilMs) {
      now = Math.min(untilMs, now + 500);
      onTick(now);
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > now) break;
        timers.shift().fn();
      }
      await flush();
    }
  };
  return env;
}

// --- pure decision ---------------------------------------------------------
{
  const { ctx } = bootEnv();
  const d = (s) => ctx.pmMobileBootWatchdogDecision({ rendered: false, failed: false, online: true, ...s });
  assert.equal(d({ rendered: true, elapsedMs: 60000, sinceProgressMs: 60000 }), 'done');
  assert.equal(d({ elapsedMs: 5000, sinceProgressMs: 5000, failed: true }), 'wait', 'nothing happens before the 12 s floor');
  assert.equal(d({ elapsedMs: 12000, sinceProgressMs: 1000 }), 'wait', 'old 12 s cutoff no longer repairs a progressing load');
  assert.equal(d({ elapsedMs: 49000, sinceProgressMs: 3000 }), 'wait', 'slow but progressing (Slow 3G) keeps waiting');
  assert.equal(d({ elapsedMs: 25000, sinceProgressMs: 20000 }), 'repair', 'no progress for 20 s repairs');
  assert.equal(d({ elapsedMs: 12000, sinceProgressMs: 0, failed: true }), 'repair', 'failed app module repairs after the floor');
  assert.equal(d({ elapsedMs: 40000, sinceProgressMs: 40000, online: false }), 'wait', 'offline: never wipe caches');
  assert.equal(d({ elapsedMs: 121000, sinceProgressMs: 40000, online: false }), 'offer', 'offline past the ceiling: manual button only');
  assert.equal(d({ elapsedMs: 121000, sinceProgressMs: 1000 }), 'offer', 'still trickling past 120 s: manual button, no auto wipe');
}

// --- slow but progressing load (Slow 3G shape): no reload, no cache wipe ----------
{
  const env = bootEnv();
  await env.run(56000, (t) => { if (t % 1500 === 0) env.resource(); if (t >= 55800) env.rendered = true; });
  await env.run(90000);
  assert.deepEqual(env.replaced, [], 'progressing load is never reloaded');
  assert.deepEqual(env.deleted, [], 'progressing load never loses its caches');
  assert.equal(env.unregistered, false);
  assert.ok(!env.screens.some((s) => /Refreshing|could not finish/.test(s)), `no repair UI: ${env.screens.join(' / ')}`);
}

// --- long gaps between completions (one big file on Slow 3G) still count as progress ---
{
  const env = bootEnv();
  await env.run(70000, (t) => { if (t % 15000 === 0) env.resource(400000); if (t >= 68000) env.rendered = true; });
  assert.deepEqual(env.replaced, [], '15 s gaps are under the 20 s stall window');
}

// --- stalled load (stale SW holds a script request): still self-repairs once -----
{
  const env = bootEnv();
  env.resource(); env.resource();
  await env.run(40000);
  assert.equal(env.replaced.length, 1, 'stalled load repairs exactly once');
  assert.match(env.replaced[0].url, /[?&]pm_recover=\d+/);
  assert.ok(env.replaced[0].at >= 20000 && env.replaced[0].at <= 24000, `repair at ~20 s of no progress, got ${env.replaced[0].at}`);
  assert.deepEqual(env.deleted, ['prometheus-shell-v9'], 'only prometheus-* caches are deleted');
  assert.equal(env.unregistered, true, 'stale service worker is unregistered');
  assert.ok(env.screens.includes('Refreshing Prometheus…'));
  assert.ok(Number(env.ctx.sessionStorage.getItem('pm_mobile_boot_repair_at')) > 0, 'retry guard is armed');
}

// --- retry guard: a second stall within 60 s offers the manual button instead -----
{
  const env = bootEnv({ session: { pm_mobile_boot_repair_at: String(Date.now() - 5000) } });
  await env.run(40000);
  assert.deepEqual(env.replaced, [], 'no reload loop');
  assert.ok(env.screens.some((s) => /could not finish loading/.test(s)), 'manual Repair app cache button shown');
}

// --- app module failed to load: repair after the floor even while other bytes move ---
{
  const env = bootEnv();
  await env.run(13000, (t) => {
    env.resource();
    if (t === 3000) env.errorListener({ target: { tagName: 'SCRIPT', type: 'module' } });
  });
  assert.equal(env.replaced.length, 1, 'module failure repairs');
  assert.ok(env.replaced[0].at >= 12000, 'but not before the 12 s floor');
}

// --- offline stall: never wipe -----
{
  const env = bootEnv({ online: false });
  await env.run(60000);
  assert.deepEqual(env.deleted, [], 'offline boot keeps its caches');
  assert.deepEqual(env.replaced, []);
}

// --- approvals: lanes guard before the lazy chat renderer loads ------------------
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  let depth = 0;
  for (let i = source.indexOf('{', source.indexOf(')', start)); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}
{
  const pages = readPageSource(path.join(root, 'web-ui/src/mobile/mobile-pages.js'));
  const upserts = [];
  const ctx = {
    __pmChat: {
      threads: { s1: [{ approvalRequest: { id: 'gone', status: 'pending' } }] },
      backgroundSpawnLanes: { bg_1: { status: 'approval_required', approvalRequest: { id: 'lane-gone', status: 'pending' } } },
      pendingApprovals: { stale: {} },
    },
    rendererLoaded: false,
    _mobileChatRendererInvoke(name) { return ctx.rendererLoaded && name === '_mobileBackgroundSpawnLanes' ? ctx.__pmChat.backgroundSpawnLanes : undefined; },
    _normalizeMobileApproval: (a) => ({ ...a }),
    _upsertMobilePendingApproval: (a) => upserts.push(a.id),
  };
  vm.createContext(ctx);
  vm.runInContext(`${extractFunction(pages, '_mobileBackgroundSpawnLanes')}\n${extractFunction(pages, '_replaceMobilePendingApprovals')}`, ctx);

  assert.equal(ctx._mobileBackgroundSpawnLanes(), ctx.__pmChat.backgroundSpawnLanes, 'renderer not loaded: shared lanes object, not undefined');
  assert.doesNotThrow(() => ctx._replaceMobilePendingApprovals([{ id: 'keep', status: 'pending' }]), 'reconcile must not throw before the renderer loads');
  assert.equal(ctx.__pmChat.threads.s1[0].approvalRequest.status, 'resolved');
  assert.equal(ctx.__pmChat.backgroundSpawnLanes.bg_1.approvalRequest.status, 'resolved', 'stale lane approval resolved');
  assert.equal(ctx.__pmChat.backgroundSpawnLanes.bg_1.status, 'running');
  assert.deepEqual(upserts, ['keep'], 'pending approvals are upserted');

  delete ctx.__pmChat.backgroundSpawnLanes;
  const created = ctx._mobileBackgroundSpawnLanes();
  assert.ok(created && typeof created === 'object' && ctx.__pmChat.backgroundSpawnLanes === created, 'missing lanes map is created on the shared state');
  assert.doesNotThrow(() => ctx._replaceMobilePendingApprovals([]));
  ctx.rendererLoaded = true;
  assert.equal(ctx._mobileBackgroundSpawnLanes(), ctx.__pmChat.backgroundSpawnLanes, 'renderer loaded: same object');
}

console.log('Mobile boot watchdog + approvals lanes guard PASS: progressing Slow 3G load kept, stalled load repairs once at ~20 s, guard/offline/module-failure paths, reconcile safe before the renderer.');
