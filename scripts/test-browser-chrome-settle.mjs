// Regression + benchmark for bounded Chrome-lane click/snapshot/open readiness
// (src/gateway/browser/settle.ts) and the in-app selector pre-scan policy
// (electron/native-browser-frames.js nativeTargetNeedsPreScan).
// Run: node --import tsx scripts/test-browser-chrome-settle.mjs
// The real-browser half launches a DISPOSABLE headless Chrome (Playwright temp
// profile, never a user profile) against a local 127.0.0.1 fixture. If no
// Chrome/Chromium can be launched it prints SKIP for that half; the
// deterministic half always runs.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
const require = createRequire(import.meta.url);
const { waitForPageSettle, settlePageWithin, supportsAdaptiveSettle, startNavigationWatch, CHROME_CLICK_SETTLE_MAX_MS } = require('../src/gateway/browser/settle.ts');
const { clickByRef, clickBySelector } = require('../src/gateway/browser/snapshot.ts');
const frames = require('../electron/native-browser-frames.js');
const near = (ms) => Math.round(ms);

// ---------- 1. deterministic: wall-clock bound, extension shim, await semantics ----------
{
  // evaluate never resolves (renderer hung / navigation swallowed the promise): still bounded.
  const hung = { evaluate: () => new Promise(() => {}), waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)), mainFrame: () => ({}), on() {}, off() {} };
  const t0 = performance.now();
  const r = await waitForPageSettle(hung, { maxMs: 300 });
  const took = performance.now() - t0;
  assert.equal(r.settledBy, 'timeout');
  // Upper bound is loose: CI runs shards in parallel and timers drift under load.
  assert.ok(took >= 290 && took < 1200, `hung evaluate must be wall-clock bounded at the cap, took ${took}`);

  // Unknown evaluate failure keeps the conservative old behavior (waits the rest of the budget).
  const broken = { evaluate: async () => { throw new Error('boom'); }, waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)), mainFrame: () => ({}), on() {}, off() {} };
  const t1 = performance.now();
  assert.equal((await waitForPageSettle(broken, { maxMs: 200 })).settledBy, 'unavailable');
  assert.ok(performance.now() - t1 >= 190, 'unknown failure must not shorten the old sleep');

  // Extension relay shim (no mainFrame/request events) keeps the exact legacy fixed sleep.
  const slept = [];
  const shim = { evaluate: async () => 'dom_quiet', waitForTimeout: async (ms) => { slept.push(ms); }, on() { return this; }, off() { return this; } };
  assert.equal(supportsAdaptiveSettle(shim), false);
  await settlePageWithin(shim, 250);
  assert.deepEqual(slept, [250], 'extension shim must keep its fixed sleep');

  // Zero budget = no wait and no page call (observe:"none" fast ack path).
  let touched = false;
  const r0 = await waitForPageSettle({ evaluate: async () => { touched = true; }, waitForTimeout: async () => { touched = true; } }, { maxMs: 0 });
  assert.equal(r0.settledBy, 'skipped');
  assert.equal(touched, false);
  console.log('PASS deterministic: wall-clock bound, conservative failure, extension fixed sleep, zero budget');
}

// A stalled attach or protocol call must not hold the click or leak a CDP session.
for (const stall of ['attach', 'Network.enable']) {
  let release, clicks = 0, detaches = 0, clickTime = 0;
  const gate = new Promise(r => { release = r; });
  const cdp = { on() {}, detach: async () => { detaches++; }, send: async method => {
    if (method === stall) await gate;
    return { frameTree: { frame: { id: 'main' } } };
  } };
  const waits = [], locator = { first() { return this; }, count: async () => 1, evaluate: async () => null,
    scrollIntoViewIfNeeded: async () => {}, click: async () => { clicks++; clickTime = performance.now(); } };
  const page = { locator: () => locator, context: () => ({ newCDPSession: async () => { if (stall === 'attach') await gate; return cdp; } }),
    waitForTimeout: async ms => { waits.push(ms); await new Promise(r => setTimeout(r, ms)); } };
  const start = performance.now(), watchdog = setTimeout(release, 2000);
  try {
    await clickBySelector(page, '#test', { adaptive: true, settleMs: 50 });
    assert.ok(clicks === 1 && clickTime - start < 1000 && performance.now() - start < 1050, stall);
    assert.deepEqual(waits, [50]);
  } finally { clearTimeout(watchdog); release(); }
  await new Promise(r => setImmediate(r));
  assert.equal(detaches, 1, stall);
}

