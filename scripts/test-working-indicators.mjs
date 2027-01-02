// A turn that is still working must look alive, on desktop and phone, with and without
// reduced motion. Uses the real stylesheets, in the order each surface loads them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve('web-ui');
const origin = 'http://indicator-fixture.test';
const link = (file) => `<link rel="stylesheet" href="${origin}/src/styles/${file}">`;
const label = '<strong class="t-think"><span class="t-think-text" data-text="Running command">Running command</span></strong>';
const icons = ['running', 'preparing', 'succeeded'].map((s) => `<i id="icon-${s}" class="tool-activity-status-icon" data-status="${s}"></i>`).join('');

const voiceIcon = fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/<img id="voice-mode-icon"[^>]*>/)[0].replace('voice-mode-icon', 'wave');
assert.ok(fs.existsSync(path.resolve(`.${voiceIcon.match(/src="([^"]+)"/)[1]}`)), 'the still voice icon exists');
const desktop = `<div id="sidebar" class="sidebar"><div class="chat-session-item job-item is-working"><span class="session-working-sheen"><i id="sheen"></i></span>Chat</div><span id="attn" class="attn-spinner"></span></div>
<div class="prom-multi-chat-tab is-running"><span id="tab" class="prom-multi-chat-tab-status"></span></div>
<div id="chat-view"><div id="chat-messages" class="is-streaming">
  <div class="msg-shell"><i id="settled" class="tool-activity-status-icon" data-status="running"></i></div>
  <div class="msg-shell"><div data-live-stream-body>
    <div class="thinking"><span id="dot" class="thinking-dot"></span><span id="dot2" class="thinking-dot"></span></div>
    <details class="live-turn-tool-group" data-live-trace-current="1" open><summary id="label" class="live-turn-tool-summary">${label}</summary>${icons}</details>
    <details class="live-turn-tool-group"><summary id="done" class="live-turn-tool-summary">${label}</summary></details>
    <div id="compacting" class="live-turn-compaction" data-status="compacting"><strong>Compacting</strong></div>
  </div></div>
</div><div class="chat-input-area"><button id="voice" class="send-btn voice-mode-btn">${voiceIcon.replace(' hidden', '')}</button></div></div>`;
const phone = `<div class="pm-drawer"><div class="pm-session-row is-working"><span id="row" class="pm-session-working-spinner"></span></div></div>
<div class="pm-thinking-dots"><span id="dot"></span><span id="dot2"></span></div>
<details class="pm-trace-tool-group" data-pm-trace-live-current="1" open><summary id="label" class="pm-trace-tool-summary"><i id="tool" class="pm-trace-tool-icon is-live"></i>${label}</summary><div class="pm-trace-tool-body">${icons}</div></details>
<details class="pm-trace-tool-group"><summary id="done" class="pm-trace-tool-summary">${label}</summary></details>`;

const owners = fs.readFileSync(path.join(root, 'src/mobile/mobile-style-owners.js'), 'utf8');
const phoneSheets = [...owners.matchAll(/file: ?'([^']+\.css)'/g)].map((m) => m[1]);
assert.ok(phoneSheets.includes('mobile-composer-stack.css'));
const desktopSource = [...fs.readFileSync(path.join(root, 'index.html'), 'utf8').matchAll(/<link rel="stylesheet" href="src\/styles\/([^"?]+)/g)].map((m) => m[1]);

const surfaces = [
  { name: 'desktop bundle', sheets: ['desktop-entry.css', 'multi-chat-workspace.css'], html: desktop, size: { width: 1280, height: 800 } },
  { name: 'desktop source', sheets: [...desktopSource, 'multi-chat-workspace.css'], html: desktop, size: { width: 1280, height: 800 } },
  { name: 'phone', sheets: ['mobile-entry.css', ...phoneSheets], html: phone, body: 'pm-mobile-active', size: { width: 390, height: 844 } },
];
const shared = ['#dot', '#dot2', '#label::before', '#icon-running', '#icon-preparing'];
const working = {
  desktop: [...shared, '#sheen', '#attn', '#tab', '#compacting::before'],
  phone: [...shared, '#row', '#tool'],
};

// Every never-ending animation that is really running, by the element that owns it.
const running = (page) => page.evaluate(() => {
  const found = {};
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || a.effect.getComputedTiming().iterations !== Infinity) continue;
    const el = a.effect.target;
    const owner = el.id || el.closest('summary, #compacting')?.id || el.className;
    found[`#${owner}${a.effect.pseudoElement || ''}`] = {
      name: a.animationName,
      props: [...new Set(a.effect.getKeyframes().flatMap(Object.keys))].filter((p) => !['offset', 'computedOffset', 'easing', 'composite'].includes(p)),
    };
  }
  return found;
});

