// Regression: update-driven reloads must not double-fire after a restart and
// must wait while the user is dictating or typing. Also covers the dictation
// accumulator that keeps earlier words when iOS restarts the result list.
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readPageSource(path.join(root, name));
const strip = (src) => src.replace(/^\s*import\s.+$/gm, '').replace(/\bexport\s+/g, '');

let clock = 1_000_000;
let timers = [];
const fakeSetTimeout = (fn, ms = 0) => { const t = { fn, at: clock + Math.max(0, Number(ms) || 0) }; timers.push(t); return t; };
const fakeClearTimeout = (t) => { timers = timers.filter((x) => x !== t); };
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function advance(ms) {
  const end = clock + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const next = timers[0];
    if (!next || next.at > end) break;
    timers.shift();
    clock = next.at;
    next.fn();
    await flush();
  }
  clock = end;
  await flush();
}

const session = new Map();
const docListeners = new Map();
const doc = {
  visibilityState: 'visible',
  activeElement: null,
  hasFocus: () => true,
  addEventListener: (type, fn) => { docListeners.set(type, [...(docListeners.get(type) || []), fn]); },
  removeEventListener: (type, fn) => { docListeners.set(type, (docListeners.get(type) || []).filter((f) => f !== fn)); },
  getElementById: () => null,
  body: { classList: { contains: () => false } },
};
let reloads = 0;
const context = {
  sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)) },
  document: doc,
  location: { reload: () => { reloads += 1; } },
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  Date: { now: () => clock },
  JSON,
  Promise,
  CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  dispatchEvent: () => true,
};
context.globalThis = context;
vm.runInNewContext(`${strip(read('web-ui/src/features/chat/app-reload-coordinator.js'))}
this.api = { readReloadGuard, markReloadGuard, isReloadGuardActive, registerReloadBlocker, isComposerBusy, requestAppReload, reset: __resetAppReloadCoordinatorForTests };`, context);
const api = context.api;

function resetAll() {
  api.reset();
  timers = [];
  session.clear();
  reloads = 0;
  doc.visibilityState = 'visible';
  doc.activeElement = null;
  docListeners.clear();
}

// 1. Guard format: legacy numeric and JSON are both understood.
resetAll();
session.set('pm_reload_pending_until', String(clock + 5000));
assert.equal(api.isReloadGuardActive(), true, 'legacy numeric guard must count (old index.html/mobile-pwa writes)');
session.set('pm_reload_pending_until', JSON.stringify({ scopeId: 'batch-1', until: clock + 5000 }));
assert.equal(api.isReloadGuardActive(), true, 'JSON guard must count without scope (this was NaN before)');
assert.equal(api.isReloadGuardActive('batch-1'), true);
assert.equal(api.isReloadGuardActive('batch-2'), false);
session.set('pm_reload_pending_until', JSON.stringify({ scopeId: 'batch-1', until: clock - 1 }));
assert.equal(api.isReloadGuardActive(), false, 'expired guard is inactive');

// 2. Idle composer: reload once after the requested delay, prepare runs first.
resetAll();
let prepared = 0;
api.requestAppReload({ scopeId: 'restart-a', delayMs: 900, prepare: async () => { prepared += 1; assert.equal(reloads, 0); }, notify: () => {} });
await advance(899);
assert.equal(reloads, 0);
await advance(10);
assert.equal(prepared, 1);
assert.equal(reloads, 1);
assert.equal(api.isReloadGuardActive(), true, 'next page must see a guard so the SW claim does not reload again');
api.requestAppReload({ scopeId: 'service-worker', notify: () => {} });
await advance(5000);
assert.equal(reloads, 1, 'second request in the same page shares the first reload');

// 3. Dictation blocker defers the reload until it stops (plus a grace period).
resetAll();
let dictating = true;
let notified = 0;
const unregister = api.registerReloadBlocker(() => dictating);
api.requestAppReload({ scopeId: 'restart-b', delayMs: 900, notify: () => { notified += 1; } });
await advance(60_000);
assert.equal(reloads, 0, 'must not reload while dictation is active');
assert.equal(notified, 1, 'user is told once that the update is waiting');
assert.equal(api.isReloadGuardActive(), true, 'guard stays fresh so the inline SW listener does not reload behind our back');
dictating = false;
await advance(1000);
assert.equal(reloads, 0, 'grace period after dictation stops');
await advance(2500);
assert.equal(reloads, 1);
unregister();

