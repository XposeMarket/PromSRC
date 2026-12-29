import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import * as policy from './main-chat-execution-owner';

// Execute the ACTUAL watchdog function with synthetic time/owners, without importing
// the router (which starts live runtime services). No live data, ports or timers.
function loadFunction(file: string, name: string, globals: Record<string, any>) {
  const source = ts.createSourceFile(file, fs.readFileSync(path.resolve(file), 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(fn, `function ${name} exists`);
  const code = ts.transpileModule(fn.getText(source).replace(/^export\s+/, '') + `\nglobalThis.result = ${name};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const context = vm.createContext({ ...globals });
  vm.runInContext(code, context);
  return context.result;
}
const start = 1_000_000;
const now = start + 7 * 60 * 60_000;
/** One turn watched over time: what the owner and the tool did at each moment, and when it is stopped. */
function watch(steps: Array<{ at: number; card?: boolean; moved?: boolean; waits?: number; closed?: boolean; userStop?: boolean }>): Array<[number, string]> {
  const minute = 60_000, stopped: Array<[number, string]> = [];
  const stream: any = { active: true, runtimeId: 'runtime', sessionId: 'session', startedAt: start, lastSemanticProgressAt: start, lastSemanticEvent: 'tool_call', blockingWaits: [] };
  const tool = policy.openToolWait('session');
  let card = false;
  const reconcile = loadFunction('src/gateway/routes/chat.router.ts', 'reconcileMainChatExecutionOwners', {
    ...policy, Date, process: { memoryUsage: () => ({ rss: 1, heapUsed: 1, external: 1 }) }, console: { warn() {} },
    persistentTurnActive: () => false, pruneMainChatStreams() {}, mainChatStreams: new Map([['session', stream]]),
    getLiveRuntime: () => ({ id: 'runtime', status: 'running' }),
    listActiveBackgroundIdsForSession: () => [], listLiveRuntimes: () => [], updateLiveRuntimeCheckpoint() {},
    getApprovalQueue: () => ({ listPending: () => card ? [{ id: 'approval', sessionId: 'session', status: 'pending', createdAt: new Date(start + 10).toISOString() }] : [], hasResolveCallback: () => true }),
    getPrometheusQuestionQueue: () => ({ listPending: () => [], hasResolveCallback: () => false }),
    abortLiveRuntime: (_id: string, reason: string) => { stopped.push([at, reason]); },
  });
  let at = 0;
  const last = steps[steps.length - 1].at;
  try {
    for (; at <= last && !stopped.length; at += 0.5) {
      const time = start + at * minute;
      const step = steps.find((item) => item.at === at);
      if (step?.card !== undefined) card = step.card;
      if (step?.moved) policy.noteToolProgress('session', time);
      if (step?.waits !== undefined) tool.until(step.waits * minute, time);
      if (step?.closed) tool.close();
      reconcile(time);
    }
  } finally { tool.close(); }
  return stopped;
}
{
  // Dec 28: asked at 0, approved after 9 minutes, working at 10. Counting from the question stopped real work.
  assert.deepEqual(watch([{ at: 0, card: true }, { at: 9, card: false }, { at: 18 }]), [], 'the answer to a card did not restart the clock');
  assert.deepEqual(watch([{ at: 0, card: true }, { at: 9, card: false }, { at: 40 }]), [[19, 'semantic_progress_stall']], 'silence after an answer must still be stopped');
  const slowCopy = Array.from({ length: 8 }, (_, i) => ({ at: i * 5, moved: true }));
  assert.deepEqual(watch([...slowCopy, { at: 44 }]), [], 'a slow copy that keeps moving was stopped');
  assert.deepEqual(watch([...slowCopy, { at: 80 }]), [[45.5, 'semantic_progress_stall']], 'a copy that hangs must be stopped');
  assert.deepEqual(watch([{ at: 0, waits: 15 }, { at: 16 }]), [], 'a wait with an end was stopped before it');
  assert.deepEqual(watch([{ at: 0, waits: 15 }, { at: 40 }]), [[17, 'semantic_progress_stall']], 'a wait that outlives its end must be stopped');
  assert.deepEqual(watch([{ at: 0, waits: 600 }, { at: 60 }]), [[32, 'semantic_progress_stall']], 'a wait has a longest length');
  assert.deepEqual(watch([{ at: 0, waits: 15 }, { at: 1, closed: true }, { at: 30 }]), [[10.5, 'semantic_progress_stall']], 'a finished tool protected its chat');
  policy.noteToolProgress('session', now);
  assert.deepEqual(policy.toolWaitState('session', now), { progressAt: 0, waiting: false }, 'progress without a running tool counts for nothing');
  const turn = new AbortController();
  const waitingAt = (...minutes: number[]) => minutes.map((minute) => policy.toolWaitState('session', now + minute * 60_000).waiting);
  policy.openToolWait('session', turn.signal).until(15 * 60_000, now);
  const other = policy.openToolWait('session', turn.signal);
  other.until(4 * 60 * 60_000, now);
  assert.deepEqual(waitingAt(16, 31, 33), [true, true, false], 'a longer wait next to it does not count, or has no longest length');
  other.close();
  assert.deepEqual(waitingAt(16, 18), [true, false], 'one wait changed the end of another');
  turn.abort();
  assert.deepEqual(policy.toolWaitState('session', now), { progressAt: 0, waiting: false }, 'a stopped turn still protected its chat');
  policy.openToolWait('session', turn.signal).until(15 * 60_000, now);
  assert.equal(policy.toolWaitState('session', now).waiting, false, 'a wait opened after the stop counted');
}
{
  let draining = false;
  const cause = loadFunction('src/gateway/routes/chat.router.ts', 'describeTurnAbortCause', { isGatewayDraining: () => draining });
  for (const reason of ['semantic_progress_stall', 'max_age_exceeded', 'main_chat_owner_watchdog_timeout']) assert.match(cause({ aborted: true, reason }), /^Gateway watchdog interrupted.*not a user cancellation/, reason);
  for (const reason of [undefined, 'user_stop', 'operator_abort']) assert.equal(cause({ aborted: true, reason }), 'User cancelled the active turn.');
  assert.match(cause({ aborted: true, reason: 'gateway_restart' }), /^Gateway restart interrupted/);
  draining = true;
  assert.match(cause({ aborted: true }), /^Gateway shutdown interrupted/);
}
function scenario(options: { persistent?: boolean; status?: string; expiresAt?: number; liveWaiter?: boolean; sessionId?: string; createdAt?: number; waits?: any[]; abortRequestedAt?: number; age?: number; approval?: 'waiting' | 'orphaned' } = {}) {
  const aborted: string[] = [];
  const stream = { active: true, runtimeId: 'runtime', sessionId: 'session', startedAt: options.age ? now - options.age : start, lastSemanticProgressAt: start, lastSemanticEvent: 'tool_call', blockingWaits: options.waits ?? [{ name: 'ask_prometheus_questions', startedAt: start }] };
  const card = { id: 'card', sessionId: options.sessionId ?? 'session', status: options.status ?? 'pending', createdAt: new Date(options.createdAt ?? start + 10).toISOString(), expiresAt: options.expiresAt ?? start + 24 * 60 * 60_000 };
  const reconcile = loadFunction('src/gateway/routes/chat.router.ts', 'reconcileMainChatExecutionOwners', {
    ...policy, Date, process: { memoryUsage: () => ({ rss: 1, heapUsed: 1, external: 1 }) }, console: { warn() {} },
    persistentTurnActive: (id: string) => options.persistent && id === 'runtime',
    pruneMainChatStreams() {}, mainChatStreams: new Map([['session', stream]]),
    getLiveRuntime: () => ({ id: 'runtime', status: 'running', abortRequestedAt: options.abortRequestedAt }),
    listActiveBackgroundIdsForSession: () => [], listLiveRuntimes: () => [],
    getApprovalQueue: () => ({ listPending: () => options.approval ? [{ id: 'approval', sessionId: 'session', status: 'pending', createdAt: new Date(start + 10).toISOString() }] : [], hasResolveCallback: () => options.approval === 'waiting' }),
    getPrometheusQuestionQueue: () => ({ listPending: () => [card], hasResolveCallback: () => options.liveWaiter !== false }),
    updateLiveRuntimeCheckpoint() {}, abortLiveRuntime: (_id: string, reason: string) => aborted.push(reason),
  });
  reconcile(now);
  return aborted;
}
assert.deepEqual(scenario({ waits: [], persistent: true }), [], 'active Persistent runtime survives both ordinary clocks');
assert.deepEqual(scenario(), [], 'live 24h question survives 7h age and semantic-stall clocks');
for (const invalid of [{ status: 'answered' }, { status: 'cancelled' }, { expiresAt: now }, { liveWaiter: false }, { sessionId: 'other' }, { createdAt: start - 1 }, { waits: [] }]) {
  assert.deepEqual(scenario(invalid), ['max_age_exceeded'], JSON.stringify(invalid));
  assert.deepEqual(scenario({ ...invalid, age: 30 * 60_000 }), ['semantic_progress_stall'], 'stall guard uses same live-card test');
}
assert.deepEqual(scenario({ waits: [{ name: 'await_prometheus_question_response', startedAt: now - 1000, args: { question_id: 'card' } }] }), [], 'exact resumed question');
assert.deepEqual(scenario({ waits: [{ name: 'request_browser_login', startedAt: start }] }), [], 'login is backed by a question card');
assert.deepEqual(scenario({ waits: [], approval: 'waiting' }), [], 'a turn waiting on an approval card is not aborted');
assert.deepEqual(scenario({ waits: [], approval: 'orphaned' }), ['max_age_exceeded'], 'an approval nothing waits on does not keep the turn alive');
assert.deepEqual(scenario({ abortRequestedAt: now - 1 }), [], 'explicit abort branch is not suppressed');
// What a stopped turn leaves for the next one to read must name the same cause as the visible message.
const saved = fs.readFileSync(path.resolve('src/gateway/routes/chat/pipeline/interactive-turn.ts'), 'utf8');
assert.match(saved, /userCancelled \? '\[Interrupted by user\]' : `\[Stopped by the gateway, not by the user\] \$\{abortCause\}`/);
const provenance = loadFunction('src/gateway/routes/chat/pipeline/restart-continuity.ts', 'describeRestartProvenance', { Date });
for (const reason of ['semantic_progress_stall', 'max_age_exceeded']) {
  const text = provenance({ checkpoint: { toolName: 'ask_prometheus_questions' }, interruptReason: reason, interruptedAt: Date.now() - 1000 });
  assert.match(text, /TURN WATCHDOG/);
  assert.doesNotMatch(text, /gateway process stopped|gateway was down/);
}
assert.match(provenance({ checkpoint: { toolName: 'gateway_restart' }, interruptReason: 'gateway_restart' }), /PLANNED/);
console.log('actual foreground watchdog + recovery provenance isolated regression passed');
