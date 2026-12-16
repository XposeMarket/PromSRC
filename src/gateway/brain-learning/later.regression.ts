import './fixture-env';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal, lanes, DAY } from './journal';
import { Coordinator } from './coordinator';
import { review } from './observe';
import { ensureRecallIndexWarm } from '../memory-index/recall-index';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'later-'));
let now = Date.now();
const j = new Journal(root, 'one', () => now);
const input = new Map<string, string>();
const source = (e: { id: string }) => input.get(e.id);
const svc = new Coordinator(root, j, source);
const file = svc.file;
const add = (message: string, task: string) => {
  const id = j.admit({ message, turn: task, task, session: 's', stamp: ++now, origin: 'owner' });
  if (id) {
    input.set(id, message);
    j.finish(id, { outcome: 'unknown', errors: [], read: [], offered: [] });
  }
  return id;
};
try {
  j.configure('approved', [...lanes]);
  fs.writeFileSync(file, '# Profile\n## preferences\n- Short labels [2026-01-01] <!-- m:a1234 -->\n');
  ensureRecallIndexWarm(root);
  const original = add('My temporary preference Short labels has expired', 'A')!;
  review(j, fs.readFileSync(file, 'utf8'), source);
  const first = svc.list()[0];
  svc.decide(first.id, 'apply', first.version);
  assert(!fs.readFileSync(file, 'utf8').includes('Short labels'));
  assert.equal(svc.list()[0].receipt, 'verified');
  assert(!require('../prompt-context').loadFullMemoryProfile(root, 'USER.md').includes('Short labels'));
  assert.equal(
    require('../memory-index/recall-index').searchRecall(root, { query: 'Short labels', sources: ['memory'] }).hits
      .length,
    0,
  );
  const id = first.id;
  assert.throws(() => svc.assess(id, original, 'verified'));
  assert(!add('same retry', 'A'));
  const unrelated = add('water the garden', 'unrelated')!;
  assert.throws(() => svc.assess(id, unrelated, 'verified'));
  const later = add('Make new labels', 'B')!;
  svc.assess(id, later, 'verified');
  assert.equal(svc.list()[0].benefit, 'observed_success');
  assert.throws(() => svc.assess(id, later, 'verified'));
  const third = add('Longer labels please', 'C')!;
  svc.assess(id, third, 'failed');
  assert.equal(svc.list()[0].benefit, 'mixed');
  j.transact((s) => {
    s.operations[0].state = 'prepared';
    s.cases[0].phase = 'open';
  });
  new Coordinator(root, new Journal(root, 'one', () => now), source).reconcile();
  assert.equal(svc.list()[0].phase, 'saved');
  assert.equal(j.view().operations.length, 1);
  const before = svc.list()[0];
  fs.appendFileSync(file, 'outside edit');
  assert.throws(() => svc.decide(id, 'undo', before.version));
  assert.equal(new Journal(root, 'two').view().cases.length, 0);
  now += 31 * DAY;
  assert(!svc.list().length);
  console.log(
    'PASS retirement, readback reconciliation, owner follow-up, retry exclusion, mixed evidence, manual conflict, expiry',
  );
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
}
