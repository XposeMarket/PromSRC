import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated data/workspace dirs so the real store is never touched.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-task-cancel-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

async function main() {
  // Load through require so the test and task-router share ONE runner module instance
  // (mixed import()/require can load background-task-runner twice and split its state).
  const taskStore: typeof import('./task-store') = require('./task-store');
  const router: typeof import('./task-router') = require('./task-router');
  const { BackgroundTaskRunner }: typeof import('./background-task-runner') = require('./background-task-runner');
  const mt: typeof import('../teams/managed-teams') = require('../teams/managed-teams');

  const sessionId = 'sess_cancel_terminal';
  const makeTask = (title: string) => taskStore.createTask({
    title,
    prompt: `${title} prompt`,
    sessionId,
    channel: 'web',
    plan: [{ index: 0, description: 'Do it', status: 'pending' } as any],
  } as any);

  // 1) Idle cancel: status failed immediately, never paused/user_pause.
  const idle = makeTask('idle cancel');
  const idleRes: any = await router.handleTaskControlAction(sessionId, { action: 'cancel', task_id: idle.id, confirm: true, note: 'stop it' });
  assert.equal(idleRes.success, true, 'idle cancel succeeds');
  const idleAfter = taskStore.loadTask(idle.id)!;
  assert.equal(idleAfter.status, 'failed', 'idle cancel is terminal failed');
  assert.notEqual(idleAfter.pauseReason, 'user_pause', 'idle cancel is not a resumable user_pause');
  assert.equal(idleAfter.finalSummary, 'Cancelled via task_control: stop it', 'cancel reason recorded as finalSummary');
  assert.equal(BackgroundTaskRunner.isRunning(idle.id), false, 'cancel starts no runner');

  // 2) Already terminal: cancel of a failed or complete task is a refused no-op.
  const terminalRes: any = await router.handleTaskControlAction(sessionId, { action: 'cancel', task_id: idle.id, confirm: true });
  assert.equal(terminalRes.success, false, 'cancel of failed task is refused');
  assert.equal(terminalRes.code, 'already_terminal');
  const idleAgain = taskStore.loadTask(idle.id)!;
  assert.equal(idleAgain.status, 'failed', 'terminal status unchanged');
  assert.equal(idleAgain.finalSummary, 'Cancelled via task_control: stop it', 'terminal summary unchanged');
  const done = makeTask('already complete');
  taskStore.updateTaskStatus(done.id, 'complete', { finalSummary: 'done' } as any);
  const doneRes: any = await router.handleTaskControlAction(sessionId, { action: 'cancel', task_id: done.id, confirm: true });
  assert.equal(doneRes.code, 'already_terminal', 'cancel of complete task is refused');
  assert.equal(taskStore.loadTask(done.id)!.status, 'complete', 'complete status unchanged');

  // 3) Pause still resumable: pause writes paused/user_pause (unchanged behaviour).
  const pausable = makeTask('pause me');
  const pauseRes: any = await router.handleTaskControlAction(sessionId, { action: 'pause', task_id: pausable.id, confirm: true });
  assert.equal(pauseRes.success, true, 'pause succeeds');
  const pausedAfter = taskStore.loadTask(pausable.id)!;
  assert.equal(pausedAfter.status, 'paused', 'pause writes paused');
  assert.equal(pausedAfter.pauseReason, 'user_pause', 'pause is user_pause (resumable)');

  // 4) Cancel of a paused task is terminal, not a pause.
  const pausedToCancel = makeTask('paused then cancelled');
  await router.handleTaskControlAction(sessionId, { action: 'pause', task_id: pausedToCancel.id });
  const cancelPaused: any = await router.handleTaskControlAction(sessionId, { action: 'cancel', task_id: pausedToCancel.id, confirm: true });
  assert.equal(cancelPaused.success, true, 'cancel of paused task succeeds');
  assert.equal(taskStore.loadTask(pausedToCancel.id)!.status, 'failed', 'cancel of paused task is failed');

  // 5) Running-cancel race through the real runner: cancel lands while a round is in
  //    flight; the runner's pause exit must not overwrite failed with paused.
  const runCancel = makeTask('running cancel');
  let cancelFired = false;
  const cancelRunner = new BackgroundTaskRunner(runCancel.id, (async () => {
    if (!cancelFired) {
      cancelFired = true;
      const res: any = await router.handleTaskControlAction(sessionId, { action: 'cancel', task_id: runCancel.id, confirm: true, note: 'mid-round' });
      assert.equal(res.success, true, 'cancel during a live round succeeds');
    }
    return { type: 'text', text: 'round output' } as any;
  }) as any, () => {}, null);
  await cancelRunner.start();
  assert.equal(cancelFired, true, 'runner executed a round');
  const runCancelAfter = taskStore.loadTask(runCancel.id)!;
  assert.equal(runCancelAfter.status, 'failed', 'running cancel stays failed after the runner exits, not paused');
  assert.equal(runCancelAfter.finalSummary, 'Cancelled via task_control: mid-round');
  assert.equal(BackgroundTaskRunner.isRunning(runCancel.id), false, 'runner released after cancel');

  // 6) Running-pause through the same runner path is still a resumable pause.
  const runPause = makeTask('running pause');
  let pauseFired = false;
  const pauseRunner = new BackgroundTaskRunner(runPause.id, (async () => {
    if (!pauseFired) {
      pauseFired = true;
      await router.handleTaskControlAction(sessionId, { action: 'pause', task_id: runPause.id });
    }
    return { type: 'text', text: 'round output' } as any;
  }) as any, () => {}, null);
  await pauseRunner.start();
  assert.equal(pauseFired, true, 'pause runner executed a round');
  const runPauseAfter = taskStore.loadTask(runPause.id)!;
  assert.equal(runPauseAfter.status, 'paused', 'running pause ends paused');
  assert.equal(runPauseAfter.pauseReason, 'user_pause', 'running pause stays resumable');

  // 6b) A pause cuts the reply off, so the round ends empty. That used to mark the task and
  //     its proposal failed. A task that pauses itself with a note is asking the user.
  const proposals: typeof import('../proposals/proposal-store') = require('../proposals/proposal-store');
  const runEmpty = async (title: string, control: (id: string) => Promise<unknown>) => {
    const proposal = proposals.createProposal({ type: 'general', priority: 'medium', title, summary: 's', details: 'd', affectedFiles: [], requiresBuild: false } as any);
    proposals.approveProposal(proposal.id);
    const task = makeTask(title);
    task.sessionId = `proposal_${proposal.id}`;
    task.proposalExecution = { proposalId: proposal.id, mode: 'action', buildRequired: false } as any;
    taskStore.saveTask(task);
    proposals.markProposalExecuting(proposal.id, task.id);
    const runner = new BackgroundTaskRunner(task.id, (async () => { await control(task.id); return { type: 'text', text: '' } as any; }) as any, () => {}, null);
    (runner as any)._preparePauseRecoveryMessage = async () => '';
    (runner as any)._deliverToChannel = async () => {};
    await runner.start();
    return { task: taskStore.loadTask(task.id)!, proposal: () => proposals.loadProposal(proposal.id)! };
  };
  const asked = await runEmpty('asks the user', (id) => router.handleTaskControlAction(`task_${id}`, { action: 'pause', task_id: id, note: 'Lock the plan before I build.' }));
  assert.equal(asked.task.status, 'awaiting_user_input');
  assert.equal(asked.task.pendingClarificationQuestion, 'Lock the plan before I build.');
  assert.equal(asked.proposal().status, 'executing', 'a paused proposal is not failed');
  const userPaused = await runEmpty('user pause', (id) => router.handleTaskControlAction('another_chat', { action: 'pause', task_id: id, note: 'hold on' }));
  assert.equal(userPaused.task.status, 'paused');
  assert.equal(userPaused.task.pauseReason, 'user_pause');
  const cancelled = await runEmpty('cancelled empty', (id) => router.handleTaskControlAction('another_chat', { action: 'cancel', task_id: id, confirm: true, note: 'no' }));
  assert.equal(cancelled.task.status, 'failed');
  assert.equal(cancelled.task.finalSummary, 'Cancelled via task_control: no');
  assert.equal(cancelled.proposal().status, 'failed');
  proposals.reopenFailedProposal(cancelled.proposal().id, 'someone_else');
  assert.equal(cancelled.proposal().status, 'failed', 'only its own task reopens a proposal');
  proposals.reopenFailedProposal(cancelled.proposal().id, cancelled.task.id);
  assert.equal(cancelled.proposal().status, 'executing');
  // The Restart button on desktop and mobile goes through HTTP and reopens only its own proposal.
  const tasksRouter: typeof import('../routes/tasks.router') = require('../routes/tasks.router');
  let finishRun!: () => void;
  const running = new Promise<void>((resolve) => { finishRun = resolve; });
  tasksRouter.initTasksRouter({ handleChat: async () => { await running; return { type: 'text', text: '' }; }, makeBroadcastForTask: () => () => {}, telegramChannel: null } as any);
  const restartRoute = (tasksRouter.router as any).stack.find((layer: any) => layer.route?.path === '/api/bg-tasks/:id/restart').route.stack.at(-1).handle;
  const restart = (id: string) => { let body: any; restartRoute({ params: { id }, body: {} }, { status() { return this; }, json(value: any) { body = value; } }); return body; };
  const owned = await runEmpty('restart over http', async () => {});
  assert.equal(owned.proposal().status, 'failed');
  const stranger = makeTask('unrelated task');
  stranger.proposalExecution = { proposalId: owned.proposal().id, mode: 'action', buildRequired: false } as any;
  taskStore.saveTask(stranger);
  taskStore.updateTaskStatus(stranger.id, 'failed');
  assert.equal(restart(stranger.id).success, true);
  assert.equal(owned.proposal().status, 'failed', 'another task cannot reopen it');
  assert.equal(restart(owned.task.id).success, true);
  assert.equal(owned.proposal().status, 'executing');
  proposals.markProposalExecuted(owned.proposal().id, 'done after restart');
  assert.equal(owned.proposal().status, 'executed');
  for (const id of [stranger.id, owned.task.id]) await router.handleTaskControlAction('another_chat', { action: 'cancel', task_id: id, confirm: true });
  finishRun();
  assert.equal((await runEmpty('really empty', async () => {})).proposal().status, 'failed', 'a genuinely empty reply still fails');

  // 7) No automatic resurrection. A cancelled task is `failed`, so (like any failed task)
  //    findBlockedTaskForSession may surface it as blocked/attention context. That lookup
  //    is read-only: the task stays failed with no runner until the user explicitly
  //    resumes/reruns it (a new attempt). user_pause tasks stay excluded.
  const blocked = router.findBlockedTaskForSession(sessionId);
  assert.ok(!blocked || blocked.pauseReason !== 'user_pause', 'a user_pause task is not a blocked candidate');
  for (const id of [idle.id, pausedToCancel.id, runCancel.id]) {
    const t = taskStore.loadTask(id)!;
    assert.equal(t.status, 'failed', `cancelled task ${id} not resurrected by lookup`);
    assert.equal(BackgroundTaskRunner.isRunning(id), false, `cancelled task ${id} has no runner`);
  }
  // A non-intent follow-up does not touch the cancelled task.
  // (It may return a read-only status message; it must not resume/rerun anything.)
  const noIntent = await router.tryHandleBlockedTaskFollowup(sessionId, 'thanks, looks good');
  assert.ok(!/^(Resuming|Rerunning)/.test(String(noIntent || '')), 'plain follow-up does not resume/rerun a cancelled task');
  assert.equal(BackgroundTaskRunner.isRunning(runCancel.id), false, 'plain follow-up starts no runner');
  assert.equal(taskStore.loadTask(runCancel.id)!.status, 'failed', 'plain follow-up leaves cancelled task failed');

  // 8) Team dispatch reconcile: a running dispatch whose task was cancelled (failed) is
  //    settled; a dispatch whose task is paused/user_pause is NOT settled.
  const now = Date.now();
  const store = mt.loadManagedTeamStore();
  store.teams.push({
    id: 'team_cancel', name: 'Cancel', subagentIds: [], managerAgentId: 'team_cancel_manager',
    purpose: 'p', currentFocus: 'g', teamChat: [], runHistory: [], createdAt: now, updatedAt: now,
    roomState: {
      purpose: 'p', runGoal: 'g', roomMessages: [], managerInbox: [], memberStates: {}, sharedArtifacts: [],
      dispatches: [
        { id: 'd_cancelled', agentId: 'a', agentName: 'A', taskSummary: 'x', status: 'running', taskId: runCancel.id, createdAt: now - 60_000 },
        { id: 'd_paused', agentId: 'a', agentName: 'A', taskSummary: 'x', status: 'running', taskId: pausable.id, createdAt: now - 60_000 },
      ],
    },
  } as any);
  mt.saveManagedTeamStore(store);
  const fixed = mt.reconcileStaleTeamDispatches(now, (id) => taskStore.loadTask(id));
  assert.equal(fixed, 1, 'exactly one dispatch settled');
  const team = mt.loadManagedTeamStore().teams.find((t: any) => t.id === 'team_cancel')!;
  const byId = Object.fromEntries((team.roomState!.dispatches as any[]).map((d) => [d.id, d]));
  assert.equal(byId.d_cancelled.status, 'failed', 'cancelled task dispatch settles failed');
  assert.equal(byId.d_paused.status, 'running', 'paused/user_pause dispatch is not settled');

  const makeRunner = (id: string) => new BackgroundTaskRunner(id, (async () => assert.fail('unexpected model call')) as any, () => {}, null);
  const original = makeTask('blocked original');
  taskStore.updateTaskStatus(original.id, 'paused');
  const beforeHandoff = taskStore.loadTask(original.id);
  const repair = makeTask('repair handoff');
  repair.status = 'running';
  repair.proposalExecution = { mode: 'dev_src_self_edit_repair', projectRoot: root, buildRequired: false,
    repairContext: { resumeOriginalTaskId: original.id } };
  taskStore.saveTask(repair);
  const handoff = (makeRunner(repair.id) as any)._finalizeDevSrcSelfEditRepairHandoff(repair, 'verified');
  BackgroundTaskRunner.cancelTask(repair.id, 'cancel during router import');
  assert.deepEqual(await handoff, { handled: true, ok: false });
  assert.deepEqual(taskStore.loadTask(original.id), beforeHandoff, 'cancelled repair must not mutate original');

  const setup = makeTask('setup failed');
  const broken = makeRunner(setup.id);
  (broken as any)._startRegistered = async () => { throw new Error('setup failed'); };
  await assert.rejects(broken.start(), /setup failed/);
  assert.equal(BackgroundTaskRunner.isRunning(setup.id), false);

  for (const stage of ['repair', 'promotion']) {
    const task = makeTask(`stop during ${stage}`);
    task.currentStepIndex = task.plan.length;
    taskStore.saveTask(task);
    const runner = makeRunner(task.id);
    let promotions = 0;
    (runner as any)._finalizeDevSrcSelfEditRepairHandoff = async () => {
      if (stage === 'repair') BackgroundTaskRunner.cancelTask(task.id, stage);
      return { handled: false };
    };
    (runner as any)._finalizeDevSrcSelfEditPromotion = async () => {
      promotions++;
      BackgroundTaskRunner.cancelTask(task.id, stage);
      return { ok: true };
    };
    await runner.start();
    assert.equal(promotions, stage === 'repair' ? 0 : 1);
    assert.equal(taskStore.loadTask(task.id)?.status, 'failed');
    assert.equal(taskStore.loadTask(task.id)?.finalSummary, stage);
    assert.equal(BackgroundTaskRunner.isRunning(task.id), false);
  }
  console.log('task-cancel-terminal regression: PASS');
}

main().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});
