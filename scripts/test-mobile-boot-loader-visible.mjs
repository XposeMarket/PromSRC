// The static mobile boot loader ("Loading Prometheus…", "Refreshing…" and the
// "Repair app cache" button) must actually PAINT once the stylesheets load.
// mobile-shell.css draws an opaque fixed body::before at z-index 0; a static
// loader sits under it, so phones saw a black screen for the whole boot
// (8 s on Fast 3G, 40 s+ on Slow 3G) and could not reach the repair button.
// This blocks the app entry so the loader stays, then reads real pixels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web-ui');
const base = 'http://mobile-boot.test';
setTimeout(() => { console.error('mobile boot loader check timed out'); process.exit(2); }, 60_000).unref();

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== base) return route.abort();
    if (route.request().resourceType() === 'script') return route.abort(); // keep the static loader on screen
    const file = path.join(root, pathname === '/mobile' || pathname === '/mobile/' ? 'mobile.html' : pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
  });

  // Count bright (text) pixels inside the loader box from a real screenshot.
  async function brightPixels(label) {
    const box = await page.locator('.pm-mobile-startup').boundingBox();
    assert.ok(box && box.height > 100, `${label}: loader box exists`);
    const png = await page.screenshot({ clip: box });
    return page.evaluate(async (b64) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
      c.drawImage(bmp, 0, 0);
      const d = c.getImageData(0, 0, bmp.width, bmp.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 300) n++;
      return n;
    }, png.toString('base64'));
  }

  await page.goto(`${base}/mobile/`, { waitUntil: 'load' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.body, '::before').position), 'fixed', 'shell stylesheet loaded (body::before backdrop present)');
  const loading = await brightPixels('loading');
  assert.ok(loading > 40, `"Loading Prometheus…" must be visible over the shell backdrop, saw ${loading} lit pixels`);

  // The boot-failure repair UI reuses the same class and must be reachable too.
  await page.evaluate(() => { document.getElementById('mobile-root').innerHTML = '<div class="pm-mobile-startup"><div>Prometheus could not finish loading.<br><button type="button" id="pm-mobile-startup-repair">Repair app cache</button></div></div>'; });
  const repair = await brightPixels('repair');
  assert.ok(repair > 40, `repair UI must be visible, saw ${repair} lit pixels`);
  const hit = await page.evaluate(() => { const r = document.getElementById('pm-mobile-startup-repair').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id; });
  assert.equal(hit, 'pm-mobile-startup-repair', 'repair button receives taps');
  console.log(`Mobile boot loader PASS: loading ${loading} lit px, repair ${repair} lit px, repair button tappable.`);
} finally {
  await browser.close();
}
