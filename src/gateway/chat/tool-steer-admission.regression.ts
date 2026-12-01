import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  MAX_STEER_UNDRAINED_DISCARD_ROUNDS,
  STEER_NOT_RUN_REASON,
  STEER_UNDRAINED_STOP_TEXT,
  buildNotRunToolMessage,
  buildSteerNotRunToolMessage,
  createForegroundSteerSignal,
  createToolSteerAdmission,
  discardUnadmittedToolProposals,
  joinBackgroundUnlessSteered,
  waitForSettleOrForegroundSteer,
  type ForegroundSteerSignalDeps,
} from './tool-steer-admission';
import { executeToolCallsInParallel, type ParallelToolCall } from '../../tools/parallel-tool-calls';

/** Fake registry keyed by runtime id, mirroring the live registry contract. */
function fakeRegistry() {
  const pending = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const deps: ForegroundSteerSignalDeps = {
    hasPending: (id) => (pending.get(id) || 0) > 0,
    subscribe: (id, listener) => {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set);
      set.add(listener);
      // Registry calls the listener synchronously when a steer is already pending.
      if ((pending.get(id) || 0) > 0) listener();
      return () => { set.delete(listener); };
    },
  };
  return {
    deps,
    steer(id: string) {
      pending.set(id, (pending.get(id) || 0) + 1);
      for (const wake of [...(listeners.get(id) || [])]) wake();
    },
    consume(id: string) { pending.set(id, 0); },
    listenerCount: (id: string) => listeners.get(id)?.size || 0,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function signalAndAdmission(): Promise<void> {
  const reg = fakeRegistry();
  const none = createForegroundSteerSignal('', reg.deps);
  reg.steer('');
  assert.equal(none.hasPending(), false, 'runtime-less turns are never steer-interruptible');

  const throwing = createForegroundSteerSignal('rt', {
    hasPending: () => { throw new Error('registry down'); },
    subscribe: () => { throw new Error('registry down'); },
  });
  assert.equal(throwing.hasPending(), false);
  assert.equal(typeof throwing.subscribe(() => {}), 'function');

  const signal = createForegroundSteerSignal('rt_a', reg.deps);
  const other = createForegroundSteerSignal('rt_b', reg.deps);
  const admission = createToolSteerAdmission(signal);
  assert.equal(admission.admit(), true);
  reg.steer('rt_b');
  assert.equal(admission.admit(), true, 'another runtime\'s steer never stales this round');
  assert.equal(other.hasPending(), true);
  reg.steer('rt_a');
  assert.equal(admission.admit(), false);
  assert.equal(admission.stopped, true);
  reg.consume('rt_a');
  assert.equal(admission.admit(), false, 'refusal latches for the rest of the round');
  admission.recordSkip();
  assert.equal(admission.skipped, 1);

  // Stuck inbox fails CLOSED: no bypass exists, every round refuses, and the
  // bounded stop never runs the stale effect nor claims success.
  reg.steer('rt_a');
  let effects = 0;
  let streak = 0;
  let stoppedWith = '';
  for (let round = 0; round < 10 && !stoppedWith; round++) {
    const undrained = signal.hasPending(); // drain did not consume it
    const roundAdmission = createToolSteerAdmission(signal);
    if (roundAdmission.admit()) { effects += 1; continue; }
    streak = undrained ? streak + 1 : 0;
    if (streak >= MAX_STEER_UNDRAINED_DISCARD_ROUNDS && signal.hasPending()) stoppedWith = STEER_UNDRAINED_STOP_TEXT;
  }
  assert.equal(effects, 0, 'stuck steer never lets an obsolete tool start');
  assert.equal(streak, MAX_STEER_UNDRAINED_DISCARD_ROUNDS, 'stops at the bound, not later');
  assert.match(stoppedWith, /^Stopped without running/);
  assert.match(stoppedWith, /did not consume your queued message/);
  assert.doesNotMatch(stoppedWith, /\b(done|completed successfully|success)\b/i, 'no fake success');
  assert.equal(signal.hasPending(), true, 'queued steer preserved (not consumed)');
  assert.equal((createToolSteerAdmission as Function).length, 1, 'admission has no bypass option');
  reg.consume('rt_a');
}

function pairingHelpers(): void {
  const paused = buildNotRunToolMessage('web_fetch', 'call_9', 'parent_paused_for_subagent', 'the parent task paused');
  assert.equal(paused.tool_call_id, 'call_9');
  assert.match(paused.content, /^\[NOT RUN: parent_paused_for_subagent\] web_fetch was not started/);
  const msg = buildSteerNotRunToolMessage('workspace_edit', 'call_1');
  assert.equal(msg.role, 'tool');
  assert.equal(msg.tool_call_id, 'call_1');
  assert.match(msg.content, new RegExp(`NOT RUN: ${STEER_NOT_RUN_REASON}`));
  assert.match(msg.content, /neither a success nor a failure/);
  assert.equal(buildSteerNotRunToolMessage('x', '').tool_call_id, undefined);

  const response = { role: 'assistant', content: 'Editing now.', tool_calls: [{ id: 'c1' }], reasoning: 'private' };
  const messages: any[] = [{ role: 'user', content: 'go' }, response];
  assert.equal(discardUnadmittedToolProposals(messages, response), true);
  assert.deepEqual(messages[1], { role: 'assistant', content: 'Editing now.' }, 'keep visible text only; no tool ids, no reasoning');

  const silent = { role: 'assistant', content: '', tool_calls: [{ id: 'c2' }] };
  const messages2: any[] = [{ role: 'user', content: 'go' }, silent];
  assert.equal(discardUnadmittedToolProposals(messages2, silent), true);
  assert.equal(messages2.length, 1);

  const notLast: any[] = [silent, { role: 'tool', tool_call_id: 'c2', content: 'x' }];
  assert.equal(discardUnadmittedToolProposals(notLast, silent), false, 'never discard after a result was recorded');
  assert.equal(notLast.length, 2);
}

async function passiveWaits(): Promise<void> {
  // Steer during the wait: yields, removes listener, does not cancel the child.
  {
    const reg = fakeRegistry();
    const signal = createForegroundSteerSignal('rt', reg.deps);
    const child = deferred();
    let childSettled = false;
    child.promise.then(() => { childSettled = true; });
    let joinCalls = 0;
    const outcome = joinBackgroundUnlessSteered({
      backgroundIds: ['bg_1'],
      waitSettled: () => child.promise,
      join: async () => { joinCalls += 1; return ['merged']; },
      signal,
    });
    await tick();
    assert.equal(reg.listenerCount('rt'), 1);
    reg.steer('rt');
    assert.deepEqual(await outcome, { steered: true });
    assert.equal(reg.listenerCount('rt'), 0, 'listener cleaned up on steer');
    child.resolve();
    await tick();
    assert.equal(childSettled, true, 'child keeps running to its own completion');
    assert.equal(joinCalls, 0, 'no orphan consuming join fires after the waiter left');
  }
  // Settles normally: join runs exactly once afterwards, listener removed.
  {
    const reg = fakeRegistry();
    const signal = createForegroundSteerSignal('rt', reg.deps);
    const child = deferred();
    let joinCalls = 0;
    const outcome = joinBackgroundUnlessSteered({
      backgroundIds: ['bg_1', 'bg_2'],
      waitSettled: () => child.promise,
      join: async () => { joinCalls += 1; return [1, 2]; },
      signal,
    });
    child.resolve();
    assert.deepEqual(await outcome, { steered: false, value: [1, 2] });
    assert.equal(joinCalls, 1);
    assert.equal(reg.listenerCount('rt'), 0, 'listener cleaned up on settle');
  }
  // Steer accepted before the wait began (subscribe-and-check).
  {
    const reg = fakeRegistry();
    reg.steer('rt');
    const signal = createForegroundSteerSignal('rt', reg.deps);
    const outcome = await waitForSettleOrForegroundSteer(new Promise(() => {}), signal);
    assert.equal(outcome, 'steered');
    assert.equal(reg.listenerCount('rt'), 0);
  }
  // Steer for another runtime / background result does not wake the wait.
  {
    const reg = fakeRegistry();
    const signal = createForegroundSteerSignal('rt', reg.deps);
    const child = deferred();
    const outcome = waitForSettleOrForegroundSteer(child.promise, signal);
    reg.steer('rt_other');
    await tick();
    child.resolve();
    assert.equal(await outcome, 'settled');
  }
  // A rejected child still counts as settled, never as steered.
  {
    const reg = fakeRegistry();
    const signal = createForegroundSteerSignal('rt', reg.deps);
    assert.equal(await waitForSettleOrForegroundSteer(Promise.reject(new Error('boom')), signal), 'settled');
  }
}

/**
 * Mirrors handle-chat's ordered dispatch: eager/lazy parallel members gated
 * at their own start (including later-released slots), serial calls gated
 * before inline/pre-dispatch work and again at the last safe moment.
 * Effects are real side effects in `effects`; stale calls must never touch it.
 */
async function dispatchSimulation(): Promise<void> {
  const reg = fakeRegistry();
  const signal = createForegroundSteerSignal('rt', reg.deps);

  // Eager batch, concurrency 2, steer arrives while the first two run.
  {
    const admission = createToolSteerAdmission(signal);
    const effects: string[] = [];
    const calls: ParallelToolCall[] = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: 'read_file', args: { path: id } }));
    const gates = new Map(calls.map((call) => [call.id!, deferred()]));
    const run = executeToolCallsInParallel(
      calls,
      async (call) => {
        effects.push(call.id!);
        await gates.get(call.id!)!.promise;
        return `ok:${call.id}`;
      },
      { maxConcurrency: 2, shouldStart: () => admission.admit() },
    );
    await tick();
    assert.deepEqual(effects, ['a', 'b']);
    reg.steer('rt');
    gates.get('a')!.resolve();
    gates.get('b')!.resolve();
    const outcomes = await run;
    assert.deepEqual(effects, ['a', 'b'], 'calls waiting for a released slot never start');
    assert.deepEqual(outcomes.map((o) => [o.call.id, o.result ?? null, o.skipped === true]), [
      ['a', 'ok:a', false],
      ['b', 'ok:b', false],
      ['c', null, true],
      ['d', null, true],
    ], 'started calls finish once with real results; unstarted are skipped, not errors');
    assert.equal(outcomes.some((o) => o.error !== undefined), false);
    reg.consume('rt');
  }

  // Full ordered round: response with 4 calls; call 2 is a write (serial),
  // calls 3-4 a lazy read group. Steer lands while call 1 runs.
  {
    const admission = createToolSteerAdmission(signal);
    const effects: string[] = [];
    const response = { role: 'assistant', content: null, tool_calls: ['r1', 'w2', 'r3', 'r4'].map((id) => ({ id })) };
    const messages: any[] = [response];
    const allToolResults: string[] = [];
    for (const call of response.tool_calls) {
      if (!admission.admit()) {
        admission.recordSkip();
        messages.push(buildSteerNotRunToolMessage('tool', call.id));
        continue;
      }
      effects.push(call.id); // effect starts
      if (call.id === 'r1') reg.steer('rt'); // steer accepted while r1 runs
      allToolResults.push(call.id);
      messages.push({ role: 'tool', tool_call_id: call.id, content: `ok:${call.id}` });
    }
    assert.deepEqual(effects, ['r1'], 'write w2 and the later reads never start');
    assert.deepEqual(allToolResults, ['r1'], 'skipped calls are not recorded as results');
    assert.equal(admission.skipped, 3);
    const answered = messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id).sort();
    assert.deepEqual(answered, ['r1', 'r3', 'r4', 'w2'], 'every provider tool id is paired exactly once');
    reg.consume('rt');
  }

  // Steer before any start: the whole proposal is discarded, nothing paired.
  {
    reg.steer('rt');
    const admission = createToolSteerAdmission(signal);
    const response = { role: 'assistant', content: 'Will edit.', tool_calls: [{ id: 'x1' }] };
    const messages: any[] = [{ role: 'user', content: 'u' }, response];
    let started = 0;
    if (!(!admission.admit() && discardUnadmittedToolProposals(messages, response))) started += 1;
    assert.equal(started, 0);
    assert.equal(messages.some((m) => Array.isArray(m.tool_calls)), false, 'no orphan tool ids reach the provider');
    reg.consume('rt');
  }
}

