// Deterministic payload and request budgets. No live gateway or user data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const read = file => fs.readFileSync(file, 'utf8');
const mobile = file => read(`web-ui/src/mobile/${file}.js`);
const route = read('src/gateway/routes/chat/mobile.ts');
const rows = Array.from({length: 6}, (_, i) => ({kind: i % 2 ? 'main_chat_goal' : 'main_chat', sessionId: `session${i}`, startedAt: i, checkpoint: 'x'.repeat(300000)}));
rows.push({...rows[1]}, {kind:'agent',sessionId:'other'}, {kind:'main_chat', sessionId:'finished',done:true});
let summarizeCount = 0, getRuns;
const handler = route.slice(route.indexOf("router.get('/api/mobile/chat/runs',"), route.indexOf("router.get('/api/mobile/chat/runs/:sessionId'"));
vm.runInNewContext(ts.transpile(handler, {target:ts.ScriptTarget.ES2022}), {
  router:{get:(_,handler)=>{getRuns=handler;}}, listLiveRuntimes:()=>rows, isLiveRunningRuntime:r=>!r.done,
  summarizeMobileRuntime:r=>{summarizeCount++; return r;},
});
function runs(query) {
  let value;
  getRuns({query}, {json:body=>{value = JSON.parse(JSON.stringify(body));}});
  return value;
}
const slim = runs({view:'ids'});
assert.equal(summarizeCount, 0);
assert.deepEqual(slim.activeSessionIds, ['session5','session4','session3','session2','session1','session0']);
assert.deepEqual(Object.keys(slim), ['success','activeSessionIds']);
const full = runs({});
assert.deepEqual(full.activeSessionIds, slim.activeSessionIds);
assert.equal(full.runs[0].checkpoint.length, 300000);
const bytes = x=>Buffer.byteLength(JSON.stringify(x));
assert.ok(bytes(slim)<1024 && bytes(full)>1800000);
for (const file of ['mobile-api','mobile-gateway-catalog']) assert.ok(mobile(file).includes('/api/mobile/chat/runs?view=ids'));
const source = mobile('mobile-api');
let target='first', grant='fixture', calls=0, fail=false, now=0;
const events = {};
const context = {
  URL, _isCurrentMobileRequestTarget:()=>true, window:{location:{origin:'https://first.example'},addEventListener:(k,fn)=>{events[k]=fn;}}, Date:{now:()=>now}, setTimeout(){},
  assertSafeChatRequest(){}, _assertMobileRequestTarget(){}, _mobileGatewayCacheScope:()=>target,
  _buildUrl:path=>path, _mobileRequestToken:()=>grant,
  async dispatchMobileRequest(){calls++; if(fail) throw Error('unavailable'); return {calls};},
};
vm.runInNewContext(source.slice(source.indexOf('const mobileReads ='),source.indexOf('async function dispatchMobileRequest(')),context);
const fetch = context.mfetch;
const path = '/api/settings/provider';
const results = await Promise.all(Array.from({length:8},()=>fetch(path)));
assert.equal(calls,1);
results[0].calls=0;
assert.equal((await fetch(path)).calls,1);
target='second'; await fetch(path); grant='different'; await fetch(path);
assert.equal(calls,3);
now+=1000; await fetch(path); events['pm-model-changed'](); await fetch(path);
assert.equal(calls,5);
await fetch(path,{method:'POST'}); await fetch(path); assert.equal(calls,7);
await Promise.all([fetch(path,{signal:{}}),fetch(path,{signal:{}})]); assert.equal(calls,9);
fail=true; await assert.rejects(fetch('/api/projects')); fail=false; await fetch('/api/projects'); assert.equal(calls,11);
await Promise.all([fetch('/api/sessions?limit=1'),fetch('/api/sessions?limit=2'),fetch('/api/sessions?limit=1')]);
assert.equal(calls,13); await fetch('/api/sessions?limit=1'); assert.equal(calls,14);
assert.doesNotMatch(read('web-ui/mobile.html'),/jsqr\/jsQR/);
assert.match(mobile('mobile-chat-camera'),/__PROM_ENSURE_QR/);
console.log(`PASS: synthetic runs ${bytes(full)} -> ${bytes(slim)} bytes; 8 -> 1 read; grant, target, query, error, cancellation, expiry, change and write isolation; lazy QR`);

// A second gateway dispatcher handles drawer reads. Even a concurrent joiner
// must pass its own grant and online status checks. Never retain completed data.
const catalog = mobile('mobile-gateway-catalog');
let catalogCalls = 0;
const catalogContext = {
  MOBILE_GATEWAY_STATUS: { OFFLINE: 'offline', REVOKED: 'revoked' },
  getGatewayToken: () => grant, isCurrentGateway: () => false, normalizeGatewayOrigin: origin => origin,
  dispatchCatalogRequest: async () => ({ calls: ++catalogCalls }),
};
vm.runInNewContext(catalog.slice(catalog.indexOf('const pendingCatalogReads ='), catalog.indexOf('async function dispatchCatalogRequest(')).replace('export async', 'async'), catalogContext);
const gateway = { gatewayId: 'one', origin: 'https://one.example', status: 'online' };
const readIds = (overrides = {}) => catalogContext.gatewayFetchJson({ ...gateway, ...overrides }, '/api/mobile/chat/runs?view=ids');
const first = readIds(), joined = readIds(), revoked = readIds({ status: 'revoked' });
grant = 'rotated';
const rotated = readIds(), elsewhere = readIds({ origin: 'https://two.example' });
await assert.rejects(revoked, { code: 'GATEWAY_REVOKED' });
assert.deepEqual((await Promise.all([first, joined, rotated, elsewhere, readIds()])).map(r => r.calls), [1, 1, 2, 3, 4]);
assert.notEqual(await first, await joined);

