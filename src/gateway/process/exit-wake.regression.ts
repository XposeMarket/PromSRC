import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Real commands through workspace_run, with an isolated data dir.
delete process.env.PROMETHEUS_RUNTIME_DIR;
delete process.env.PROMETHEUS_STORAGE_LAYOUT;
delete process.env.PROMETHEUS_APP_DATA_DIR;
const writer = process.argv[2] === 'writer' ? process.argv[3] : '';
const root = writer ? process.env.PROMETHEUS_DATA_DIR! : fs.mkdtempSync(path.join(os.tmpdir(), 'prom-exit-wake-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = workspace;

async function waitFor(test: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function main(): Promise<void> {
  // require(): tsx import() would give this file separate registry and store instances.
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  getConfig().getConfig().tools = { permissions: { shell: { approval_mode: 'lite' } } } as any;
  const { executeTool } = require('../chat/chat-helpers') as typeof import('../chat/chat-helpers');
  const registry = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const store = require('../timers/timer-store') as typeof import('../timers/timer-store');
  const { MainChatTimerRunner } = require('../timers/timer-runner') as typeof import('../timers/timer-runner');
  const { syncProcessExitWakes } = require('./exit-wake') as typeof import('./exit-wake');

  // Runs until its release file appears, then exits with the given code.
  fs.writeFileSync(path.join(workspace, 'job.cjs'), [
    "const [file, code] = process.argv.slice(2);",
    "console.log('job output');",
    "const poll = setInterval(() => { if (require('node:fs').existsSync(file)) { clearInterval(poll); process.exitCode = Number(code); } }, 25);",
  ].join('\n'));
  const run = (args: Record<string, unknown>, sessionId: string) => executeTool('workspace_run', args, workspace, {}, sessionId);
  const start = async (file: string, code: number, sessionId: string, extra = {}) => {
    const started = await run({ action: 'start', command: `node job.cjs ${file} ${code}`, ...extra }, sessionId);
    assert.equal(started.error, false, started.result);
    return { runId: String(started.extra?.runId), result: started.result };
  };
  const release = (file: string) => fs.writeFileSync(path.join(workspace, file), '');
  const timersFor = (sessionId: string) => store.listMainChatTimers({ sessionId, includeDone: true });

  // 1. A message ends a wait at once and leaves the command running.
  {
    const sessionId = 'chat_wait';
    const { runId } = await start('a', 0, sessionId);
    const runtimeId = registry.registerLiveRuntime({ kind: 'main_chat', label: 'test', sessionId });
    const other = registry.registerLiveRuntime({ kind: 'main_chat', label: 'other', sessionId: 'chat_other' });
    let returned = false;
    const waiting = run({ action: 'wait', runId, timeout_ms: 1_800_000 }, sessionId).then((result) => { returned = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    registry.addPendingRuntimeSteer(other, { sessionId: 'chat_other', message: 'not for this chat' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(returned, false, 'a message in another chat must not end this wait');
    registry.addPendingRuntimeSteer(runtimeId, { sessionId, message: 'change of plan' });
    const result = await waiting;
    assert.equal(result.extra?.interrupted, true, result.result);
    assert.equal(result.extra?.stillRunning, true);
    // Unread message, sent before the wait began: return at once too.
    const second = await run({ action: 'wait', runId, timeout_ms: 1_800_000 }, sessionId);
    assert.equal(second.extra?.interrupted, true, second.result);
    // Once read, waiting works normally again.
    registry.consumePendingRuntimeSteersForSession(sessionId, 16, runtimeId);
    release('a');
    const done = await run({ action: 'wait', runId, timeout_ms: 10_000 }, sessionId);
    assert.equal(done.error, false, done.result);
    assert.match(done.result, /job output/);
    registry.finishLiveRuntime(runtimeId);
    registry.finishLiveRuntime(other);
  }

  // 2. A foreground run yields for a message instead of holding the turn.
  {
    const sessionId = 'chat_run';
    const runtimeId = registry.registerLiveRuntime({ kind: 'main_chat', label: 'test', sessionId });
    registry.addPendingRuntimeSteer(runtimeId, { sessionId, message: 'hello' });
    const result = await run({ action: 'run', command: 'node job.cjs b 0', yield_time_ms: 60_000 }, sessionId);
    assert.equal(result.extra?.stillRunning, true, result.result);
    assert.match(result.result, /returned early for a new message/);
    release('b');
    registry.finishLiveRuntime(runtimeId);
  }

  // Long foreground work yields with a saved wake. Opting out keeps a plain run ID.
  for (const auto of [true, false]) {
    const session = `chat_auto_${auto}`;
    const file = `auto_${auto}`;
    const yielded = await run({ action: 'run', command: `node job.cjs ${file} 0`, yield_time_ms: 1000, ...(auto ? {} : { wake_on_exit: false }) }, session);
    const id = String(yielded.extra?.runId);
    release(file);
    assert.equal(timersFor(session).length, auto ? 1 : 0, yielded.result);
    if (auto) assert.match(yielded.result, /will wake/);
    await run({ action: 'wait', runId: id }, session);
    assert.ok(timersFor(session).every(t => t.status === 'cancelled'));
  }

  // Automated callers must stay with their owner, not start a new main-chat turn.
  for (const session of ['subagent_chat_reviewer', 'proposal_review']) {
    const result = await run({ action: 'run', command: `node job.cjs ${session} 0`, yield_time_ms: 1000 }, session);
    release(session);
    assert.equal(timersFor(session).length, 0, result.result);
    assert.doesNotMatch(result.result, /will wake/);
    await run({ action: 'wait', runId: result.extra?.runId }, session);
  }

  // Pinned merge receipts share one wake. No status text enters the timer.
  {
    const { attachCheckWake, observeChecks } = require('../timers/check-wake') as typeof import('../timers/check-wake');
    const session = 'chat_checks';
    const first = 'a'.repeat(40), second = 'b'.repeat(40);
    const merge = (sha: string, optOut = false, caller = session) => {
      const receipt = { result: 'untrusted', error: false, extra: { mergedSha: sha } };
      attachCheckWake(caller, 'connector_github_api_request', { method: 'PUT', path: '/repos/o/r/pulls/1/merge', ...(optOut ? { wake_on_checks: false } : {}) }, receipt, '', 'fixture');
      return receipt.result;
    };
    for (const caller of ['subagent_chat_reviewer', 'subagent_worker', 'proposal_review', 'schedule_job', 'bg_job', 'code_exec_1']) {
      merge(first, false, caller);
      assert.equal(timersFor(caller).length, 0, caller);
    }
    assert.equal(merge(first, true), 'untrusted');
    assert.match(merge(first), /wake armed/);
    merge(first);
    merge(second);
    assert.equal(timersFor(session).length, 1);
    const [timer] = timersFor(session);
    assert.deepEqual(timer.origin?.githubChecks.refs, [first, second]);
    const now = Date.now();
    await observeChecks(timer, async () => [], now);
    const failed = async () => [{ id: 1, status: 'completed', conclusion: 'failure' }];
    await observeChecks(timer, failed, now + 31_000);
    assert.equal(store.getDueMainChatTimers().length, 0);
    await observeChecks(timer, failed, now + 62_000);
    const due = store.getDueMainChatTimers().find(t => t.id === timer.id)!;
    assert.match(due.instruction, /settled/);
    assert.doesNotMatch(due.instruction, /untrusted/);
    store.cancelMainChatTimer(timer.id);
    merge(first);
    const next = timersFor(session).find(t => t.status === 'pending')!;
    await observeChecks(next, async () => { store.cancelMainChatTimer(next.id); throw new Error(); });
    assert.equal(store.getDueMainChatTimers().length, 0);
    assert.equal(timersFor(session).find(t => t.id === next.id)?.status, 'cancelled');
  }

  // 3. wake_on_exit: the wake is not due until the command exits, then runs one turn.
  const turns: string[] = [];
  const runner = new MainChatTimerRunner({
    runInteractiveTurn: async (message: string) => { turns.push(message); return { type: 'final', text: 'ok' }; },
    hasSteerableTurn: () => false,
    broadcast: () => {},
    syncExitWakes: syncProcessExitWakes,
  });
  {
    const { runId, result } = await start('c', 7, 'chat_wake', { wake_on_exit: true });
    assert.match(result, /will wake when/);
    await run({ action: 'wait', runId, wake_on_exit: true }, 'chat_wake');
    assert.equal(timersFor('chat_wake').length, 1, 'asking twice keeps one wake');
    await runner.tick();
    assert.equal(turns.length, 0, 'the command is still running');
    release('c');
    await waitFor(() => store.getDueMainChatTimers().length === 1, 'the wake to become due');
    await runner.tick();
    await waitFor(() => timersFor('chat_wake')[0].status === 'completed', 'the wake turn');
    assert.equal(turns.length, 1);
    assert.match(turns[0], /exit 7/);
    assert.ok(turns[0].includes(runId));
    assert.ok(!turns[0].includes('User asked earlier'));
    assert.ok(!turns[0].includes('job output'), 'command output must not arrive as a user message');
  }

  // 4. Reading the result, or killing the command, drops the wake.
  {
    const read = await start('d', 0, 'chat_read', { wake_on_exit: true });
    release('d');
    await run({ action: 'wait', runId: read.runId, timeout_ms: 10_000 }, 'chat_read');
    assert.equal(timersFor('chat_read')[0].status, 'cancelled');
    const killed = await start('e', 0, 'chat_kill', { wake_on_exit: true });
    await run({ action: 'kill', runId: killed.runId }, 'chat_kill');
    assert.equal(timersFor('chat_kill')[0].status, 'cancelled');
    // The Stop button cancels through the supervisor, not the tool.
    const stopped = await start('h', 0, 'chat_stop', { wake_on_exit: true });
    const { getProcessSupervisor } = require('./supervisor') as typeof import('./supervisor');
    getProcessSupervisor().cancel(stopped.runId);
    await waitFor(() => timersFor('chat_stop')[0].status === 'cancelled', 'a stopped command to drop its wake');
  }

  // 5. After a restart, a saved wake is picked up again from the timer store.
  {
    const { runId } = await start('f', 0, 'chat_restart');
    const { createMainChatTimer } = require('../timers/timer-create') as typeof import('../timers/timer-create');
    createMainChatTimer({ sessionId: 'chat_restart', instruction: 'saved wake', dueAt: new Date(Date.now() - 1000), origin: { processRunId: runId } });
    const before = turns.length;
    await runner.tick();
    assert.equal(turns.length, before, 'reaching the placeholder time must not use up the wake while the command runs');
    assert.equal(timersFor('chat_restart')[0].status, 'pending');
    release('f');
    await runner.tick();
    await waitFor(() => store.getDueMainChatTimers().length === 1, 'the saved wake to become due');
  }

  // 6. Automated sessions are refused, and a start still succeeds.
  {
    const { runId, result } = await start('g', 0, 'task_1', { wake_on_exit: true });
    assert.match(result, /wake was not set/);
    const refused = await run({ action: 'wait', runId, wake_on_exit: true }, 'task_1');
    assert.equal(refused.error, true);
    assert.equal(timersFor('task_1').length, 0);
    release('g');
    await run({ action: 'wait', runId, timeout_ms: 10_000 }, 'task_1');
    const heartbeat = await start('g', 0, 'heartbeat_main', { wake_on_exit: true });
    assert.match(heartbeat.result, /wake was not set/);
  }
  runner.dispose();

  // 7. Two gateways changing timers at once lose no change.
  {
    const script = path.join(__dirname, 'exit-wake.regression.ts');
    const tsx = require.resolve('tsx/cli');
    await Promise.all(['one', 'two'].map((name) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [tsx, script, 'writer', name], { env: process.env, stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
    })));
    assert.equal(timersFor('writer_one').length, 60);
    assert.equal(timersFor('writer_two').length, 60);
    // A busy lock refuses the change instead of overwriting the other gateway's.
    const Database = require('better-sqlite3') as typeof import('better-sqlite3');
    const holder = new Database(path.join(getConfig().getConfigDir(), 'timers', 'timers.lock.sqlite'));
    holder.exec('BEGIN IMMEDIATE');
    const target = timersFor('writer_one')[0];
    assert.throws(() => store.cancelMainChatTimer(target.id), /locked|busy/i);
    holder.close();
    assert.equal(timersFor('writer_one').find((timer) => timer.id === target.id)?.status, 'pending');
    assert.equal(store.cancelMainChatTimer(target.id)?.status, 'cancelled');
  }

  // 8. A store too busy to record a delivered timer is retried, and nothing is delivered twice.
  {
    const Database = require('better-sqlite3') as typeof import('better-sqlite3');
    const { createMainChatTimer } = require('../timers/timer-create') as typeof import('../timers/timer-create');
    const busy = () => {
      const holder = new Database(path.join(getConfig().getConfigDir(), 'timers', 'timers.lock.sqlite'));
      holder.exec('BEGIN IMMEDIATE');
      return holder;
    };
    const due = (sessionId: string) => createMainChatTimer({ sessionId, instruction: sessionId, dueAt: new Date(Date.now() - 1000) }).id;
    const status = (sessionId: string) => timersFor(sessionId)[0].status;
    let holder: ReturnType<typeof busy> | null = null;
    let steers = 0;
    let delivered: (ids: string[]) => void = () => {};
    const own: string[] = [];
    const steering = new MainChatTimerRunner({
      runInteractiveTurn: async (_message: string, sessionId: string) => { own.push(sessionId); holder = busy(); return { type: 'final', text: 'ok' }; },
      hasSteerableTurn: (sessionId) => sessionId !== 'chat_own',
      isRuntimeActive: () => true,
      onSteersDelivered: (listener) => { delivered = listener; return () => {}; },
      steerActiveTurn: ({ sessionId }) => {
        steers += 1;
        if (sessionId === 'chat_refused' && steers === 1) { holder = busy(); return { ok: false }; }
        return { ok: true, eventId: `event_${steers}`, runtimeId: 'r' };
      },
      broadcast: () => {},
    });
    steering.subscribeSteerReads();
    for (const timer of store.getDueMainChatTimers()) store.cancelMainChatTimer(timer.id); // left by the cases above
    // The turn ended first, and handing the timer back finds the store busy.
    due('chat_refused');
    await steering.tick();
    assert.equal(status('chat_refused'), 'running');
    holder!.close();
    await steering.tick();
    assert.equal(steers, 2, 'the timer is due again and reaches the next turn');
    // Delivered, but the store is busy: saved later without a tick, as on a draining gateway.
    holder = busy();
    delivered(['event_2']);
    assert.equal(status('chat_refused'), 'running');
    holder.close();
    await waitFor(() => status('chat_refused') === 'completed', 'the delivered timer to be recorded');
    // A finished turn stays finished, not failed.
    due('chat_own');
    await steering.tick();
    await waitFor(() => holder!.open, 'the turn to run');
    await new Promise((resolve) => setTimeout(resolve, 50));
    holder!.close();
    await waitFor(() => status('chat_own') === 'completed', 'the finished turn to be recorded');
    await steering.tick();
    assert.deepEqual([steers, own], [2, ['chat_own']]);
    // A retry must not undo a change made since.
    const id = due('chat_moved');
    store.claimMainChatTimerForRun(id, 'then');
    store.updateMainChatTimer(id, { status: 'pending', firedAt: undefined });
    assert.equal(store.updateMainChatTimer(id, { status: 'completed' }, { ifRunningSince: 'then' })?.status, 'pending');
    steering.dispose();
  }
}

function writeTimers(name: string): void {
  const { createMainChatTimer } = require('../timers/timer-create') as typeof import('../timers/timer-create');
  for (let i = 0; i < 60; i += 1) createMainChatTimer({ sessionId: `writer_${name}`, instruction: `${i}`, dueAt: new Date(Date.now() + 3_600_000) });
}

const watchdog = setTimeout(() => { console.error('Timed out before the exit wake regression completed'); process.exit(1); }, 180_000);
(writer ? Promise.resolve().then(() => writeTimers(writer)) : main())
  .then(() => { clearTimeout(watchdog); console.log('PASS waits return for messages, exits wake their chat once, wakes cancel and survive a restart'); process.exit(0); })
  .catch((error) => { console.error(error); process.exit(1); });