function sourceContract(): void {
  const root = path.resolve(__dirname, '..');
  const handleChat = fs.readFileSync(path.join(root, 'routes/chat/pipeline/handle-chat.ts'), 'utf8');
  const before = (a: string, b: string, from = 0) => {
    const ia = handleChat.indexOf(a, from);
    const ib = handleChat.indexOf(b, ia < 0 ? from : ia);
    assert.ok(ia >= 0, `missing: ${a}`);
    assert.ok(ib > ia, `expected "${a}" before "${b}"`);
    return ib;
  };
  // Synthetic: discard captured before the inbox drain, per-call gate before start.
  before('const foregroundSteerPendingAtRoundStart = roundSteerSignal.hasPending();', 'await injectPendingChatSteers();');
  const synth = before('if (!syntheticSteerAdmission.admit())', "sendSSE('tool_call', { action: toolName, args: toolArgs, stepNum: allToolResults.length + 1, synthetic: true });");
  before('if (!syntheticSteerAdmission.admit())', 'const toolResult = await executeToolWithTelemetry(toolName, toolArgs);', synth);
  // Dispatch: discard before parallel planning; gates on eager + lazy executors.
  before('discardUnadmittedToolProposals(messages, response)', 'const parallelToolResults = new Map');
  assert.equal((handleChat.match(/shouldStart: \(\) => dispatchSteerAdmission\.admit\(\)/g) || []).length, 2, 'eager and lazy groups gated per start');
  assert.equal((handleChat.match(/if \(outcome\.skipped\) continue;/g) || []).length, 2, 'skipped members never become failure results');
  const loopTop = before('for (const call of toolCalls) {', '!dispatchSteerAdmission.admit()) {');
  before('!dispatchSteerAdmission.admit()) {', "evaluateTurnToolDispatch(toolName, call.function?.arguments, true)", loopTop);
  const last = before('await runLazyParallelGroupFor(call);', '(lazyParallelGroupByCall.has(call) || !dispatchSteerAdmission.admit())');
  before('(lazyParallelGroupByCall.has(call) || !dispatchSteerAdmission.admit())', 'const toolResult = parallelToolResults.get(call) || await executeToolWithTelemetry', last);
  assert.match(handleChat, /toolDispatchCount === toolDispatchCountAtRoundStart && !dispatchSteerAdmission\.stopped/, 'steered rounds are not idle failures');
  // Fail closed: no disabled/bypass admission; bounded stop returns the explicit text.
  assert.doesNotMatch(handleChat, /createToolSteerAdmission\([^)]*disabled/, 'no fail-open admission');
  before('const steerUndrainedAfterInject = foregroundSteerPendingAtRoundStart && roundSteerSignal.hasPending();', 'steerToolDiscardStreak = steerUndrainedAfterInject ? steerToolDiscardStreak + 1 : 0;');
  const stop = before('steerToolDiscardStreak >= MAX_STEER_UNDRAINED_DISCARD_ROUNDS && roundSteerSignal.hasPending()', 'text: STEER_UNDRAINED_STOP_TEXT');
  before('text: STEER_UNDRAINED_STOP_TEXT', 'continue;', stop);
  // Subagent pause pairs later unstarted ids before breaking.
  before("'parent_paused_for_subagent'", 'break;', handleChat.indexOf("toolName === 'subagent_spawn'"));
  // Passive join: non-consuming wait first; consuming join only after settle.
  assert.match(handleChat, /joinBackgroundUnlessSteered\(\{ backgroundIds: pendingBgIds, waitSettled: waitForBackgroundSettled, join: joinPendingBgRuns, signal: roundSteerSignal \}\)/);

  const runner = fs.readFileSync(path.join(root, 'tasks/task-runner.ts'), 'utf8');
  const start = runner.indexOf('export function waitForBackgroundSettled');
  const body = runner.slice(start, runner.indexOf('\n}\n', start));
  assert.ok(start >= 0);
  assert.doesNotMatch(body, /persist|merged|acknowledge|state\s*=(?!=)|abort/i, 'passive wait must not consume, persist or cancel');
}

async function main(): Promise<void> {
  await signalAndAdmission();
  pairingHelpers();
  await passiveWaits();
  await dispatchSimulation();
  sourceContract();
  console.log('tool-steer-admission regression: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
