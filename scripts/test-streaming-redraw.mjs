// A streamed word may only touch the reply being written. Each of these once made the
// desktop restyle or rewrite a whole long chat many times a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve('web-ui');

// :has() on the page root is checked again for every node added anywhere below it,
// unless a child combinator limits how deep it looks.
for (const file of fs.readdirSync(path.join(root, 'src/styles')).filter((name) => name.endsWith('.css'))) {
  const css = fs.readFileSync(path.join(root, 'src/styles', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const hit = css.match(/(?:^|[\s,{}])(?:html|:root)(?:[.#:[][^\s,{>]*?)?:has\((?!\s*>)[^{]*/m);
  assert.ok(!hit, `${file}: a root :has() needs a child combinator: ${hit?.[0].trim().slice(0, 120)}`);
}

const now = Date.now();
const id = 'redraw-long';
const session = { id, title: 'Long chat', createdAt: now, updatedAt: now, lastActiveAt: now, processLog: [], source: 'web',
  history: Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', timestamp: now - 1000 + i,
    content: i % 2 ? `Answer ${i}\n\n${'A paragraph with **rich** text and `code`.\n\n'.repeat(5)}` : `Question ${i}` })) };
const gauge = { success: true, sessionId: id, contextWindowTokens: 200000, currentStateTokens: 50000,
  currentState: { currentStateTokens: 50000, contextWindowTokens: 200000, rows: [{ id: 'sys', label: 'System', tokens: 9000, percentBasis: 'window' }, { id: 'chat', label: 'Chat', tokens: 41000, percentBasis: 'window' }] } };
let chat = null, sent;
const asked = new Promise((resolve) => { sent = resolve; });
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const json = (body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (pathname === '/api/chat' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); chat = res; return sent();
  }
  if (pathname === `/api/sessions/${id}/context-window`) return json(gauge);
  if (pathname === `/api/sessions/${id}`) return json({ success: true, session });
  if (pathname.startsWith('/api/')) return json({ success: true, authenticated: true, accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], projects: [], items: [] });
  const file = path.join(root, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; return res.end(); }
  res.setHeader('content-type', { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.json': 'application/json' }[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  // Playwright's own service-worker block throws inside the page's sandboxed frames.
  page.on('pageerror', (error) => { if (!/'serviceWorker' property/.test(error.message)) errors.push(error.message); });
  await page.goto(`http://127.0.0.1:${server.address().port}/?desktop=1`);
  await page.waitForFunction(() => typeof window.openSession === 'function' && typeof window.setMode === 'function');
  await page.evaluate(async (fixture) => { window.setMode('chat'); window.chatSessions.unshift(fixture); await window.openSession(fixture.id); }, session);
  const gap = () => page.evaluate(() => { const m = document.getElementById('chat-messages'); return Math.round(m.scrollHeight - m.scrollTop - m.clientHeight); });
  await page.waitForFunction(() => { const m = document.getElementById('chat-messages'); return m.textContent.includes('Answer 59') && m.scrollHeight - m.scrollTop - m.clientHeight < 4; });

  // Reduced motion shortens transitions. It must not hand one to elements that have none:
  // a change they inherit then restyles the chat element by element.
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-read-motion')), 'reduce');
  const motion = await page.evaluate(async () => {
    const row = [...document.querySelectorAll('#chat-messages .msg-shell.assistant, #chat-messages .msg-shell')].pop();
    const extra = document.createElement('i'); extra.style.cssText = 'opacity:1;transition:opacity 2s'; row.append(extra);
    void document.body.offsetWidth;
    row.style.color = 'rgb(1, 2, 3)'; row.style.visibility = 'hidden'; extra.style.opacity = '0';
    void document.body.offsetWidth;
    const started = document.getAnimations().filter((a) => a instanceof CSSTransition && row.contains(a.effect.target)).map((a) => `${a.effect.target.tagName}:${a.transitionProperty}`);
    const ended = await new Promise((done) => { extra.addEventListener('transitionend', () => done(true)); setTimeout(() => done(false), 1000); });
    row.style.color = row.style.visibility = ''; extra.remove();
    return { nodes: row.querySelectorAll('*').length, started, ended };
  });
  assert.ok(motion.nodes > 10);
  assert.deepEqual(motion.started, ['I:opacity'], 'only an element that declares a transition may run one');
  assert.ok(motion.ended, 'declared transitions still report their end');

  // The reader's place: a background redraw must not pull the chat to the bottom.
  await page.locator('#chat-messages').hover();
  await page.mouse.wheel(0, -900);
  await page.waitForFunction(() => window.chatMessagesUserScrolledUp === true);
  const before = await gap();
  assert.ok(before > 400, `scrolled up, gap ${before}`);
  await page.evaluate(() => window.renderChatMessages());
  await page.waitForTimeout(150);
  assert.ok(Math.abs(await gap() - before) < 4, 'a redraw keeps the reader in place');
  await page.mouse.wheel(0, 50000);
  await page.waitForFunction(() => window.chatMessagesUserScrolledUp === false);

  // The context gauge polls; unchanged rows are left alone and a changed row shows.
  await page.evaluate(() => window.refreshChatContextWindow({ force: true }));
  await page.waitForFunction(() => document.querySelectorAll('.chat-context-window-metrics .chat-context-window-row').length === 2);
  const gaugeWrites = () => page.evaluate(async () => {
    let writes = 0; const o = new MutationObserver((list) => { writes += list.length; });
    o.observe(document.querySelector('.chat-context-window-metrics'), { childList: true, subtree: true });
    o.observe(document.querySelector('.chat-context-window-head'), { childList: true, subtree: true });
    await window.refreshChatContextWindow({ force: true }); await new Promise((r) => setTimeout(r, 50)); o.disconnect();
    return writes;
  });
  assert.equal(await gaugeWrites(), 0, 'an unchanged gauge is not rewritten');
  gauge.currentState.rows[1].tokens = 42000;
  assert.ok(await gaugeWrites() > 0, 'a changed gauge is');

  // Finished replies can carry the same trace group id with different labels.
  await page.evaluate(() => {
    const trace = (label) => `<details class="live-turn-tool-group" data-live-trace-group="trace_group_tools_process_trace_7"><summary class="live-turn-tool-summary"><strong class="t-think" data-live-trace-summary-key="${label}"><span class="t-think-sizer">${label}</span><span class="t-think-text" data-text="${label}">${label}</span></strong></summary></details>`;
    const rows = [...document.querySelectorAll('#chat-messages .msg-shell')].slice(-4);
    rows[0].insertAdjacentHTML('beforeend', trace('Used one tool')); rows[2].insertAdjacentHTML('beforeend', trace('Used another tool'));
  });
  await page.locator('#chat-input').fill('Go');
  await page.locator('#chat-input').press('Enter');
  await asked;
  const send = (event) => chat.write(`data: ${JSON.stringify(event)}\n\n`);
  send({ type: 'token', text: 'First words. ' });
  await page.waitForFunction(() => document.getElementById('streaming-text-content')?.textContent.includes('First words.'));
  await page.waitForTimeout(700); // the scrollbar of the last wheel fades out
  await page.evaluate(() => {
    const live = document.querySelector('[data-live-stream-body]').closest('.msg-shell');
    window.touched = []; window.barShown = 0;
    const o = new MutationObserver((list) => { for (const m of list) { const row = (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest('.msg-shell'); if (row && row !== live) window.touched.push(`${m.type} ${m.target.className || m.target.nodeName}`); } });
    for (const row of document.querySelectorAll('#chat-messages .msg-shell')) o.observe(row, { childList: true, subtree: true, attributes: true, characterData: true });
    const pane = document.getElementById('chat-messages');
    new MutationObserver(() => { if (pane.classList.contains('chat-scroller-active')) window.barShown += 1; }).observe(pane, { attributes: true, attributeFilter: ['class'] });
  });
  for (let i = 0; i < 40; i++) { send({ type: 'token', text: `Word ${i} of the reply.${i % 8 ? ' ' : '\n\n'}` }); await new Promise((r) => setTimeout(r, 25)); }
  await page.waitForFunction(() => document.getElementById('streaming-text-content')?.textContent.includes('Word 39'));
  await page.waitForTimeout(100);
  const seen = await page.evaluate(() => ({ touched: [...new Set(window.touched)], count: window.touched.length, bar: window.barShown }));
  assert.deepEqual(seen.touched, [], `streaming changed finished replies ${seen.count} times`);
  assert.equal(seen.bar, 0, 'following the stream must not flash the scrollbar: its colour is inherited by the whole chat');
  assert.ok(await gap() < 4, 'the chat follows the stream');
  chat.end(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
  assert.deepEqual(errors, []);
  console.log('PASS streaming redraw: finished replies untouched, no inherited transitions, quiet gauge and scrollbar, reader keeps place');
} finally {
  await browser.close();
  server.closeAllConnections?.();
  server.close();
}
