// A running task saves on every tool step. When only its progress time moved,
// the whole index (every task ever run) must not be rewritten each time.
// That progress must also reach the task card: from a previous gateway that still
// runs the task after a warm handoff, and while the task waits on a live command.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

const isPreviousGateway = process.argv[2] === 'previous-gateway';
const root = isPreviousGateway ? process.env.PROMETHEUS_DATA_DIR! : fs.mkdtempSync(path.join(os.tmpdir(), 'prom-task-index-progress-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
if (!isPreviousGateway) process.exitCode = 1;
const MINUTE = 60_000;

/** The draining gateway: its own process, its own cached index, the same files. */
function previousGateway(): void {
  const tasks: any = require('./task-store');
  process.on('message', ({ fn, args }: any) => process.send!(tasks[fn](...args) ?? null));
  process.on('disconnect', () => process.exit(0));
  process.send!('ready');
}

async function handoff(): Promise<void> {
  const tasks: typeof import('./task-store') = require('./task-store');
  const registry: typeof import('../live-runtime-registry') = require('../live-runtime-registry');
  const { isLikelyStalled } = await import('../../../web-ui/src/features/tasks/task-card-view-model.js' as any);
  const indexPath = path.join(require('../../config/config').getConfig().getConfigDir(), 'tasks', '_index.json');
  const row = (id: string) => tasks.listTaskSummaries().find((t) => t.id === id)!;
  const start = (title: string, quietMs = 0) => {
    const task = tasks.createTask({ title, prompt: title, sessionId: `s-${title}`, channel: 'web', plan: [] });
    tasks.saveTask({ ...task, status: 'running', lastProgressAt: Date.now() - quietMs });
    return task.id;
  };
  const carried = start('carried', 49 * MINUTE);
  const idle = start('idle', 49 * MINUTE);

  const child = fork(__filename, ['previous-gateway'], { execArgv: process.execArgv });
  const previous = async (fn: string, ...args: any[]) => { child.send({ fn, args }); return (await once(child, 'message'))[0]; };
  const realRead = fs.readFileSync;
  try {
    await once(child, 'message');
    await previous('listTaskSummaries', { status: ['queued'] }); // caches its index
    for (const id of [carried, idle]) {
      registry.upsertRemoteLiveRuntime(child.pid!, { id: `rt-${id}`, kind: 'scheduled_task', label: id, taskId: id, startedAt: 1, status: 'running' });
    }
    assert.equal(isLikelyStalled(row(carried)), true);

    // Progress in the previous gateway shows here without reading the whole index again.
    await previous('appendJournal', carried, { type: 'tool_call', content: 'render' });
    let indexReads = 0;
    (fs as any).readFileSync = (file: any, ...rest: any[]) => {
      if (path.resolve(String(file)) === path.resolve(indexPath)) indexReads++;
      return (realRead as any)(file, ...rest);
    };
    for (let i = 0; i < 20; i++) tasks.listTaskSummaries();
    (fs as any).readFileSync = realRead;
    assert.equal(isLikelyStalled(row(carried)), false, "a previous gateway's progress reaches the task card");
    assert.equal(row(carried).lastProgressAt, tasks.loadTask(carried)!.lastProgressAt);
    assert.equal(indexReads, 0, 'listing does not reparse the index');
    assert.equal(isLikelyStalled(row(idle)), true, 'a task without progress is still flagged');

    // Neither gateway replaces what the other one wrote.
    const mine = start('mine');
    await previous('updateTaskRuntimeProgress', carried, { source: 'tool_sequence', items: [{ text: 'render' }] });
    const theirs = (await previous('createTask', { title: 'theirs', prompt: 'x', sessionId: 's-theirs', channel: 'web', plan: [] })).id;
    tasks.updateTaskStatus(start('other'), 'complete');
    const saved = JSON.parse(fs.readFileSync(indexPath, 'utf8')).summaries;
    assert.ok(saved[mine], "the previous gateway keeps this gateway's new task");
    assert.ok(saved[theirs], "this gateway keeps the previous gateway's new task");
    assert.equal(saved[carried].runtimeProgress.items.length, 1);

    // Progress not in the index yet survives the reload that a handoff event asks for.
    tasks.saveTask({ ...tasks.loadTask(mine)!, lastProgressAt: Date.now() + MINUTE });
    const progress = row(mine).lastProgressAt;
    await previous('updateTaskStatus', idle, 'paused');
    tasks.invalidateTaskIndexCaches();
    assert.equal(row(mine).lastProgressAt, progress, 'own unwritten progress is kept');

    const reload = async () => { await previous('invalidateTaskIndexCaches'); tasks.invalidateTaskIndexCaches(); };
    const fail = (name: 'readFileSync' | 'renameSync', arg: 0 | 1, run: () => void) => {
      const real = (fs as any)[name];
      (fs as any)[name] = (...args: any[]) => {
        if (path.resolve(String(args[arg])) === path.resolve(indexPath)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return real(...args);
      };
      try { run(); } finally { (fs as any)[name] = real; }
    };
    const create = async (title: string) => (await previous('createTask', { title, prompt: title, sessionId: `s-${title}`, channel: 'web', plan: [] })).id;

    // An index that cannot be read is rebuilt from the task files, never replaced by a stale copy.
    const newer = await create('newer');
    let here = '';
    fail('readFileSync', 0, () => { here = start('here'); });
    await reload();
    assert.ok(row(newer) && row(here), 'an unreadable newer index loses nothing');
    for (const damage of [() => fs.unlinkSync(indexPath), () => fs.writeFileSync(indexPath, '{"ids":')]) {
      const all = tasks.listTaskSummaries().length;
      tasks.appendJournal(here, { type: 'tool_call', content: 'unwritten' });
      damage();
      tasks.invalidateTaskIndexCaches();
      assert.equal(tasks.listTaskSummaries().length, all, 'a missing or damaged index is rebuilt in full');
      start('after damage');
      await reload();
      assert.equal(tasks.listTaskSummaries().length, all + 1);
    }

    // Deleting works for a task this gateway has not listed yet, and survives a failed index write.
    const unseen = await create('unseen');
    assert.equal(tasks.deleteTask(unseen), true);
    await reload();
    assert.equal(row(unseen), undefined);
    fail('renameSync', 1, () => assert.throws(() => tasks.deleteTask(newer), /busy/));
    await create('between');
    assert.equal(tasks.deleteTask(newer), true, 'the retry finishes the delete');
    await reload();
    assert.equal(row(newer), undefined, 'a delete whose index write failed is not undone');

    // A task deleted here does not come back from the other gateway's copy.
    tasks.deleteTask(mine);
    await previous('updateTaskStatus', carried, 'complete');
    tasks.invalidateTaskIndexCaches();
    assert.equal(row(mine), undefined);
    assert.equal(row(carried).status, 'complete');
  } finally {
    (fs as any).readFileSync = realRead;
    registry.dropRemoteLiveRuntimesForHost(child.pid!);
    const exited = once(child, 'exit');
    child.disconnect();
    await exited;
  }
}

/** A 30-minute wait on a live command, through each path that runs a task. */
async function liveWait(): Promise<void> {
  const tasks: typeof import('./task-store') = require('./task-store');
  const { BackgroundTaskRunner }: typeof import('./background-task-runner') = require('./background-task-runner');
  const { isLikelyStalled } = await import('../../../web-ui/src/features/tasks/task-card-view-model.js' as any);
  const { CronScheduler }: typeof import('../scheduling/cron-scheduler') = require('../scheduling/cron-scheduler');
  const mirror: typeof import('./task-run-mirror') = require('./task-run-mirror');
  type Send = (event: string, data: any) => void;
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  const wait = (id: string, alive: boolean, send: Send): boolean[] => {
    const stalled = () => isLikelyStalled(tasks.listTaskSummaries().find((t) => t.id === id)!, Date.now());
    send('tool_call', { action: 'workspace_run', toolCallId: 'w', args: { action: 'wait', timeout_ms: 1_800_000 } });
    for (let waited = 0; waited < 31 * MINUTE; waited += 15_000) {
      ahead += 15_000;
      send('tool_progress', { action: 'process_wait', toolCallId: 'w', phase: 'waiting', processRunning: alive });
    }
    const during = stalled();
    ahead += 31 * MINUTE;
    return [during, stalled()];
  };
  const create = () => tasks.createTask({ title: 'wait', prompt: 'render', sessionId: 's-wait', channel: 'web', plan: [{ index: 0, description: 'Render', status: 'pending' }] }).id;
  const paths: Record<string, (alive: boolean) => Promise<boolean[] | undefined>> = {
    background: async (alive) => {
      const id = create();
      let seen: boolean[] | undefined;
      await new BackgroundTaskRunner(id, (async (_prompt: string, _session: string, send: Send) => {
        seen = wait(id, alive, send);
        BackgroundTaskRunner.requestPause(id);
        return { type: 'text', text: 'paused' };
      }) as any, () => {}, null).start();
      return seen;
    },
    scheduled: async (alive) => {
      let id = '';
      let seen: boolean[] | undefined;
      const scheduler = new CronScheduler({
        storePath: path.join(root, `jobs-${alive}.json`),
        broadcast: (data: any) => { if (data.type === 'cron_task_spawned') id = data.taskId; },
        handleChat: async (_prompt: string, _session: string, send: Send) => { seen = wait(id, alive, send); return { type: 'final', text: 'OK' } as any; },
      } as any);
      const job = scheduler.createJob({ name: 'render', prompt: 'Render', type: 'recurring', schedule: '0 9 * * *' } as any);
      await scheduler.runJobNow(job.id);
      scheduler.stop();
      return seen;
    },
    dispatched: async (alive) => {
      const id = create();
      tasks.updateTaskStatus(id, 'running');
      require('../live-runtime-registry').registerLiveRuntime({ kind: 'subagent', label: 'wait', taskId: id });
      mirror.bindTaskRunToSession(id, { taskId: id });
      return wait(id, alive, (event, data) => mirror.mirrorSessionChatEvent(id, event, data));
    },
  };
  const failures: string[] = [];
  try {
    for (const [name, run] of Object.entries(paths)) for (const alive of [true, false]) {
      // Not stuck while the command is known to run; stuck once silent, or when it is not.
      const expected = alive ? [false, true] : [true, true];
      const seen = await run(alive);
      if (JSON.stringify(seen) !== JSON.stringify(expected)) failures.push(`${name} alive=${alive}: ${JSON.stringify(seen)}`);
    }
  } finally { Date.now = realNow; }
  assert.deepEqual(failures, [], 'a card is stuck only without a live command');
}

async function main(): Promise<void> {
  const tasks = await import('./task-store');
  const { getConfig } = await import('../../config/config');
  const indexPath = path.join(getConfig().getConfigDir(), 'tasks', '_index.json');
  const disk = () => JSON.parse(fs.readFileSync(indexPath, 'utf8')).summaries;

  let indexWrites = 0;
  const realRename = fs.renameSync;
  (fs as any).renameSync = (from: any, to: any) => {
    if (path.resolve(String(to)) === path.resolve(indexPath)) indexWrites++;
    return realRename(from, to);
  };
  const clock = mock.timers;
  clock.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const make = (title: string) => tasks.createTask({ title, prompt: title, sessionId: `s-${title}`, channel: 'web', plan: [] });
    const a = make('a');
    tasks.updateTaskStatus(a.id, 'running');
    assert.equal(disk()[a.id].status, 'running', 'a status change is on disk at once');

    // Steps of a running task: no index write each, but memory is current.
    indexWrites = 0;
    for (let i = 0; i < 20; i++) { clock.tick(100); tasks.appendJournal(a.id, { type: 'tool_call', content: `step ${i}` }); }
    assert.equal(indexWrites, 0, 'progress alone must not rewrite the index per step');
    const progress = tasks.loadTask(a.id)!.lastProgressAt;
    assert.equal(tasks.loadTask(a.id)!.journal.filter((e) => e.type === 'tool_call').length, 20, 'every step is in the task file');
    assert.equal(tasks.listTaskSummaries().find((t) => t.id === a.id)!.lastProgressAt, progress, 'listings show current progress');
    clock.tick(5_000);
    assert.equal(indexWrites, 1, 'all steps share one write');
    assert.equal(disk()[a.id].lastProgressAt, progress);

    // Any other change is immediate and carries waiting progress.
    const b = make('b');
    tasks.updateTaskStatus(b.id, 'running');
    clock.tick(100);
    tasks.appendJournal(a.id, { type: 'tool_call', content: 'more' });
    indexWrites = 0;
    tasks.updateTaskStatus(b.id, 'complete');
    assert.equal(indexWrites, 1);
    assert.equal(disk()[b.id].status, 'complete');
    assert.equal(disk()[a.id].lastProgressAt, tasks.loadTask(a.id)!.lastProgressAt);
    clock.tick(10_000);
    assert.equal(indexWrites, 1, 'nothing is left to write');

    // Warm handoff: a late progress write must not undo another gateway's index.
    tasks.appendJournal(a.id, { type: 'tool_call', content: 'draining' });
    const other = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    other.summaries.task_other = { ...other.summaries[b.id], id: 'task_other' };
    other.ids.push('task_other');
    fs.writeFileSync(`${indexPath}.new`, JSON.stringify(other));
    realRename(`${indexPath}.new`, indexPath);
    indexWrites = 0;
    clock.tick(10_000);
    assert.equal(indexWrites, 0);
    assert.ok(disk().task_other, "the other gateway's task survives");

    // Reloading drops the waiting write along with the stale copy.
    tasks.appendJournal(a.id, { type: 'tool_call', content: 'again' });
    tasks.invalidateTaskIndexCaches();
    clock.tick(10_000);
    assert.equal(indexWrites, 0);
    assert.ok(tasks.listTaskSummaries().some((t) => t.id === 'task_other'));
  } finally {
    clock.reset();
    (fs as any).renameSync = realRename;
  }
  const failures: unknown[] = [];
  for (const part of [handoff, liveWait]) await part().catch((error) => { failures.push(error); });
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* temp folder */ }
  for (const error of failures) console.error(error);
  if (!failures.length) console.log('task index progress regression passed');
  process.exit(failures.length ? 1 : 0);
}

if (isPreviousGateway) previousGateway();
else main().catch((error) => { console.error(error); process.exit(1); });
