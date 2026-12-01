/**
 * Regression: background tasks must not pause themselves, or be paused by chat,
 * when nothing is actually wrong (PR Steward first live run, 2026-12-01).
 *  1. A round's inactivity watchdog covers a tool's own declared bound, so a
 *     bounded long call (workspace_run wait timeout_ms:300000, a slow command)
 *     is not killed at 120s and counted as a failed attempt.
 *  2. Task-control words inside a long pasted message, or in a question, do not
 *     pause, resume or rerun a blocked task.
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
  assert.equal(win.resolveToolCallRoundWindowMs({ action: 'wait', runId: 'run_x', timeout_ms: 300_000 }, base), 300_000 + grace);
  assert.equal(
    win.resolveToolCallRoundWindowMs({ action: 'run', command: 'git log' }, base),
    base + grace,
    'an undeclared bound still covers a default 120s synchronous command',
  );
  assert.equal(win.resolveToolCallRoundWindowMs({ action: 'wait', wait_ms: 600_000 }, base), 600_000 + grace);
  assert.equal(win.resolveToolCallRoundWindowMs({ action: 'run_now', wait_seconds: 400 }, base), 400_000 + grace);
  assert.equal(win.resolveToolCallRoundWindowMs({ name: 'connector_x', arguments: { timeout_ms: 240_000 } }, base), 240_000 + grace);
  assert.equal(win.resolveToolCallRoundWindowMs({ timeout_ms: 36_000_000 }, base), win.ROUND_TOOL_WINDOW_CAP_MS + grace);
  assert.equal(win.resolveToolCallRoundWindowMs({ timeout_ms: 'soon' }, base), base + grace);
  assert.equal(win.resolveToolCallRoundWindowMs(undefined, base), base + grace);
  assert.equal(win.resolveToolCallRoundWindowMs({ timeout_ms: 5_000 }, base), base + grace, 'a short bound never shrinks the base window');

  // ---- 1b. in-flight tracking ----
  const w = win.createRoundActivityWindow(base);
  const t0 = 1_000_000;
  assert.equal(w.onToolCall({ timeout_ms: 300_000 }, t0), 300_000 + grace);
  assert.equal(w.onToolCall({ command: 'echo hi' }, t0 + 1_000), 300_000 + grace - 1_000, 'a quick parallel call must not shorten a running long wait');
  assert.equal(w.onToolResult(t0 + 2_000), 300_000 + grace - 2_000, 'a result while another call runs keeps the long deadline');
  assert.equal(w.onToolResult(t0 + 200_000), base, 'the last result restarts the normal window');
  assert.equal(w.onToolResult(t0 + 210_000), base, 'an unmatched result is harmless');
  assert.equal(w.onToolCall({}, t0 + 220_000), base + grace);

  // ---- 1c. the runner watchdog honours a stretched window and still fires without one ----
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
  const abort = { aborted: false };
  await assert.rejects(
    withRoundTimeout.call(
      null,
      (async () => { await sleep(5); plain(); await sleep(250); return 'late'; })(),
      100,
      abort,
      (ping: (windowMs?: number) => void) => { plain = ping; },
    ),
    /Round timeout/,
    'a genuinely silent round still times out at the base window',
  );
  assert.equal(abort.aborted, true);

  const runnerSource = fs.readFileSync(path.join(process.cwd(), 'src/gateway/tasks/background-task-runner.ts'), 'utf8');
  assert.match(runnerSource, /createRoundActivityWindow\(roundTimeoutMs\)/, 'rounds must use the resolved round timeout as the base window');
  assert.match(runnerSource, /roundWindow\.onToolCall\(/, 'tool calls must stretch the window');
  assert.match(runnerSource, /roundWindow\.onToolResult\(\)/, 'tool results must restart the window');
  assert.doesNotMatch(runnerSource, /INACTIVITY_TIMEOUT_MS/, 'the fixed 120s window must not come back');

  // ---- 2. recovery intents ----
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
  assert.equal(router.isTaskControlDirective(pastedPlan), false);
  for (const source of ['chat', 'task_panel', 'subagent_chat', 'team_chat']) {
    assert.equal(router.classifyRecoveryMessageIntent(pastedPlan, source), 'conversation', `pasted plan via ${source}`);
  }
  for (const question of ['why did it stop?', 'did it restart on its own?', 'what happens if I cancel it', 'is it going to retry?']) {
    assert.equal(router.classifyRecoveryMessageIntent(question, 'chat'), 'conversation', question);
  }
  const directives: Array<[string, string, string]> = [
    ['stop', 'chat', 'cancel'],
    ['pls stop it', 'chat', 'cancel'],
    ['cancel the task', 'task_panel', 'cancel'],
    ["don't continue", 'chat', 'cancel'],
    ['do not continue, I will handle it', 'chat', 'cancel'],
    ['rerun it from scratch', 'chat', 'rerun'],
    ['restart the task', 'chat', 'rerun'],
    ['resume', 'chat', 'resume'],
    ['retry', 'chat', 'resume'],
    ['continue the task with shorter waits', 'chat', 'resume'],
    ['go ahead', 'task_panel', 'resume'],
    ['go ahead', 'chat', 'conversation'],
  ];
  for (const [message, source, expected] of directives) {
    assert.equal(router.classifyRecoveryMessageIntent(message, source), expected, `${source}: ${message}`);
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

  const routerSource = fs.readFileSync(path.join(process.cwd(), 'src/gateway/tasks/task-router.ts'), 'utf8');
  assert.match(routerSource, /const intent = classifyRecoveryMessageIntent\(message, source\);/, 'recovery conversation must route through the classifier');

  const guards = await import('../routes/chat/pipeline/text-guards');
  assert.equal(guards.shouldCheckBlockedTaskFollowup(pastedPlan), false, 'a pasted plan in main chat must not trigger blocked-task control');
  assert.equal(guards.shouldCheckBlockedTaskFollowup('stop the task'), true);
}

main()
  .then(() => {
    fs.rmSync(root, { recursive: true, force: true });
    console.log('background-false-pause regression: PASS');
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
