import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// The plan card floats over the chat, so the messages keep room below them for it.
// That room must follow the chat area too: a notice that shortened it during
// launch left 50 px too little, and the plan card covered the newest text.
const root = path.resolve('web-ui');
const origin = 'http://plan-clearance.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, serviceWorkers: 'block' });
  await page.routeWebSocket('**/*', (socket) => socket.onMessage(() => {}));
  await page.route('**/*', (route) => {
    const { origin: from, pathname } = new URL(route.request().url());
    if (from !== origin) return route.abort();
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { authenticated: true, success: true, accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], items: [], projects: [] } });
    const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.goto(`${origin}/?desktop=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.ensureMultiChatWorkspace === 'function' && typeof window.openSession === 'function');
  await page.evaluate(async () => {
    window.setMode('chat');
    await window.ensureMultiChatWorkspace();
    const history = Array.from({ length: 40 }, (_, n) => ({ role: n % 2 ? 'ai' : 'user', content: `History ${n}`, timestamp: Date.now() - 5000 + n }));
    window.chatSessions.unshift({ id: 'planned', title: 'Planned work', history, processLog: [], createdAt: Date.now(), updatedAt: Date.now() });
    window.openSession('planned');
  });
  await page.getByText('History 39', { exact: true }).first().waitFor();

  // A notice below the chat, then the plan card, then the notice goes away.
  await page.evaluate(() => {
    const messages = document.querySelector('#chat-messages');
    messages.style.marginBottom = '50px';
    const plan = document.querySelector('#desktop-plan-slot');
    plan.innerHTML = '<div style="height:140px">Plan</div>';
    plan.hidden = false;
    messages.scrollTop = messages.scrollHeight;
  });
  const read = () => page.evaluate(() => {
    const messages = document.querySelector('#chat-messages');
    const plan = document.querySelector('#desktop-plan-slot').getBoundingClientRect();
    const last = messages.lastElementChild.getBoundingClientRect();
    return {
      room: parseFloat(getComputedStyle(messages).paddingBottom),
      needed: Math.ceil(messages.getBoundingClientRect().bottom - plan.top + 24),
      covered: last.bottom > plan.top,
      fromBottom: messages.scrollHeight - messages.clientHeight - messages.scrollTop,
    };
  });
  const settled = async (label) => {
    await page.waitForTimeout(400);
    const state = await read();
    assert.ok(Math.abs(state.room - state.needed) <= 1, `${label}: room ${state.room}, needed ${state.needed}`);
    assert.equal(state.covered, false, `${label}: the plan card must not cover the newest message`);
    assert.ok(state.fromBottom <= 2, `${label}: the chat stays at its newest message`);
    return state.room;
  };
  const short = await settled('with the notice');
  await page.evaluate(() => { document.querySelector('#chat-messages').style.marginBottom = ''; });
  const full = await settled('after the notice');
  assert.equal(full - short, 50);

  // A reader further up stays where they are.
  await page.mouse.move(700, 300);
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(400);
  const before = await read();
  assert.ok(before.fromBottom > 500, 'the reader scrolled up');
  const top = await page.evaluate(() => document.querySelector('#chat-messages').scrollTop);
  await page.evaluate(() => { document.querySelector('#chat-messages').style.marginBottom = '30px'; });
  await page.waitForTimeout(400);
  const after = await read();
  assert.ok(Math.abs(after.room - after.needed) <= 1, 'the room is right while reading further up');
  assert.equal(await page.evaluate(() => document.querySelector('#chat-messages').scrollTop), top);
} finally {
  await browser.close();
}
console.log('desktop plan clearance regression passed');
