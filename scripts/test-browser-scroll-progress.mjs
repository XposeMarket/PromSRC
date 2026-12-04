// Scroll-and-collect progress regression + benchmark.
// Drives the production browserScrollCollect paths (managed Chrome and the in-app
// browser RPC contract) against a disposable local headless Chromium and loopback
// fixtures: static, early-loading, late-loading, virtualized and never-loading feeds.
// Run: node --import tsx scripts/test-browser-scroll-progress.mjs
// SCROLL_BENCH_BASELINE=1 skips the speed/unit assertions (for measuring old code).
// The script re-executes itself with a scrubbed environment (no PROMETHEUS_* vars,
// temp data/workspace dirs) so it can never reach a live desktop app's browser RPC
// or write into a real Prometheus data dir.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.SCROLL_PROGRESS_ISOLATED !== '1') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-scroll-progress-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PROMETHEUS_/i.test(k)));
  Object.assign(env, { SCROLL_PROGRESS_ISOLATED: '1', PROMETHEUS_DATA_DIR: path.join(tmp, 'data'), PROMETHEUS_WORKSPACE_DIR: path.join(tmp, 'workspace') });
  const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { env, stdio: 'inherit' });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(child.status ?? 1);
}

let chromium;
try { ({ chromium } = await import('playwright')); } catch { ({ chromium } = await import('playwright-core')); }
// Load state.ts before browser-tools.ts: under tsx the import order decides whether
// both share one module instance of the managed-session map.
const { sessions } = await import('../src/gateway/browser/state.ts');
const { browserScrollCollect, browserScrollCollectV2, syncInHouseBrowserState } = await import('../src/gateway/browser-tools.ts');

const BASELINE = process.env.SCROLL_BENCH_BASELINE === '1';
const ROWS = 60;

