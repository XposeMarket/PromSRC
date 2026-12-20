// Mobile drawer drag-down-to-refresh (real Chromium touch input via CDP, 390x844).
// 1. A rebuilt shell (after leaving the mobile route or a boot recovery) has a
//    new drawer. Before the fix the pull was bound once per page load
//    (module-wide flag), so the new drawer had no gesture: a pull did nothing.
// 2. A vertical pull from the top of the list past the threshold reloads the
//    chats once and shows the spinner; a short pull and a pull while the list
//    is scrolled down do not.
// 3. A horizontal drag on the drawer stays a drawer swipe, never a refresh.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundled = await build({
  entryPoints: [path.join(root, 'web-ui/src/mobile/mobile-shell.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['safari16.4'],
  write: false,
});
const moduleCode = bundled.outputFiles[0].contents;
const css = ['web-ui/src/styles/mobile.css', 'web-ui/src/styles/mobile-shell.css']
  .map((file) => fs.readFileSync(path.join(root, file), 'utf8'))
  .join('\n');
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style>
<body class="pm-mobile-active"><div id="mobile-root"></div></body>`;
const server = http.createServer((request, response) => {
  if (request.url === '/module.js') {
    response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': moduleCode.length });
    response.end(moduleCode);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error?.message || error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async () => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, options) => {
      const url = new URL(String(input), location.href);
      if (url.pathname.startsWith('/api/')) {
        return Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json' } }));
      }
      return originalFetch(input, options);
    };
    window.__loads = 0;
    const sessions = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}`, channel: 'mobile', updatedAt: Date.now() - i * 60_000 }));
    const shell = await import('/module.js');
    window.__shell = shell;
    const mount = () => shell.createMobileShell({
      activeTab: 'chat',
      onNavigate() {},
      onNewChat() {},
      onOpenSession() {},
      loadSessions: async () => { window.__loads += 1; return { sessions, total: sessions.length }; },
      searchSessions: async () => [],
    });
    mount();
    // Leaving the mobile route (desktop settings document, boot recovery) clears
    // #mobile-root; the next createMobileShell builds a brand-new drawer.
    document.getElementById('mobile-root').innerHTML = '';
    mount();
  });
  const cdp = await context.newCDPSession(page);
  const drag = async (from, to, steps = 14) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
    for (let i = 1; i <= steps; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }],
      });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const listTop = () => page.evaluate(() => {
    const r = document.querySelector('.pm-drawer-scroll').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 40) };
  });
  const loads = () => page.evaluate(() => window.__loads);
  const settle = async () => {
    // Let the open-time refresh and any pending list render finish.
    for (let i = 0; i < 20; i += 1) {
      const before = await loads();
      await sleep(150);
      if ((await loads()) === before) return;
    }
  };

  assert.equal(await page.evaluate(() => document.querySelectorAll('.pm-drawer-ptr').length), 1, 'one indicator in the current drawer');
  await page.evaluate(() => window.__shell.openDrawer());
  await sleep(500);
  await settle();
  assert.equal(await page.evaluate(() => document.body.classList.contains('pm-mobile-drawer-open')), true, 'drawer opens');
  await page.evaluate(() => { document.querySelector('.pm-drawer-scroll').scrollTop = 0; });

  // Short pull: below threshold, no reload.
  let start = await listTop();
  let before = await loads();
  await drag(start, { x: start.x, y: start.y + 70 });
  await sleep(400);
  assert.equal(await loads(), before, 'a short pull does not reload');

  // Full pull from the top on the rebuilt drawer: reloads once with a spinner.
  start = await listTop();
  before = await loads();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y }] });
  for (let i = 1; i <= 14; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x, y: start.y + (260 * i) / 14 }] });
    await sleep(16);
  }
  const armed = await page.evaluate(() => {
    const el = document.querySelector('.pm-drawer-ptr');
    return { height: parseFloat(el.style.height), armed: el.classList.contains('is-armed') };
  });
  assert.ok(armed.height >= 64 && armed.armed, `pull past the threshold arms the spinner (${JSON.stringify(armed)})`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(60);
  assert.equal(await page.evaluate(() => document.querySelector('.pm-drawer-ptr').classList.contains('is-refreshing')), true, 'spinner shows while reloading');
  await sleep(700);
  await settle();
  assert.ok((await loads()) > before, `a full pull reloads the chats on the rebuilt drawer (loads ${before} -> ${await loads()})`);
  assert.equal(await page.evaluate(() => {
    const el = document.querySelector('.pm-drawer-ptr');
    return el.classList.contains('is-refreshing') || parseFloat(el.style.height || '0') > 0;
  }), false, 'spinner collapses after the reload');

  // Scrolled list: a downward drag scrolls the list, it is not a pull.
  await page.evaluate(() => { document.querySelector('.pm-drawer-scroll').scrollTop = 400; });
  await sleep(100);
  start = await listTop();
  before = await loads();
  await drag(start, { x: start.x, y: start.y + 260 });
  await sleep(700);
  assert.equal(await loads(), before, 'dragging down a scrolled list does not reload');

  // Horizontal drag at the top: drawer swipe territory, never a refresh.
  await page.evaluate(() => { document.querySelector('.pm-drawer-scroll').scrollTop = 0; });
  await sleep(100);
  start = await listTop();
  before = await loads();
  await drag({ x: start.x + 60, y: start.y }, { x: start.x - 140, y: start.y + 40 });
  await sleep(800);
  assert.equal(await loads(), before, 'a horizontal drag does not reload');

  assert.deepEqual(pageErrors, []);
  console.log('[test-mobile-drawer-pull-refresh] pull works on a rebuilt drawer; threshold, scrolled-list and horizontal exclusions OK');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
