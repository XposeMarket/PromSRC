// Attempt-only steer preemption: route gating, late-event/stale-result guards,
// Stop precedence, bounded restarts, partial-text history and the real
// registry wake (human foreground steers only, exact runtime).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-steer-attempt-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
delete process.env.PROMETHEUS_STORAGE_LAYOUT;
delete process.env.PROMETHEUS_APP_DATA_DIR;

type Mod = typeof import('./steer-attempt-preemption');

// An awaited promise that never settles would otherwise exit 0 silently.
let currentStep = 'start';
const step = (name: string) => { currentStep = name; };
process.on('beforeExit', () => {
  console.error(`FAIL: event loop drained while awaiting "${currentStep}"`);
  process.exit(1);
});

function fakeDeps(overrides: Partial<import('./steer-attempt-preemption').SteerPreemptionDeps> = {}) {
  const listeners = new Set<() => void>();
  let pending = false;
  let saturated = false;
  const deps = {
    subscribe: (_runtimeId: string, listener: () => void) => {
      listeners.add(listener);
      if (pending) listener();
      return () => { listeners.delete(listener); };
    },
    hasPending: () => pending,
    isSaturated: () => saturated,
    now: () => Date.now(),
    ...overrides,
  };
  return {
    deps,
    listeners,
    steer: () => { pending = true; for (const listener of [...listeners]) listener(); },
    drain: () => { pending = false; },
    setSaturated: (value: boolean) => { saturated = value; },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const held = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

function routeChecks(m: Mod) {
  const base = {
    runtimeId: 'rt', executionMode: 'interactive', model: 'm', routeSource: 'current_primary',
    chatGPTWebModel: false, chatgptBridgeActive: false, watchdogActive: false, budgeted: false,
    supervisionLoop: false, directSubagentChat: false,
  };
  const on = {} as NodeJS.ProcessEnv;
  const route = (over: Record<string, unknown>, env = on) => m.classifySteerPreemptionRoute({ ...base, ...over }, env);
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic' }).route, 'anthropic_messages');
  assert.equal(route({ providerId: 'openai_codex', providerInstanceId: 'openai_codex' }).route, 'codex_responses');
  assert.equal(route({ providerId: 'openai_codex', providerInstanceId: 'openai_codex', chatGPTWebModel: true }).reason, 'tool_executing_bridge');
  assert.equal(route({ providerId: 'openai_codex', providerInstanceId: 'openai_codex', chatgptBridgeActive: true }).reason, 'tool_executing_bridge');
  assert.equal(route({ providerId: 'minimax', providerInstanceId: 'minimax' }).reason, 'unsupported_provider', 'Anthropic-compatible third parties are not the native route');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'opencode' }).reason, 'unverified_provider_instance');
  assert.equal(route({ providerId: 'anthropic' }).reason, 'unverified_provider_instance');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', routeSource: 'turn_override' }).reason, 'helper_route_fallback');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', watchdogActive: true }).reason, 'local_watchdog');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', budgeted: true }).reason, 'budgeted_run');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', executionMode: 'background_task' }).reason, 'not_interactive');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', supervisionLoop: true }).reason, 'not_foreground_chat');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', directSubagentChat: true }).reason, 'not_foreground_chat');
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic', runtimeId: '' }).reason, 'no_runtime');
  for (const value of ['0', 'off', 'false']) {
    assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic' }, { PROMETHEUS_STEER_ATTEMPT_PREEMPTION: value }).reason, 'disabled');
  }
  const anthropicOnly = { PROMETHEUS_STEER_ATTEMPT_PREEMPTION: 'anthropic' };
  assert.equal(route({ providerId: 'anthropic', providerInstanceId: 'anthropic' }, anthropicOnly).route, 'anthropic_messages');
  assert.equal(route({ providerId: 'openai_codex', providerInstanceId: 'openai_codex' }, anthropicOnly).reason, 'disabled');
}

