// Phone-sized, offline component test. Serve only the checkout's web assets;
// mount the production sheet and compare both real renderers on the same turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { readPageSource } from './lib/page-source.cjs';
const web = path.resolve('web-ui');
const read = file => readPageSource(path.join(web, file));
const sheet = read('src/mobile/mobile-chat-page-runtime.js').split('<div class="pm-mobile-side-sheet"')[1].split('</section>')[0];
const styles = read('mobile.html').match(/<link rel="stylesheet"[^>]*>/g).join('\n');
const doc = `<!doctype html><html data-theme="dark" data-skin="p1"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<body class="pm-mobile-active"><main class="pm-app"><section class="pm-page" data-mobile-page="chat"><div class="pm-body pm-chat-body"><div class="pm-chat-thread" id="pm-chat-thread"></div></div><div class="pm-mobile-side-sheet"${sheet}</section></div></section></main></body></html>`;
const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://fixture.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: doc });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = path.resolve(web, '.' + url.pathname);
    if (!file.startsWith(web + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    if (url.pathname === '/src/mobile/mobile-pages.js') return route.fulfill({ contentType: 'text/javascript', body: read('src/mobile/mobile-pages.js') + '\nexport { loadMobileChatRendererRuntime };' });
    return route.fulfill({ path: file });
  });
  await page.goto('http://fixture.test');
  await page.evaluate(async () => {
    const { ensureMobileShellStyles, ensureMobileChatStyles } = await import('/src/mobile/mobile-style-owners.js');
    ensureMobileShellStyles(); ensureMobileChatStyles();
    await Promise.all([...document.querySelectorAll('link[rel="stylesheet"]')].map(link => link.sheet || new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; })));
    const { loadMobileChatRendererRuntime, ICONS } = await import('/src/mobile/mobile-pages.js');
    await (await import('/src/features/chat/optional/tool-activity-runtime.js')).loadToolActivityFeature();
    const { applyToolActivityEvent } = await import('/src/tool-activity.js');
    const r = await loadMobileChatRendererRuntime();
    const sheet = document.querySelector('.pm-mobile-side-sheet');
    sheet.innerHTML = sheet.innerHTML.replace(/\$\{ICONS\.(\w+)\}/g, (_, key) => ICONS[key] || '');
    sheet.inert = false; sheet.setAttribute('aria-hidden', 'false'); sheet.classList.add('open', 'background-agent-detail-mode');
    document.querySelector('#pm-mobile-side-title').textContent = 'Apollo';
    document.querySelector('#pm-mobile-side-subtitle').textContent = 'GPT 6.1 Sol Medium';
    document.querySelector('#pm-mobile-side-input').placeholder = 'Steer Apollo directly';
    const side = document.querySelector('#pm-mobile-side-thread'), main = document.querySelector('#pm-chat-thread');
    const trace = [{ type: 'preamble', text: 'I’ll check the renderer and compare the two views.', extra: { source: 'agent_thought', visibility: 'user' } }];
    for (const [id, file] of [['one', 'chat.js'], ['two', 'sheet.js']]) {
      const call = { action: 'workspace_read', toolCallId: id, args: { action: 'read', path: file } };
      applyToolActivityEvent(trace, 'call', call); applyToolActivityEvent(trace, 'result', { ...call, result: 'File read.' });
    }
    const row = { role: 'ai', timestamp: Date.now() - 7000, workStartedAt: Date.now() - 7000, liveTraceEntries: trace, streaming: true, body: { text: '' } };
    const prompt = r._renderChatMessageHtml({ role: 'user', body: { text: 'Compare the tool stream in both chats.' } }, -2, 'prompt', 'prompt');
    window.paint = (done = false, text = '') => {
      Object.assign(row, { streaming: !done, _done: done, _pmFinalReceived: done, content: text, body: { text }, workDurationMs: done ? 7000 : undefined });
      main.innerHTML = prompt + r._renderChatMessageHtml(row, 0, 'main', 'main');
      r._reconcileMobileBackgroundAgentSideThread(side, prompt + r._renderMobileAgentChatBubble(row, { sender: 'Apollo', backgroundAgentId: 'a', backgroundSegmentKey: 'latest' }));
    };
    window.paint(); r._installMobileTimestampReveal(side);
  });
  const side = page.locator('#pm-mobile-side-thread'), main = page.locator('#pm-chat-thread');
  const stat = (thread, sel) => thread.locator(sel).first().evaluate(e => { const s = getComputedStyle(e); return [s.fontFamily, s.fontSize, s.lineHeight, s.color, s.fontWeight, s.backgroundColor]; });
  for (const skin of ['p1', 'blue', 'purple']) {
    await page.evaluate(skin => document.documentElement.dataset.skin = skin, skin);
    for (const sel of ['.from-user .pm-bubble', '.pm-work-timer', '.pm-msg-status-divider', '.pm-trace-tool-summary strong']) assert.deepEqual(await stat(side, sel), await stat(main, sel), `${skin}: ${sel}`);
  }
  await page.evaluate(() => document.documentElement.dataset.skin = 'p1');
  const tools = side.locator('details.pm-trace-tool-group');
  assert.equal(await tools.count(), 1);
  assert.equal(await side.locator('.pm-trace-timeline').innerHTML(), await main.locator('.pm-trace-timeline').innerHTML());
  assert.equal(await side.locator('.pm-time,.pm-sender').count(), 0);
  await side.locator('.pm-work-timer').click();
  assert.equal(await tools.isVisible(), false, 'live timer really hides the activity');
  await side.locator('.pm-work-timer').click();
  await tools.locator('summary').click();
  await page.evaluate(() => window.paint(false, 'Both files use the same renderer.'));
  assert.equal(await tools.evaluate(el => el.open), true, 'expanded calls survive an answer token');
  assert.equal(await side.locator('.pm-final-answer--streaming').textContent(), await main.locator('.pm-final-answer--streaming').textContent());
  assert.equal(await side.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  if (process.env.PM_PARITY_SHOT) await page.screenshot({ path: process.env.PM_PARITY_SHOT });
  await page.evaluate(() => window.paint(true, 'Both files use the same renderer.'));
  assert.equal(await tools.isVisible(), false, 'terminal activity collapses');
  await side.locator('.pm-work-timer').click();
  assert.equal(await tools.isVisible(), true);
  assert.equal(await side.locator('.pm-msg > .pm-background-agent-actions button').count(), 3);
  assert.equal(await side.locator('.pm-final-answer--complete').count(), 1);
  assert.deepEqual(errors, []);
  console.log('PASS: 390×844 live/streaming/terminal side and main trace parity; three skins, expansion, no overflow, actions and no browser errors.');
} finally { await browser.close(); }
