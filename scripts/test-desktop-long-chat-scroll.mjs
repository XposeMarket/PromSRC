import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Source shell and bundle must share the same transcript rules. Use real
// Chromium wheels and WS handlers; don't gate on wall time on shared CI.
const root = path.resolve(process.env.SCROLL_TEST_UI || 'web-ui');
const base = 'http://desktop-scroll.test';
const now = Date.now();
const sessions = Array.from({ length: 7 }, (_, i) => ({ id: `scroll-${i}`, title: `Thread ${i}`,
  createdAt: now, updatedAt: now, lastActiveAt: now, processLog: [], source: 'web',
  history: Array.from({ length: i ? 4 : 400 }, (_, j) => ({ role: j % 2 ? 'assistant' : 'user',
    content: `Message ${j}: ` + (j % 2 ? '### Findings\n\nA paragraph with **rich text**.\n\n' : 'Question. ').repeat(j % 2 ? 6 : 2), timestamp: now - 1000 + j })) }));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== base) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    const session = sessions.find(s => pathname === `/api/sessions/${s.id}`);
    if (session) return route.fulfill({ json: { success: true, session } });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { success: true, authenticated: true,
      accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], projects: [], items: [] } });
    const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.goto(`${base}/?desktop=1`);
  await page.waitForFunction(() => typeof window.openSession === 'function' && typeof window.setMode === 'function');
  await page.evaluate(async fixtures => {
    window.setMode('chat');
    window.chatSessions.unshift(...fixtures);
    const { wsEventBus } = await import('/src/ws.js');
    window.scrollTestTimer = setInterval(() => {
      for (let i = 1; i < fixtures.length; i++) wsEventBus._dispatch({ type: 'main_chat_stream_event',
        sessionId: fixtures[i].id, event: 'thinking_delta', data: { text: 'Working. ' } });
    }, 65);
    await window.openSession(fixtures[0].id);
  }, sessions);
  const pane = page.locator('#chat-messages');
  await page.waitForFunction(() => {
    const p = document.getElementById('chat-messages');
    return p.textContent.includes('Message 399:') && p.scrollHeight - p.scrollTop - p.clientHeight < 4;
  });
  const skipped = await pane.evaluate(p => Array.from(p.querySelectorAll('.msg-shell .msg-body'))
    .filter(el => !el.checkVisibility({ contentVisibilityAuto: true })).length);
  assert.ok(skipped > 10, `offscreen message contents should be skipped, saw ${skipped}`);
  const rows = pane.locator('.msg-shell');
  assert.ok(await rows.first().evaluate(el => el.getBoundingClientRect().height > 30), 'offscreen placeholder must not collapse');
  await pane.hover();
  const bottom = await pane.evaluate(p => p.scrollTop);
  await page.mouse.wheel(0, -1300);
  await page.waitForFunction(b => document.getElementById('chat-messages').scrollTop < b - 300, bottom);
  await page.waitForTimeout(200);
  const reading = () => pane.evaluate(p => {
    const r = p.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width * .51, r.top + r.height * .48)?.closest('[data-chat-row-key]')?.dataset.chatRowKey;
  });
  const anchor = await reading();
  assert.ok(anchor, 'wheel lands on a readable row');
  await page.waitForTimeout(350);
  assert.equal(await reading(), anchor, 'other threads must not move the reader');
  assert.ok(await page.evaluate(() => Array.from({ length: 6 }, (_, i) => window._sessionThinking[`scroll-${i+1}`]).every(Boolean)));
  if (process.env.SCROLL_TEST_SHOT) await page.screenshot({ path: process.env.SCROLL_TEST_SHOT });
  await page.mouse.wheel(0, 25000);
  await page.waitForFunction(() => { const p = document.getElementById('chat-messages'); return p.scrollHeight - p.scrollTop - p.clientHeight < 4; });
  assert.equal(await rows.last().evaluate(el => { el.appendChild(document.createElement('textarea')); return getComputedStyle(el).contentVisibility; }), 'visible');
  await page.setViewportSize({ width: 600, height: 800 });
  assert.equal(await rows.first().evaluate(el => getComputedStyle(el).contentVisibility), 'visible');
  assert.match(fs.readFileSync(path.join(root, 'src/styles/desktop-entry.css'), 'utf8'), /@import ['"]\.\/desktop-chat-timeline\.css['"]/);
  assert.deepEqual(errors, []);
  console.log(`Desktop long chat PASS: ${skipped} offscreen bodies skipped; six streams, stable reading position, return to latest and control/mobile exclusions.`);
} finally { await browser.close(); }
