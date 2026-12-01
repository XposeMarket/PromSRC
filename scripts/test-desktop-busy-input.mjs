import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Load the actual desktop shell; all sessions, API replies and stream frames are local fixtures.
const root = path.resolve(process.env.BUSY_INPUT_UI || 'web-ui');
const base = 'http://desktop-input.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== base) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { success: true, authenticated: true,
      accountRequired: false, nextStep: 'done', modelConnected: true, sessions: [], tasks: [], projects: [], items: [] } });
    const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.goto(base + '/?desktop=1', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.openSession === 'function' && typeof window.setMode === 'function');
  await page.evaluate(async () => {
    window.setMode('chat');
    const now = Date.now();
    for (let i = 0; i <= 6; i++) {
      const history = Array.from({ length: 50 }, (_, j) => ({ role: j % 2 ? 'assistant' : 'user',
        content: `Fixture ${i} reply ${j}`, timestamp: now - 100 + j }));
      window.chatSessions.unshift({ id: 'busy-' + i, title: 'Busy ' + i, history, createdAt: now, updatedAt: now, processLog: [] });
    }
    window.openSession('busy-0');
    const { wsEventBus } = await import('/src/ws.js');
    window.testFrames = setInterval(() => {
      for (let i = 1; i <= 6; i++) wsEventBus._dispatch({ type: 'main_chat_stream_event', event: 'thinking_delta',
        sessionId: 'busy-' + i, data: { text: 'Background work. ' } });
    }, 65);
  });
  await page.locator('#chat-messages').getByText('Fixture 0 reply 48', { exact: true }).first().waitFor();
  const input = page.locator('#chat-input');
  const height = () => input.evaluate(el => el.getBoundingClientRect().height);
  const empty = await height();
  // Count application reads, not browser-managed layout. This is deterministic on slow CI machines.
  await input.evaluate(el => {
    const getter = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
    window.inputHeightReads = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get() { window.inputHeightReads++; return getter.call(el); } });
  });
  const draft = 'Typing while six other chats work.';
  await input.pressSequentially(draft, { delay: 10 });
  assert.equal(await input.inputValue(), draft);
  await page.waitForFunction(() => Array.from({ length: 6 }, (_, i) => window._sessionThinking['busy-' + (i + 1)]).every(Boolean));
  assert.equal(await page.evaluate(() => window.inputHeightReads), 0, 'typing must not synchronously measure the composer');
  await input.fill('line\n'.repeat(4) + 'last');
  const grown = await height();
  assert.ok(grown > empty, `multiline grows: ${empty} to ${grown}`);
  await input.fill('line\n'.repeat(80));
  const capped = await height();
  assert.ok(capped >= grown && capped <= 301 && await input.evaluate(el => el.scrollHeight > el.clientHeight), 'long paste caps and scrolls');
  await input.fill('');
  assert.equal(await height(), empty, 'clearing restores compact composer');
  await input.fill('Wrapped text '.repeat(40));
  assert.ok(await height() > empty, 'soft wrapping grows without a newline');
  if (process.env.BUSY_INPUT_SHOT) await page.screenshot({ path: process.env.BUSY_INPUT_SHOT });
  await page.setViewportSize({ width: 850, height: 800 });
  await input.fill('x\n'.repeat(40));
  assert.ok(await input.evaluate(el => parseFloat(el.style.height) <= 140), 'narrow shell uses the original cap');
  await page.setViewportSize({ width: 1440, height: 900 });
  await input.fill('small');
  assert.equal(await height(), empty, 'desktop releases the old inline height');
  await page.evaluate(() => clearInterval(window.testFrames));
  console.log(`Desktop busy input PASS: 6 streams; no forced height reads; ${empty}/${grown}/${capped}px empty/grown/capped.`);
} finally { await browser.close(); }