async function attemptChecks(m: Mod) {
  // Passive (ineligible) attempts change nothing.
  step('passive');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const stop = new AbortController();
    const attempt = turn.begin({ route: null, turnSignal: stop.signal });
    assert.equal(attempt.signal, stop.signal);
    assert.equal(f.listeners.size, 0, 'ineligible attempts never subscribe');
    f.steer();
    assert.equal(await attempt.race(async () => 'ok'), 'ok');
    attempt.dispose();
    assert.equal(attempt.acceptsEvents(), true);
  }

  // Preempt while held: replacement can start immediately, late success is discarded.
  step('preempt while held');
  {
    const f = fakeDeps();
    const marks: string[] = [];
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const stop = new AbortController();
    const attempt = turn.begin({ route: 'anthropic_messages', turnSignal: stop.signal, onPreempt: (a) => marks.push(a.id) });
    const provider = held<string>();
    let providerSignal: AbortSignal | undefined;
    const raced = attempt.race(() => { providerSignal = attempt.signal; return provider.promise; }).finally(() => attempt.dispose());
    assert.equal(attempt.acceptsEvents(), true);
    const startedAt = Date.now();
    f.steer();
    f.steer(); // a second rapid steer during the same attempt does not double count
    await assert.rejects(raced, (error: unknown) => m.isSteerAttemptPreempted(error) && error.beforeDispatch === false);
    assert.ok(Date.now() - startedAt < 500, 'rejection does not wait for the held provider');
    assert.equal(providerSignal?.aborted, true, 'provider attempt is cancelled');
    assert.equal(stop.signal.aborted, false, 'the turn (Stop) signal is untouched');
    assert.equal(attempt.acceptsEvents(), false, 'late deltas/tool events are dropped');
    provider.resolve('stale final answer'); // a normal success racing the abort
    await tick();
    assert.deepEqual(marks, [attempt.id]);
    assert.equal(turn.preemptions, 1);
    assert.equal(f.listeners.size, 0, 'listener removed on exit');
  }

  // Steer accepted during preflight: no provider request is started.
  step('preflight');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    f.steer();
    const attempt = turn.begin({ route: 'codex_responses' });
    let calls = 0;
    await assert.rejects(attempt.race(async () => { calls += 1; return 'x'; }), (error: unknown) => m.isSteerAttemptPreempted(error) && error.beforeDispatch === true);
    assert.equal(calls, 0);
    attempt.dispose();
  }

  // Stop wins over a later steer; the provider error surfaces as a normal abort.
  step('stop wins');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const stop = new AbortController();
    const attempt = turn.begin({ route: 'anthropic_messages', turnSignal: stop.signal });
    const raced = attempt.race(() => new Promise<string>((_resolve, reject) => {
      attempt.signal?.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { name: 'AbortError' })), { once: true });
    }));
    stop.abort();
    f.steer();
    await assert.rejects(raced, (error: unknown) => !m.isSteerAttemptPreempted(error) && (error as Error).name === 'AbortError');
    assert.equal(attempt.preempted, false);
    assert.equal(turn.preemptions, 0);
    attempt.dispose();
  }

  // Completed attempts are not preempted; the steer waits for the next round.
  step('completed');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const attempt = turn.begin({ route: 'anthropic_messages' });
    assert.equal(await attempt.race(async () => 'final'), 'final');
    f.steer();
    assert.equal(attempt.preempted, false);
    attempt.dispose();
  }

  // Worker saturation keeps the scheduled handoff once dispatched.
  step('saturation');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const attempt = turn.begin({ route: 'anthropic_messages' });
    const provider = held<string>();
    const raced = attempt.race(() => provider.promise);
    f.setSaturated(true);
    f.steer();
    assert.equal(attempt.preempted, false);
    provider.resolve('done');
    assert.equal(await raced, 'done');
    attempt.dispose();
  }

  // A transient queue blip at wake time retries instead of waiting out the held response.
  step('saturation clears while steer pending');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const attempt = turn.begin({ route: 'codex_responses' });
    const provider = held<string>();
    const raced = attempt.race(() => provider.promise);
    raced.catch(() => {});
    f.setSaturated(true);
    f.steer();
    assert.equal(attempt.preempted, false, 'saturated at wake keeps the handoff for now');
    f.setSaturated(false);
    const keepAlive = setTimeout(() => {}, 5_000);
    const started = Date.now();
    while (!attempt.preempted && Date.now() - started < 2_000) await new Promise((r) => setTimeout(r, 20));
    clearTimeout(keepAlive);
    assert.equal(attempt.preempted, true, 'preempts once the queue drains while the steer is still pending');
    assert.ok(Date.now() - started < m.STEER_SATURATION_RETRY_MS * 5, 'retry is prompt');
    await assert.rejects(raced, (e: unknown) => m.isSteerAttemptPreempted(e));
    attempt.dispose();
  }

  // No retry after the steer was drained elsewhere or the attempt finished.
  step('saturation retry stops when not pending');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    const attempt = turn.begin({ route: 'anthropic_messages' });
    const provider = held<string>();
    const raced = attempt.race(() => provider.promise);
    f.setSaturated(true);
    f.steer();
    f.drain();
    f.setSaturated(false);
    const keepAlive = setTimeout(() => {}, 5_000);
    await new Promise((r) => setTimeout(r, m.STEER_SATURATION_RETRY_MS * 3));
    clearTimeout(keepAlive);
    assert.equal(attempt.preempted, false, 'drained steer never triggers a late preempt');
    provider.resolve('done');
    assert.equal(await raced, 'done');
    attempt.dispose();
  }

  // Bounded restarts under sustained input; the newest steer is still drained normally.
  step('bounded restarts');
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 2, f.deps);
    for (let i = 0; i < 2; i++) {
      const attempt = turn.begin({ route: 'anthropic_messages' });
      const raced = attempt.race(() => held<string>().promise);
      f.steer();
      await assert.rejects(raced);
      attempt.dispose();
      f.drain();
      turn.notePreempted('', 1);
      turn.afterDrain([{ role: 'user' }, { role: 'user' }], 1);
    }
    const capped = turn.begin({ route: 'anthropic_messages' });
    assert.equal(capped.route, null, 'cap reached: passive attempt');
    capped.dispose();
  }

  // Pending check and exact-runtime drain disagree: stop preempting instead of spinning.
  {
    const f = fakeDeps();
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, f.deps);
    turn.notePreempted('', 0); turn.afterDrain([], 0);
    turn.notePreempted('', 0); turn.afterDrain([], 0);
    assert.equal(turn.disabledReason, 'empty_drain');
    assert.equal(turn.begin({ route: 'anthropic_messages' }).route, null);
  }

  // Visible partial is kept before the steer (history stays user-terminated);
  // dropped when nothing was drained; replacement round is flagged once.
  {
    const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, fakeDeps().deps);
    const messages: Array<{ role: string; content?: unknown }> = [{ role: 'system' }, { role: 'user', content: 'write a poem' }];
    turn.notePreempted('Roses are red,', messages.length);
    assert.equal(turn.replacementRound, true);
    messages.push({ role: 'user', content: 'make it about the sea' });
    turn.afterDrain(messages, 1);
    assert.deepEqual(messages.map((message) => message.role), ['system', 'user', 'assistant', 'user']);
    assert.match(String(messages[2].content), /^Roses are red,/);
    assert.equal(turn.replacementRound, true, 'the replacement request keeps interactive priority');
    turn.afterDrain(messages, 0);
    assert.equal(turn.replacementRound, false);

    const empty = new m.SteerPreemptionTurn('rt', 'turn', 6, fakeDeps().deps);
    const history: Array<{ role: string }> = [{ role: 'user' }];
    empty.notePreempted('partial', 1);
    empty.afterDrain(history, 0);
    assert.deepEqual(history.map((message) => message.role), ['user'], 'never ends history on an assistant prefill');

    // Inline think text never reaches the replacement request as assistant speech.
    const thinking = new m.SteerPreemptionTurn('rt', 'turn', 6, fakeDeps().deps);
    const withThink: Array<{ role: string; content?: unknown }> = [{ role: 'user', content: 'plan it' }];
    thinking.notePreempted('Public prefix <think>PRIVATE_MARKER still open', withThink.length);
    withThink.push({ role: 'user', content: 'change course' });
    thinking.afterDrain(withThink, 1);
    assert.deepEqual(withThink.map((message) => message.role), ['user', 'assistant', 'user']);
    assert.match(String(withThink[1].content), /^Public prefix\n/);
    assert.equal(JSON.stringify(withThink).includes('PRIVATE_MARKER'), false, 'private think text stays out of model history');
    const privateOnly = new m.SteerPreemptionTurn('rt', 'turn', 6, fakeDeps().deps);
    const onlyThink: Array<{ role: string; content?: unknown }> = [{ role: 'user', content: 'plan it' }];
    privateOnly.notePreempted('<think>ONLY_PRIVATE</think>', onlyThink.length);
    onlyThink.push({ role: 'user', content: 'change course' });
    privateOnly.afterDrain(onlyThink, 1);
    assert.deepEqual(onlyThink.map((message) => message.role), ['user', 'user'], 'a private-only partial adds no assistant message');
    // Unicode case expansion before the tag cannot shift the cut; a half-streamed tag is dropped.
    const partialOf = (raw: string) => {
      const turn = new m.SteerPreemptionTurn('rt', 'turn', 6, fakeDeps().deps);
      const history: Array<{ role: string; content?: unknown }> = [{ role: 'user', content: 'go' }];
      turn.notePreempted(raw, history.length);
      history.push({ role: 'user', content: 'steer' });
      turn.afterDrain(history, 1);
      const assistant = history.find((message) => message.role === 'assistant');
      return assistant ? String(assistant.content).split('\n\n[Reply interrupted')[0] : null;
    };
    const wide = '\u0130'.repeat(12);
    assert.equal(partialOf(`${wide} visible <THINK>SECRET`), `${wide} visible`, 'only the public prefix reaches the replacement request');
    assert.equal(partialOf('a <think>SECRET_B</think> b </think> c <thi'), 'a  b  c');
    assert.equal(partialOf('plain text'), 'plain text');
    // A quoted opener inside still-open thinking never re-exposes private text
    // (same rule as the main-chat stream buffer).
    assert.equal(partialOf('Public. <think> PRIVATE_MARKER: document <think>'), 'Public.');
    assert.equal(partialOf('Public. <think>x</think> more <think> PRIVATE_Q <think> PRIVATE_R'), 'Public.  more');
    assert.equal(m.publicPartialText('Public. <think> PRIVATE_MARKER: document <think>'), 'Public.');
  }
}