// 4. Focused composer with text defers; hiding the page releases it at once.
resetAll();
doc.activeElement = { tagName: 'TEXTAREA', value: 'half a message', isContentEditable: false };
assert.equal(api.isComposerBusy(), true);
api.requestAppReload({ scopeId: 'restart-c', notify: () => {} });
await advance(30_000);
assert.equal(reloads, 0, 'typing a message defers the reload');
doc.visibilityState = 'hidden';
for (const fn of docListeners.get('visibilitychange') || []) fn();
await flush();
assert.equal(reloads, 1, 'hidden page reloads (draft already saved)');

// 5. Empty focused composer or unfocused window is not busy.
resetAll();
doc.activeElement = { tagName: 'TEXTAREA', value: '   ', isContentEditable: false };
assert.equal(api.isComposerBusy(), false);
doc.activeElement = { tagName: 'TEXTAREA', value: 'text', isContentEditable: false };
doc.hasFocus = () => false;
assert.equal(api.isComposerBusy(), false);
doc.hasFocus = () => true;

// 6. Dictation accumulator.
const accCtx = {};
vm.runInNewContext(`${strip(read('web-ui/src/features/chat/dictation-transcript.js'))}\nthis.create = createDictationAccumulator;`, accCtx);
const result = (text, isFinal) => Object.assign([{ transcript: text }], { isFinal });
const list = (...items) => Object.assign(items, { length: items.length });
{
  const acc = accCtx.create('Earlier text ');
  assert.equal(acc.update(list(result('hello', false))), 'Earlier text hello');
  assert.equal(acc.update(list(result('hello world', true))), 'Earlier text hello world');
  assert.equal(acc.update(list(result('hello world', true), result(' and more', false))), 'Earlier text hello world and more');
  // iOS restarts the list after a pause: index 0 is no longer the final result.
  assert.equal(acc.update(list(result('second sentence', false))), 'Earlier text hello world and more second sentence');
  assert.equal(acc.update(list(result('second sentence here', true))), 'Earlier text hello world and more second sentence here');
}
{
  const acc = accCtx.create('');
  // Interim revisions are normal and must not be folded as a restart.
  acc.update(list(result('their', false)));
  assert.equal(acc.update(list(result('there it is', false))), 'there it is');
}

// 7. Wiring: every reload path uses the shared guard; desktop dictation saves drafts.
const ws = read('web-ui/src/ws.js');
const pwa = read('web-ui/src/mobile/mobile-pwa.js');
const indexHtml = read('web-ui/index.html');
const chatPage = read('web-ui/src/pages/ChatPage.js');
const mobileChat = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
const teams = read('web-ui/src/mobile/mobile-teams-pages.js');
assert.match(ws, /requestAppReload\(\{ scopeId, reason: String\(msg\?\.reason \|\| ''\), delayMs, prepare: prepareMobileReload \}\)/);
assert.doesNotMatch(ws, /JSON\.parse\(sessionStorage\.getItem\(PM_RELOAD_GUARD_KEY/);
assert.match(pwa, /if \(isReloadGuardActive\(\)\) return;/);
assert.doesNotMatch(pwa, /Number\(sessionStorage\.getItem\('pm_reload_pending_until'\)/);
assert.match(indexHtml, /window\.pmIsReloadGuardActive\(\)/);
assert.doesNotMatch(indexHtml, /Number\(sessionStorage\.getItem\('pm_reload_pending_until'\) \|\| 0\)/);
for (const fn of ['writeComposerTranscription', 'writeDictationTranscript', 'appendDictationText']) {
  const body = chatPage.slice(chatPage.indexOf(`function ${fn}(`), chatPage.indexOf(`function ${fn}(`) + 700);
  assert.match(body, /saveDesktopComposerDraft\(input\)/, `${fn} must persist the desktop draft`);
}
assert.match(chatPage, /registerReloadBlocker\(\(\) => composerTranscriptionEnabled \|\| voiceDictationEnabled/);
assert.match(mobileChat, /registerReloadBlocker\(\(\) => chatSpeechEnabled \|\| !!chatSpeech\)/);
assert.match(mobileChat, /cycleTranscript\.update\(event\.results\)/);
assert.match(teams, /composerDraftKey\('mobile-agent', draftId\)/);
assert.match(teams, /registerReloadBlocker\(\(\) => dictationEnabled \|\| !!dictationRecognition\)/);

console.log('[test-app-reload-coordinator] passed');
