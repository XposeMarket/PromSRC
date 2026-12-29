// A running task saves on every tool step. When only its progress time moved,
// the whole index (every task ever run) must not be rewritten each time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-task-index-progress-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.exitCode = 1;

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
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('task index progress regression passed');
  process.exitCode = 0;
}

main().catch((error) => { console.error(error); process.exit(1); });