// Exercise the production poll scheduler with a fake clock and no network.
const dock = read('web-ui/src/features/secure-access/secure-access-core.js');
let polls = 0, idle = true, sid = 'a';
const timers = { host: { isConnected: true }, opts: { isSessionIdle: () => idle, getSessionId: () => sid },
  Date: { now: () => now }, timer: 0, destroyed: false, sessionId: 'a', cards: new Map(), logins: new Map(),
  isRendered: () => true, clearCards() {}, refresh: () => polls++, intervalMs: 2500, clearTimeout() {}, setTimeout() {} };
const scheduler = dock.slice(dock.indexOf('let wasConnected = false;'), dock.indexOf('const onVisible =', dock.indexOf('let wasConnected = false;')));
vm.runInNewContext(scheduler, timers);
for (let i = 0; i < 4; i++, now += 2500) timers.loop();
assert.equal(polls, 1);
timers.loop(); assert.equal(polls, 2);
sid = 'b'; timers.loop(); assert.equal(polls, 3);
idle = false; timers.loop(); timers.loop(); assert.equal(polls, 5);
idle = true; timers.loop(); timers.logins.set('fixture', {}); timers.loop(); assert.equal(polls, 7);
console.log('PASS: gateway join isolation; idle, active, session-switch and pending-login cadence');

// A restart response puts a shared read into backoff. Switch both PC and grant
// before releasing the retry; returning to A must require a fresh read.
for (const switchGateway of [true, false]) {
  let active = 'a', activeGrant = 'grant-a', release, entered;
  const backoff = new Promise(resolve => { entered = resolve; });
  const requests = [];
  const ctx = { URL, Headers, AbortController, FormData, window: { location: { origin: 'https://a.example' } },
    _mobileGatewayCacheScope: () => active, _buildUrl: p => `https://${active}.example${p}`,
    _mobileRequestToken: () => activeGrant, _isCurrentMobileRequestTarget: () => false,
    _assertMobileRequestTarget() {}, assertSafeChatRequest() {}, clearTimeout() {},
    setTimeout(fn, ms) { if (ms === 500) { release = fn; entered(); } },
    async fetch(url, opts) {
      const pc = new URL(url).hostname;
      requests.push([pc, opts.headers.get('X-Pairing-Token')]);
      return requests.length === 1 ? Response.json({ code: 'GATEWAY_RESTARTING' }, { status: 503 }) : Response.json({ pc });
    },
  };
  vm.runInNewContext(source.slice(source.indexOf('const mobileReads ='), source.indexOf('async function mfetchWithRetry')), ctx);
  const pending = ctx.mfetch(path);
  await backoff;
  if (!switchGateway) {
    activeGrant = 'rotated-a'; release();
    await pending;
    assert.deepEqual(requests, [['a.example', 'grant-a'], ['a.example', 'rotated-a']], 'retry must use the current grant for A');
    continue;
  }
  active = 'b'; activeGrant = 'grant-b'; release();
  assert.equal((await pending).pc, 'a.example', 'retry must stay on gateway A');
  assert.deepEqual(requests, Array(2).fill(['a.example', 'grant-a']));
  active = 'a'; activeGrant = 'grant-a'; await ctx.mfetch(path);
  assert.equal(requests.length, 3, 'discard result completed while B was active');
}

// Both chats reuse the same page element while waiting on one cold import.
{
  let generation = 0, ready;
  const mounted = [], chunk = new Promise(resolve => { ready = resolve; });
  const ctx = { loadMobileChatPageRenderer: () => chunk, loadMobileChatRendererRuntime() {},
    _ensureMobileQuestionController() {}, loadMobilePluginControls() {} };
  const pages = mobile('mobile-pages');
  vm.runInNewContext(pages.slice(pages.indexOf('async function renderChatPage('), pages.indexOf('/* ---------------- VOICE ---------------- */', pages.indexOf('async function renderChatPage('))), ctx);
  const page = { dataset: { mobilePage: 'chat' } };
  const open = sessionId => { const g = ++generation; return ctx.renderChatPage(page, { sessionId, isCurrentRender: () => g === generation }); };
  const a = open('A'), b = open('B');
  ready((_, { sessionId }) => mounted.push(sessionId));
  await Promise.all([a, b]);
  assert.deepEqual(mounted, ['B']);
  assert.match(mobile('mobile-router'), /case 'chat':\s+return owner\.renderChatPage\(slot, \{ isCurrentRender/);
}
console.log('PASS: pinned backoff retry, stale cache eviction, and cold chat switch');
