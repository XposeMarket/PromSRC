import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Storage is redirected through env BEFORE any gateway module loads:
// session.ts resolves SESSION_DIR once at import time, so patching
// getConfigDir afterwards wrote these test sessions into the real store.
function assertStrictlyInside(child: string, root: string, label: string): void {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  assert.ok(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)), `${label} escaped the temp root: ${child}`);
}

async function main(): Promise<void> {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-stop-recovery-'));
const previousData = process.env.PROMETHEUS_DATA_DIR;
const previousWorkspace = process.env.PROMETHEUS_WORKSPACE_DIR;
process.env.PROMETHEUS_DATA_DIR = dir;
process.env.PROMETHEUS_WORKSPACE_DIR = dir;
const sessionId = `goal-stop-${Date.now()}`;
try {
  const { getConfig } = await import('../config/config');
  // require(): tsx import() can give this file and the gateway separate registry instances.
  // session before main-chat-goals: the two import each other, and loading
  // main-chat-goals first leaves it with an unfinished session binding.
  const { getMainChatGoal, updateMainChatGoal, flushSession, getSessionStorageDirectory, addMessage, listMainChatGoalRecords } = require('./session') as typeof import('./session');
  const { handleMainChatGoalCommand, finalizeMainChatGoalCrashRecovery, canAutomaticallyResumeMainChatGoal, recordActiveMainChatGoalsInterruptedForRestart } = require('./main-chat-goals') as typeof import('./main-chat-goals');
  const { registerLiveRuntime, finishLiveRuntime, upsertRemoteLiveRuntime, dropRemoteLiveRuntimesForHost } = require('./live-runtime-registry') as typeof import('./live-runtime-registry');
  const { MainChatTimerRunner } = require('./timers/timer-runner') as typeof import('./timers/timer-runner');
  const { listMainChatTimers, updateMainChatTimer } = require('./timers/timer-store') as typeof import('./timers/timer-store');
  const { createMainChatTimer } = require('./timers/timer-create') as typeof import('./timers/timer-create');
  // Isolation guard, checked BEFORE the first goal/session write: the store
  // session.ts captured at import must be exactly <temp config dir>/sessions.
  // Exact comparison (not startsWith) so a sibling like <tmp>-other fails, and
  // session.ts's cwd fallback (config error at import) fails too.
  const configDir = path.resolve(getConfig().getConfigDir());
  assertStrictlyInside(configDir, dir, 'config dir');
  const sessionDir = path.resolve(getSessionStorageDirectory());
  assert.equal(sessionDir, path.join(configDir, 'sessions'), `session dir is not the isolated temp store: ${sessionDir}`);

  const started = handleMainChatGoalCommand(sessionId, '/goal Verify the pending changes');
  assert.equal(started.goal?.status, 'active');
  assert.equal(started.goal?.persistentDeadlineAt, undefined, 'No silent Persistent opt-in');
  const boundedId = `${sessionId}-bounded`;
  const bounded = handleMainChatGoalCommand(boundedId, '/goal Verify the tests but stop after 10 minutes.', 'manual', 60).goal!;
  assert.equal(bounded.persistentDeadlineAt, bounded.createdAt + 600_000);
  handleMainChatGoalCommand(boundedId, '/goal pause');
  assert.equal(handleMainChatGoalCommand(boundedId, '/goal resume').goal?.persistentDeadlineAt, bounded.persistentDeadlineAt);
  const shortened = handleMainChatGoalCommand(boundedId, '/goal revise Check results (stop after 1 minute).').goal!;
  assert.ok(shortened.persistentDeadlineAt! < bounded.persistentDeadlineAt!);
  assert.equal(handleMainChatGoalCommand(boundedId, '/goal revise Check more. Stop after 2 hours.').goal?.persistentDeadlineAt, shortened.persistentDeadlineAt);
  handleMainChatGoalCommand(boundedId, '/goal clear');
  const perf = handleMainChatGoalCommand(boundedId, '/goal Optimize the API so p95 responds within 2 seconds', 'manual', 60).goal!;
  assert.equal(perf.persistentDeadlineAt, perf.createdAt + 3_600_000);
  handleMainChatGoalCommand(boundedId, '/goal clear');
  const runtimeId = registerLiveRuntime({ kind: 'main_chat_goal', sessionId, label: 'Regression goal', abortSignal: { aborted: false } });
  const continuation = createMainChatTimer({ sessionId, instruction: 'Verify the pending changes', fromGoalTurn: true, dueAt: new Date(0) });
  assert.equal(continuation.origin?.goalId, started.goal!.id, 'Goal runtime timers must get durable ownership automatically');
  finishLiveRuntime(runtimeId);
  const reminder = createMainChatTimer({ sessionId, instruction: 'Drink water', dueAt: new Date(0) });
  updateMainChatGoal(sessionId, goal => ({ ...goal!, restartCheckpoint: { phase: 'boot_finalized', reason: 'gateway_restart', createdAt: Date.now(), turnNumber: 1 } as any }));
  handleMainChatGoalCommand(sessionId, '/goal pause Stop right now');
  const timers = listMainChatTimers({ sessionId, includeDone: true });
  assert.equal(timers.find(timer => timer.id === continuation.id)?.status, 'cancelled', 'User stop must cancel goal continuation timer');
  assert.equal(timers.find(timer => timer.id === reminder.id)?.status, 'pending', 'Ordinary reminder must survive');
  updateMainChatTimer(continuation.id, { status: 'completed' });
  assert.equal(listMainChatTimers({ sessionId, includeDone: true }).find(timer => timer.id === continuation.id)?.status, 'cancelled', 'Late completion must not undo cancellation');
  assert.ok(getMainChatGoal(sessionId)?.userStoppedAt, 'Stop must survive normalization');
  flushSession(sessionId);
  assert.equal(canAutomaticallyResumeMainChatGoal(getMainChatGoal(sessionId)), false);
  finalizeMainChatGoalCrashRecovery(sessionId);
  assert.equal(getMainChatGoal(sessionId)?.status, 'paused', 'Crash recovery must not overwrite user stop');
  assert.equal(canAutomaticallyResumeMainChatGoal(getMainChatGoal(sessionId)), false);
  let fired = 0;
  const runner = new MainChatTimerRunner({ runInteractiveTurn: async () => { fired++; return { type: 'text', text: 'ok' }; } });
  const stale = createMainChatTimer({ sessionId, instruction: 'Verify stale work', dueAt: new Date(0), origin: { goalId: started.goal!.id } });
  await (runner as any).fireTimer(stale);
  assert.equal(fired, 0, 'Stopped goal timer must not invoke a turn');
  await (runner as any).fireTimer(reminder);
  assert.equal(fired, 1, 'Ordinary reminder must still fire');
  const resumed = handleMainChatGoalCommand(sessionId, '/goal resume');
  assert.equal(resumed.goal?.status, 'active', 'Explicit resume must work');
  assert.equal(resumed.goal?.userStoppedAt, undefined);
  assert.equal(canAutomaticallyResumeMainChatGoal(resumed.goal), true);
  const newTimer = createMainChatTimer({ sessionId, instruction: 'Verify resumed work', dueAt: new Date(0), origin: { goalId: started.goal!.id } });
  await (runner as any).fireTimer(newTimer);
  assert.equal(fired, 2, 'Explicit resume permits new continuation timer');
  flushSession(sessionId);

  // A restart leaves a goal alone while its turn still runs on a previous gateway.
  addMessage(sessionId, { role: 'user', content: 'Verify the pending changes', timestamp: Date.now() } as any);
  flushSession(sessionId);
  assert.ok(listMainChatGoalRecords({ includeHistory: false }).some((goal) => goal.sessionId === sessionId && goal.status === 'active'));
  upsertRemoteLiveRuntime(4242, { id: 'rt_goal', kind: 'main_chat_goal', label: 'Goal', sessionId, startedAt: 1, status: 'running' });
  assert.deepEqual(recordActiveMainChatGoalsInterruptedForRestart(), []);
  assert.equal(getMainChatGoal(sessionId)?.status, 'active');
  dropRemoteLiveRuntimesForHost(4242);
  assert.deepEqual(recordActiveMainChatGoalsInterruptedForRestart(), [sessionId], 'an unhosted active goal is still checkpointed');

  // Post-flush: the session file landed in the isolated store, and the store did not move.
  assert.equal(path.resolve(getSessionStorageDirectory()), sessionDir, 'session dir changed during the test');
  assert.ok(fs.existsSync(path.join(sessionDir, `${sessionId}.json`)), 'test session must be written to the temp store');
  console.log('goal-stop-recovery regression PASS');
} finally {
  if (previousData === undefined) delete process.env.PROMETHEUS_DATA_DIR; else process.env.PROMETHEUS_DATA_DIR = previousData;
  if (previousWorkspace === undefined) delete process.env.PROMETHEUS_WORKSPACE_DIR; else process.env.PROMETHEUS_WORKSPACE_DIR = previousWorkspace;
  fs.rmSync(dir, { recursive: true, force: true });
}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
