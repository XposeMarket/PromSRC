import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROCESS_STORE_RESIDENT_NEWEST, PROCESS_STORE_RESIDENT_RECENT, ProcessRunStore } from './store';

// The store indexes every run but keeps only the newest, unfinished and recently opened
// records in memory. Before this, priming held every historical record: 78k terminal runs
// were ~550 MB of gateway heap. Listing, per-chat history, loadRecord and rewrites of runs
// that are no longer resident must behave exactly as before.
function rec(runId: string, startedAt: number, sessionId: string, state = 'exited'): any {
  return {
    runId, sessionId, state, startedAt: new Date(startedAt).toISOString(),
    command: `echo ${runId}`, cwd: '.', mode: 'background', note: 'x'.repeat(2000),
  };
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-proc-resident-'));
  try {
    const base = Date.parse('2026-10-01T00:00:00Z');
    const total: number = 3000;
    const seed = new ProcessRunStore(dir);
    for (let i = 0; i < total; i += 1) {
      // r10..r12 are old runs a crashed gateway left "running": they must stay resident.
      const state = i >= 10 && i <= 12 ? 'running' : 'exited';
      seed.writeRecord(rec(`r${i}`, base + i * 1000, i < 60 ? 'old' : `s${i % 9}`, state));
    }
    assert.ok(seed.residentStats().resident <= 2 * (PROCESS_STORE_RESIDENT_NEWEST + PROCESS_STORE_RESIDENT_RECENT), 'writes alone stay bounded');

    const store = new ProcessRunStore(dir);
    await store.prime();
    const stats = store.residentStats();
    const bound = 2 * (PROCESS_STORE_RESIDENT_NEWEST + PROCESS_STORE_RESIDENT_RECENT) + 3; // + the 3 unfinished
    assert.equal(stats.indexed, total, 'every run is indexed');
    assert.ok(stats.resident >= PROCESS_STORE_RESIDENT_NEWEST, 'newest runs resident');
    assert.ok(stats.resident <= bound, `resident ${stats.resident} bounded`);
    const cache: Map<string, any> = (store as any).recordCache;
    for (const id of ['r10', 'r11', 'r12']) assert.ok(cache.has(id), `unfinished ${id} stays resident`);

    const ids = (list: any[]) => list.map((r) => r.runId);
    const newest: any[] = store.listRecords(500);
    assert.equal(newest.length, 500);
    assert.equal(newest[0].runId, `r${total - 1}`, 'newest first');
    assert.equal(newest[499].runId, `r${total - 500}`, 'newest 500 in order');
    assert.ok(newest.every((r) => r.command && r.note), 'full records');
    assert.ok(newest.every((r) => cache.has(r.runId)), 'newest 500 served from memory');

    // Per-chat history reaches runs that are no longer resident, newest first, full records.
    const old = store.listRecordsForSession('old', 100);
    assert.equal(old.length, 60);
    assert.equal(old[0].runId, 'r59');
    assert.equal(old[59].runId, 'r0');
    assert.ok(old.every((r) => r.command === `echo ${r.runId}`), 'old records read in full');
    assert.equal(store.listRecordsForSession('old', 5).length, 5, 'per-chat limit');

    // loadRecord on an evicted run reads it once, then returns the same resident object.
    const r5 = store.loadRecord('r5');
    assert.equal(r5?.command, 'echo r5');
    assert.equal(store.loadRecord('r5'), r5, 'reopened run is resident');
    assert.equal(store.loadRecord('missing'), null);

    // Rewriting a non-resident run is visible through every path.
    store.writeRecord({ ...rec('r20', base + 20 * 1000, 'old'), title: 'rewritten' });
    assert.equal(store.listRecordsForSession('old', 100).find((r) => r.runId === 'r20')?.title, 'rewritten');
    assert.equal(store.loadRecord('r20')?.title, 'rewritten');

    // Opening many old runs keeps memory bounded; the newest stay resident.
    for (let i = 0; i < 2000; i += 1) store.loadRecord(`r${i}`);
    const after = store.residentStats();
    assert.ok(after.resident <= bound, `resident ${after.resident} bounded after opens`);
    assert.ok(cache.has(`r${total - 1}`), 'newest run still resident');
    assert.deepEqual(ids(store.listRecords(2)), [`r${total - 1}`, `r${total - 2}`], 'order unchanged');

    // Many unfinished runs (never evicted) must not make every write re-trim: the limit grows
    // with them, so trims stay amortized (one per ~700 additions) instead of one per write.
    const busyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-proc-busy-'));
    try {
      const busySeed = new ProcessRunStore(busyDir);
      for (let i = 0; i < 2500; i += 1) busySeed.writeRecord(rec(`b${i}`, base + i * 1000, 'busy', 'running'));
      const busy = new ProcessRunStore(busyDir);
      await busy.prime();
      const b = busy.residentStats();
      assert.equal(b.resident, 2500, 'unfinished runs all stay resident');
      assert.ok(b.trims <= 10, `trims stay amortized with 2500 unfinished runs (got ${b.trims})`);
      assert.ok(busySeed.residentStats().trims <= 10, `writes stay amortized too (got ${busySeed.residentStats().trims})`);
    } finally {
      fs.rmSync(busyDir, { recursive: true, force: true });
    }

    // A new run is newest and resident; an older run moving chats is found under the new chat.
    store.writeRecord(rec('rNew', base + 10_000_000, 'fresh', 'running'));
    assert.equal(store.listRecords(1)[0].runId, 'rNew');
    store.writeRecord(rec('r1', base + 1000, 'moved'));
    assert.deepEqual(ids(store.listRecordsForSession('moved', 10)), ['r1']);
    assert.ok(!store.listRecordsForSession('old', 100).some((r) => r.runId === 'r1'), 'index follows the chat change');
    console.log(`process store resident regression passed (indexed ${stats.indexed}, resident after prime ${stats.resident}, after 2000 opens ${after.resident})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