const browser = await chromium.launch();
try {
  for (const surface of surfaces) {
    const page = await browser.newPage({ viewport: surface.size });
    await page.route(`${origin}/**`, (route) => {
      const file = path.resolve(root, `.${new URL(route.request().url()).pathname}`);
      if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' });
    });
    await page.goto(`${origin}/fixture`);
    await page.setContent(`<!doctype html><html data-theme="dark" data-skin="p1"><head>${surface.sheets.map(link).join('')}</head><body class="${surface.body || ''}">${surface.html}</body></html>`, { waitUntil: 'load' });
    const isPhone = surface.name === 'phone';
    const expected = isPhone ? working.phone : working.desktop;

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    let moving = await running(page);
    for (const id of expected) assert.ok(moving[id], `${surface.name}: ${id} must move while a turn is working`);
    assert.ok(!moving['#done::before'] && !moving['#icon-succeeded'], `${surface.name}: finished tools stay still`);
    if (surface.name === 'desktop bundle') assert.ok(!moving['#settled'], 'rows outside the live reply stay frozen during a turn');

    // theme-registry.js sets the attribute for the system setting and for the in-app choice.
    for (const system of ['reduce', 'no-preference']) {
      await page.emulateMedia({ reducedMotion: system });
      await page.evaluate(() => document.documentElement.setAttribute('data-read-motion', 'reduce'));
      // The new colours arrive through transitions, over more frames on a slow machine: read them once settled.
      await page.waitForFunction(() => !document.getAnimations().some((a) => a.playState === 'running' && a.effect.getComputedTiming().iterations !== Infinity));
      moving = await running(page);
      for (const id of expected) {
        assert.ok(moving[id], `${surface.name}: ${id} must still show life with reduced motion (system ${system})`);
        assert.deepEqual(moving[id].props, ['opacity'], `${surface.name}: ${id} may only fade with reduced motion`);
      }
      for (const [id, a] of Object.entries(moving)) assert.match(a.name, /^prom-status-/, `${surface.name}: ${id} still runs ${a.name} with reduced motion`);
      assert.ok(!moving['#done::before'], `${surface.name}: finished labels stay still`);
      const glow = await page.locator('#label .t-think-text').evaluate((el) => { const c = getComputedStyle(el, '::before'); return [c.display, c.backgroundImage, c.webkitTextFillColor]; });
      assert.equal(glow[0], 'block', surface.name);
      assert.equal(glow[1], 'none', surface.name);
      assert.notEqual(glow[2], 'rgba(0, 0, 0, 0)', `${surface.name}: the brighter copy of the label is visible`);
    }

    // Each change redraws the whole window. Indicators that appear at different moments
    // still have to change together: four beats of .6 s, one more for a cut-off window.
    await page.addScriptTag({ path: path.join(root, 'src/theme-registry.js') });
    assert.ok(await page.evaluate(async () => {
      const other = document.body.animate([{ opacity: 1, easing: 'steps(4)' }, { opacity: 1 }],
        { iterations: Infinity, duration: 1000 });
      await other.ready;
      other.startTime = document.timeline.currentTime - 37;
      const before = other.startTime;
      document.dispatchEvent(new Event('animationstart'));
      await new Promise(requestAnimationFrame);
      const unchanged = other.startTime === before;
      other.cancel();
      return unchanged;
    }), 'unrelated stepped animations keep their own clock');
    await page.evaluate(() => document.documentElement.setAttribute('data-read-motion', 'reduce'));
    const changes = (span) => page.evaluate(async ({ ids, span }) => {
      const owners = ids.map((id) => { const [sel, pseudo] = id.split('::'); const el = document.querySelector(sel); return [pseudo ? el.querySelector('.t-think-text, strong') : el, pseudo ? '::before' : null]; });
      for (const [el] of owners) el.style.display = 'none';
      for (const [el] of owners) { await new Promise((done) => setTimeout(done, 70)); el.style.display = ''; }
      await new Promise((done) => setTimeout(done, 1500));
      // A window that was hidden pauses some of them and lets them go at any moment.
      document.body.classList.add('chat-document-hidden');
      await new Promise((done) => setTimeout(done, 130));
      document.body.classList.remove('chat-document-hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((done) => setTimeout(done, 200));
      const read = () => owners.map(([el, pseudo]) => { const c = getComputedStyle(el, pseudo); return [c.opacity, c.transform, c.backgroundPosition].join(); }).join('|');
      const started = performance.now();
      let last = read(), count = 0;
      while (performance.now() - started < span) {
        await new Promise((done) => requestAnimationFrame(done));
        const now = read();
        if (now !== last) { count += 1; last = now; }
      }
      return count;
    }, { ids: expected, span });
    const fades = await changes(2400);
    assert.ok(fades >= 3 && fades <= 5, `${surface.name}: indicators must change together, saw ${fades} redraws in 2.4 s`);
    if (!isPhone) {
      // The moving ones share a clock of twelve steps a second, however many there are.
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => document.documentElement.removeAttribute('data-read-motion'));
      const steps = await changes(2000);
      assert.ok(steps >= 12 && steps <= 25, `${surface.name}: moving indicators must step together, saw ${steps} redraws in 2 s`);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(() => document.documentElement.setAttribute('data-read-motion', 'reduce'));
    }

    if (!isPhone) {
      // The voice button is there whenever the composer is empty.
      const wave = page.locator('#wave');
      const moves = () => wave.evaluate((el) => /apng/.test(getComputedStyle(el).content) || /apng/.test(el.src));
      assert.equal(await moves(), false, `${surface.name}: the voice icon rests while nobody uses it`);
      await page.locator('#voice').hover();
      assert.equal(await moves(), false, `${surface.name}: the voice icon rests with reduced motion`);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => document.documentElement.removeAttribute('data-read-motion'));
      assert.equal(await moves(), true, `${surface.name}: the voice icon moves under the pointer`);
      await page.mouse.move(0, 0);
      assert.equal(await moves(), false, `${surface.name}: the voice icon rests again`);
      await page.evaluate(() => document.documentElement.setAttribute('data-read-motion', 'reduce'));
      await page.evaluate(() => document.body.classList.add('chat-document-hidden'));
      assert.deepEqual(await running(page), {}, `${surface.name}: a hidden window runs nothing`);
    }
    await page.close();
  }
  console.log('PASS working indicators: desktop bundle, desktop source and phone stay alive; full motion steps on one clock; reduced motion fades on one beat instead of moving; finished, hidden and resting icons stay still');
} finally {
  await browser.close();
}
