import './fixture-env';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DAY, Journal, lanes } from './journal';
import { review } from './observe';
import { request } from './gateway';
import { Coordinator } from './coordinator';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-retention-'));
let now = Date.UTC(2026, 0, 1);
const clock = () => now;
const blank = { offered: [], read: [], errors: [], outcome: 'unknown' as const };
const disk = (j: Journal) => fs.readFileSync(j.file, 'utf8');
try {
  // 1. Restart: an admission interrupted before its terminal receipt.
  const j = new Journal(tmp, 'owner', clock);
  j.configure('approved', [...lanes]);
  const orphan = j.admit({ origin: 'owner', task: 'o', turn: 'o', session: 's', stamp: 1, message: 'Use Celsius' })!;
  review(j, '', () => 'Use Celsius');
  const before = request(new Coordinator(tmp, j, () => undefined));
  assert.equal(before.waiting, 1, 'the interrupted admission is waiting before restart');
  assert.equal(before.gaps, 0);
  // The same process never reconciles its own in-flight admission.
  assert.equal(j.reconcile(), 0);
  // A restarted process has a different boot identity.
  assert.equal(j.reconcile('restarted-gateway'), 1);
  const after = request(new Coordinator(tmp, j, () => undefined));
  assert.equal(after.waiting, 0, 'abandoned admission no longer waits');
  assert.equal(after.gaps, 1, 'abandoned admission is counted as a gap');
  const row = j.view().events.find((e) => e.id === orphan)!;
  assert.equal(row.receipt?.outcome, 'unknown');
  assert.equal(row.receipt?.partial, true);
  assert.equal(row.inspected, true);
  j.finish(orphan, { ...blank, outcome: 'failed' });
  assert.equal(j.view().events.find((e) => e.id === orphan)!.receipt?.outcome, 'unknown', 'a late receipt cannot rewrite it');
  assert.equal(j.reconcile('restarted-gateway'), 0, 'reconcile is idempotent');

  // 2. Capacity: 383 waiting events plus the reconciled orphan fill the store.
  for (let i = 0; i < 383; i++) {
    const t = 'c' + i;
    const id = j.admit({ origin: 'owner', task: t, turn: t, session: 's', stamp: i + 10, message: 'x' })!;
    assert(id);
    j.finish(id, blank);
  }
  assert.equal(j.view().events.length, 384);
  const gaps = j.view().gaps;
  const fresh = j.admit({ origin: 'owner', task: 'new', turn: 'new', session: 's', stamp: 999, message: 'y' });
  assert(fresh, 'reconciled capacity is reclaimed for a new admission');
  const s = j.view();
  assert.equal(s.events.length, 384);
  assert(!s.events.some((e) => e.id === orphan), 'the reconciled orphan was evicted');
  assert.equal(s.gaps, gaps + 1, 'eviction is accounted as a gap');
  // A second restart: the in-flight admission is reconciled too, then nothing else is evictable.
  assert.equal(j.reconcile('second-restart'), 1);

  // 3. Day 31: inactive scopes lose expired data on disk, not only in view().
  const idle = new Journal(tmp, 'idle-owner', clock);
  idle.configure('observe', ['memory']);
  const old = idle.admit({ origin: 'owner', task: 'i', turn: 'i', session: 'q', stamp: 1, message: 'Use metric' })!;
  idle.finish(old, blank);
  assert(disk(idle).includes(old));
  now += 31 * DAY;
  assert(!idle.view().events.some((e) => e.id === old), 'view hides the expired event');
  assert(disk(idle).includes(old), 'precondition: nothing has transacted this scope yet');
  const activeBefore = disk(j);
  Journal.maintain(tmp, clock, 'third-restart');
  assert(!disk(idle).includes(old), 'expired event is gone from disk for the inactive scope');
  assert.equal(JSON.parse(disk(idle)).events.length, 0);
  assert.notEqual(disk(j), activeBefore, 'every scope in the store is maintained');
  assert.equal(JSON.parse(disk(j)).events.length, 0);
  // Unchanged stores are not rewritten.
  const mtime = fs.statSync(idle.file).mtimeMs;
  Journal.maintain(tmp, clock, 'third-restart');
  assert.equal(fs.statSync(idle.file).mtimeMs, mtime);
  console.log(
    'PASS restart reconciles orphan admissions to unknown gaps, reclaims capacity, and persists day-31 expiry for inactive scopes',
  );
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
