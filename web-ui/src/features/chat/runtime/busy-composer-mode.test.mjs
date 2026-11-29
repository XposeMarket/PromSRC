import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeBusyComposerMode,
  shouldAutoSteerBusyTurn,
  setCachedBusyComposerMode,
  getCachedBusyComposerMode,
  loadBusyComposerModeFromServer,
  normalizeBusySendOverride,
  oppositeBusyComposerMode,
  isBusySendAlternateKey,
  busySendShortcutLabel,
  busyComposerHint,
  busySendOptionsForKey,
  applyBusyComposerHint,
  shouldSteerBusySend,
} from './busy-composer-mode.js';

// Desktop keydown options.
assert.deepEqual(busySendOptionsForKey({ key: 'Enter', ctrlKey: true }, 'steer'), { busyAction: 'queue' });
assert.deepEqual(busySendOptionsForKey({ key: 'Enter', metaKey: true }, 'queue'), { busyAction: 'steer' });
assert.deepEqual(busySendOptionsForKey({ key: 'Enter' }, 'steer'), {});
// Desktop busy/idle copy.
const btn = {}; const box = {};
applyBusyComposerHint({ sendBtn: btn, input: box, busy: true, count: 2, mode: 'steer' });
assert.match(btn.title, /^Steer into the current run .*, 2 queued$/);
assert.match(box.placeholder, /Enter steers it in/);
applyBusyComposerHint({ sendBtn: btn, input: box, busy: false, mode: 'steer' });
assert.equal(btn.title, 'Send');
assert.equal(box.placeholder, 'Send Prometheus a message');
// Mobile steer decision: override wins with no read; otherwise live setting; failures queue.
let reads = 0;
const read = (mode) => async () => { reads += 1; return { session: { busyComposerMode: mode } }; };
assert.equal(await shouldSteerBusySend('queue', true, read('steer')), false);
assert.equal(await shouldSteerBusySend('steer', true, read('queue')), true);
assert.equal(reads, 0, 'override skips the settings read');
assert.equal(await shouldSteerBusySend(undefined, true, read('steer')), true);
assert.equal(await shouldSteerBusySend('', true, read('queue')), false);
assert.equal(await shouldSteerBusySend(undefined, true, async () => { throw new Error('offline'); }), false);
assert.equal(await shouldSteerBusySend('steer', false, read('steer')), false, 'idle never steers');
assert.equal(reads, 2);

// One-message override: only exact 'queue'/'steer' count; anything else = use the setting.
assert.equal(normalizeBusySendOverride('queue'), 'queue');
assert.equal(normalizeBusySendOverride('steer'), 'steer');
assert.equal(normalizeBusySendOverride('STEER'), '');
assert.equal(normalizeBusySendOverride(undefined), '');
assert.equal(normalizeBusySendOverride(true), '');
// The override is always the other action; unknown settings read as queue.
assert.equal(oppositeBusyComposerMode('steer'), 'queue');
assert.equal(oppositeBusyComposerMode('queue'), 'steer');
assert.equal(oppositeBusyComposerMode(undefined), 'steer');
// An override beats the saved mode in the auto-steer rule.
assert.equal(shouldAutoSteerBusyTurn({ mode: normalizeBusySendOverride('queue') || 'steer', sessionBusy: true }), false);
assert.equal(shouldAutoSteerBusyTurn({ mode: normalizeBusySendOverride('steer') || 'queue', sessionBusy: true }), true);
// Desktop shortcut: Ctrl+Enter or Cmd+Enter only.
assert.equal(isBusySendAlternateKey({ key: 'Enter', ctrlKey: true }), true);
assert.equal(isBusySendAlternateKey({ key: 'Enter', metaKey: true }), true);
assert.equal(isBusySendAlternateKey({ key: 'Enter' }), false);
assert.equal(isBusySendAlternateKey({ key: 'Enter', ctrlKey: true, shiftKey: true }), false);
assert.equal(isBusySendAlternateKey({ key: 'Enter', ctrlKey: true, altKey: true }), false);
assert.equal(isBusySendAlternateKey({ key: 'Enter', ctrlKey: true, isComposing: true }), false);
assert.equal(isBusySendAlternateKey({ key: 'a', ctrlKey: true }), false);
assert.equal(isBusySendAlternateKey(null), false);
assert.equal(busySendShortcutLabel({ platform: 'MacIntel' }), '\u2318+Enter');
assert.equal(busySendShortcutLabel({ platform: 'Win32' }), 'Ctrl+Enter');
assert.equal(busySendShortcutLabel(null), 'Ctrl+Enter');
assert.match(busyComposerHint('steer', 'Ctrl+Enter').placeholder, /Enter steers.*Ctrl\+Enter queues/);
assert.match(busyComposerHint('queue', 'Ctrl+Enter').placeholder, /Enter queues.*Ctrl\+Enter steers/);
assert.ok(!/\u2014/.test(JSON.stringify([busyComposerHint('steer'), busyComposerHint('queue')])), 'no em dashes in composer copy');

