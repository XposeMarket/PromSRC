/**
 * Regression: background tasks must not pause themselves, or be paused by chat,
 * when nothing is actually wrong (PR Steward first live run, 2026-12-01).
 *  1. A round's inactivity watchdog covers a running tool's own bound, so a
 *     bounded long call (workspace_run wait timeout_ms:300000, a slow command)
 *     is not killed at 120s and counted as a failed attempt. Unrelated results
 *     and late results from a timed-out attempt cannot shorten or rearm it.
 *  2. Only an actual command (stop/cancel/resume/retry/restart issued by the
 *     person) acts on a blocked task. Questions, quotes, descriptions and pasted
 *     plans go to the conversation, and the task state stays untouched.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-false-pause-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  // ---- 1a. window sizing ----
  const win = await import('./round-activity-window');
  const base = 120_000;
  const grace = win.ROUND_TOOL_GRACE_MS;
  const size = (args: unknown, b = base) => win.resolveToolCallRoundWindowMs(args, b);
  assert.equal(size({ action: 'wait', runId: 'run_x', timeout_ms: 300_000 }), 300_000 + grace);
  assert.equal(size({ action: 'run', command: 'git log' }), win.UNDECLARED_TOOL_BOUND_MS + grace, 'undeclared bound = usual 120s tool default');
  assert.equal(size({ action: 'run', command: 'git log' }, 10_000), win.UNDECLARED_TOOL_BOUND_MS + grace, 'a small configured base still covers a default 120s command');
  assert.equal(size({ action: 'wait', wait_ms: 600_000 }), 600_000 + grace);
  assert.equal(size({ action: 'run_now', wait_seconds: 400 }), 400_000 + grace);
  assert.equal(size({ name: 'connector_x', arguments: { timeout_ms: 240_000 } }), 240_000 + grace);
  assert.equal(size({ timeout_ms: 36_000_000 }), win.ROUND_TOOL_WINDOW_CAP_MS + grace);
  assert.equal(size({ timeout_ms: 'soon' }), win.UNDECLARED_TOOL_BOUND_MS + grace);
  assert.equal(size(undefined), win.UNDECLARED_TOOL_BOUND_MS + grace);
  assert.equal(size({ timeout_ms: 5_000 }), base + grace, 'a short declared bound never shrinks the base window');
  assert.equal(win.clampRoundBaseMs(86_400_000), win.MAX_ROUND_BASE_MS, 'an oversized configured base is capped');
  assert.equal(win.clampRoundBaseMs(3_000_000_000), win.MAX_ROUND_BASE_MS, 'values past the Node timer limit are capped too');
  assert.equal(win.clampRoundBaseMs(15_500.7), 15_500);

  // ---- 1b. open-call tracking ----
  const t0 = 1_000_000;
  const w = win.createRoundActivityWindow(base);
  assert.equal(w.onToolCall({ action: 'workspace_run', toolCallId: 'A', args: { timeout_ms: 300_000 } }, t0), 300_000 + grace);
  assert.equal(w.onToolCall({ action: 'workspace_run', toolCallId: 'B', args: { command: 'echo' } }, t0 + 1_000), 300_000 + grace - 1_000, 'a quick parallel call must not shorten a running long wait');
  assert.equal(
    w.onToolResult({ action: 'workspace_run', toolCallId: 'R', dispatchRefused: 'not_offered' } as any, t0 + 2_000),
    300_000 + grace - 2_000,
    'a result for a call that never started must not consume the long wait',
  );
  assert.equal(w.onToolResult({ action: 'workspace_run', toolCallId: 'B' }, t0 + 3_000), 300_000 + grace - 3_000, 'the quick call finishing keeps the long deadline');
  assert.equal(w.onToolResult({ action: 'workspace_run', toolCallId: 'A' }, t0 + 200_000), base, 'the long call finishing restarts the normal window');
  assert.equal(w.onToolResult({ action: 'workspace_run', toolCallId: 'A' }, t0 + 210_000), base, 'a duplicate result is harmless');
  const noIds = win.createRoundActivityWindow(base);
  noIds.onToolCall({ action: 'synthetic_wait', args: { wait_ms: 600_000 } }, t0);
  noIds.onToolCall({ action: 'other_tool' }, t0);
  assert.equal(noIds.onToolResult({ action: 'other_tool' }, t0 + 1_000), 600_000 + grace - 1_000, 'id-less results pair by tool name');
  assert.equal(noIds.onToolResult({ action: 'synthetic_wait' }, t0 + 2_000), base);

  // ---- 1c. the runner watchdog ----
  const { BackgroundTaskRunner } = await import('./background-task-runner');
  const withRoundTimeout = (BackgroundTaskRunner.prototype as any)._withRoundTimeout as (...args: any[]) => Promise<any>;
  let stretch: (windowMs?: number) => void = () => {};
  const survived = await withRoundTimeout.call(
    null,
    (async () => { await sleep(5); stretch(600); await sleep(250); return 'done'; })(),
    100,
    { aborted: false },
    (ping: (windowMs?: number) => void) => { stretch = ping; },
  );
  assert.equal(survived, 'done', 'a tool running past the base window survives when its own bound covers it');

  let plain: (windowMs?: number) => void = () => {};
  const silentAbort = { aborted: false };
  await assert.rejects(
    withRoundTimeout.call(
      null,
      (async () => { await sleep(5); plain(); await sleep(250); return 'late'; })(),
      100,
      silentAbort,
      (ping: (windowMs?: number) => void) => { plain = ping; },
    ),
    /Round timeout/,
    'a genuinely silent round still times out at the base window',
  );
  assert.equal(silentAbort.aborted, true);

  // A tool result arriving after the attempt timed out must not rearm the timer
  // and abort the next attempt, which shares the abort flag.
  let latePing: (windowMs?: number) => void = () => {};
  const sharedAbort = { aborted: false };
  await assert.rejects(
    withRoundTimeout.call(null, new Promise(() => {}), 40, sharedAbort, (ping: (windowMs?: number) => void) => { latePing = ping; ping(); }),
    /Round timeout/,
  );
  sharedAbort.aborted = false; // the retry loop resets the flag for attempt B
  latePing(30);
  await sleep(90);
  assert.equal(sharedAbort.aborted, false, 'a late ping from a settled attempt must not abort the next one');

  const runnerSource = fs.readFileSync(path.join(process.cwd(), 'src/gateway/tasks/background-task-runner.ts'), 'utf8');
  assert.match(runnerSource, /createRoundActivityWindow\(roundTimeoutMs\)/, 'rounds must use the resolved round timeout as the base window');
  assert.match(runnerSource, /roundWindow\.onToolCall\(data\)/, 'tool calls must stretch the window with their full event');
  assert.match(runnerSource, /roundWindow\.onToolResult\(data\)/, 'tool results must close their own call');
  assert.match(runnerSource, /return clampRoundBaseMs\(n\)/, 'the configured base must be clamped');
  assert.doesNotMatch(runnerSource, /INACTIVITY_TIMEOUT_MS/, 'the fixed 120s window must not come back');

  // ---- 2a. intent classification ----
  const router = await import('./task-router');
  const pastedPlan = [
    'AI Recovery Plan',
    'PR Steward run paused (task 891b7d26)',
    'Some side effects are probably still around: stopping a wait does not kill the process.',
    'The run lock may still be held. Each retry re-took run.lock.',
    "Clean up first: I'll stop any orphaned preview and clear the stale lock.",
    'gateway_restart without force goes last, joining the queued restart.',
    'Go ahead, and add the 90s wait cap to the skill too',
    'Whats going on here',
  ].join('\n');
  assert.ok(router.isCancelIntent(pastedPlan) && router.isRerunIntent(pastedPlan), 'fixture must contain the control words that used to fire');
  for (const source of ['chat', 'task_panel', 'subagent_chat', 'team_chat']) {
    assert.equal(router.classifyRecoveryMessageIntent(pastedPlan, source), 'conversation', `pasted plan via ${source}`);
  }
  const notCommands = [
    'why did it stop?',
    'did it restart on its own?',
    'Will it restart on its own?',
    'Can it restart by itself?',
    'what happens if I cancel it',
    'is it going to retry?',
    'It says \u201cstop the task\u201d.',
    'It says "stop the task".',
    'It failed right after the restart.',
    "I'll stop by later to check",
    'Whats going on here',
    'If the tests fail, restart the task.',
    'Please restart the dev server, not the task.',
    'stop asking me questions',
    'kill the preview gateway',
    'Okay, wait for my approval before doing anything.',
    'Please continue with the explanation, not the task.',
    'Please restart this server, not the task.',
  ];
  for (const message of notCommands) {
    assert.equal(router.classifyRecoveryMessageIntent(message, 'chat'), 'conversation', message);
    assert.equal(router.classifyRecoveryMessageIntent(message, 'task_panel'), 'conversation', `task_panel: ${message}`);
  }
  const longExplanation = ' The approach is wrong because the deploy step reads the wrong worktree, and I would rather redo the whole plan tomorrow after we look at the lane state together, including the preview and the run lock.';
  const commands: Array<[string, string, string]> = [
    ['stop', 'chat', 'cancel'],
    ['pls stop it', 'chat', 'cancel'],
    ['can you stop it?', 'chat', 'cancel'],
    ['no, stop', 'chat', 'cancel'],
    ['cancel the task', 'task_panel', 'cancel'],
    ["don't continue", 'chat', 'cancel'],
    ['do not continue, I will handle it', 'chat', 'cancel'],
    [`Stop the task now.${longExplanation}`, 'chat', 'cancel'],
    ['rerun it from scratch', 'chat', 'rerun'],
    ['restart the task', 'chat', 'rerun'],
    ['start over', 'chat', 'rerun'],
    ['resume', 'chat', 'resume'],
    ['retry', 'chat', 'resume'],
    ['go ahead and resume', 'chat', 'resume'],
    ["I logged in, resume the task", 'chat', 'resume'],
    ["don't stop, resume it", 'chat', 'resume'],
    ['continue the task with shorter waits', 'chat', 'resume'],
    ['go ahead', 'task_panel', 'resume'],
    ["Go ahead, but don't edit the skill yet", 'task_panel', 'resume'],
    ['go ahead', 'chat', 'conversation'],
    ['Stop the task. Why did it fail?', 'chat', 'cancel'],
    ['Is it stuck? Stop it.', 'chat', 'cancel'],
    ['stop everything', 'chat', 'cancel'],
    ['ok', 'task_panel', 'resume'],
    ['continue with the task', 'chat', 'resume'],
    ['stop it now please', 'chat', 'cancel'],
    ['restart this task', 'chat', 'rerun'],
  ];
  for (const [message, source, expected] of commands) {
    assert.equal(router.classifyRecoveryMessageIntent(message, source), expected, `${source}: ${message.slice(0, 60)}`);
  }
  const managerGuidance = [
    'Manager response to proposal executor:',
    'Task: t1',
    '',
    'Use the staging branch and keep the existing tests. '.repeat(8),
    '',
    'Continue the proposal task using this manager guidance.',
  ].join('\n');
  assert.ok(managerGuidance.length > router.MAX_TASK_CONTROL_DIRECTIVE_CHARS);
  assert.equal(router.classifyRecoveryMessageIntent(managerGuidance, 'team_manager'), 'resume', 'runtime-composed manager guidance keeps resuming the task');

  const guards = await import('../routes/chat/pipeline/text-guards');
  assert.equal(guards.shouldCheckBlockedTaskFollowup(pastedPlan), false, 'a pasted plan in main chat must not trigger blocked-task control');
  assert.equal(guards.shouldCheckBlockedTaskFollowup('Will it restart on its own?'), false);
  assert.equal(guards.shouldCheckBlockedTaskFollowup('stop the task'), true);

  // ---- 2b. the real recovery handler leaves the task alone unless commanded ----
  const taskApi = await import('./task-store');
  router.initTaskRouter({
    handleChat: async () => ({ type: 'text', text: 'Here is what happened.' }),
    telegramChannel: null,
    makeBroadcastForTask: () => () => {},
    cronScheduler: null,
  });
  const owner = 'owner_false_pause_regression';
  const task = taskApi.createTask({
    title: 'False pause regression',
    prompt: 'Review PRs.',
    sessionId: 'task_false_pause_regression',
    originatingSessionId: owner,
    channel: 'web',
    plan: [{ index: 0, description: 'Review', status: 'pending' }],
  } as any);
  taskApi.updateTaskStatus(task.id, 'needs_assistance');
  for (const message of [pastedPlan, 'Will it restart on its own?', 'It says "stop the task".', 'Please continue with the explanation, not the task.', 'Please restart this server, not the task.']) {
    const outcome = await router.handleTaskRecoveryMessage(task.id, message, { sourceSessionId: owner, source: 'chat' });
    assert.equal(outcome.action, 'conversation', message.slice(0, 40));
    const live = taskApi.loadTask(task.id);
    assert.equal(live?.status, 'needs_assistance', `task state unchanged after: ${message.slice(0, 40)}`);
    assert.notEqual(live?.pauseReason, 'user_pause');
  }
  const held = await router.handleTaskRecoveryMessage(task.id, 'Okay, wait for my approval before doing anything.', { sourceSessionId: owner, source: 'task_panel' });
  assert.equal(held.action, 'conversation', 'an acknowledgement followed by an explicit hold must not resume');
  assert.equal(taskApi.loadTask(task.id)?.status, 'needs_assistance');
  const stopped = await router.handleTaskRecoveryMessage(task.id, 'Stop the task. Why did it fail?', { sourceSessionId: owner, source: 'chat' });
  assert.equal(stopped.action, 'cancel');
  const afterStop = taskApi.loadTask(task.id);
  assert.equal(afterStop?.status, 'paused');
  assert.equal(afterStop?.pauseReason, 'user_pause', 'a real stop command still pauses the task');
}

main()
  .then(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    console.log('background-false-pause regression: PASS');
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
