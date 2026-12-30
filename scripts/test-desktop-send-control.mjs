import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

// Real desktop entry, keyboard and click handlers, fetch and SSE parser. No live gateway.
const root = path.resolve('web-ui'), origin = 'https://desktop-send.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const errors = [], posts = [], started = [], copies = [];
  let refuse = false, hold = null;
  page.on('pageerror', e => { errors.push(e.message); console.error(e.stack); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/api/chat' && route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'final', text: `Reply ${posts.length}` })}\n\n` });
    }
    if (p === '/api/sessions' && route.request().method() === 'POST' && route.request().postDataJSON()?.computer) {
      started.push(route.request().postDataJSON().computer);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return route.fulfill({ json: { success: true, session: { id: `prom_there_${started.length}`, computer: 'pc_studio', computerName: 'Studio' } } });
    }
    if (p.endsWith('/history') && route.request().method() === 'POST' && route.request().postDataJSON()?.from) {
      copies.push(route.request().postDataJSON());
      if (hold) await hold;
      return refuse ? route.fulfill({ status: 409, json: { success: false, error: 'Not now.' } }) : route.fulfill({ json: { success: true } });
    }
    if (p === '/api/projects') return route.fulfill({ json: { projects: [{ id: 'proj_here', name: 'Website', sessions: [] }, { id: 'proj_there', name: 'Neon Drift', sessions: [], place: { computer: 'pc_studio', folder: 'D:/neon', name: 'Studio' } }] } });
    if (p === '/api/computers') return route.fulfill({ json: { computers: [{ id: 'pc_studio', name: 'Studio', online: true }, { id: 'pc_laptop', name: 'Laptop', online: true }] } });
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
  // The layout is mounted by itself; the original bound node must survive.
  await page.waitForSelector('#chat-view > .chat-input-area.ea-minimal-composer > .agent-toggle > #send-btn');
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
    document.querySelector('#chat-view > .chat-input-area').classList.remove('ea-minimal-composer');
    const pane = document.createElement('section');
    pane.className = 'side-chat-pane';
    pane.innerHTML = '<div class="chat-input-area unified-desktop-chat-composer" data-canonical-secondary-composer="1"><div class="chat-input-row"><button class="send-btn" type="button">x</button></div><div class="agent-toggle"></div></div>';
    document.getElementById('chat-messages').prepend(pane);
    mod.mountMinimalAgentComposer();
    window.__splitPane = pane;
  });
  assert.equal(await page.evaluate(() => document.querySelector('#chat-view > .chat-input-area').contains(window.originalSend)), true, 'Send stays in the main composer while a split pane is open');
  // Even if something does move it into a pane composer, the watcher pulls it back.
  await page.evaluate(() => window.__splitPane.querySelector('.agent-toggle').append(window.originalSend));
  await page.waitForFunction(() => document.querySelector('#chat-view > .chat-input-area').contains(window.originalSend));
  await page.evaluate(() => window.__splitPane.remove());
  assert.equal(await page.evaluate(() => document.getElementById('send-btn') === window.originalSend && window.originalSend.isConnected), true, 'closing the pane leaves Send/Stop in place');

  // A new chat on another computer, sent twice while that chat is being made: one chat and one message.
  await page.evaluate(() => { window.newChatSession(); });
  await page.waitForSelector('#chat-welcome .pm-glance');
  await page.evaluate(async () => { const { desktopNewChatContext } = await import('/src/pages/chat/session/new-chat-context.js'); Object.assign(desktopNewChatContext, { computerId: 'pc_studio', computerName: 'Studio' }); });
  await input.fill('Only once');
  await input.press('Enter');
  await input.press('Enter');
  await waitReply(3);
  await page.waitForTimeout(600);
  assert.deepEqual([started, posts.slice(2).map((post) => [post.sessionId, post.message])], [['pc_studio'], [['prom_there_1', 'Only once']]]);

  // A side chat as the first thing in such a chat: its parent is made there first, and it says where it comes from.
  const side = async (text) => {
    await page.evaluate(() => { window.newChatSession(); });
    await page.waitForSelector('#chat-welcome .pm-glance');
    await page.evaluate(async () => { const { desktopNewChatContext } = await import('/src/pages/chat/session/new-chat-context.js'); Object.assign(desktopNewChatContext, { computerId: 'pc_studio', computerName: 'Studio' }); });
    await input.fill(text);
    await input.press('Enter');
  };
  await side('/side look there');
  await page.locator('.toast, [class*=toast]').getByText('Side chat opened').first().waitFor();
  await page.waitForFunction(() => window.sideChatLinks?.[0]?.parentSessionId === 'prom_there_2');
  for (let i = 0; i < 40 && posts.length < 4; i += 1) await page.waitForTimeout(100);
  assert.deepEqual([started.length, copies.at(-1)?.from, posts.length, /^side_/.test(posts.at(-1).sessionId)], [2, 'prom_there_2', 4, true]);
  // Refused: nothing is sent, nothing is called opened, and the words stay.
  await page.evaluate(() => window.closeSideChatSplit?.());
  refuse = true;
  const links = await page.evaluate(() => window.sideChatLinks.length);
  await side('/side keep me');
  await page.waitForFunction(() => document.getElementById('chat-input').value === '/side keep me');
  assert.deepEqual([posts.length, await page.evaluate(() => window.sideChatLinks.length)], [4, links]);
  // Refused after someone went on to another chat: that one keeps its own draft, and the words wait where they were typed.
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const refused = copies.length;
  await input.press('Enter');
  for (let i = 0; i < 40 && copies.length === refused; i += 1) await page.waitForTimeout(100);
  const typedIn = await page.evaluate(() => window.activeChatSessionId);
  await page.evaluate(() => { window.newChatSession(); });
  await input.fill('another draft');
  release();
  await page.waitForFunction(async (id) => { const { composerDraftKey, readComposerDraft } = await import('/src/features/chat/composer-drafts.js'); return readComposerDraft(composerDraftKey('desktop', id)) === '/side keep me'; }, typedIn);
  assert.deepEqual([await input.inputValue(), posts.length], ['another draft', 4]);
  hold = null;
  refuse = false;
  await input.fill('');

  // The project list follows the computer: only what is on it, on this one too.
  await page.evaluate(() => { window.newChatSession(); });
  await page.waitForSelector('#chat-welcome .pm-glance');
  const listed = async (computer) => {
    await page.locator('#chat-new-computer-trigger').click();
    await page.locator(`[data-desktop-computer-id="${computer}"]`).click();
    await page.locator('#chat-new-context-trigger').click();
    await page.locator('[data-desktop-project-id=""]').waitFor();
    const names = await page.locator('[data-desktop-project-id] strong').allInnerTexts();
    const note = await page.locator('#chat-new-context-popover .chat-new-context-loading').allInnerTexts();
    await page.keyboard.press('Escape');
    return [names, note];
  };
  assert.deepEqual(await listed('pc_studio'), [['Chat', 'Neon Drift'], []]);
  assert.deepEqual(await listed(''), [['Chat', 'Website'], []]);
  assert.deepEqual(await listed('pc_laptop'), [['Chat'], ['No projects on Laptop yet.']]);
  await listed('');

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
