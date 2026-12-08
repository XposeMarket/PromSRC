import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

// Real desktop entry, keyboard and click handlers, fetch and SSE parser. No live gateway.
const root = path.resolve('web-ui'), origin = 'https://desktop-send.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const errors = [], posts = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.stack); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/api/chat' && route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'final', text: `Reply ${posts.length}` })}\n\n` });
    }
    if (p.startsWith('/api/')) return route.fulfill({ json: p === '/api/account/status' ? { authenticated: true, accountRequired: false } : p === '/api/onboarding/status' ? { nextStep: 'done', modelConnected: true } : {} });
    const file = path.resolve(root, '.' + (p === '/' ? '/index.html' : p));
    return file.startsWith(root + path.sep) && existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/?desktop=1');
  await page.waitForFunction(() => typeof window.sendChat === 'function');
  const input = page.locator('#chat-input');
  await input.fill('First keyboard message');
  // Dispatch Enter in the same JS task as detachment, before any DOM observer repairs it.
  await input.evaluate(el => {
    window.originalSend = document.getElementById('send-btn');
    window.originalSend.remove();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const waitReply = async n => {
    try { await page.locator('#chat-messages').getByText(`Reply ${n}`).first().waitFor({ timeout: 7000 }); }
    catch (err) { console.error({ posts: posts.length, ui: await page.locator('#chat-messages').innerText(), session: await page.evaluate(() => window.chatHistory?.map(x => [x.role, x.content])) }); throw err; }
  };
  await waitReply(1);
  assert.equal(await page.evaluate(() => document.getElementById('send-btn') === window.originalSend), true);
  // Exercise the alternate desktop layout too; the original bound node must survive.
  await page.evaluate(async () => { (await import('/src/chat/external-agent-composer.js')).mountMinimalAgentComposer(true); });
  await page.locator('#send-btn').evaluate(el => el.remove());
  await input.fill('Second click message');
  const send = page.locator('#send-btn');
  assert.equal(await send.count(), 1);
  await send.click();
  await waitReply(2);
  assert.deepEqual(posts.map(p => p.message), ['First keyboard message', 'Second click message']);
  assert.equal(posts[0].sessionId, posts[1].sessionId);
  assert.notEqual(posts[0].clientRequestId, posts[1].clientRequestId);
  // Split pane open (Raul, Dec 8 2026): the pane's composer sits inside
  // #chat-messages, before the main one. Remounting the minimal composer must
  // not move the real Send/Stop into it, and closing the pane must not take it.
  await page.evaluate(async () => {
    const mod = await import('/src/chat/external-agent-composer.js');
    mod.mountMinimalAgentComposer(false);
    const pane = document.createElement('section');
    pane.className = 'side-chat-pane';
    pane.innerHTML = '<div class="chat-input-area unified-desktop-chat-composer" data-canonical-secondary-composer="1"><div class="chat-input-row"><button class="send-btn" type="button">x</button></div><div class="agent-toggle"></div></div>';
    document.getElementById('chat-messages').prepend(pane);
    mod.mountMinimalAgentComposer(true);
    window.__splitPane = pane;
  });
  assert.equal(await page.evaluate(() => document.querySelector('#chat-view > .chat-input-area').contains(window.originalSend)), true, 'Send stays in the main composer while a split pane is open');
  // Even if something does move it into a pane composer, the watcher pulls it back.
  await page.evaluate(() => window.__splitPane.querySelector('.agent-toggle').append(window.originalSend));
  await page.waitForFunction(() => document.querySelector('#chat-view > .chat-input-area').contains(window.originalSend));
  await page.evaluate(() => window.__splitPane.remove());
  assert.equal(await page.evaluate(() => document.getElementById('send-btn') === window.originalSend && window.originalSend.isConnected), true, 'closing the pane leaves Send/Stop in place');

  // Closing a split on an empty chat: the landing must leave the split grid.
  await page.evaluate(() => { window.newChatSession(); });
  assert.equal(await page.evaluate(() => (window.chatHistory || []).length), 0, 'test starts from an empty new chat');
  await page.evaluate(() => { document.getElementById('chat-messages').classList.add('side-chat-split-shell'); window.renderChatMessages(); });
  const landing = await page.evaluate(() => ({
    split: document.getElementById('chat-messages').classList.contains('side-chat-split-shell'),
    glance: document.querySelector('#chat-welcome .pm-glance')?.getBoundingClientRect().left,
    composer: document.querySelector('#chat-view > .chat-input-area').getBoundingClientRect().left,
  }));
  assert.equal(landing.split, false, 'empty-chat render drops the split grid class');
  if (landing.glance !== undefined) assert.ok(Math.abs(landing.glance - landing.composer) <= 1, `landing shares the composer's left edge (${landing.glance} vs ${landing.composer})`);

  assert.deepEqual(errors, []);
  if (process.env.SEND_SHOTS) { mkdirSync(process.env.SEND_SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SEND_SHOTS, 'recovered.png') }); }
  console.log('PASS: same-task keyboard send, recovered original clickable control, two distinct POSTs and rendered replies.');
} finally { await browser.close(); }
