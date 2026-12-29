// Every task-journal sync dirties the registry, whose save rewrites the whole
// file. A task that just keeps running must not trigger that on each step.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-journal-spacing-'));
process.env.PROMETHEUS_CONFIG_DIR = tmp;
process.env.PROMETHEUS_DATA_DIR = tmp;
process.exitCode = 1;

async function main(): Promise<void> {
  const mod = await import('./resource-store');
  const workspacePath = path.join(tmp, 'ws');
  fs.mkdirSync(workspacePath, { recursive: true });
  const store = mod.getResourceStore(workspacePath) as any;
  assert.ok(path.resolve(store.rootDir).startsWith(path.resolve(tmp)), 'test must run on a temp data dir');
  let syncs: string[] = [];
  const real = store.syncTaskJournal.bind(store);
  store.syncTaskJournal = (task: any) => { syncs.push(`${task.id}:${task.status}`); return real(task); };
  const journal: Record<string, any[]> = {};
  const step = (id: string, status = 'running') => {
    (journal[id] ||= []).push({ timestamp: String(journal[id].length), type: 'tool_call', content: `${id} step ${journal[id].length}` });
    mod.syncTaskJournalResource({ id, title: id, sessionId: `thread_${id}`, status, journal: journal[id].slice(), workspacePath });
  };
  const clock = mock.timers;
  clock.enable({ apis: ['setTimeout', 'setImmediate', 'Date'], now: Date.now() });
  try {
    step('a'); clock.tick(1);
    assert.deepEqual(syncs, ['a:running'], 'the first sync is immediate');

    syncs = [];
    for (let i = 0; i < 28; i++) { clock.tick(500); step('a'); }
    assert.deepEqual(syncs, [], 'steps inside the window wait');
    // Another task's first sync does not pull the waiting one forward.
    step('b'); clock.tick(1);
    assert.deepEqual(syncs, ['b:running']);
    syncs = [];
    clock.tick(1_500);
    assert.deepEqual(syncs, ['a:running'], '28 steps share one sync');
    clock.tick(60_000);
    assert.deepEqual(syncs, ['a:running'], 'an idle task syncs nothing more');

    // A reader gets the newest line without waiting.
    step('a'); clock.tick(1); step('a'); clock.tick(1);
    const id = store.debugState().resources.find((r: any) => r.locator?.taskId === 'a').id;
    step('b'); clock.tick(1); step('b'); clock.tick(1);
    syncs = [];
    const text = store.getThreadResourceContent('thread_a', id).text || '';
    assert.deepEqual(syncs, ['a:running'], 'reading one journal does not flush other running tasks');
    assert.ok(text.includes(`a step ${journal.a.length - 1}`), 'content read includes the waiting line');

    // A status change is immediate and leaves nothing older queued behind it.
    step('a'); clock.tick(1);
    syncs = [];
    step('a', 'complete'); clock.tick(1);
    assert.deepEqual(syncs, ['a:complete']);
    clock.tick(60_000);
    assert.deepEqual(syncs, ['a:complete', 'b:running'], 'the unrelated pending journal still flushes at its deadline');

    // Handoff and exit drain whatever still waits.
    step('b'); clock.tick(1); step('b'); clock.tick(1);
    syncs = [];
    mod.drainTaskJournalSyncs();
    assert.deepEqual(syncs, ['b:running']);
  } finally {
    clock.reset();
  }
  store.flushSync();
  console.log('task journal spacing regression passed');
  process.exitCode = 0;
}

main().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
