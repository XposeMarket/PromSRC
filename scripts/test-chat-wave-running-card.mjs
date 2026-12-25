import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { readPageModuleWithHooks } from './lib/page-source.cjs';

const root = path.resolve('web-ui'), origin = 'http://chat-wave.test';
const out = process.env.WAVE_SHOTS;
const glance = { name: 'Raul', running: [{ provider: 'anthropic', title: 'Refine the desktop message navigator' }] };
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1320, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const { origin: host, pathname: p } = new URL(route.request().url());
    if (host !== origin) return route.abort();
    if (p.startsWith('/api/')) return route.fulfill({ json: ({
      '/api/new-chat/glance': glance, '/api/account/status': { authenticated: true, accountRequired: false },
      '/api/onboarding/status': { nextStep: 'done', modelConnected: true },
    })[p] || {} });
    const f = path.resolve(root, '.' + (p === '/' ? '/index.html' : p.replace(/^\/static\/assets\//, '/src/assets/')));
    if (!f.startsWith(root + path.sep) || !existsSync(f)) return route.fulfill({ status: 404, body: '' });
    if (/^\/src\/pages\/(ChatPage\.js$|chat\/)/.test(p)) return route.fulfill({ contentType: 'text/javascript', body: readPageModuleWithHooks(f, { waveFixture: ['renderChatMessages'] }) });
    return route.fulfill({ path: f });
  });
  await page.goto(origin + '/?desktop=1');
  const row = page.locator('#chat-welcome [data-glance-open="tasks"]');
  await row.waitFor();
  await row.focus();
  assert.ok(await row.evaluate(el => document.activeElement === el &&
    el.getBoundingClientRect().bottom <= document.querySelector('.chat-input-area').getBoundingClientRect().top),
    'running task stays focusable above the composer');
  const gap = () => row.evaluate(el => el.querySelector('b').getBoundingClientRect().left - el.querySelector('.pm-glance-av:last-child').getBoundingClientRect().right);
  assert.equal(await gap(), 8);
  assert.equal(await row.locator('.pm-glance-av img').evaluate(el => el.getBoundingClientRect().width), 18);
  if (out) { mkdirSync(out, { recursive: true }); await page.locator('#chat-welcome .pm-glance').screenshot({ path: path.join(out, 'running-card.png') }); }
  await page.evaluate(async glance => {
    const { loadNewChatGlance } = await import('/src/chat/new-chat-glance.js');
    await loadNewChatGlance(async () => ({running: [...glance.running, {provider: 'openai', title: 'Compare results'}]}), {force: true});
    window.waveFixture.renderChatMessages();
  }, glance);
  assert.equal(await row.locator('.pm-glance-av').count(), 2); assert.equal(await gap(), 8);
  await page.evaluate(() => {
    const id = 'wave-preview';
    const topics = ['Welcome screen', 'Provider logos', 'Running tasks', 'Message previews', 'Keyboard focus', 'Theme colors', 'Reading position', 'Navigation', 'Reduced motion', 'Spacing', 'Desktop layout', 'Final checks'];
    const messages = topics.flatMap((topic,i) => [{role:'user',content:topic,ts:1e12+i*2000},{role:'assistant',content:`Review ${topic.toLowerCase()} on the desktop layout.`,ts:1e12+i*2000+1000}]);
    window.chatSessions = [{id, title:'Desktop polish', messages, processLog:[]}]; window.activeChatSessionId = id; window.chatHistory = messages; window.waveFixture.renderChatMessages();
  });
  const rail = page.locator('.chat-message-navigator'), bars = rail.locator('button');
  await rail.waitFor();
  // Reduced motion makes computed paint deterministic, and must retain all distance cues.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const active = await rail.locator('.active').getAttribute('data-chat-message-target');
  const initial = await rail.locator('.active').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
  const from = (await rail.locator('.active').evaluate(el => [...el.parentElement.children].indexOf(el))) < 6 ? 8 : 3;
  await bars.nth(from).hover();
  const paint = () => bars.evaluateAll(els => els.map(el => {const s=getComputedStyle(el,'::before');return {width:parseFloat(s.width), color:s.backgroundColor, shadow:s.boxShadow, duration:s.transitionDuration};}));
  let p = await paint();
  for (const dir of [-1,1]) {
    const near = p[from+dir], farther = p[from+2*dir];
    assert.ok(p[from].width > near.width && near.width > farther.width);
    assert.notEqual(p[from].color, near.color); assert.notEqual(near.color, farther.color);
    assert.notEqual(p[from].shadow, near.shadow); assert.notEqual(near.shadow, farther.shadow);
  }
  // desktop-entry.css caps reduced-motion transitions at 0.01ms, serialized in seconds.
  assert.ok(parseFloat(p[from].duration) <= 0.00001, `unexpected reduced-motion transition: ${p[from].duration}`);
  assert.notEqual(await rail.locator('.active').evaluate(el => getComputedStyle(el,'::before').backgroundColor), initial);
  if (out) { const b = await rail.boundingBox(); await page.screenshot({path:path.join(out,'message-wave.png'), clip:{x:Math.max(0,b.x-12),y:b.y-25,width:365,height:b.height+50}}); }
  await bars.nth(from+2).hover(); p=await paint(); assert.ok(p[from+2].width > p[from].width);
  await page.mouse.move(2,2);
  assert.equal(await rail.locator('.active').getAttribute('data-chat-message-target'), active);
  assert.equal(await rail.locator('.active').evaluate(el => getComputedStyle(el,'::before').backgroundColor), initial);
  await bars.nth(from).focus(); await page.keyboard.press('Tab');
  assert.equal(await bars.nth(from+1).evaluate(el => el.matches(':focus-visible')), true);
  p=await paint(); assert.ok(p[from+1].width > p[from].width);
  const target = await bars.nth(from+1).getAttribute('data-chat-message-target');
  await page.keyboard.press('Enter'); await page.locator(`.msg-shell.navigator-target[data-chat-message-index="${target}"]`).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: real desktop running rows (one and two logos), moving wave and neighbor paint, independent reading position, reduced motion, keyboard focus and jump.');
} finally { await browser.close(); }
