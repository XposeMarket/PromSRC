'use strict';
// Pure-logic checks for in-app browser memory guardrails and ad blocking
// (electron/native-browser-memory.js, electron/native-browser-adblock.js).
// Runs in CI: node scripts/test-native-browser-memory.cjs
// Real Chromium coverage: node scripts/test-inapp-browser-memory.mjs (desktop only).
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const mem = require(path.join(root, 'electron/native-browser-memory.js'));
const ads = require(path.join(root, 'electron/native-browser-adblock.js'));

const MIN = 60_000;
const GB = 1024 ** 3;
const NOW = 10_000_000_000;

// --- policy ------------------------------------------------------------------
{
  const p = mem.resolveNativeBrowserMemoryPolicy({}, {}, 32 * GB);
  assert.equal(p.maxLiveTabsPerSession, 6);
  assert.equal(p.maxLiveTabsTotal, 12);
  assert.equal(p.maxTabsPerSession, 30);
  assert.equal(p.sleepAfterMs, 10 * MIN);
  assert.equal(p.closeAfterMs, 24 * 60 * MIN);
  assert.equal(p.browserBudgetBytes, 4 * GB, 'budget is min(4 GB, 25% of RAM)');
  assert.equal(mem.defaultBrowserBudgetBytes(8 * GB), 2 * GB);
  assert.equal(mem.defaultBrowserBudgetBytes(2 * GB), 1 * GB, 'never below 1 GB');

  const env = { PROMETHEUS_NATIVE_BROWSER_SLEEP_MINUTES: '0', PROMETHEUS_NATIVE_BROWSER_MAX_LIVE_TABS: '20' };
  const q = mem.resolveNativeBrowserMemoryPolicy({ maxLiveTabsPerSession: 3, closeAfterMs: 0 }, env, 16 * GB);
  assert.equal(q.sleepAfterMs, 0, 'SLEEP_MINUTES=0 turns idle sleep off');
  assert.equal(q.closeAfterMs, 0, 'idle close off passes through');
  assert.equal(q.maxLiveTabsPerSession, 3);
  assert.equal(q.maxLiveTabsTotal, 20);
  const r = mem.resolveNativeBrowserMemoryPolicy({ maxLiveTabsPerSession: 25 }, {}, 16 * GB);
  assert.equal(r.maxLiveTabsTotal, 25, 'the app cap never sits below one chat\'s cap');
  const bad = mem.resolveNativeBrowserMemoryPolicy({ maxLiveTabsPerSession: 'lots' }, { PROMETHEUS_NATIVE_BROWSER_SLEEP_MINUTES: 'soon' }, 16 * GB);
  assert.equal(bad.maxLiveTabsPerSession, 6);
  assert.equal(bad.sleepAfterMs, 10 * MIN);
}

// --- pressure ----------------------------------------------------------------
{
  const policy = mem.resolveNativeBrowserMemoryPolicy({}, {}, 32 * GB);
  assert.deepEqual(mem.nativeMemoryPressure({ freeBytes: 16 * GB, totalBytes: 32 * GB, browserBytes: 1 * GB, policy }), { pressured: false, reason: '' });
  assert.equal(mem.nativeMemoryPressure({ freeBytes: 2 * GB, totalBytes: 32 * GB, browserBytes: 0, policy }).reason, 'low-system-memory');
  assert.equal(mem.nativeMemoryPressure({ freeBytes: 16 * GB, totalBytes: 32 * GB, browserBytes: 5 * GB, policy }).reason, 'browser-budget');
  const metrics = [
    { pid: 1, type: 'Browser', memory: { privateBytes: 500 } },
    { pid: 2, type: 'Tab', memory: { privateBytes: 100 } },
    { pid: 3, type: 'Tab', memory: { privateBytes: 200 } },
    { pid: 4, type: 'GPU', memory: { privateBytes: 900 } },
    { pid: 5, type: 'Tab', memory: { workingSetSize: 50 } },
  ];
  assert.equal(mem.sumNativeBrowserPageBytes(metrics, [3]), 150, 'renderers only, Prometheus UI excluded');
}

