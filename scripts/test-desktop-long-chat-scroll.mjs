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
  const rows = pane.locator('.msg-shell');
  const skippedBodies = () => pane.evaluate(p => Array.from(p.querySelectorAll('.msg-shell .msg-body'))
    .filter(el => !el.checkVisibility({ contentVisibilityAuto: true })).length);

  // content-visibility: auto makes Chromium run the page's style and paint for
  // every frame of any animation, so the normal window must not use it. Count
  // style passes over a second of a transform-only animation; quiet pages do a few.
  assert.equal(await skippedBodies(), 0, 'the normal window renders its rows');
  await page.evaluate(() => {
    clearInterval(window.scrollTestTimer);
    const dot = Object.assign(document.createElement('div'), { id: 'frame-probe' });
    dot.style.cssText = 'position:fixed;left:50%;top:50%;width:8px;height:8px;background:red';
    document.body.append(dot);
    dot.animate([{ transform: 'scale(.8)' }, { transform: 'scale(1.2)' }], { duration: 600, iterations: Infinity });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const stylePasses = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'RecalcStyleCount').value;
  const quietest = async () => {
    let best = Infinity;
    for (let i = 0; i < 5 && best > 3; i++) {
      const before = await stylePasses();
      await page.waitForTimeout(1000);
      best = Math.min(best, await stylePasses() - before);
    }
    return best;
  };
  await page.waitForTimeout(1500);
  const settled = await quietest();
  assert.ok(settled <= 5, `an animation must not restyle the page every frame, saw ${settled} style passes in a second`);
  await page.evaluate(() => document.getElementById('frame-probe').remove());

  // Nothing changed: a second render keeps every row and rebuilds none of them.
  const again = await page.evaluate(() => {
    const pane = document.getElementById('chat-messages');
    const before = Array.from(pane.children);
    const seen = new MutationObserver(() => {});
    seen.observe(pane, { childList: true, subtree: true, characterData: true, attributes: true });
    window.renderChatMessages();
    const changed = seen.takeRecords().filter(r => r.target !== pane || r.type === 'childList').length;
    const last = window.__PROM_CHAT_TIMELINE_DIAGNOSTICS.last;
    return { same: before.length === pane.children.length && before.every((n, i) => n === pane.children[i]),
      changed, rows: pane.querySelectorAll(':scope > .msg-shell').length, shells: last.shells, updated: last.updated,
      leaked: pane.querySelectorAll('[data-chat-row-mounted]').length };
  });
  assert.deepEqual({ ...again, rows: 0, shells: 0 }, { same: true, changed: 0, rows: 0, shells: 0, updated: 0, leaked: 0 });
  assert.equal(again.shells, again.rows, 'every settled row is recognized as already on screen');

  // The hidden legacy process log keeps its data but builds no page content.
  const log = await page.evaluate(() => {
    window.addProcessEntry('tool', 'probe', { toolName: 'probe' });
    return new Promise(done => setTimeout(() => done({ nodes: document.getElementById('process-log').childElementCount,
      kept: window.processLogEntries.some(e => e.content === 'probe') }), 600));
  });
  assert.deepEqual(log, { nodes: 0, kept: true });

  // Expanding far past the normal window, from the top as a reader does, turns skipping back on.
  // A programmatic scroll alone can be reversed by an outstanding follow-tail paint.
  await pane.hover();
  await page.mouse.wheel(0, -1300);
  await page.waitForFunction(() => window.chatMessagesUserScrolledUp === true);
  for (let i = 0; i < 30 && await rows.count() <= 125; i++) {
    await pane.evaluate(p => { p.scrollTop = 0; });
    await page.waitForFunction(() => document.getElementById('chat-messages').scrollTop <= 1);
    await page.evaluate(() => window.showEarlierDesktopTimeline());
  }
  assert.ok(await rows.count() > 120, `expanded to ${await rows.count()} rows`);
  // Stay above the end: arriving there returns to the normal window.
  await pane.evaluate(p => { p.scrollTop = (p.scrollHeight - p.clientHeight) / 2; });
  const deadline = Date.now() + 5000;
  while (await skippedBodies() <= 10 && Date.now() < deadline) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  const skipped = await skippedBodies();
  assert.ok(skipped > 10, `offscreen message contents should be skipped, saw ${skipped}`);
  await page.evaluate(async () => {
    const { wsEventBus } = await import('/src/ws.js');
    window.scrollTestTimer = setInterval(() => {
      for (let i = 1; i < 7; i++) wsEventBus._dispatch({ type: 'main_chat_stream_event',
        sessionId: `scroll-${i}`, event: 'thinking_delta', data: { text: 'Working. ' } });
    }, 65);
  });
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
  console.log(`Desktop long chat PASS: ${settled} style passes in a second of animation; ${again.shells} settled rows kept without rebuilding; ${skipped} offscreen bodies skipped once expanded; six streams, stable reading position, return to latest and control/mobile exclusions.`);
} finally { await browser.close(); }
