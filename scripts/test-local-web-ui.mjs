// A source checkout serves its own desktop UI bundled while the bundle matches
// the sources, and the plain sources after any edit. Fixture roots only; the
// checkout's own generated/ folder is not touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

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
    write(source, 'one');
    const local = getLocalWebUiRoot(app);
    const record = () => write(path.join(local, 'local-build.json'), JSON.stringify({
      inputs: ['web-ui/index.html', 'web-ui/src/desktop-entry.js'].map((file) => {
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
    assert.equal((await get('/mobile')).body, 'plain', 'phones are not affected');
    assert.equal((await get('/build/../local-build.json')).status, 404);

    fs.writeFileSync(source, 'two');
    fs.utimesSync(source, new Date(1000), new Date(1000));
    assert.equal((await get('/')).body, 'plain', 'an edit shows on the next load, also with an old file date');
    assert.equal((await get('/build/chunks/part-ABC.js')).body, 'part', 'a window that is already open can still load its parts');
    record();
    assert.equal((await get('/')).body, 'bundled');
    fs.renameSync(source, `${source}.moved`);
    assert.equal((await get('/')).body, 'plain', 'a removed source');
    fs.renameSync(`${source}.moved`, source);
    assert.equal(currentLocalWebUiDocument(app), path.join(local, 'index.html'));
    for (const broken of ['', '{}', '{"inputs":[]}', '{"inputs":[1]}']) {
      write(path.join(local, 'local-build.json'), broken);
      assert.equal(currentLocalWebUiDocument(app), null, `unreadable record ${broken}`);
    }

    // A packaged app has its own bundle and never looks at this one.
    record();
    write(path.join(app, 'generated/public-web-ui/index.html'), 'public');
    process.env.PROMETHEUS_PUBLIC_BUILD = '1';
    assert.equal((await get('/')).body, 'public');
    assert.equal((await get('/build/chunks/part-ABC.js')).status, 404);
    delete process.env.PROMETHEUS_PUBLIC_BUILD;
  }

  // The real UI, bundled and plain, publishes the same globals.
  app = path.join(home, 'real');
  fs.mkdirSync(app);
  for (const name of ['web-ui', 'assets', 'node_modules']) fs.symlinkSync(path.join(root, name), path.join(app, name));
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
  const plain = await open();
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
  console.log(`local web UI: ${plain.files.size} files plain, ${bundled.files.size} bundled, ${plain.globals.length} equal globals; edits, removals, open windows, phones and packaged apps passed`);
} finally {
  await browser?.close();
  server?.close();
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