// --- closes ------------------------------------------------------------------
const tab = (key, sessionId, idleMin, extra = {}) => ({ key, sessionId, presented: false, leased: false, asleep: false, lastActivityAt: NOW - idleMin * MIN, ...extra });
{
  const policy = mem.resolveNativeBrowserMemoryPolicy({}, {}, 32 * GB);
  const old = 25 * 60;
  const closes = mem.planNativeTabCloses([
    tab('a', 's1', old),
    tab('b', 's1', old, { presented: true }),
    tab('c', 's1', old, { leased: true }),
    tab('d', 's1', old, { asleep: true }),
    tab('e', 's1', 5),
    tab('f', 's1', old, { lastActivityAt: 0 }),
  ], { now: NOW, policy });
  assert.deepEqual(closes, [{ key: 'a', reason: 'idle' }, { key: 'd', reason: 'idle' }], 'idle close skips presented, leased, recent and unknown');

  // Per-chat tab ceiling: the least recently used movable tabs close first.
  const many = Array.from({ length: 33 }, (_, i) => tab(`t${i}`, 's2', 60 - i));
  many[0].presented = true; // the oldest is on screen: kept
  const capped = mem.planNativeTabCloses(many, { now: NOW, policy });
  assert.deepEqual(capped.map((c) => c.key), ['t1', 't2', 't3']);
  assert.ok(capped.every((c) => c.reason === 'tab-limit'));
  assert.deepEqual(mem.planNativeTabCloses(many.slice(0, 30), { now: NOW, policy }), [], 'at the ceiling nothing closes');
}

// --- sleeps ------------------------------------------------------------------
{
  const policy = mem.resolveNativeBrowserMemoryPolicy({}, {}, 32 * GB);
  // Idle: hidden + idle >= 10 min.
  const idle = mem.planNativeTabSleeps([
    tab('a', 's1', 11), tab('b', 's1', 9), tab('c', 's1', 30, { presented: true }),
    tab('d', 's1', 30, { protected: true }), tab('e', 's1', 30, { asleep: true }),
  ], { now: NOW, policy });
  assert.deepEqual(idle, [{ key: 'a', reason: 'idle' }]);

  // Per-chat awake cap: 8 recent tabs in one chat, 6 allowed -> 2 oldest sleep.
  const chat = Array.from({ length: 8 }, (_, i) => tab(`c${i}`, 's1', 8 - i));
  assert.deepEqual(mem.planNativeTabSleeps(chat, { now: NOW, policy }), [{ key: 'c0', reason: 'chat-limit' }, { key: 'c1', reason: 'chat-limit' }]);

  // App-wide cap: 3 chats x 5 recent tabs = 15 awake, 12 allowed -> 3 oldest sleep.
  const app = [];
  for (const sid of ['x', 'y', 'z']) for (let i = 0; i < 5; i += 1) app.push(tab(`${sid}${i}`, sid, 1 + i + (sid === 'x' ? 3 : 0)));
  const appPlan = mem.planNativeTabSleeps(app, { now: NOW, policy });
  assert.equal(appPlan.length, 3);
  assert.ok(appPlan.every((s) => s.reason === 'app-limit'));
  assert.deepEqual(appPlan.map((s) => s.key), ['x4', 'x3', 'x2'], 'least recently used first');

  // Memory pressure: up to 3 per pass, only tabs idle >= 30 s.
  const pressure = { pressured: true, reason: 'low-system-memory' };
  const press = mem.planNativeTabSleeps([
    tab('p0', 's1', 5), tab('p1', 's1', 4), tab('p2', 's1', 3), tab('p3', 's1', 2),
    { ...tab('p4', 's1', 0), lastActivityAt: NOW - 5_000 },
  ], { now: NOW, policy, pressure });
  assert.deepEqual(press.map((s) => s.key), ['p0', 'p1', 'p2']);
  assert.ok(press.every((s) => s.reason === 'memory'));

  // Nothing to do when everything is fresh and under the caps.
  assert.deepEqual(mem.planNativeTabSleeps([tab('n', 's1', 1)], { now: NOW, policy }), []);
  const off = mem.resolveNativeBrowserMemoryPolicy({}, { PROMETHEUS_NATIVE_BROWSER_SLEEP_MINUTES: '0' }, 32 * GB);
  assert.deepEqual(mem.planNativeTabSleeps([tab('o', 's1', 600)], { now: NOW, policy: off }), [], 'idle sleep can be turned off');

  assert.equal(mem.describeNativeTabSleep({ title: 'CNN', url: 'https://cnn.com', reason: 'chat-limit' }),
    'Put "CNN" to sleep (this chat has too many open tabs). It reloads when selected or used.');
  assert.match(mem.describeNativeTabSleep({ url: 'https://x.test/' }), /Put "https:\/\/x\.test\/" to sleep \(to save memory\)/);
  assert.match(mem.NATIVE_SLEEP_SAFETY_SCRIPT, /contenteditable/);
}