// normalize: only exact 'steer' is steer; everything else is queue.
assert.equal(normalizeBusyComposerMode('steer'), 'steer');
assert.equal(normalizeBusyComposerMode('queue'), 'queue');
assert.equal(normalizeBusyComposerMode('STEER'), 'queue');
assert.equal(normalizeBusyComposerMode(' steer '), 'queue');
assert.equal(normalizeBusyComposerMode(undefined), 'queue');
assert.equal(normalizeBusyComposerMode(null), 'queue');
assert.equal(normalizeBusyComposerMode(''), 'queue');

// shouldAutoSteer: true only for steer + busy + not a queued replay.
assert.equal(shouldAutoSteerBusyTurn({ mode: 'steer', sessionBusy: true, isQueuedReplay: false }), true);
assert.equal(shouldAutoSteerBusyTurn({ mode: 'steer', sessionBusy: true }), true);
// Queue mode never auto-steers.
assert.equal(shouldAutoSteerBusyTurn({ mode: 'queue', sessionBusy: true, isQueuedReplay: false }), false);
assert.equal(shouldAutoSteerBusyTurn({ mode: undefined, sessionBusy: true }), false);
// Idle chat never auto-steers.
assert.equal(shouldAutoSteerBusyTurn({ mode: 'steer', sessionBusy: false, isQueuedReplay: false }), false);
// Queued replay never auto-steers.
assert.equal(shouldAutoSteerBusyTurn({ mode: 'steer', sessionBusy: true, isQueuedReplay: true }), false);
assert.equal(shouldAutoSteerBusyTurn(), false);

// cache: stores normalized values only.
assert.equal(setCachedBusyComposerMode('steer'), 'steer');
assert.equal(getCachedBusyComposerMode(), 'steer');
assert.equal(setCachedBusyComposerMode('bogus'), 'queue');
assert.equal(getCachedBusyComposerMode(), 'queue');

// load: reads GET body, and falls back to the cached value on error.
const mode = await loadBusyComposerModeFromServer(async (url) => {
  assert.equal(url, '/api/settings/session');
  return { session: { busyComposerMode: 'steer' } };
});
assert.equal(mode, 'steer');
assert.equal(getCachedBusyComposerMode(), 'steer');
const fallback = await loadBusyComposerModeFromServer(async () => { throw new Error('offline'); });
assert.equal(fallback, 'steer');

// Source-level guard: in the busy/queue branch, the existing queue bookkeeping
// (composer clear, queued-panel refresh) must run BEFORE the steer call, so the
// composer clears after send in both modes. Regressions here were the P0 bugs.
const here = dirname(fileURLToPath(import.meta.url));
const desktopSrc = readFileSync(resolve(here, 'desktop-send-chat-runtime.js'), 'utf8');
const mobileSrc = readFileSync(resolve(here, '../../../mobile/mobile-chat-page-runtime.js'), 'utf8');

function assertBefore(src, steerNeedle, queueNeedle, requiredCalls, label) {
  const steerIdx = src.indexOf(steerNeedle);
  assert.ok(steerIdx > 0, `${label}: steer call not found (${steerNeedle})`);
  const queueIdx = src.lastIndexOf(queueNeedle, steerIdx);
  assert.ok(queueIdx > 0, `${label}: queue branch anchor not found before steer call`);
  const branch = src.slice(queueIdx, steerIdx);
  for (const call of requiredCalls) {
    assert.ok(branch.includes(call), `${label}: ${call} must run in the busy branch before the steer call`);
  }
}

assertBefore(
  desktopSrc,
  'await window.steerQueuedPrompt(',
  'sessionQueue.push(makeQueuedChatTurn(',
  ['addProcessEntry(', 'clearChatComposerAfterSend(', 'updateQueuedPromptUI(', 'releaseChatSendLock('],
  'desktop',
);
assertBefore(
  mobileSrc,
  "await durableQueue.act('steer', receipt.id)",
  'await durableQueue.enqueue(',
  ['resetComposerInput()', '_pmClearActiveSlashCommand('],
  'mobile',
);

console.log('busy-composer-mode tests passed');
