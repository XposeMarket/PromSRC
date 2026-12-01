// A stalled third-party font must not hold the Electron document/parser hostage.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
  for (const dir of ['web-ui', 'generated/public-web-ui']) {
    const root = path.resolve(dir);
    const page = await browser.newPage({ serviceWorkers: 'block' });
    let qr = 0;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'fonts.googleapis.com') { await held; return route.fulfill({ contentType: 'text/css', body: '' }).catch(() => {}); }
      if (url.origin !== 'http://shell.test') return route.abort();
      if (url.pathname === '/vendor/jsqr/jsQR.js') qr++;
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: url.pathname === '/api/account/status' ? { authenticated: true, accountRequired: false } : {} });
      const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ path: file });
    });
    try {
      await page.goto('http://shell.test/?desktop=1', { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForFunction(() => window.__PROM_DESKTOP_MODULES_READY && !document.body.classList.contains('auth-pending'));
      await page.evaluate(() => window.__PROM_DESKTOP_MODULES_READY.then(() => true));
      await page.locator('#chat-input').fill('startup proof');
      assert.equal(await page.locator('#chat-input').inputValue(), 'startup proof');
      assert.equal(qr, 0, `${dir}: desktop must not request phone QR`);
      await page.waitForFunction(() => [...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href.startsWith('https://fonts.googleapis.com/')));
    } finally { release(); }
    await page.goto('http://shell.test/?source=pwa', { waitUntil: 'domcontentloaded' });
    assert.ok(await page.evaluate(async () => { await window.__PROM_QR_READY; return typeof window.jsQR === 'function'; }), `${dir}: legacy phone fallback lost its decoder`);
    assert.equal(qr, 1);
    await page.close();
  }
  console.log('Source and public desktop type with a stalled font and no QR request; both fallback phone docs load QR.');
} finally { await browser.close(); }
