// Regression: intro tutorial + phone Settings entry/exit (QA 2026-12-04,
// qa-runs/intro-creation-settings-20261204). No gateway: pure helpers, source
// contracts, and the real tutorial/haptic modules in real browsers served from
// web-ui/ by a local static server.
//   default   phone checks on Chromium (the only browser CI installs).
//   --webkit  phone checks on real WebKit; required, fails loudly if WebKit is
//             missing (npx playwright install webkit).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import {
  consumeMobileTutorialReplay,
  hasPendingMobileTutorialReplay,
  normalizeMobileSettingsReturnRoute,
  requestMobileTutorialReplay,
  resolveMobileSettingsReturnUrl,
  settingsHandoffParentUrl,
} from '../web-ui/src/settings-return.js';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = path.join(root, 'web-ui');
const read = (rel) => readPageSource(path.join(root, rel));

// 1. Return/redirect guards and the handoff history entry.
for (const bad of ['https://attacker.example/', '//evil.example/x', 'javascript:alert(1)', '#desktop/chat', '/settings', 'mobile/chat']) {
  assert.equal(normalizeMobileSettingsReturnRoute(bad), '', `return route ${bad} must be rejected`);
}
const handoff = (ret, extra = '') => new URL(`http://p.local/?desktop=1&settings=1&settingsReturn=${encodeURIComponent(ret)}${extra}`);
assert.equal(resolveMobileSettingsReturnUrl(handoff('#mobile/settings/system')), '/mobile/more', 'a Settings return target must not hand off again');
assert.equal(resolveMobileSettingsReturnUrl(handoff('#mobile/settings', '&settingsSource=pwa')), '/?source=pwa#mobile/more');
assert.equal(resolveMobileSettingsReturnUrl(handoff('#mobile/chat/abc')), '/mobile/chat/abc', 'legitimate return target kept');
assert.equal(resolveMobileSettingsReturnUrl(handoff('https://attacker.example/')), '', 'open redirect rejected');
for (const value of ['/mobile/more', '/?source=pwa#mobile/more']) assert.ok(value.startsWith('/') && !value.startsWith('//'));

assert.equal(settingsHandoffParentUrl(new URL('http://p.local/mobile#mobile/settings/system')), '/mobile#mobile/more');
assert.equal(settingsHandoffParentUrl(new URL('http://p.local/?source=pwa#mobile/settings')), '/?source=pwa#mobile/more');
assert.equal(settingsHandoffParentUrl(new URL('http://p.local/mobile/settings/models')), '/mobile#mobile/more');
assert.equal(settingsHandoffParentUrl(new URL('http://p.local/mobile#mobile/chat/x')), '', 'non-Settings entries are left alone');

// 2. Replay request: one-shot, same-tab, short-lived, only from a handoff.
const store = new Map();
const win = { sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } };
assert.equal(requestMobileTutorialReplay(new URL('http://p.local/?desktop=1&settings=1'), win, 1000), false, 'desktop Settings never requests a phone replay');
assert.equal(hasPendingMobileTutorialReplay(win, 1000), false);
assert.equal(requestMobileTutorialReplay(handoff('#mobile/more'), win, 1000), true);
assert.equal(hasPendingMobileTutorialReplay(win, 2000), true);
assert.equal(consumeMobileTutorialReplay(win, 2000), true);
assert.equal(consumeMobileTutorialReplay(win, 2001), false, 'consumed once');
requestMobileTutorialReplay(handoff('#mobile/more'), win, 1000);
assert.equal(hasPendingMobileTutorialReplay(win, 1000 + 61_000), false, 'stale request expires');