async function registryChecks(m: Mod) {
  step('registry');
  // require(), like the helper's own import: under tsx a dynamic import() can
  // load a second registry instance whose listeners the helper never sees.
  const r = require('../../../live-runtime-registry') as typeof import('../../../live-runtime-registry');
  const a = r.registerLiveRuntime({ kind: 'main_chat', label: 'attempt fixture', sessionId: 'attempt_shared' });
  const b = r.registerLiveRuntime({ kind: 'main_chat', label: 'attempt fixture other', sessionId: 'attempt_shared' });
  try {
    const turn = new m.SteerPreemptionTurn(a, 'turn');
    const other = new m.SteerPreemptionTurn(b, 'turn-b');
    const attempt = turn.begin({ route: 'anthropic_messages' });
    const otherAttempt = other.begin({ route: 'codex_responses' });
    const raced = attempt.race(() => held<string>().promise);
    const otherRaced = otherAttempt.race(() => held<string>().promise);
    r.addPendingRuntimeSteer(a, { sessionId: 'attempt_shared', message: 'agent done', kind: 'background_agent_result', backgroundAgentId: 'bg1', foregroundUserSteer: true });
    r.addPendingRuntimeSteer(a, { sessionId: 'attempt_shared', message: 'timer', kind: 'timer_fired', foregroundUserSteer: true });
    r.addPendingRuntimeSteer(a, { sessionId: 'attempt_shared', message: 'client label only', source: 'web' });
    assert.equal(attempt.preempted, false, 'automated inputs and unproven sources never preempt');
    r.addPendingRuntimeSteer(a, { sessionId: 'attempt_shared', message: 'stop, do X instead', foregroundUserSteer: true });
    await assert.rejects(raced, (error: unknown) => m.isSteerAttemptPreempted(error));
    assert.equal(otherAttempt.preempted, false, 'a competing runtime in the same session is not interrupted');
    attempt.dispose();
    const drained = r.consumePendingRuntimeSteersForSession('attempt_shared', 16, a);
    assert.equal(drained.at(-1)?.message, 'stop, do X instead');
    // Idle: no attempt is armed, so a steer cannot start inference by itself.
    let wakes = 0;
    const idleTurn = new m.SteerPreemptionTurn(a, 'turn-idle', 6, { subscribe: (id, listener) => r.onForegroundUserSteer(id, () => { wakes += 1; listener(); }), hasPending: r.hasPendingForegroundUserSteer, isSaturated: () => false, now: Date.now });
    r.addPendingRuntimeSteer(a, { sessionId: 'attempt_shared', message: 'while idle', foregroundUserSteer: true });
    assert.equal(wakes, 0);
    const next = idleTurn.begin({ route: 'anthropic_messages' });
    assert.equal(next.preempted, true, 'the pending idle steer is applied before the next dispatch');
    next.dispose();
    otherAttempt.dispose();
    void otherRaced.catch(() => {});
  } finally {
    r.finishLiveRuntime(a);
    r.finishLiveRuntime(b);
  }
}

async function main() {
  // Test storage env is set above, before any module that initializes storage loads.
  const m = require('./steer-attempt-preemption') as Mod;
  routeChecks(m);
  await attemptChecks(m);
  await registryChecks(m);
  console.log('PASS steer attempt preemption: native-route gate, late/stale guard, Stop precedence, bounded restarts, partial history, human-only exact-runtime wake');
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
