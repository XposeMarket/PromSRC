// Agent pointer lifetime, composer focus guard, related-skills pill width and the
// browser panel fill (mocked, no browser). node --test electron/browser-panel-polish.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readPageSource } = require('../scripts/lib/page-source.cjs');

const root = path.join(__dirname, '..');
const MAIN_SRC = fs.readFileSync(path.join(root, 'electron/main.js'), 'utf8');
const CHAT_SRC = readPageSource(path.join(root, 'web-ui/src/pages/ChatPage.js'));
const CSS_SRC = fs.readFileSync(path.join(root, 'web-ui/src/styles/components.css'), 'utf8');
const { createPointerPresenter } = require('./cua-pointer-window');

function extractFn(src, name) {
  const start = src.search(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  // The body opens at the first ") {" (parameters may destructure with braces).
  for (let i = src.indexOf(') {', start) + 2; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name} is unbalanced`);
}

// Fake BrowserWindow: records calls, loads instantly.
function fakeElectron() {
  const events = [];
  class FakeWin {
    constructor() { this.visible = false; this.destroyed = false; this.listeners = {};
      this.webContents = { executeJavaScript: async (code) => { events.push(code.startsWith('window.paint') ? 'paint' : 'clear'); }, setWindowOpenHandler() {} }; }
    setIgnoreMouseEvents() {} setMenu() {} setBounds() {}
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; } isVisible() { return this.visible; }
    showInactive() { this.visible = true; events.push('show'); } hide() { this.visible = false; events.push('hide'); }
    once(e, fn) { this.listeners[e] = fn; }
  }
  const parent = { on() {}, off() {} };
  return { FakeWin, parent, events };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('pointer survives a click that navigates, then leaves after the linger', async () => {
  const { FakeWin, parent, events } = fakeElectron();
  const view = {};
  const p = createPointerPresenter(FakeWin, () => parent, () => ({ rect: { x: 0, y: 0, width: 800, height: 600 }, scale: 1, key: 'k' }));
  p.show(view, 10, 20, [], true);
  await wait(10);
  assert.ok(events.includes('show'), 'pointer painted');
  p.changed(view, 60); // navigation started by the click
  await wait(20);
  assert.ok(!events.includes('hide'), 'not cleared the instant the page changed');
  await wait(80);
  assert.ok(events.includes('hide'), 'cleared after the linger');
});

test('changed(view, 0) still clears immediately (user input)', async () => {
  const { FakeWin, parent, events } = fakeElectron();
  const view = {};
  const p = createPointerPresenter(FakeWin, () => parent, () => ({ rect: { x: 0, y: 0, width: 800, height: 600 }, scale: 1, key: 'k' }));
  p.show(view, 10, 20, []);
  await wait(10);
  p.changed(view, 0);
  assert.ok(events.includes('hide'));
});

test('pointer geometry key no longer depends on the document (navigation is handled by changed())', () => {
  assert.match(MAIN_SRC, /key:\[rect\.x,rect\.y,b\.width,b\.height,scale\]\.join\(':'\)/);
  assert.match(MAIN_SRC, /cuaPresenter\.changed\(view, CUA_NAV_LINGER_MS\)/);
  const show = extractFn(MAIN_SRC, 'showCuaAction');
  assert.ok(!/cuaDoc!==doc\) return null/.test(show), 'a navigating click is still painted');
  assert.match(show, /if \(!sameDoc\) return null;/, 'the doc-scoped cue stays same-document only');
});

test('scroll shows the pointer and waits for a slow wheel before the DOM fallback', () => {
  const input = MAIN_SRC.slice(MAIN_SRC.indexOf('async function inputNativeBrowserSurface('), MAIN_SRC.indexOf('async function dragNativeBrowserSurface('));
  assert.match(input, /await waitForNativeScrollSettle\(wc, 700\);/);
  assert.ok(!input.includes('setTimeout(resolve, 35)'), 'no 35ms guess before a second (DOM) scroll');
  assert.match(input, /showCuaAction\(view, payload, \{ x: wheelX, y: wheelY \}, wheelDoc\)/);
});

test('focus guard returns focus to the app UI only when a page load took it', () => {
  const decide = new Function(`${extractFn(MAIN_SRC, 'shouldReturnFocusToAppUi')}; return shouldReturnFocusToAppUi;`)();
  const now = 100000;
  const base = { now, appUiBlurAt: now - 20, userInputAt: 0, attached: true, windowFocused: true };
  assert.equal(decide(base), true, 'page load stole focus from the composer');
  assert.equal(decide({ ...base, userInputAt: now - 300 }), false, 'user clicked into the page');
  assert.equal(decide({ ...base, appUiBlurAt: now - 5000 }), false, 'app UI did not just lose focus');
  assert.equal(decide({ ...base, windowFocused: false }), false, 'another app is in front');
  assert.equal(decide({ ...base, attached: false }), false, 'hidden automation tab');
  assert.match(MAIN_SRC, /wireNativeFocusGuard\(view\);/);
  assert.match(extractFn(MAIN_SRC, 'sendNativeMouseClick'), /__promAgentInputUntil/, 'agent clicks are tagged');
});

test('related-skills pill spans the composer row, not a fixed 680-720px', () => {
  const rule = CSS_SRC.slice(CSS_SRC.indexOf('.chat-skill-trigger-pill {'), CSS_SRC.indexOf('}', CSS_SRC.indexOf('.chat-skill-trigger-pill {')));
  assert.match(rule, /width: var\(--skill-pill-width, 100%\)/);
  assert.ok(!/translateX\(-50%\)/.test(rule) && !/max-width: min\(720px/.test(rule));
  assert.ok(!/min\(680px/.test(CSS_SRC), 'expanded pill has no fixed width');
  assert.ok(!/@keyframes skill-trigger-pill-pop[^}]*translateX/.test(CSS_SRC));
  const sync = extractFn(CHAT_SRC, 'syncSkillTriggerPillGeometry');
  assert.match(sync, /\.chat-input-row/);
  assert.match(sync, /ResizeObserver/);
});

test('browser panel fills the workspace when the chat column is hidden', () => {
  const sync = extractFn(CHAT_SRC, 'syncCenterColumnVisibility');
  assert.match(sync, /isCreativeModeLocked\(\) \|\| \(browserImmersive && !dragging\)/);
  assert.match(sync, /clampCanvasPanelToWorkspace\(\)/);
  assert.match(extractFn(CHAT_SRC, 'clampCanvasPanelToWorkspace'), /immersive-center-hidden/);
});