// 3. Wiring contracts.
const router = read('web-ui/src/mobile/mobile-router.js');
assert.match(router, /const parentUrl = settingsHandoffParentUrl\(window\.location\);[\s\S]{0,200}history\.replaceState[\s\S]{0,120}window\.location\.assign\(handoffUrl\)/, 'handoff must rewrite a Settings history entry before leaving');
assert.match(router, /slot\.dataset\.mobileRouteState = 'ready';[\s\S]{0,80}runPendingPhoneTutorial\(\)/, 'phone app picks up a pending replay after render');
assert.match(router, /addEventListener\('pageshow', \(\) => runPendingPhoneTutorial\(\)\)/, 'bfcache restore picks up a pending replay');
assert.match(router, /showTutorial\(\{ steps: PHONE_TOUR_STEPS \}\)/, 'phone replay uses phone targets');
const settings = read('web-ui/src/pages/SettingsPage.js');
assert.match(settings, /if \(requestMobileTutorialReplay\(window\.location, window\)\) \{\s*closeSettings\(\);\s*return;/, 'handoff replay returns to the phone app');
assert.match(read('web-ui/index.html'), /\['replayOnboardingTutorial', 'redoOnboardingFromSettings', 'runOnboardingDevTest'\]\.forEach/, 'early clicks wait for the lazy Settings controller');
assert.match(read('web-ui/src/mobile/mobile-model-badge.js'), /host\.addEventListener\('click', \(event\) => \{\s*if \(event\.target === host\) fire\(\);/, 'host click is the same haptic activation');

// 4. Real modules in real browsers.
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body></body></html>'); return; }
  const file = path.join(webRoot, decodeURIComponent(url.pathname));
  if (!file.startsWith(webRoot) || !fs.existsSync(file)) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const overlapArea = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

async function cardAndTarget(page) {
  return page.evaluate(() => {
    const card = document.querySelector('#prom-tour-root .prom-tour-card');
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const spot = document.querySelector('#prom-tour-root [data-spot]');
    const btn = (s) => { const b = card.querySelector(s); return b && !b.hidden ? rect(b) : null; };
    return { count: card.querySelector('[data-count]').textContent, centered: card.classList.contains('centered'), card: rect(card), spot: spot.hidden ? null : rect(spot), next: btn('[data-next]'), back: btn('[data-back]'), skip: btn('[data-skip]') };
  });
}

const browser = await chromium.launch();
try {
  // Desktop: the audit geometry (1440x900, sidebar rows at y60 and y860).
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(base);
  await page.addStyleTag({ url: '/src/styles/onboarding.css' });
  await page.setContent(`<html><head><link rel="stylesheet" href="${base}/src/styles/onboarding.css"><style>*{box-sizing:border-box}body{margin:0}button{position:absolute}</style></head><body>
    <div id="sidebar"><button id="sessions-new-btn" style="left:8px;top:60px;width:263px;height:32px">New chat</button>
    <button id="nav-bgtasks" style="left:8px;top:134px;width:263px;height:32px">Tasks</button><button id="nav-schedule" style="left:8px;top:168px;width:263px;height:32px">Schedule</button><button id="nav-teams" style="left:8px;top:202px;width:263px;height:32px">Teams</button>
    <button onclick="openSettings()" style="left:8px;top:860px;width:263px;height:32px">Settings</button><button id="sidebarSearchToggle" style="left:8px;top:20px;width:30px;height:30px">S</button></div>
    <textarea id="chat-input" style="position:absolute;left:512px;top:587px;width:696px;height:35px"></textarea>
    <button id="model-switcher-btn" style="left:1040px;top:637px;width:84px;height:14px">Model</button></body></html>`);
  await page.focus('#chat-input');
  await page.evaluate(async (b) => { const m = await import(`${b}/src/onboarding/tutorial-overlay.js`); window.__tour = m.showTutorial().then((r) => { window.__reason = r; }); }, base);
  await page.waitForSelector('#prom-tour-root .prom-tour-card');
  for (let i = 0; i < 7; i++) {
    await page.waitForTimeout(350);
    const s = await cardAndTarget(page);
    if (s.spot) assert.equal(overlapArea(s.card, s.spot), 0, `desktop step ${s.count}: card must not cover its target`);
    assert.ok(s.card.left >= 0 && s.card.right <= 1440 && s.card.top >= 0 && s.card.bottom <= 900, `desktop step ${s.count} inside viewport`);
    if (i === 3) {
      for (let t = 0; t < 4; t++) {
        await page.keyboard.press(t === 3 ? 'Shift+Tab' : 'Tab');
        assert.ok(await page.evaluate(() => !!document.activeElement?.closest('#prom-tour-root')), 'Tab stays inside the tour');
      }
    }
    await page.click('#prom-tour-root [data-next]');
  }
  await page.waitForFunction(() => window.__reason === 'completed');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input');
  assert.equal(await page.inputValue('#chat-input'), 'What can you help me with on this computer?');
  // Escape restores focus; Enter on a focused Skip skips (not Next).
  await page.focus('#sidebarSearchToggle');
  await page.evaluate(async (b) => { const m = await import(`${b}/src/onboarding/tutorial-overlay.js`); window.__reason = null; m.showTutorial().then((r) => { window.__reason = r; }); }, base);
  await page.waitForSelector('#prom-tour-root .prom-tour-card');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Skip tour');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__reason === 'skipped');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'sidebarSearchToggle', 'focus returns to where it was');
  await page.close();
} finally {
  await browser.close();
}

const WEBKIT = process.argv.includes('--webkit');
let phoneBrowser;
if (WEBKIT) {
  try {
    phoneBrowser = await webkit.launch();
  } catch (error) {
    server.close();
    throw new Error(`--webkit requested but WebKit is not installed. Run: npx playwright install --with-deps webkit (${error.message.split('\n')[0]})`);
  }
} else {
  phoneBrowser = await chromium.launch();
}
console.log(`phone checks on ${WEBKIT ? 'WebKit' : 'Chromium (pass --webkit for WebKit)'}`);
try {
  // Phone: 390x844, phone targets, 44px controls, card inside the viewport.
  const ctx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.evaluate(() => {
    document.body.className = 'pm-mobile-active';
    document.body.innerHTML = `<header class="pm-header"><button data-action="menu" class="pm-icon-btn" style="position:absolute;left:14px;top:29px;width:44px;height:44px">=</button><button data-action="new-chat" style="position:absolute;left:288px;top:31px;width:40px;height:40px">+</button><button data-action="settings" class="pm-icon-btn" style="position:absolute;left:333px;top:31px;width:40px;height:40px">…</button></header>
      <div class="pm-composer" style="visibility:hidden"><div id="pm-composer-input-wrap"><textarea id="pm-composer-input"></textarea></div></div>
      <button id="pm-chat-mode-keyboard" style="position:absolute;left:304px;top:716px;width:54px;height:54px">kbd</button>
      <nav class="pm-tabbar" style="position:absolute;left:33px;top:781px;width:324px;height:56px"></nav>`;
  });
  await page.evaluate(async () => { const m = await import('/src/onboarding/tutorial-overlay.js'); window.__steps = m.PHONE_TOUR_STEPS.length; m.showTutorial({ steps: m.PHONE_TOUR_STEPS }).then((r) => { window.__reason = r; }); });
  await page.waitForSelector('#prom-tour-root .prom-tour-card');
  let seen = 0;
  while (await page.locator('#prom-tour-root [data-next]').count()) {
    await page.waitForTimeout(350);
    const s = await cardAndTarget(page);
    seen += 1;
    assert.ok(s.card.left >= 0 && s.card.right <= 390 && s.card.top >= 0 && s.card.bottom <= 844, `phone step ${s.count}: card ${JSON.stringify(s.card)} must stay inside 390x844`);
    if (s.spot) assert.equal(overlapArea(s.card, s.spot), 0, `phone step ${s.count}: card must not cover its target`);
    for (const [name, b] of Object.entries({ next: s.next, back: s.back, skip: s.skip })) {
      if (b) assert.ok(b.height >= 44 && b.width >= 44, `phone ${name} is a 44px tap target (${b.width}x${b.height})`);
    }
    if (s.count.startsWith('2 /')) assert.equal(s.centered, false, 'collapsed composer falls back to the visible type/talk launcher');
    await page.locator('#prom-tour-root [data-next]').tap();
    await page.waitForTimeout(220);
    if (seen > 8) break;
  }
  assert.equal(seen, 6, 'hidden model badge step is dropped on phones without a connected model');
  assert.equal(await page.evaluate(() => window.__reason), 'completed');

  // Header haptic: a click the browser delivers to the haptic host activates once.
  const activations = await page.evaluate(async () => {
    document.body.innerHTML = '<div class="pm-header"><button class="pm-icon-btn" data-action="settings">…</button></div>';
    const { attachMobileButtonHaptic } = await import('/src/mobile/mobile-model-badge.js');
    let count = 0;
    const btn = document.querySelector('button');
    attachMobileButtonHaptic(btn, () => { count += 1; });
    const host = btn.parentElement;
    host.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    host.querySelector('.pm-haptic-switch-overlay').click();
    return { count, hostClass: host.className };
  });
  assert.equal(activations.hostClass, 'pm-haptic-host');
  assert.equal(activations.count, 1, 'one tap (host click + switch click) activates exactly once');
  await ctx.close();
} finally {
  await phoneBrowser.close();
  server.close();
}

console.log(`intro tutorial + mobile Settings entry regression passed (phone: ${WEBKIT ? 'WebKit' : 'Chromium'})`);
