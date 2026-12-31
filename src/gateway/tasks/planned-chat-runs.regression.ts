import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PlannedChatRunStore } from './planned-chat-runs';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'planned-chat-test-'));
  try {
    const filename = path.join(dir, 'runs.json');
    let store = new PlannedChatRunStore(filename);
    const progress = { source: 'declared', taskSummary: 'Build feature', activeIndex: 0, items: [{ text: 'Build', status: 'in_progress' }, { text: 'Test', status: 'pending' }] };
    const live = new Set(['a','b','c','d']);
    await store.progress('invalid', 's', { ...progress, items: [] }, '');
    await store.progress('preflight', 's', { ...progress, source: 'preflight' }, '');
    assert.equal(store.list(live).length, 0);
    for (const id of live) await store.progress(id, `s-${id}`, progress, '');
    assert.equal(store.list(live).length, 4);
    await store.progress('a', 's-a', { ...progress, taskSummary: 'Replacement', activeIndex: 2, items: progress.items.map(item => ({...item, status: 'done'})) }, '');
    assert.equal(store.list(live).length, 4);
    assert.equal(store.list(live).find(r => r.runtimeId === 'a')?.status, 'running', 'completed steps do not finish execution');
    assert.equal(store.list(live, [{ sessionId: 's-a', createdAt: new Date().toISOString() }]).find(r => r.runtimeId === 'a')?.status, 'awaiting_user_input');
    assert.equal(store.list(live, [{ sessionId: 's-a', createdAt: 1 }]).find(r => r.runtimeId === 'a')?.status, 'running', 'old requests do not hijack new runs');
    await store.finish('a', 'completed'); await store.finish('b', 'failed'); await store.finish('c', 'cancelled');
    await store.progress('a', 's-a', progress, 'stale');
    store = new PlannedChatRunStore(filename);
    const rows = store.list(new Set());
    assert.equal(rows.find(r => r.runtimeId === 'a')?.status, 'completed');
    assert.equal(rows.find(r => r.runtimeId === 'a')?.title, 'Replacement');
    assert.equal(rows.find(r => r.runtimeId === 'b')?.status, 'paused');
    assert.equal(rows.find(r => r.runtimeId === 'c')?.status, 'cancelled');
    assert.equal(rows.find(r => r.runtimeId === 'd')?.status, 'paused');
    await store.progress('e', 's-d', progress, '', 'd');
    assert.equal(store.list(new Set(['e'])).find(r => r.runtimeId === 'e')?.resumedFromRuntimeId, 'd');
    assert.equal(store.list(new Set(['e'])).length, 4, 'continuation replaces prior card instead of duplicating it');
    assert.deepEqual(rows.find(r => r.runtimeId === 'd')?.supportedActions, ['open_chat', 'resume']);
    await store.progress('unfinished', 'unfinished-chat', progress, '');
    await store.finish('unfinished', 'completed');
    assert.equal(store.get('unfinished')?.status, 'paused', 'normal return with pending steps is not completed');
    assert.equal(store.get('unfinished')?.completedAt, undefined);
    const multi = path.join(dir, 'multi');
    const alive = (pid: number) => pid === 111 || pid === 222;
    const oldOwner = new PlannedChatRunStore(multi, 111, alive);
    const newOwner = new PlannedChatRunStore(multi, 222, alive);
    await oldOwner.progress('old', 'same', progress, '');
    const before = fs.readdirSync(multi).map(name => fs.readFileSync(path.join(multi, name), 'utf8')).join('');
    assert.equal(newOwner.list(new Set())[0].status, 'running', 'foreign owner still live');
    assert.equal(fs.readdirSync(multi).map(name => fs.readFileSync(path.join(multi, name), 'utf8')).join(''), before, 'polling does not write');
    await oldOwner.progress('old', 'same', { ...progress, items: progress.items.map(item => ({ ...item, status: 'done' })) }, '');
    await oldOwner.finish('old', 'completed');
    await newOwner.progress('new', 'same', progress, '');
    assert.equal(newOwner.list(new Set(['new'])).find(r => r.runtimeId === 'old')?.status, 'completed', 'late terminal visible across stores');
    await newOwner.finish('old', 'failed');
    assert.equal(oldOwner.list(new Set()).find(r => r.runtimeId === 'old')?.status, 'completed', 'foreign writer cannot replace outcome');
    assert.equal(oldOwner.list(new Set()).length, 2, 'concurrent owners preserve different records');
    const now = Date.now;
    try {
      Date.now = () => 1000; await oldOwner.progress('older', 'shared', progress, '');
      Date.now = () => 2000; await oldOwner.progress('newer', 'shared', progress, '');
      const pending = oldOwner.list(new Set(['older','newer']), [{sessionId:'shared',createdAt:2500}]);
      assert.equal(pending.find(r => r.runtimeId === 'older')?.status, 'running');
      assert.equal(pending.find(r => r.runtimeId === 'newer')?.status, 'awaiting_user_input');
    } finally { Date.now = now; }
    await newOwner.resume('older', 'recovered', 'shared');
    assert.equal(oldOwner.get('older')?.status, 'running', 'recovery never rewrites prior owner');
    // A chat resuming after a restart waits for its own record, not for the sweep of a full history.
    const full = path.join(dir, 'full');
    fs.mkdirSync(full);
    const old = { sourceKind: 'planned_chat', sessionId: 'other', ownerPid: 1, status: 'completed', runtimeProgress: progress };
    const fileOf = (id: string) => `${createHash('sha256').update(id).digest('hex')}.json`;
    for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(full, fileOf(`old-${i}`)), JSON.stringify({ ...old, runtimeId: `old-${i}`, updatedAt: i + 1 }));
    const io = require('node:fs/promises');
    const readFile = io.readFile;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let releaseOwn = () => {};
    const heldOwn = new Promise<void>(resolve => { releaseOwn = resolve; });
    let seenRunning: (() => void) | undefined;
    io.readFile = async (...args: any[]) => {
      const own = path.basename(String(args[0])) === fileOf('resumed');
      if (!own) await held;
      const text = await readFile(...args);
      if (own && seenRunning) { seenRunning(); seenRunning = undefined; await heldOwn; }
      return text;
    };
    try {
      const resumed = new PlannedChatRunStore(full);
      void resumed.progress('resumed', 'resumed-chat', progress, '');
      assert.equal(await resumed.waitForWrites('resumed-chat'), true, 'pruning old plans must not block the resumed chat');
      assert.equal(resumed.get('resumed')?.status, 'running');
      release();
      const names = () => fs.readdirSync(full).filter(name => name.endsWith('.json'));
      const swept = async () => { while ((resumed as any).sweep) await (resumed as any).sweep; };
      await swept();
      assert.equal(names().length, 501, 'the sweep still keeps 500 finished plans next to the running one');
      assert.equal(resumed.get('old-0'), undefined, 'the oldest finished plan is the one removed');
      assert.ok(resumed.get('resumed'), 'the running plan is never pruned');
      // A plan that ends after the sweep read it as running is counted by the next sweep.
      const seen = new Promise<void>(resolve => { seenRunning = resolve; });
      (resumed as any).startSweep();
      await seen;
      await resumed.finish('resumed', 'completed');
      assert.equal(await resumed.waitForWrites('resumed-chat'), true, 'a held sweep must not block the finished chat');
      releaseOwn();
      await swept();
      assert.equal(names().length, 500, 'the plan that ended during the sweep counts toward the limit');
      assert.equal(resumed.get('old-1'), undefined);
      assert.ok(resumed.get('resumed'), 'the newest finished plan stays');
    } finally { release(); releaseOwn(); io.readFile = readFile; }
    console.log('PASS a full plan history is pruned without blocking the resumed chat');
    console.log('PASS per-runtime multi-owner persistence, read-only polls, newest waiting scope');
    console.log('PASS planned chat validation, four runs, replacement, waiting, persistence, terminal outcomes, recovery linkage');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error); process.exit(1); });