// ---------- Part A: deterministic settle logic (fake clock) ----------
if (!BASELINE) {
  const sp = await import('../src/gateway/browser/scroll-progress.ts');
  const bounds = { min: 250, max: 5000, defaultCapMs: 1500 };
  assert.deepEqual(sp.resolveScrollDelayPlan(undefined, bounds), { mode: 'adaptive', capMs: 1500 });
  assert.deepEqual(sp.resolveScrollDelayPlan(0, bounds), { mode: 'adaptive', capMs: 1500 });
  assert.deepEqual(sp.resolveScrollDelayPlan('abc', bounds), { mode: 'adaptive', capMs: 1500 });
  assert.deepEqual(sp.resolveScrollDelayPlan(1500, bounds), { mode: 'explicit', delayMs: 1500 });
  assert.deepEqual(sp.resolveScrollDelayPlan(10, bounds), { mode: 'explicit', delayMs: 250 });
  assert.deepEqual(sp.resolveScrollDelayPlan(99999, bounds), { mode: 'explicit', delayMs: 5000 });

  const fakeClock = () => { const c = { t: 0 }; c.sleep = async (ms) => { c.t += ms; }; c.now = () => c.t; return c; };
  const motion = async (timeline, baselineY = 0, probeOverride) => {
    const c = fakeClock();
    const probe = probeOverride || (async () => { const s = timeline.filter((x) => x.at <= c.t).at(-1); return s ? s.p : { y: baselineY, h: 3000 }; });
    return { ...(await sp.waitForScrollMotion({ capMs: 1500, baselineY, probe, sleep: c.sleep, now: c.now })), t: c.t };
  };
  let r = await motion([{ at: 0, p: { y: 960, h: 3000 } }]);
  assert.equal(r.reason, 'settled'); assert.ok(r.t <= 250, `instant scroll settles fast (${r.t})`);
  r = await motion([{ at: 0, p: { y: 300, h: 3000 } }, { at: 100, p: { y: 700, h: 3000 } }, { at: 200, p: { y: 960, h: 3000 } }]);
  assert.equal(r.reason, 'settled'); assert.ok(r.t >= 350, `waits out smooth scroll (${r.t})`);
  r = await motion([]);
  assert.equal(r.reason, 'cap'); assert.equal(r.t, 1500, 'no movement (bottom) -> legacy cap');
  r = await motion([], 0, async () => null);
  assert.equal(r.reason, 'probe_unavailable'); assert.equal(r.t, 1500);
  r = await motion([], null);
  assert.equal(r.reason, 'probe_unavailable'); assert.equal(r.t, 1500, 'no baseline -> legacy cap');

  // settleScrollPass: early only with positive new rows; otherwise legacy cap + re-read.
  const pass = async (plan, states, hasNew) => {
    const c = fakeClock(); let reads = 0;
    const res = await sp.settleScrollPass({ plan, sleep: c.sleep, now: c.now, motion: async () => { await c.sleep(150); return { reason: 'settled' }; }, read: async () => states[Math.min(reads++, states.length - 1)], hasNewEligible: hasNew });
    return { ...res, t: c.t, reads };
  };
  const seen = new Set(['Row 001']);
  const hasNewRows = (text) => sp.hasNewScrollTextRows(text, seen);
  let s = await pass({ mode: 'adaptive', capMs: 1500 }, ['Row 001\nRow 002'], hasNewRows);
  assert.equal(s.settle.reason, 'new_rows'); assert.equal(s.reads, 1); assert.equal(s.t, 150);
  // Same-size in-place replacement with no busy UI: early read has no new rows -> waits the cap, re-reads.
  s = await pass({ mode: 'adaptive', capMs: 1500 }, ['Row 001\nRow ???', 'Row 001\nRow 002'], (text) => sp.hasNewScrollTextRows(text, new Set(['Row 001', 'Row ???'])));
  assert.equal(s.settle.reason, 'cap_recheck'); assert.equal(s.reads, 2); assert.equal(s.t, 1500); assert.equal(s.state, 'Row 001\nRow 002');
  s = await pass({ mode: 'explicit', delayMs: 2000 }, ['Row 001'], () => { throw new Error('explicit must not judge'); });
  assert.equal(s.settle.reason, 'explicit'); assert.equal(s.t, 2000); assert.equal(s.reads, 1);

  // Row-set stabilization: rows arrive in two batches. One new row must not end the settle;
  // the pass keeps polling until the eligible row set is unchanged across one poll.
  const passKeys = async (plan, states, hasNew) => {
    const c = fakeClock(); let reads = 0;
    const res = await sp.settleScrollPass({ plan, sleep: c.sleep, now: c.now, motion: async () => { await c.sleep(150); return { reason: 'settled' }; }, read: async () => states[Math.min(reads++, states.length - 1)], hasNewEligible: hasNew, mergeRows: sp.mergeScrollText, rowKeys: (text) => sp.splitScrollTextRows(text).rows.map((x) => x.key) });
    return { ...res, t: c.t, reads };
  };
  const batch1 = 'Row 001\nRow 002\nRow 004';
  const batch2 = 'Row 001\nRow 002\nRow 003\nRow 004\nRow 005';
  s = await passKeys({ mode: 'adaptive', capMs: 1500 }, [batch1, batch2, batch2], hasNewRows);
  assert.equal(s.settle.reason, 'new_rows'); assert.equal(s.settle.stabilized, true);
  assert.equal(s.state, batch2, 'second batch collected before scrolling away');
  assert.equal(s.reads, 3); assert.equal(s.t, 150 + 2 * sp.SCROLL_ROWSET_STABLE_POLL_MS);
  s = await passKeys({ mode: 'adaptive', capMs: 1500 }, ['A\nB', 'B\nC', 'C', 'C'], () => true);
  assert.equal(s.state, 'A\nB\nC'); assert.equal(s.reads, 4); assert.equal(s.settle.stabilized, true);
  let attempts = 0;
  const start = Date.now();
  const hungRead = await sp.settleScrollPass({ plan: { mode: 'adaptive', capMs: 150 }, stablePollMs: 10,
    motion: async () => ({ reason: 'settled' }), hasNewEligible: () => true, rowKeys: state => [state],
    read: async () => ++attempts === 1 ? 'last complete' : new Promise(() => {}),
  });
  assert.ok(Date.now() - start <= 225); assert.equal(attempts, 2); assert.equal(hungRead.state, 'last complete'); assert.equal(hungRead.settle.stabilized, false);
  // Already stable: one extra poll only.
  s = await passKeys({ mode: 'adaptive', capMs: 1500 }, [batch2], hasNewRows);
  assert.equal(s.reads, 2); assert.equal(s.t, 150 + sp.SCROLL_ROWSET_STABLE_POLL_MS); assert.equal(s.settle.stabilized, true);
  // Never stabilizes: bounded by the cap, returns the latest read.
  const growing = Array.from({ length: 40 }, (_, i) => Array.from({ length: i + 2 }, (_, k) => `Row ${String(k + 1).padStart(3, '0')}`).join('\n'));
  s = await passKeys({ mode: 'adaptive', capMs: 1500 }, growing, hasNewRows);
  assert.equal(s.t, 1500, 'stabilization bounded by the legacy cap'); assert.equal(s.settle.stabilized, false);

  // Row keys: real newlines, tweet ids.
  assert.deepEqual(sp.splitScrollTextRows('A\n  B  \n\nA').rows.map((x) => x.key), ['A', 'B', 'A']);
  assert.deepEqual(sp.splitScrollTextRows('Tweet ID: 1\nText: a\n---TWEET---\nTweet ID: 2\nText: b').rows.map((x) => x.key), ['tweet:1', 'tweet:2']);
  assert.equal(sp.structuredScrollItemKey({ item: { a: ' ' } }, undefined, (v) => v), null);
  assert.equal(sp.structuredScrollItemKey({ item: { id: 'x', a: 1 } }, 'id', (v) => v), 'id:x');

  // Bounded probe: a hung probe returns null at the deadline, the timer is cleared,
  // and no overlapping probe is started for the same key while it is still hung.
  let started = 0; let release;
  const hung = () => { started++; return new Promise((resolve) => { release = resolve; }); };
  const t0 = performance.now();
  assert.equal(await sp.boundedScrollProbe('k', hung, 60), null);
  assert.ok(performance.now() - t0 < 500, 'hung probe bounded');
  assert.equal(await sp.boundedScrollProbe('k', hung, 60), null);
  assert.equal(started, 1, 'no overlapping orphan probe');
  release({ y: 1, h: 2 }); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(await sp.boundedScrollProbe('k', async () => ({ y: 5, h: 9 }), 200), { y: 5, h: 9 });
  console.log('unit: settle logic ok');
}