// ---------- 2. in-app (Electron) fill pre-scan policy: refs keep it, selectors skip it ----------
// Fill only. In-app click keeps the base unconditional snapshot; this policy is not applied to clicks.
{
  const need = frames.nativeTargetNeedsPreScan;
  assert.equal(need({ ref: 5 }), true, 'ref click must keep the snapshot + frame scan');
  assert.equal(need({}), true);
  assert.equal(need({ selector: '   ', ref: 3 }), true, 'blank selector falls back to ref semantics');
  assert.equal(need({ selector: '#buy' }), false, 'explicit selector does not need the scan');
  assert.equal(need({ selector: '#buy', ref: 7 }), false, 'selector wins over ref, so no scan');
  assert.equal(need({ selector: `[${frames.REF_ATTR}="4"]` }), true, 'selector naming ref stamps keeps the scan');
  assert.equal(need({ selector: `[${frames.FRAME_ATTR}]` }), true);
  assert.equal(need({ selector: `[${frames.REF_ATTR.toUpperCase()}]` }), true);
  assert.equal(need({ selector: String.raw`[\64 ata-sc-ref]` }), true);
  // Selector resolution is independent of the scan: a plain deep querySelector in
  // the main document, never a ref stamp (iframe content is unchanged: not reachable
  // by selector before or after).
  const selectorTarget = frames.nativeDeepTarget({ selector: '#buy', ref: 7 });
  assert.ok(selectorTarget.includes('"#buy"') && !selectorTarget.includes(frames.REF_ATTR));
  const refTarget = frames.nativeDeepTarget({ ref: 7 });
  assert.ok(refTarget.includes(frames.REF_ATTR), 'ref target resolves through the stamps the scan writes');
  console.log('PASS in-app fill pre-scan policy: ref keeps scan, explicit selector skips, ref-attr selectors keep');
}

