// persistActiveChat must not serialize every session into localStorage and rebuild the
// sidebar synchronously per call. Dec 8 2026 (Raul, several threads running): desktop
// sidebar and tool-stream rendering lagged. Browser frame / mode / status events for a
// chat the user was not viewing each called persistActiveChat, which ran
// JSON.stringify over every session (15 MB localStorage) plus renderSessionsList on the
// UI thread, once per frame.
// Real Chromium, real desktop shell and page modules; gateway and WS are stubbed.
// PERSIST_UI=<path to another web-ui> runs the same checks against older code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const ORIGIN = 'http://localhost:47284';
const web = path.resolve(process.env.PERSIST_UI || 'web-ui');
const purifyFile = path.join(path.dirname(createRequire(import.meta.url).resolve('dompurify')), 'purify.min.js');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let socket = null;
  await page.routeWebSocket('**/*', (ws) => { socket = ws; ws.onMessage(() => {}); });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    const p = url.pathname;
    if (p.endsWith('/vendor/dompurify/purify.min.js')) return route.fulfill({ path: purifyFile });
    if (p.startsWith('/api/')) {
      return route.fulfill({ json: { success: true, authenticated: true, accountRequired: false, nextStep: 'done', modelConnected: true, tasks: [], sessions: [], projects: [], items: [], runs: [], messages: [], agents: [] } });
    }
    const file = path.resolve(web, '.' + (p === '/' ? '/index.html' : p));
    if (file.startsWith(web + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });

  await page.goto(ORIGIN + '/?desktop=1', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !document.body.classList.contains('auth-pending')
    && typeof window.persistActiveChat === 'function'
    && typeof window.renderSessionsList === 'function'
    && !!window.wsEventBus, null, { timeout: 15000 });
  for (let i = 0; i < 200 && !socket; i += 1) await page.waitForTimeout(50);
  await page.waitForTimeout(1200); // let startup saves/renders settle

  // Seed an active chat and instrument localStorage writes + sidebar renders.
  await page.evaluate(() => {
    const key = 'prometheus_chat_sessions_v1';
    const history = [{ role: 'user', content: 'seed question' }, { role: 'assistant', content: 'seed answer' }];
    window.chatSessions.unshift({ id: 'persist-active', title: 'Persist coalesce', history, processLog: [], createdAt: Date.now(), updatedAt: Date.now(), channel: 'web' });
    window.activeChatSessionId = 'persist-active';
    window.chatHistory = history;
    window.__writes = 0;
    window.__renders = 0;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function patched(k, v) {
      if (k === key) window.__writes += 1;
      return setItem.call(this, k, v);
    };
    const render = window.renderSessionsList;
    window.renderSessionsList = function patched(...args) { window.__renders += 1; return render.apply(this, args); };
    window.__readStored = () => { try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; } };
  });
  const counts = () => page.evaluate(() => ({ writes: window.__writes, renders: window.__renders }));
  const reset = () => page.evaluate(() => { window.__writes = 0; window.__renders = 0; });

  // 1. A burst of persistActiveChat calls does no synchronous save or render, then
  //    coalesces into one save holding the latest state and a few sidebar renders.
  await reset();
  const sync = await page.evaluate(() => {
    for (let i = 0; i < 40; i += 1) {
      window.chatHistory.push({ role: 'assistant', content: `burst-${i}` });
      window.persistActiveChat();
    }
    return { writes: window.__writes, renders: window.__renders };
  });
  assert.equal(sync.writes, 0, `persistActiveChat must not write localStorage synchronously, got ${sync.writes} writes for 40 calls`);
  assert.equal(sync.renders, 0, `persistActiveChat must not render the sidebar synchronously, got ${sync.renders}`);
  await page.waitForTimeout(1300);
  const burst = await counts();
  assert.equal(burst.writes, 1, `40 persistActiveChat calls should coalesce into 1 save, got ${burst.writes}`);
  assert.ok(burst.renders >= 1 && burst.renders <= 3, `40 calls should coalesce into 1-3 sidebar renders, got ${burst.renders}`);
  const storedBurst = await page.evaluate(() => window.__readStored().find((s) => s.id === 'persist-active'));
  assert.ok(storedBurst?.history?.some((m) => m.content === 'burst-39'), 'the coalesced save must hold the latest history');

  // 2. Browser frames for a session the user is not viewing: no per-frame persistence.
  await reset();
  for (let i = 0; i < 40; i += 1) {
    await page.evaluate((n) => window.wsEventBus._dispatch({ type: 'browser:frame', sessionId: 'some-other-browser-session', url: `https://example.com/${n}`, title: 'Other', timestamp: Date.now() }), i);
    await page.waitForTimeout(10);
  }
  await page.waitForTimeout(1500);
  const frames = await counts();
  assert.ok(frames.writes <= 2, `40 hidden browser frames should cause at most 2 saves, got ${frames.writes}`);
  assert.ok(frames.renders <= 4, `40 hidden browser frames should cause at most 4 sidebar renders, got ${frames.renders}`);

  // 3. Must NOT lose data: a pending save is flushed synchronously on pagehide.
  await reset();
  const flushed = await page.evaluate(() => {
    window.chatHistory.push({ role: 'assistant', content: 'final-before-unload' });
    window.persistActiveChat();
    const before = window.__writes;
    window.dispatchEvent(new Event('pagehide'));
    const stored = window.__readStored().find((s) => s.id === 'persist-active');
    return { before, after: window.__writes, hasFinal: !!stored?.history?.some((m) => m.content === 'final-before-unload') };
  });
  assert.equal(flushed.before, 0, 'save is still pending before pagehide');
  assert.equal(flushed.after, 1, 'pagehide flushes the pending save exactly once');
  assert.ok(flushed.hasFinal, 'flushed save contains the last message');

  assert.deepEqual(errors, []);
  console.log(`PASS persistActiveChat coalesce: 40 calls -> ${burst.writes} save / ${burst.renders} renders (0 sync); 40 hidden browser frames -> ${frames.writes} saves / ${frames.renders} renders; pagehide flush ok`);
} finally {
  await browser.close();
}
