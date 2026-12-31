import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Real session store, goal runner, restart checkpoints and leases. No live gateway/model.
const root = process.env.GOAL_TEST_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'goal-empty-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.env.PROMETHEUS_APP_ROOT = root;
/** The gateway that took over, as its own process on the same data. */
async function replacement(sid: string) {
  const session: typeof import('./session') = require('./session');
  const goals: typeof import('./main-chat-goals') = require('./main-chat-goals');
  const runner: typeof import('./routes/chat/pipeline/goal-runner') = require('./routes/chat/pipeline/goal-runner');
  let turns = 0;
  await new Promise<void>(resolve => {
    runner.configureGoalRunnerDependencies({ activeMainChatGoalRuns: new Set<string>(),
      broadcastMainChatGoalState: (_: string, event: string) => { if (event === 'runner_idle') resolve(); },
      runInteractiveTurn: async (prompt: string) => { turns++; assert.match(prompt, /receipt-77/); goals.handleMainChatGoalCommand(sid, '/goal done'); return { type: 'execute', text: 'done' }; },
      attachRuntimeProcessEntriesToLatestAssistant: () => {}, delayMs: async () => {} } as any);
    assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), [sid]);
    assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  });
  assert.equal(turns, 1);
  assert.ok(session.flushSession(sid));
}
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
      broadcastMainChatGoalState: (_: string, event: string, data: any) => { events.push({ event, data }); if (event === 'runner_idle') idle(); if (event === 'handed_over') setTimeout(idle, 50); },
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
  // The user wrote before the restarted gateway could resume: boot leaves the Goal alone, the end of their turn revives it.
  reset();
  goals.recordMainChatGoalInterruptedForRestart(sid, 'gateway_crash', Date.now() - 1000);
  goals.finalizeMainChatGoalCrashRecovery(sid);
  insert('manual');
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  assert.equal(goals.snapshotMainChatGoal(sid)?.status, 'restarting');
  assert.match(goals.buildMainChatGoalUserTurnContext(goals.snapshotMainChatGoal(sid)), /Status: active[\s\S]*continues by itself/);
  const old = goals.snapshotMainChatGoal(sid)!;
  assert.equal(goals.canReviveInterruptedMainChatGoal({ ...old, restartCheckpoint: { ...old.restartCheckpoint!, createdAt: Date.now() - 2 * 86_400_000 } }), false);
  // Boot and post-turn recovery share one rule: off means off, and a day-old interruption stays put even if the user wrote since.
  const config = require('../config/config').getConfig().getConfig();
  const checkpointAge = (ms: number) => session.setMainChatGoal(sid, { ...old, updatedAt: Date.now(), restartCheckpoint: { ...old.restartCheckpoint!, createdAt: Date.now() - ms } });
  session.getSession(sid).history = [];
  config.session = { ...(config.session || {}), mainChatGoals: { autoResumeOnRestart: false } };
  assert.equal(goals.canReviveInterruptedMainChatGoal(old), false);
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  config.session.mainChatGoals = {};
  checkpointAge(25 * 3_600_000);
  assert.equal(goals.canReviveInterruptedMainChatGoal(goals.snapshotMainChatGoal(sid)), false);
  assert.deepEqual(runner.resumeMainChatGoalsInterruptedForRestart([sid]), []);
  checkpointAge(3_600_000);
  let revived!: () => void;
  const idle = new Promise<void>(resolve => { revived = resolve; });
  let revivedTurns = 0;
  runner.configureGoalRunnerDependencies({ activeMainChatGoalRuns: active,
    broadcastMainChatGoalState: (_: string, event: string) => { if (event === 'runner_idle') revived(); },
    runInteractiveTurn: async () => { revivedTurns++; goals.handleMainChatGoalCommand(sid, '/goal done'); return progress; },
    attachRuntimeProcessEntriesToLatestAssistant: () => {}, delayMs: async () => {} } as any);
  const keepAlive = setInterval(() => {}, 100);
  runner.continueMainChatGoalAfterUserTurn(sid);
  await idle;
  clearInterval(keepAlive);
  assert.equal(revivedTurns, 1);
  goals.handleMainChatGoalCommand(sid, '/goal pause');
  // Prompt content: who wrote a message decides, not how it looks. Recovery notes last one working turn.
  reset();
  goals.recordMainChatGoalRequirement(sid, '[thread reply] is the label I want on the page', 'user_message');
  goals.recordMainChatGoalRequirement(sid, 'Also export a PDF', 'user_message');
  goals.recordMainChatGoalRuntimeFailure(sid, initial.id, 'boom');
  assert.match(goals.buildMainChatGoalContinuationPrompt(goals.snapshotMainChatGoal(sid)!), /recoverable runtime[\s\S]*/);
  goals.recordMainChatGoalContinuationBoundary(sid, initial.id, { successfulToolCalls: 1, meaningfulToolCalls: 1, failedToolCalls: 0 });
  const next = goals.buildMainChatGoalContinuationPrompt(goals.snapshotMainChatGoal(sid)!);
  assert.match(next, /Also export a PDF/);
  assert.match(next, /\[thread reply\] is the label I want/, 'the user can type receipt-looking text');
  assert.match(fs.readFileSync(path.join(__dirname, 'routes/chat/pipeline/interactive-turn.ts'), 'utf8'), /if \(turnOrigin\.channel !== 'system' &&[^\n]*\n\s*const activeGoal/, 'automation never adds requirements');
  assert.doesNotMatch(next, /recoverable runtime/);
  // What the owner asks for from the new gateway while the turn still runs here holds when that turn saves.
  for (const [command, turns, status] of [['/goal pause', 1, 'paused'], ['/goal revise Verify invoices', 2, 'done']] as const) {
    reset();
    const told = await run(n => {
      if (n === 1) runner.runForwardedMainChatGoalCommand(sid, command);
      else goals.handleMainChatGoalCommand(sid, '/goal done');
      return progress;
    });
    assert.equal(told.prompts.length, turns, command);
    assert.equal(told.state.status, status, command);
  }
  // After a restart this process only finishes its running turn: the Goal moves to the new gateway, once, or stays when none answers.
  const broadcaster: typeof import('./comms/broadcaster') = require('./comms/broadcaster');
  const bridge: typeof import('./runtime/gateway-handoff-bridge') = require('./runtime/gateway-handoff-bridge');
  const { GatewayHandoffClient } = require('./runtime/gateway-handoff-client') as typeof import('./runtime/gateway-handoff-client');
  const onDisk = () => JSON.parse(fs.readFileSync(path.join(require('../config/config').getConfig().getConfigDir(), 'sessions', `${sid}.json`), 'utf8')).mainChatGoal;
  reset();
  process.env.PROMETHEUS_GATEWAY_HANDOFF_GOAL_WAIT_MS = '50';
  const drain = () => bridge.beginGatewayHandoffHost({ reason: 'test' });
  let host: Awaited<ReturnType<typeof drain>>;
  let free = 0;
  const watchOwner = () => { if (!registry.listLiveRuntimes().some((r: any) => r.sessionId === sid && r.status === 'running')) free++; };
  const alone = await run(async n => {
    if (n === 1) { host = await drain(); setTimeout(watchOwner, 5); setTimeout(watchOwner, 30); return progress; }
    goals.handleMainChatGoalCommand(sid, '/goal done');
    return progress;
  });
  assert.equal(free, 0, 'the chat never looks free between the turn and the handover');
  assert.deepEqual(alone.delays, [], 'no pause and no summary while this process may exit');
  assert.equal(alone.prompts.length, 2, 'no new gateway answered: the Goal goes on here');
  // Stop while it waits for the new gateway is still the owner's stop; a watchdog is not.
  process.env.PROMETHEUS_GATEWAY_HANDOFF_GOAL_WAIT_MS = '400';
  reset();
  setTimeout(() => registry.abortLiveRuntime(registry.listLiveRuntimes().find((r: any) => r.sessionId === sid).id, 'operator_abort'), 100);
  const stopped = await run(() => progress);
  assert.equal(stopped.prompts.length, 0);
  assert.equal(stopped.state.status, 'paused');
  assert.equal(stopped.events.at(-1).event, 'runner_idle');
  process.env.PROMETHEUS_GATEWAY_HANDOFF_GOAL_WAIT_MS = '10000';
  const seen: string[] = [];
  const client = new GatewayHandoffClient({
    manifest: { version: 1, hostPid: process.pid, processStartedAt: 1, socketPath: host!.socketPath, startedAt: 1, reason: 'test', runtimeIds: [] },
    adapter: { syncHostRuntimes: () => {}, upsertHostRuntime: () => {}, deleteHostRuntime: () => {}, hostDrained: () => {}, hostLost: () => {}, log: () => {},
      broadcast: () => {}, sessionFlushed: (id: string) => { seen.push(`${id}:${onDisk().status}`); } } as any,
  });
  assert.ok(await client.connect());
  reset();
  const moved = await run(() => progress);
  assert.equal(moved.prompts.length, 0, 'a gateway that is ending starts no new Goal turn');
  assert.equal(onDisk().status, 'restarting');
  assert.equal(moved.events.at(-1).event, 'handed_over', 'nothing after it: the chat must not look idle');
  assert.equal(registry.listLiveRuntimes().some((r: any) => r.sessionId === sid), false);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(seen.includes(`${sid}:restarting`), 'saved before the new gateway is told');
  const child = require('node:child_process').spawnSync(process.execPath, [...process.execArgv, __filename, sid], { env: { ...process.env, GOAL_TEST_ROOT: root }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(onDisk().status, 'done');
  client.close();
  host!.stop();
  assert.ok(broadcaster.isGatewayDraining());
  console.log('Goal empty recovery: worker + steer, progress, backoff, exhaustion, manual/lease/wait guards and restart passed');
}
const timeout = setTimeout(() => { console.error('runner stalled'); process.exit(1); }, 60000);
(process.env.GOAL_TEST_ROOT ? replacement(process.argv.at(-1)!) : main().then(() => fs.rmSync(root, { recursive: true, force: true }))).then(() => { clearTimeout(timeout); process.exit(0); }, err => { console.error(err); process.exit(1); });