// ---------- 3. real disposable Chrome on a local fixture ----------
const FIXTURE = `<!doctype html><html><head><title>settle fixture</title></head><body>
<button data-sc-ref="1" id="static">static</button>
<button data-sc-ref="2" id="burst" onclick="let n=0;const t=setInterval(()=>{document.getElementById('out').textContent='b'+(++n);if(n>=14){clearInterval(t);document.getElementById('out').dataset.done='1'}},50)">burst 700ms</button>
<button data-sc-ref="3" id="forever" onclick="setInterval(()=>{document.getElementById('out').textContent=String(Math.random())},40)">forever</button>
<button data-sc-ref="4" id="fetch" onclick="setTimeout(()=>fetch('/slow').then(r=>r.text()).then(t=>{document.getElementById('late').textContent=t}),10)">late fetch</button>
<a data-sc-ref="5" id="nav" href="/page2">nav</a>
<button data-sc-ref="6" id="jsnav" onclick="setTimeout(()=>{location.href='/page2'},40)">js nav</button>
<select data-sc-ref="7" id="sel"><option>a</option><option>b</option></select>
<div id="out"></div><div id="late"></div>
${Array.from({ length: 250 }, (_, i) => `<a href="#x${i}" data-testid="row${i}">row ${i}</a>`).join('')}
</body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/slow') { setTimeout(() => { res.end('LATE_OK'); }, 450); return; }
  if (req.url === '/page2') { setTimeout(() => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>page2</title><h1 id="p2">page two</h1>'); }, 250); return; }
  res.setHeader('content-type', 'text/html'); res.end(FIXTURE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let browser = null;
try {
  const { chromium } = await import('playwright');
  const linuxPaths = process.platform === 'linux' ? ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(p => require('node:fs').existsSync(p)).map(executablePath => ({ executablePath })) : [];
  for (const opts of [{ channel: 'chrome' }, { channel: 'msedge' }, ...linuxPaths, {}]) {
    try { browser = await chromium.launch({ headless: true, ...opts }); break; }
    catch (error) { if (!/executable doesn't exist|distribution .* is not found/i.test(String(error))) throw error; }
  }
  if (!browser) {
    console.log('SKIP real-browser half: no launchable Chrome/Chromium (deterministic half passed)');
  } else {
    const context = await browser.newContext(); // fresh, disposable, no user profile
    const page = await context.newPage();
    const fresh = async () => { await page.goto(base, { waitUntil: 'domcontentloaded' }); };
    const timed = async (fn) => { const t = performance.now(); const v = await fn(); return { v, ms: performance.now() - t }; };

    // a) static click: returns early, far below the old 2000 ms.
    await fresh();
    let s = null;
    let r = await timed(() => clickByRef(page, 1, { settleMs: CHROME_CLICK_SETTLE_MAX_MS, onSettled: (x) => { s = x; } }));
    assert.equal(s.settledBy, 'dom_quiet');
    // Functional bound (well under the old fixed 2000 ms) with headroom for loaded CI hosts.
    assert.ok(r.ms < 1400, `static click settle should return before the old sleep, took ${r.ms}`);

    // b) no onSettled callback: the settle is still awaited (700 ms burst completes).
    await fresh();
    r = await timed(() => clickByRef(page, 2, { settleMs: CHROME_CLICK_SETTLE_MAX_MS }));
    assert.equal(await page.$eval('#out', (e) => e.dataset.done || ''), '1', 'burst must finish before click returns');
    assert.ok(r.ms >= 650, `burst settle returned before the DOM stopped changing: ${r.ms}`);

    // c) never-quiet page: waits the full old cap, never shorter.
    await fresh();
    r = await timed(() => clickByRef(page, 3, { settleMs: CHROME_CLICK_SETTLE_MAX_MS, onSettled: (x) => { s = x; } }));
    assert.equal(s.settledBy, 'timeout');
    assert.ok(r.ms >= CHROME_CLICK_SETTLE_MAX_MS - 20 && r.ms < CHROME_CLICK_SETTLE_MAX_MS + 1500, `never-quiet must wait the full cap and stay bounded: ${r.ms}`);

    // d) late render: DOM is quiet while the click's fetch is in flight; still waits for it.
    await fresh();
    r = await timed(() => clickBySelector(page, '#fetch', { settleMs: CHROME_CLICK_SETTLE_MAX_MS, onSettled: (x) => { s = x; } }));
    assert.equal(await page.$eval('#late', (e) => e.textContent), 'LATE_OK', `late fetch render must land before return (${s.settledBy})`);

    // e) link navigation: returns on the NEW document.
    await fresh();
    r = await timed(() => clickByRef(page, 5, { settleMs: CHROME_CLICK_SETTLE_MAX_MS, onSettled: (x) => { s = x; } }));
    assert.equal(s.settledBy, 'navigated');
    assert.ok(page.url().endsWith('/page2') && await page.$('#p2'), 'must settle on page2');

    // f) JS-scheduled navigation after the click resolves.
    await fresh();
    r = await timed(() => clickByRef(page, 6, { settleMs: CHROME_CLICK_SETTLE_MAX_MS, onSettled: (x) => { s = x; } }));
    assert.equal(s.settledBy, 'navigated', `js nav settledBy=${s.settledBy}`);
    assert.ok(page.url().endsWith('/page2'));

    // g) select via click keeps working (no navigation, quick).
    await fresh();
    r = await timed(() => clickByRef(page, 7, { settleMs: CHROME_CLICK_SETTLE_MAX_MS }));
    assert.ok(r.ms < 1400, `select click settle should return before the old sleep: ${r.ms}`);
    await page.keyboard.press('Escape').catch(() => {});

    // h) watch is disposed (no listener leak across clicks).
    const before = page.listenerCount('request');
    await fresh();
    await clickByRef(page, 1, { settleMs: 500 });
    assert.equal(page.listenerCount('request'), before, 'navigation watch must remove its listeners');
    void startNavigationWatch;

    // ---------- benchmark: old fixed sleeps vs bounded readiness ----------
    // CI default 3 samples (~20 s); PROM_SETTLE_BENCH_N=8 for a fuller benchmark.
    const N = Math.max(1, Number(process.env.PROM_SETTLE_BENCH_N || 3) || 3);
    const p50 = (a) => near([...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]);
    const bench = {};
    const runCase = async (name, oldFn, newFn) => {
      const o = []; const n = [];
      for (let i = 0; i < N; i++) { await fresh(); o.push((await timed(oldFn)).ms); await fresh(); n.push((await timed(newFn)).ms); }
      bench[name] = { oldP50Ms: p50(o), newP50Ms: p50(n) };
    };
    await runCase('click_static_observed',
      async () => { await clickByRef(page, 1, { settleMs: 1500, adaptive: false }); await page.waitForTimeout(500); },
      () => clickByRef(page, 1, { settleMs: CHROME_CLICK_SETTLE_MAX_MS }));
    await runCase('click_select_observed',
      async () => { await clickByRef(page, 7, { settleMs: 1500, adaptive: false }); await page.waitForTimeout(500); },
      () => clickByRef(page, 7, { settleMs: CHROME_CLICK_SETTLE_MAX_MS }));
    await runCase('click_link_navigation',
      async () => { await clickByRef(page, 5, { settleMs: 1500, adaptive: false }); await page.waitForTimeout(500); },
      () => clickByRef(page, 5, { settleMs: CHROME_CLICK_SETTLE_MAX_MS }));
    await runCase('snapshot_trailing_settle',
      () => page.waitForTimeout(250),
      () => settlePageWithin(page, 250));
    await runCase('open_snapshot_trailing_settle',
      () => page.waitForTimeout(1200),
      () => settlePageWithin(page, 1200));
    // In-app pre-scan proxy: cost of the main-frame native snapshot script the
    // selector path no longer runs (cross-frame scan excluded; Electron adds RPC).
    await fresh();
    const script = frames.buildNativeSnapshotScript();
    const scan = [];
    for (let i = 0; i < N; i++) scan.push((await timed(() => page.evaluate(script))).ms);
    bench.inapp_selector_prescan_mainframe_script_proxy = { removedP50Ms: p50(scan) };
    console.log(JSON.stringify({ kind: 'real_disposable_headless_chrome_local_fixture', lane: 'chrome_cdp_playwright', samplesPerCase: N, bench,
      caveats: 'Headless Chrome, 127.0.0.1 fixture, settle segment only (excludes snapshot/scan, gateway RPC, cursor events). In-app number is a Chrome-hosted proxy for the skipped main-frame scan, not an Electron measurement.' }));
    for (const k of ['click_static_observed', 'click_select_observed', 'click_link_navigation', 'snapshot_trailing_settle', 'open_snapshot_trailing_settle']) {
      assert.ok(bench[k].newP50Ms <= bench[k].oldP50Ms + 250, `${k} must not regress: ${JSON.stringify(bench[k])}`);
    }
    console.log('PASS real Chrome: static/burst/never-quiet/late-fetch/link-nav/js-nav/select/listener cleanup');
  }
} finally {
  await browser?.close().catch(() => {});
  server.close();
}
console.log('PASS: chrome settle + in-app pre-scan policy');
