import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';

// Runs the shipped desktop busy-send branch (queue / goal-steer / auto-steer)
// with stubbed page state, and checks the one-message Ctrl/Cmd+Enter override
// against both saved busy-composer settings. No gateway or real chat involved.
const read = (path) => readPageSource(new URL(`../web-ui/src/${path}`, import.meta.url));
const runtimeSrc = read('features/chat/runtime/desktop-send-chat-runtime.js');
const modeSrc = read('features/chat/runtime/busy-composer-mode.js').replace(/\bexport\s+/g, '');
const start = runtimeSrc.indexOf('    const sessionQueue = getSessionQueuedPrompts(thisSessionId);');
const end = runtimeSrc.indexOf('    streamState = resetSessionStreamState(thisSessionId);', start);
assert.ok(start > 0 && end > start, 'desktop busy branch anchors not found');
const branch = runtimeSrc.slice(start, end);

async function runBusySend({ mode, busyAction, goalRunning = false }) {
  const log = { queued: [], steeredQueueIndex: [], goalSteers: [], cleared: 0 };
  const context = {
    window: { activeChatSessionId: 's1' },
    log,
  };
  vm.createContext(context);
  vm.runInContext(modeSrc, context);
  vm.runInContext(`setCachedBusyComposerMode(${JSON.stringify(mode)});`, context);
  const harness = `
    (async () => {
      const options = ${JSON.stringify(busyAction ? { busyAction } : {})};
      const thisSessionId = 's1', message = 'hello', clientRequestId = 'c1', sendLock = {}, input = {};
      const queuedTurn = null, realtimeVoicePendingInterruptContext = null, MAX_QUEUED_PROMPTS = 5;
      const excludedSkillIds = [], selectedSkillIds = [];
      let pendingChatFiles = [];
      const queue = [];
      const getSessionQueuedPrompts = () => queue;
      const isSessionThinking = () => true;
      const isActiveMainGoalRunning = () => ${goalRunning};
      const steerActiveGoalRunFromComposer = async (text) => { log.goalSteers.push(text); return true; };
      const handleRealtimeVoiceInterruptionOnly = async () => false;
      const clearChatComposerAfterSend = () => { log.cleared += 1; };
      const releaseChatSendLock = () => {};
      const forgetLocalMainChatRequest = () => {};
      const markVoicePendingTurn = () => {}, renderIfViewingThisSession = () => {};
      const addProcessEntry = () => {}, setPendingChatFiles = () => {}, renderChatFilePills = () => {};
      const updateQueuedPromptUI = () => {};
      const makeQueuedChatTurn = (text) => ({ text });
      window.steerQueuedPrompt = async (index) => { log.steeredQueueIndex.push(index); };
      log.queue = queue;
      ${branch}
    })()`;
  await vm.runInContext(harness, context);
  // Copy out of the vm realm so deepStrictEqual compares plain host arrays.
  return JSON.parse(JSON.stringify({ ...log, queue: undefined, queued: log.queue.map((item) => item.text) }));
}

// Saved setting = steer.
let r = await runBusySend({ mode: 'steer' });
assert.deepEqual(r.steeredQueueIndex, [0], 'plain Enter in steer mode steers the queued item');
r = await runBusySend({ mode: 'steer', busyAction: 'queue' });
assert.deepEqual(r.steeredQueueIndex, [], 'Ctrl+Enter in steer mode must not steer');
assert.deepEqual(r.queued, ['hello'], 'Ctrl+Enter in steer mode leaves the message queued');
assert.equal(r.cleared, 1, 'composer clears after queueing');
r = await runBusySend({ mode: 'steer', busyAction: 'queue', goalRunning: true });
assert.deepEqual(r.goalSteers, [], 'queue override skips the goal-run steer shortcut');
assert.deepEqual(r.queued, ['hello']);

// Saved setting = queue.
r = await runBusySend({ mode: 'queue' });
assert.deepEqual(r.steeredQueueIndex, [], 'plain Enter in queue mode queues');
assert.deepEqual(r.queued, ['hello']);
r = await runBusySend({ mode: 'queue', busyAction: 'steer' });
assert.deepEqual(r.steeredQueueIndex, [0], 'Ctrl+Enter in queue mode steers');
// Garbage override falls back to the setting.
r = await runBusySend({ mode: 'steer', busyAction: 'bogus' });
assert.deepEqual(r.steeredQueueIndex, [0]);

// The desktop Enter handler routes Ctrl/Cmd+Enter through the override, and the
// busy placeholder advertises it.
const chatPage = read('pages/ChatPage.js');
assert.match(chatPage, /sendChat\(null, busySendOptionsForKey\(e\)\)/);
assert.match(chatPage, /applyBusyComposerHint\(\{ sendBtn, input, busy: window\.isThinking, count \}\)/);
// Mobile passes the hold-menu pick into the durable-queue branch, and the hold
// menu's default availability check relies on the busy Send label.
const mobile = read('mobile/mobile-chat-page-runtime.js');
assert.match(mobile, /const steer = await shouldSteerBusySend\(options\.busyAction, sessionBusy && stillInChat\(\)/);
assert.match(mobile, /sendMessage\(text, \{ selectedSkillIds, selectedSkillRefs, busyAction: form\.dataset\.busyAction, onPrepared: finishComposerSend \}\)/);
assert.match(mobile, /installMobileSendHoldMenu\(\{ sendBtn, stopUntil: \(\) => __pmChat\.stopSoftLockUntil, gatewayFetch:/);
assert.match(mobile, /shouldSubmitQuestion \? 'Submit answer' : shouldAbort \? 'Stop' : shouldVoice \? 'Start voice mode' : sessionBusy \? 'Queue message'/);
assert.match(read('mobile/mobile-send-hold-menu.js'), /BUSY_SEND_LABEL = 'Queue message'/);
console.log('PASS: desktop busy send honors Ctrl/Cmd+Enter override in both modes; mobile wiring present.');
