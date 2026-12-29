// A source checkout serves its own desktop and phone UI bundled while the bundle matches
// the sources, and the plain sources after any edit. Fixture roots only; the
// checkout's own generated/ folder is not touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-web-ui-')));
process.env.PROMETHEUS_DATA_DIR = path.join(home, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(home, 'workspace');
delete process.env.PROMETHEUS_PUBLIC_BUILD;
const load = async (file) => { const loaded = await import(file); return loaded.default || loaded; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const apiFixture = (pathname) => {
  if (pathname === '/api/account/status') return { authenticated: true, accountRequired: false, email: 'local@example.test' };
  if (pathname.includes('sessions')) return { success: true, sessions: [], items: [] };
  if (pathname.includes('settings')) return { success: true, settings: {} };
  return { success: true, items: [], data: [], status: 'ok' };
};

let server;
let browser;
try {
  const { tryRawWebStaticFastPath } = await load('../src/gateway/core/server.ts');
  const { currentLocalWebUiDocument, getLocalWebUiRoot } = await load('../src/gateway/core/local-web-ui.ts');
  const requests = [];
  const missing = [];
  let app;
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://fixture');
    requests.push(pathname);
    if (pathname.startsWith('/api/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(apiFixture(pathname)));
    } else if (!tryRawWebStaticFastPath(req, res, app)) {
      missing.push(pathname);
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Which document a request gets.
  {
    app = path.join(home, 'small');
    const source = path.join(app, 'web-ui/src/desktop-entry.js');
    write(path.join(app, 'web-ui/index.html'), 'plain');
    write(path.join(app, 'web-ui/mobile.html'), 'plain phone');
    write(source, 'one');
    const local = getLocalWebUiRoot(app);
    const record = () => write(path.join(local, 'local-build.json'), JSON.stringify({
      inputs: ['web-ui/index.html', 'web-ui/mobile.html', 'web-ui/src/desktop-entry.js'].map((file) => {
        const stat = fs.statSync(path.join(app, file));
        return [file, stat.size, stat.mtimeMs];
      }),
    }));
    const get = async (url, headers = {}) => {
      const res = await fetch(base + url, { headers });
      return { status: res.status, body: await res.text(), cache: res.headers.get('cache-control'), etag: res.headers.get('etag') };
    };

    assert.equal((await get('/')).body, 'plain', 'no bundle: plain sources');
    write(path.join(local, 'index.html'), 'bundled');
    write(path.join(local, 'build/chunks/part-ABC.js'), 'part');
    record();
    const bundled = await get('/?desktop=1');
    assert.deepEqual(bundled, { status: 200, body: 'bundled', cache: 'no-store', etag: null }, 'never stored, so it cannot outlive an edit');
    assert.match((await get('/build/chunks/part-ABC.js')).cache, /immutable/);
    assert.equal((await get('/src/desktop-entry.js')).body, 'one', 'sources stay reachable');
    assert.equal((await get('/mobile/chat')).body, 'plain phone', 'a bundle from before phones were included');
    write(path.join(local, 'mobile.html'), 'bundled phone');
    for (const url of ['/mobile', '/mobile/chat?session=a', '/?pair=1', '/?source=pwa']) {
      assert.deepEqual(await get(url), { status: 200, body: 'bundled phone', cache: 'no-store', etag: null }, url);
    }
    for (const url of ['/build/../local-build.json', '/build/..%2flocal-build.json', '/build/..%5clocal-build.json']) {
      assert.equal((await get(url)).status, 404, `${url}: only files below build/ are served`);
    }

    fs.writeFileSync(source, 'two');
    fs.utimesSync(source, new Date(1000), new Date(1000));
    assert.equal((await get('/')).body, 'plain', 'an edit shows on the next load, also with an old file date');
    assert.equal((await get('/mobile/chat')).body, 'plain phone', 'and on the phone');
    assert.equal((await get('/build/chunks/part-ABC.js')).body, 'part', 'a window that is already open can still load its parts');
    record();
    assert.equal((await get('/')).body, 'bundled');
    fs.renameSync(source, `${source}.moved`);
    assert.equal((await get('/')).body, 'plain', 'a removed source');
    fs.renameSync(`${source}.moved`, source);
    assert.equal(currentLocalWebUiDocument(app), path.join(local, 'index.html'));
    assert.equal(currentLocalWebUiDocument(app, 'mobile.html'), path.join(local, 'mobile.html'));
    for (const broken of ['', '{}', '{"inputs":[]}', '{"inputs":[1]}']) {
      write(path.join(local, 'local-build.json'), broken);
      assert.equal(currentLocalWebUiDocument(app), null, `unreadable record ${broken}`);
    }

    // A packaged app has its own bundle and never looks at this one.
    record();
    write(path.join(app, 'generated/public-web-ui/index.html'), 'public');
    process.env.PROMETHEUS_PUBLIC_BUILD = '1';
    assert.equal((await get('/')).body, 'public');
    assert.equal((await get('/mobile')).body, 'public');
    assert.equal((await get('/build/chunks/part-ABC.js')).status, 404);
    delete process.env.PROMETHEUS_PUBLIC_BUILD;
  }

  // The real UI, bundled and plain, publishes the same globals.
  app = path.join(home, 'real');
  fs.mkdirSync(app);
  // A junction: Windows allows other folder links only to administrators.
  for (const name of ['web-ui', 'assets', 'node_modules']) fs.symlinkSync(path.join(root, name), path.join(app, name), 'junction');
  browser = await chromium.launch({ headless: true });
  const open = async () => {
    requests.length = 0;
    missing.length = 0;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error?.message || error)));
    await page.goto(`${base}/?desktop=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__PROM_DESKTOP_MODULES_READY instanceof Promise);
    await page.evaluate(() => window.__PROM_DESKTOP_MODULES_READY);
    await page.waitForSelector('body:not(.auth-pending) .app', { timeout: 15_000 });
    // The chat page and the docks load after the shell.
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(500);
    const globals = await page.evaluate(() => Object.keys(window).filter((key) => typeof window[key] === 'function').sort());
    const styles = await page.evaluate(() => [...document.querySelectorAll('.app, #prom-multi-chat-tabs, #sidebar, #right-panel, .chat-input-area')].map((node) => {
      const style = getComputedStyle(node);
      return [node.id || node.className, style.display, style.color, style.backgroundColor, style.padding, node.offsetWidth, node.offsetHeight].join(' ');
    }));
    const publicBuild = await page.evaluate(() => window.PROMETHEUS_PUBLIC_BUILD === true);
    await context.close();
    return { globals, errors, publicBuild, missing: missing.filter((name) => name !== '/ws'), styles, files: new Set(requests.filter((name) => /\.(js|css)$/.test(name))) };
  };
  // The phone UI: the same, opened as the installed app on a paired phone.
  const openPhone = async () => {
    requests.length = 0;
    missing.length = 0;
    const context = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true });
      localStorage.setItem('pm_device_token', 'fixture');
      // The start page picks a quote at random.
      let seed = 1;
      Math.random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error?.message || error)));
    await page.goto(`${base}/mobile/chat`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mobile-root .pm-composer-input', { state: 'attached', timeout: 15_000 });
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(500);
    const result = await page.evaluate(() => ({
      globals: Object.keys(window).filter((key) => typeof window[key] === 'function').sort(),
      styles: [...document.querySelectorAll('body, body *')].filter((node) => node.getClientRects().length && !node.closest('svg')).map((node) => {
        const style = getComputedStyle(node);
        return [node.tagName, node.id || node.getAttribute('class'), style.display, style.position, style.color, style.backgroundColor, style.padding, style.margin,
          style.borderRadius, style.fontFamily, style.fontSize, style.fontWeight, style.zIndex, node.offsetWidth, node.offsetHeight].join(' ');
      }),
    }));
    const files = new Set(requests.filter((name) => /\.(js|css)$/.test(name)));
    // Settings hands over to the desktop document, whose inline scripts import
    // the phone layout by address.
    const warnings = [];
    page.on('console', (message) => { if (/early mobile nav failed/.test(message.text())) warnings.push(message.text()); });
    await page.evaluate(() => { location.hash = '#mobile/settings'; });
    await page.waitForFunction(() => document.documentElement.classList.contains('settings-nav-ready') && document.querySelector('#settings-modal')?.offsetHeight, null, { timeout: 15_000 });
    await page.waitForLoadState('networkidle');
    await context.close();
    return { ...result, errors, warnings, missing: missing.filter((name) => name !== '/ws'), files };
  };
  const plain = await open();
  const plainPhone = await openPhone();
  assert.ok(plainPhone.files.has('/src/mobile/mobile-entry.js') || [...plainPhone.files].some((name) => name.endsWith('/mobile/mobile-entry.js')));
  assert.ok([...plain.files].some((name) => name === '/src/desktop-entry.js'));
  execFileSync(process.execPath, [path.join(root, 'scripts/build-web-ui-production.mjs'), '--local', '--out-root', getLocalWebUiRoot(app)], { stdio: 'inherit' });
  const bundled = await open();
  assert.ok(!bundled.files.has('/src/desktop-entry.js') && [...bundled.files].some((name) => name.startsWith('/build/entries/desktop-')));
  assert.ok(bundled.files.size < plain.files.size / 2, `${plain.files.size} files plain, ${bundled.files.size} bundled`);
  assert.deepEqual(bundled.errors, plain.errors);
  const without = (from, list) => from.filter((name) => !list.includes(name));
  assert.deepEqual([without(plain.globals, bundled.globals), without(bundled.globals, plain.globals)], [[], []], 'both publish the same functions');
  assert.deepEqual([plain.missing, bundled.missing], [[], []], 'styles and images that modules load by address');
  assert.ok(plain.styles.length >= 4);
  assert.deepEqual(bundled.styles, plain.styles, 'both look the same');
  assert.equal(bundled.publicBuild, false, 'a source checkout keeps its developer features');
  const phone = await openPhone();
  assert.ok([...phone.files].some((name) => name.startsWith('/build/entries/mobile-')));
  assert.ok(phone.files.size < plainPhone.files.size / 2, `phone: ${plainPhone.files.size} files plain, ${phone.files.size} bundled`);
  assert.deepEqual([without(plainPhone.globals, phone.globals), without(phone.globals, plainPhone.globals)], [[], []], 'phone: both publish the same functions');
  assert.deepEqual([phone.errors, phone.warnings, phone.missing], [plainPhone.errors, plainPhone.warnings, plainPhone.missing], 'phone: chat and Settings');
  assert.ok(plainPhone.styles.length >= 40, `${plainPhone.styles.length} visible phone elements`);
  assert.deepEqual(phone.styles, plainPhone.styles, 'phone: both look the same');
  console.log(`phone UI: ${plainPhone.files.size} files plain, ${phone.files.size} bundled, ${phone.styles.length} visible elements look the same`);
  console.log(`local web UI: ${plain.files.size} files plain, ${bundled.files.size} bundled, ${plain.globals.length} equal globals; edits, removals, open windows and packaged apps passed`);
} finally {
  await browser?.close();
  server?.close();
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
