import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Real session store, goal runner, restart checkpoints and leases. No live gateway/model.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-empty-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_APP_ROOT = root;
async function main() {
  const session: typeof import('./session') = require('./session');
  const goals: typeof import('./main-chat-goals') = require('./main-chat-goals');
  const runner: typeof import('./routes/chat/pipeline/goal-runner') = require('./routes/chat/pipeline/goal-runner');
  const { mainChatTurnCoordinator: leases } = require('./chat/turn-coordinator');
  const questions = require('./prometheus-questions').getPrometheusQuestionQueue();
  const approvals = require('./verification-flow').getApprovalQueue();
  const active = new Set<string>();
  let wait = '';
  questions.listPending = () => wait === 'question' ? [{ sessionId: sid } as any] : [];
  approvals.listPending = () => wait === 'approval' ? [{ sessionId: sid } as any] : [];
  const sid = 'mobile_test_empty';
  const now = Date.now();
  const initial = goals.handleMainChatGoalCommand(sid, '/goal Finish the report').goal!;
  const plan: any = { id: 'stable', source: 'declared', status: 'in_progress', turnNumber: 1, activeIndex: 1, startedAt: now, updatedAt: now,
    steps: [{ id: 'a', text: 'Write report', note: 'receipt-77', status: 'done' }, { id: 'b', text: 'Verify report', status: 'in_progress' }] };
  function reset() {
    wait = '';
    session.getSession(sid).history = [];
    session.setMainChatGoal(sid, { ...initial, turnPlans: [plan] });
  }
  function insert(kind: string) {
    session.getSession(sid).history.push({ role: 'user', timestamp: Date.now() + 1, content: '[BACKGROUND AGENT RESULT]',
      ...(kind === 'worker' ? { messageKind: 'background_agent_result' } : kind === 'steer' ? { channelLabel: 'steer', workflowPart: 'interruption' } : {}) } as any);
  }
  const empty = { type: 'execute', text: 'partial digest', terminalFailure: 'missing_final', emptyResponseExhausted: true };
  const progress = { type: 'execute', text: 'progress', toolResults: [{ name: 'workspace_edit', result: 'receipt-77' }] };
  async function run(answer: (n: number) => any, during: () => void = () => {}, boot = false) {
    const prompts: string[] = [], delays: number[] = [], events: any[] = [];
    let idle!: () => void;
    const done = new Promise<void>(resolve => { idle = resolve; });
    runner.configureGoalRunnerDependencies({ activeMainChatGoalRuns: active,
      broadcastMainChatGoalState: (_: string, event: string, data: any) => { events.push({ event, data }); if (event === 'runner_idle') idle(); },
      runInteractiveTurn: async (prompt: string) => {
        prompts.push(prompt);
        if (prompts.length > 5) throw new Error('runaway continuation');
        return answer(prompts.length);
      },
      attachRuntimeProcessEntriesToLatestAssistant: () => {},
      delayMs: async (ms: number) => { delays.push(ms); during(); },
    } as any);
    if (boot) {
      assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid, sid]), [sid]);
      assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
    } else runner.startMainChatGoalRunner(sid);
    runner.startMainChatGoalRunner(sid, 'duplicate');
    await done;
    assert.equal(active.size, 0);
    return { prompts, delays, events, state: goals.snapshotMainChatGoal(sid)! };
  }
  reset();
  for (const source of ['goal_action:resume', 'post_user_turn']) {
    reset();
    const wake = await run(n => {
      if (n === 1) return empty;
      goals.handleMainChatGoalCommand(sid, '/goal done');
      return progress;
    }, () => {
      if (source === 'post_user_turn') insert('manual');
      else { goals.handleMainChatGoalCommand(sid, '/goal pause'); goals.handleMainChatGoalCommand(sid, '/goal resume'); }
      runner.startMainChatGoalRunner(sid, source);
      runner.startMainChatGoalRunner(sid, source);
    });
    assert.equal(wake.prompts.length, 2);
    assert.equal(wake.state.status, 'done');
  }
  reset();
  const recovered = await run(n => {
    if (n === 1) { insert('worker'); insert('steer'); return { ...progress, ...empty }; }
    goals.handleMainChatGoalCommand(sid, '/goal done');
    return progress;
  });
  assert.equal(recovered.prompts.length, 2);
  assert.match(recovered.prompts[1], /receipt-77/);
  assert.match(recovered.prompts[1], /Never replay completed writes/);
  assert.equal(recovered.state.status, 'done');
  reset();
  const normal = await run(n => {
    insert('worker');
    if (n === 1) return { toolResults: [{ name: 'declare_plan' }] };
    if (n === 2) return { toolResults: [{ name: 'workspace_run', error: true }] };
    if (n === 3) return progress;
    goals.handleMainChatGoalCommand(sid, '/goal pause');
    return progress;
  });
  assert.deepEqual(normal.delays, [350, 350, 350]);
  assert.match(normal.prompts[2], /No measurable progress \(2\//);
  assert.equal(normal.state.consecutiveNoProgressTurns, 0);
  const revised = goals.handleMainChatGoalCommand(sid, '/goal revise Verify invoices').goal!;
  assert.ok(goals.canAutomaticallyResumeMainChatGoal(revised));
  assert.equal(revised.pauseStartedAt, undefined);
  assert.doesNotMatch(goals.buildMainChatGoalContinuationPrompt(revised), /Finish the report/);
  const limit = goals.resolveMainChatGoalPolicy().maxNoProgressTurns;
  for (let i = 1; i <= limit; i++) {
    const boundary = goals.recordMainChatGoalContinuationBoundary(sid, revised.id, { successfulToolCalls: 0, meaningfulToolCalls: 0, failedToolCalls: 0 });
    assert.equal(boundary.shouldContinue, i < limit);
    assert.equal(boundary.goal?.consecutiveNoProgressTurns, i);
  }
  assert.equal(goals.snapshotMainChatGoal(sid)?.pausedReason, 'no_measurable_progress');
  assert.equal(goals.handleMainChatGoalCommand(sid, '/goal resume').goal?.consecutiveNoProgressTurns, 0);
  const registry = require('./live-runtime-registry');
  for (const reason of ['semantic_progress_stall', 'max_age_exceeded', 'operator_abort', 'provider_failure']) {
    reset();
    const result = await run(n => {
      if (n === 1) {
        if (reason === 'provider_failure') return { ...progress, terminalFailure: reason };
        const runtime = registry.listLiveRuntimes().find((r: any) => r.sessionId === sid);
        registry.abortLiveRuntime(runtime.id, reason);
        if (reason === 'max_age_exceeded') throw new Error('aborted');
        return progress;
      }
      goals.handleMainChatGoalCommand(sid, '/goal done');
      return progress;
    });
    assert.deepEqual(result.delays, reason === 'operator_abort' ? [] : [1500], reason);
    assert.equal(result.state.status, reason === 'operator_abort' ? 'paused' : 'done');
    if (result.prompts[1]) assert.match(result.prompts[1], /Never replay completed writes/);
  }
  reset();
  const exhausted = await run(() => empty);
  assert.deepEqual(exhausted.delays, [1500, 3000]);
  assert.equal(exhausted.state.status, 'failed');
  assert.match(goals.handleMainChatGoalCommand(sid, '/goal status').message, /recovery exhausted/);
  assert.equal(exhausted.events.at(-2).event, 'runtime_failure');
  assert.equal(exhausted.state.turnsUsed, 0);
  assert.equal(goals.handleMainChatGoalCommand(sid, '/goal resume').goal?.consecutiveRuntimeFailures, 0);
  for (const action of ['manual', 'pause', 'done', 'blocked', 'clear', 'replacement', 'question', 'approval', 'lease']) {
    reset();
    const check = await run(() => empty, () => {
      if (action === 'manual') { insert('manual'); for (let i = 0; i < 30; i++) insert('worker'); }
      else if (action === 'lease') leases.tryAcquire(sid);
      else if (action === 'question' || action === 'approval') wait = action;
      else if (action === 'blocked') session.setMainChatGoal(sid, { ...initial, status: 'blocked' });
      else if (action === 'replacement') session.setMainChatGoal(sid, { ...initial, id: 'replacement' });
      else goals.handleMainChatGoalCommand(sid, `/goal ${action}`);
    });
    assert.equal(check.prompts.length, 1, action);
    if (leases.isActive(sid)) leases.release(leases.getActive(sid)!);
  }
  reset();
  const usage = await run(() => ({ ...empty, usageLimitPaused: true }));
  assert.equal(usage.delays.length, 0);
  assert.equal(usage.state.pausedReason, 'usage_limit');
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  reset();
  const interrupted = await run(() => empty, () => { goals.recordMainChatGoalInterruptedForRestart(sid, 'gateway_crash'); });
  assert.equal(interrupted.state.status, 'restarting');
  assert.equal(interrupted.state.consecutiveRuntimeFailures, 1);
  goals.finalizeMainChatGoalCrashRecovery(sid);
  assert.ok(session.flushSession(sid));
  assert.ok(session.evictSessionFromCache(sid));
  assert.equal(goals.snapshotMainChatGoal(sid)?.consecutiveRuntimeFailures, 1);
  wait = 'approval';
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  wait = '';
  const resumed = await run(() => empty, undefined, true);
  assert.match(resumed.prompts[0], /receipt-77/);
  assert.deepEqual(resumed.delays, [3000]);
  assert.equal(resumed.state.status, 'failed');
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  console.log('Goal empty recovery: worker + steer, progress, backoff, exhaustion, manual/lease/wait guards and restart passed');
}
const timeout = setTimeout(() => { console.error('runner stalled'); process.exit(1); }, 60000);
main().then(() => { clearTimeout(timeout); fs.rmSync(root, { recursive: true, force: true }); process.exit(0); }, err => { console.error(err); process.exit(1); });
