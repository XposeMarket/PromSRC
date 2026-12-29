import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// A launch that knows its last chat only by id shows a blank page until the
// gateway answers. The open-chat tabs load meanwhile and must not keep that
// blank page as a "New chat" tab. A bundled UI always loads them that early.
const root = path.resolve(process.env.STARTUP_TABS_UI || 'web-ui');
const origin = 'http://startup-tabs.test';
const saved = ['chat-a', 'chat-b'].map((sessionId, i) => ({ sessionId, title: `Saved ${i}` }));
const records = saved.map(({ sessionId: id, title }) => ({ id, title, messageCount: 2, createdAt: 1, updatedAt: 2, lastMessageAt: 2, history: [{ role: 'user', content: 'Hi', timestamp: 1 }, { role: 'ai', content: 'Hello', timestamp: 2 }] }));
const browser = await chromium.launch();

async function launch({ remembered, sessions }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  await page.routeWebSocket('**/*', (socket) => socket.onMessage(() => {}));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/sessions')) {
      await answered;
      const id = decodeURIComponent(url.pathname.split('/')[3] || '');
      const session = sessions.find((record) => record.id === id);
      if (id) return session ? route.fulfill({ json: { success: true, session } }) : route.fulfill({ status: 404, json: { error: 'not found' } });
      return route.fulfill({ json: { success: true, sessions: sessions.map(({ history, ...summary }) => summary) } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { authenticated: true, success: true, accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], items: [], projects: [] } });
    const file = path.join(root, url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.addInitScript(([tabs, id]) => {
    if (window !== window.top) return;
    localStorage.setItem('prometheus_multi_chat_tabs_v3', JSON.stringify({ tabs, mainSessionId: id }));
    if (id) localStorage.setItem('prometheus_active_chat_session_id', id);
  }, [saved, remembered]);
  await page.goto(`${origin}/?desktop=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.ensureMultiChatWorkspace === 'function' && typeof window.openSession === 'function' && !!window.activeChatSessionId);
  await page.evaluate(() => window.ensureMultiChatWorkspace());
  const tabs = () => page.evaluate(() => [...document.querySelectorAll('.prom-multi-chat-tab')].map((tab) => tab.dataset.sessionId));
  const early = await tabs();
  answer();
  return { page, early, tabs, errors, close: () => context.close() };
}

try {
  const ids = saved.map((tab) => tab.sessionId);

  const restored = await launch({ remembered: 'chat-b', sessions: records });
  assert.deepEqual(restored.early, ids, 'no tab for the blank page while the last chat is looked up');
  await restored.page.waitForFunction(() => window.activeChatSessionId === 'chat-b');
  await restored.page.getByText('Hello', { exact: true }).first().waitFor();
  assert.deepEqual(await restored.tabs(), ids, 'the restored launch keeps exactly the saved tabs');
  assert.deepEqual(restored.errors, []);
  await restored.close();

  // The remembered chat no longer exists: the blank page is a real New chat.
  const gone = await launch({ remembered: 'deleted-chat', sessions: records });
  await gone.page.waitForFunction(() => document.querySelectorAll('.prom-multi-chat-tab').length === 3);
  const draft = await gone.page.evaluate(() => window.activeChatSessionId);
  assert.deepEqual(await gone.tabs(), [...ids, draft]);
  await gone.close();

  // Nothing remembered: a New chat from the start.
  const fresh = await launch({ remembered: '', sessions: records });
  assert.equal(fresh.early.length, 3);
  await fresh.close();

  // A chat opened during the lookup wins and leaves no blank tab.
  const clicked = await launch({ remembered: 'chat-b', sessions: records });
  await clicked.page.evaluate(() => window.openSession('chat-a'));
  await clicked.page.waitForFunction(() => window.activeChatSessionId === 'chat-a');
  await clicked.page.waitForTimeout(300);
  assert.deepEqual(await clicked.tabs(), ids);
  await clicked.close();
} finally {
  await browser.close();
}
console.log('startup chat tabs regression passed');