// --- ad blocking -------------------------------------------------------------
{
  assert.equal(ads.nativeSiteOf('ads.g.doubleclick.net'), 'doubleclick.net');
  assert.equal(ads.nativeSiteOf('news.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(ads.nativeSiteOf('127.0.0.1'), '127.0.0.1');
  assert.equal(ads.normalizeNativeAllowSite(' https://WWW.CNN.com/path?q=1 '), 'cnn.com');
  assert.equal(ads.normalizeNativeAllowSite('edition.cnn.com'), 'cnn.com');
  assert.equal(ads.normalizeNativeAllowSite('not a site!'), '');

  const blocker = ads.createNativeAdBlocker();
  const top = 'https://www.cnn.com/2026/story';
  const decide = (url, resourceType = 'script', topUrl = top) => blocker.decide({ url, topUrl, resourceType }).block;
  assert.equal(decide('https://securepubads.g.doubleclick.net/tag/js/gpt.js'), true, 'listed third-party ad host');
  assert.equal(decide('https://ads.adnxs.com/frame', 'subFrame'), true, 'ad iframe');
  assert.equal(decide('https://www.google-analytics.com/g/collect', 'xhr'), true, 'tracker');
  assert.equal(decide('https://cdn.cnn.com/app.js'), false, 'the page\'s own site');
  assert.equal(decide('https://accounts.google.com/gsi/client'), false, 'sign-in providers are not listed');
  assert.equal(decide('https://js.stripe.com/v3'), false, 'payment providers are not listed');
  assert.equal(decide('https://www.doubleclick.net/', 'mainFrame'), false, 'top-level navigation is never blocked');
  assert.equal(decide('https://ads.doubleclick.net/x', 'script', 'https://www.doubleclick.net/'), false, 'a site\'s own requests are first-party');
  assert.equal(decide('data:text/plain,hi'), false);
  assert.equal(blocker.snapshot().blockedRequests, 3);

  blocker.configure({ allowSites: ['https://edition.cnn.com/', 'bad site'] });
  assert.deepEqual(blocker.snapshot().allowSites, ['cnn.com']);
  assert.equal(decide('https://securepubads.g.doubleclick.net/tag/js/gpt.js'), false, 'allowed site shows ads');
  assert.equal(decide('https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'script', 'https://www.foxnews.com/'), true, 'other sites still blocked');
  blocker.configure({ enabled: false });
  assert.equal(decide('https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'script', 'https://www.foxnews.com/'), false, 'off means nothing is blocked');
  assert.equal(blocker.snapshot().enabled, false);
  blocker.configure({ enabled: true, allowSites: [] });
  assert.equal(decide('https://ads.adnxs.com/frame', 'subFrame', ''), true, 'unknown page: listed hosts are still blocked');
}

console.log('native browser memory + ad blocking checks passed.');
