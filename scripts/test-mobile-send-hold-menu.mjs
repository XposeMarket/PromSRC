import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Phone-sized browser test of the shipped hold-Send menu with the real haptic
// proxy and mobile CSS. Replaces the gateway and chat shell only.
const read = (path) => readFileSync(new URL('../web-ui/src/' + path, import.meta.url), 'utf8');
const shot = process.env.SEND_HOLD_SCREENSHOT || '';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2 });
  await page.route('http://localhost/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <link rel="stylesheet" href="/styles/mobile.css"><link rel="stylesheet" href="/styles/mobile-surfaces.css"><link rel="stylesheet" href="/styles/mobile-composer-stack.css">
        <body class="pm-mobile-active" style="background:#0d0d0f;color:#f2f2f2;margin:0">
          <div style="padding:24px 18px;font:15px system-ui">Prom is working on your last message...</div>
          <form id="pm-composer" class="pm-composer" style="position:fixed;left:12px;right:12px;bottom:28px">
            <div class="pm-composer-row"><textarea id="pm-input" rows="1" style="flex:1;background:transparent;color:inherit;border:0;font:16px system-ui">Also check the gateway logs</textarea>
            <button type="submit" class="pm-send" id="pm-send-btn" aria-label="Queue message"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></div>
          </form></body>` });
    }
    const type = path.endsWith('.css') ? 'text/css' : 'text/javascript';
    try { return route.fulfill({ contentType: type, body: read(path.slice(1)) }); } catch { return route.fulfill({ status: 404, body: '' }); }
  });
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    // Shipped defaults: real haptic proxy, Send-label availability, dataset hand-off to submit.
    const { installMobileSendHoldMenu } = await import('/mobile/mobile-send-hold-menu.js');
    const { attachMobileButtonHaptic } = await import('/mobile/mobile-model-badge.js');
    const form = document.getElementById('pm-composer');
    const input = document.getElementById('pm-input');
    const sendBtn = document.getElementById('pm-send-btn');
    window.state = { busy: true, mode: 'steer', picks: [], submits: 0, reads: 0 };
    // Mirrors updateComposerSubmitState(): busy + content => "Queue message".
    window.syncSendLabel = () => sendBtn.setAttribute('aria-label', window.state.busy && input.value.trim() ? 'Queue message' : 'Send');
    input.addEventListener('input', window.syncSendLabel);
    window.syncSendLabel();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      window.state.submits += 1;
      if (form.dataset.busyAction) window.state.picks.push(form.dataset.busyAction);
    });
    attachMobileButtonHaptic(sendBtn, () => form.requestSubmit());
    installMobileSendHoldMenu({
      sendBtn,
      gatewayFetch: () => async (path) => {
        window.state.reads += 1;
        if (path !== '/api/settings/session') throw new Error(path);
        await new Promise((r) => setTimeout(r, 60));
        return { session: { busyComposerMode: window.state.mode } };
      },
    });
  });
  const box = await page.locator('#pm-send-btn').boundingBox();
  const cx = box.x + box.width / 2; const cy = box.y + box.height / 2;
  const state = () => page.evaluate(() => ({ ...window.state }));
  const menu = page.locator('.pm-send-hold-menu');
  const hold = async (ms = 650) => { await page.mouse.move(cx, cy); await page.mouse.down(); await page.waitForTimeout(ms); };

  // 1. A quick tap still sends through the normal path (steer mode = steer).
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(80);
  assert.equal((await state()).submits, 1, 'tap submits');
  assert.equal(await menu.count(), 0, 'tap opens no menu');

  // 2. Hold in steer mode -> "Queue"; releasing does not also send.
  await hold();
  await menu.waitFor();
  assert.equal((await menu.innerText()).trim(), 'Queue');
  await page.mouse.up();
  await page.waitForTimeout(120);
  assert.equal((await state()).submits, 1, 'release after hold must not send');
  const menuBox = await menu.boundingBox();
  assert.ok(menuBox.y + menuBox.height <= box.y, 'menu sits above Send');
  assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 390, 'menu stays on screen');
  if (shot) await page.screenshot({ path: shot });
  const item = await page.locator('.pm-send-hold-item').boundingBox();
  await page.mouse.click(item.x + item.width / 2, item.y + item.height / 2);
  await page.waitForTimeout(60);
  assert.deepEqual((await state()).picks, ['queue'], 'Queue pick reaches submit as busyAction');
  assert.equal((await state()).submits, 2, 'pick submits once');
  assert.equal(await page.evaluate(() => document.getElementById('pm-composer').dataset.busyAction), undefined, 'busyAction cleared after submit');
  assert.equal(await menu.count(), 0, 'menu closes after pick');

  // 3. Queue mode offers "Steer"; Escape closes without picking.
  await page.evaluate(() => { window.state.mode = 'queue'; });
  await hold();
  await menu.waitFor();
  assert.equal((await menu.innerText()).trim(), 'Steer');
  await page.mouse.up();
  await page.keyboard.press('Escape');
  assert.equal(await menu.count(), 0);
  assert.deepEqual((await state()).picks, ['queue']);

  // 4. Outside tap closes; refresh() closes once the run ends.
  await hold(); await menu.waitFor(); await page.mouse.up();
  await page.mouse.click(40, 40);
  assert.equal(await menu.count(), 0, 'outside tap closes');
  await hold(); await menu.waitFor(); await page.mouse.up();
  await page.evaluate(() => { window.state.busy = false; window.syncSendLabel(); });
  await page.waitForTimeout(30);
  assert.equal(await menu.count(), 0, 'Send label change (run ended) closes the menu');

  // 5. Idle chat: holding does nothing special and the release is a normal send.
  const before = (await state()).submits;
  await hold(); await page.mouse.up(); await page.waitForTimeout(80);
  assert.equal(await menu.count(), 0);
  assert.equal((await state()).submits, before + 1, 'idle long press = normal send');

  // 6. Moving the finger during the hold cancels it.
  await page.evaluate(() => { window.state.busy = true; window.syncSendLabel(); });
  await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx - 40, cy - 40); await page.waitForTimeout(650);
  assert.equal(await menu.count(), 0, 'drag cancels hold');
  await page.mouse.up();

  // 7. Empty composer: no menu (Send is Stop then).
  await page.fill('#pm-input', '');
  await hold(); await page.mouse.up(); await page.waitForTimeout(60);
  assert.equal(await menu.count(), 0, 'no menu without content');
  assert.ok((await state()).reads >= 3, 'mode read from the sending gateway during holds');
  console.log('PASS: hold-Send menu (real haptic proxy, shipped defaults): tap sends, hold offers the opposite action, release is swallowed, pick hands busyAction to submit, escape/outside/label-change/idle/drag/empty cases.');
} finally { await browser.close(); }