// ---------- Part B: real headless Chromium against loopback fixtures ----------
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title><style>
body{margin:0;font:16px sans-serif}.row{height:40px;line-height:40px;border-bottom:1px solid #ddd}
#spinner{height:60px}</style></head><body><h1>Feed</h1><div id="feed"></div>${body}</body></html>`;
const rowHtml = (i) => `<div class="row"><b>Row ${String(i).padStart(3, '0')}</b></div>`;
const loaderScript = (delayMs) => `<script>
let n=0, loading=false; const feed=document.getElementById('feed');
function add(k){ let h=''; for(let i=0;i<k&&n<${ROWS};i++){ n++; h+='<div class="row"><b>Row '+String(n).padStart(3,'0')+'</b></div>'; } feed.insertAdjacentHTML('beforeend',h); if(n>=${ROWS}&&!document.getElementById('end')) document.body.insertAdjacentHTML('beforeend','<p id="end">END OF FEED</p>'); }
add(20);
function check(){ if(loading||n>=${ROWS}) return; if(scrollY+innerHeight>=document.documentElement.scrollHeight-200){ loading=true; setTimeout(()=>{ add(20); loading=false; check(); }, ${delayMs}); } }
addEventListener('scroll', check, {passive:true});
</script>`;
const FIXTURES = {
  static: page(Array.from({ length: ROWS }, (_, i) => rowHtml(i + 1)).join('') + '<p id="end">END OF FEED</p>'),
  early: page(loaderScript(80)),
  late: page(loaderScript(1100)),
  virtualized: page(`<div id="spacer" style="position:relative;height:${ROWS * 40}px"></div><script>
const sp=document.getElementById('spacer'); let raf=0;
function render(){ raf=0; const top=Math.max(0,scrollY-sp.offsetTop); const first=Math.max(0,Math.floor(top/40)-2); const last=Math.min(${ROWS},Math.ceil((top+innerHeight)/40)+2);
 let h=''; for(let i=first;i<last;i++) h+='<div class="row" style="position:absolute;left:0;right:0;top:'+(i*40)+'px"><b>Row '+String(i+1).padStart(3,'0')+'</b></div>'; sp.innerHTML=h; }
addEventListener('scroll',()=>{ if(!raf) raf=requestAnimationFrame(render); },{passive:true}); render();
</script>`),
  never: page(`<script>document.getElementById('feed').innerHTML=${JSON.stringify(Array.from({ length: 20 }, (_, i) => rowHtml(i + 1)).join(''))};</script><div id="spinner" class="spinner" aria-busy="true">Loading more...</div>`),
};
// Same-size in-place replacement, no busy UI: rows show "Row ???" until they have been
// in the viewport for 700ms, then become "Row NNN" (identical length, no node change).
FIXTURES.replace = page(`<script>
const feed=document.getElementById('feed'); let h='';
for(let i=1;i<=${ROWS};i++) h+='<div class="row" data-n="'+String(i).padStart(3,'0')+'"><b>Row ???</b></div>';
feed.innerHTML=h;
function arm(){ for(const el of feed.children){ if(el.dataset.armed) continue; const r=el.getBoundingClientRect(); if(r.bottom>0&&r.top<innerHeight){ el.dataset.armed='1'; setTimeout(()=>{ el.firstChild.textContent='Row '+el.dataset.n; },700); } } }
addEventListener('scroll',arm,{passive:true}); arm();
</script>`);
// Virtualized feed whose newly revealed rows arrive in TWO batches: even rows at once, odd rows
// 300ms later. Rows outside the viewport are unmounted, so a settle that ends on the first new
// row scrolls the odd rows away before they ever render.
FIXTURES.twobatch = page(`<div id="spacer" style="position:relative;height:${ROWS * 40}px"></div><script>
const sp=document.getElementById('spacer'); let raf=0; const shown=new Set();
function range(){ const top=Math.max(0,scrollY-sp.offsetTop); return [Math.max(0,Math.floor(top/40)-2), Math.min(${ROWS},Math.ceil((top+innerHeight)/40)+2)]; }
function draw(){ const [first,last]=range(); let h=''; for(let i=first;i<last;i++) if(shown.has(i)) h+='<div class="row" style="position:absolute;left:0;right:0;top:'+(i*40)+'px"><b>Row '+String(i+1).padStart(3,'0')+'</b></div>'; sp.innerHTML=h; }
function render(initial){ raf=0; const [first,last]=range(); for(let i=first;i<last;i++) if(initial||i%2===0) shown.add(i); draw();
  if(!initial) setTimeout(()=>{ for(let i=first;i<last;i++) shown.add(i); draw(); },300); }
addEventListener('scroll',()=>{ if(!raf) raf=requestAnimationFrame(()=>render(false)); },{passive:true}); render(true);
</script>`);
const EXPECTED = { static: ROWS, early: ROWS, late: ROWS, virtualized: ROWS, never: 20, replace: ROWS, twobatch: ROWS };

const server = http.createServer((req, res) => {
  const key = new URL(req.url, 'http://x').pathname.slice(1);
  res.writeHead(FIXTURES[key] ? 200 : 404, { 'content-type': 'text/html' });
  res.end(FIXTURES[key] || 'missing');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try { browser = await chromium.launch({ headless: true }); } catch (err) {
  server.close();
  if (process.env.CI === 'true' || process.env.SCROLL_BENCH_REQUIRE_BROWSER === '1') throw err;
  console.log(`SKIP real-browser part: Playwright Chromium unavailable (${String(err.message).split('\n')[0]}). Run \`npx playwright install chromium\` to enable.`);
  console.log('test-browser-scroll-progress: ok (unit only)');
  process.exit(0);
}
const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
// tsx (esbuild keepNames) injects __name() into functions serialized by page.evaluate;
// the tsc production build does not. Shim it so the test runs the same page code.
await context.addInitScript('globalThis.__name = globalThis.__name || ((f) => f);');

function collectedRows(result) {
  const text = String(result).split('=== COLLECTED TEXT (deduplicated) ===')[1]?.split('=== SCROLL LOG ===')[0] || '';
  const counts = new Map();
  for (const m of text.matchAll(/Row (\d{3})/g)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  return counts;
}

const originalFetch = globalThis.fetch;
let inHousePage = null;
// In-app browser RPC contract, executed by a real Chromium page instead of Electron.
const rpcFetch = async (url, options) => {
  if (!String(url).startsWith('http://127.0.0.1:1/')) return originalFetch(url, options);
  const route = String(url).split('/').at(-1);
  const payload = JSON.parse(options.body || '{}');
  let result = {};
  if (route === 'run-js') result = await inHousePage.evaluate(String(payload.code));
  else if (route === 'input' && payload.action === 'wheel') { await inHousePage.mouse.move(500, 400); await inHousePage.mouse.wheel(Number(payload.deltaX || 0), Number(payload.deltaY || 0)); result = { acknowledged: true }; }
  else if (route === 'state') result = { sessionId: payload.sessionId, attached: false };
  else if (route === 'snapshot') result = { snapshot: `Page: fixture\nURL: ${inHousePage.url()}`, activeTabId: 'tab-1' };
  return { ok: true, json: async () => ({ ok: true, result }) };
};

function structuredRows(result) {
  let parsed = {};
  try { parsed = JSON.parse(result); } catch {}
  const counts = new Map();
  for (const item of parsed.items || []) {
    const m = String(item.label || '').match(/Row (\d{3})/);
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return { counts, stop: parsed.stopReason || '?', passes: Number(parsed.passesPerformed || 0) };
}

const results = [];
const only = process.env.SCROLL_BENCH_ONLY ? new Set(process.env.SCROLL_BENCH_ONLY.split(',')) : null;
try {
  for (const target of ['chrome', 'inapp']) {
    if (target === 'inapp') {
      // Loopback-only fake RPC address; the scrubbed env guarantees no live app.
      process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = 'http://127.0.0.1:1';
      process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'regression-only';
      globalThis.fetch = rpcFetch;
    }
    for (const mode of ['v1', 'v2']) {
      for (const name of Object.keys(FIXTURES)) {
        // Explicit delays: 700ms on static; 1300ms on late (longer than its 1100ms load).
        for (const delay of [undefined, name === 'late' ? 1300 : 700]) {
          if (delay && name !== 'late' && name !== 'static') continue;
          if (only && !only.has(name)) continue;
          const p = await context.newPage();
          await p.goto(`${origin}/${name}`);
          const sessionId = `scroll-progress-${target}-${mode}-${name}-${delay || 'default'}-${process.pid}`;
          if (target === 'chrome') sessions.set(sessionId, { page: p, context, browser: null });
          else { inHousePage = p; syncInHouseBrowserState(sessionId, { active: true, attached: true, url: p.url(), activeTabId: 'tab-1', tabs: [{ id: 'tab-1', active: true, url: p.url() }] }); }
          const common = { ...(name === 'virtualized' || name === 'replace' || name === 'twobatch' ? { multiplier: 0.75 } : {}), ...(delay ? { delay_ms: delay } : process.env.SCROLL_BENCH_FORCE_DELAY ? { delay_ms: Number(process.env.SCROLL_BENCH_FORCE_DELAY) } : {}) };
          const started = performance.now();
          const result = mode === 'v1'
            ? await browserScrollCollect(sessionId, { scrolls: 12, ...common })
            : await browserScrollCollectV2(sessionId, { max_scrolls: 12, limit: 200, max_seconds: 60, container_selector: '.row', fields: { label: { selector: 'b', type: 'text' } }, ...common });
          const ms = Math.round(performance.now() - started);
          sessions.delete(sessionId);
          await p.close();
          assert.doesNotMatch(result, /^ERROR/, `${target}/${mode}/${name}: ${result.slice(0, 300)}`);
          let counts; let stop; let passes;
          if (mode === 'v1') {
            counts = collectedRows(result);
            stop = result.match(/\(stopped: ([^)]+)\)/)?.[1] || '?';
            passes = Number(result.match(/^browser_scroll_collect: (\d+)/)?.[1] || 0);
          } else ({ counts, stop, passes } = structuredRows(result));
          const dupes = [...counts].filter(([, c]) => c > 1).map(([k]) => k);
          results.push({ target, mode, fixture: name, delay_ms: delay ?? 'default', rows: counts.size, expected: EXPECTED[name], dupes: dupes.length, passes, ms, stop });
          if (BASELINE) continue; // record-only: old code is measured, not judged
          assert.equal(counts.size, EXPECTED[name], `${target}/${mode}/${name}/${delay}: collected ${counts.size} rows, stop=${stop}`);
          assert.deepEqual(dupes, [], `${target}/${mode}/${name}: no cumulative duplication`);
          if (delay) assert.ok(ms >= (passes - 1) * delay, `${target}/${mode}/${name}: explicit delay_ms honored (${ms}ms for ${passes} passes)`);
        }
      }
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  await browser.close();
  server.close();
}
console.table(results);
console.log(JSON.stringify(results));
if (!BASELINE) {
  for (const r of results) {
    if (r.delay_ms === 'default' && r.fixture === 'never') assert.ok(r.ms < 6000, `${r.target}/${r.mode}/never bounded (${r.ms}ms)`);
    const cap = r.mode === 'v1' ? 1500 : 1200;
    // Passes that reveal new rows end early; passes with nothing new still pay the legacy cap.
    if (r.delay_ms === 'default' && (r.fixture === 'early' || r.fixture === 'virtualized')) assert.ok(r.ms < (r.passes - 1) * cap * 0.8, `${r.target}/${r.mode}/${r.fixture} must beat the fixed wait (${r.ms}ms, ${r.passes} passes)`);
    if (r.delay_ms === 'default') assert.ok(r.ms < (r.passes - 1) * cap + 3000, `${r.target}/${r.mode}/${r.fixture} bounded by legacy cap (${r.ms}ms)`);
  }
  const sum = (f) => results.filter((r) => r.delay_ms === 'default' && f(r)).reduce((a, r) => a + r.ms, 0);
  console.log(`default-delay total: chrome ${sum((r) => r.target === 'chrome')}ms, inapp ${sum((r) => r.target === 'inapp')}ms`);
}
console.log('test-browser-scroll-progress: ok');
