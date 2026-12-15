import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal, digest, outcome, follow, screen } from './journal';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-check-'));
try {
  const j = new Journal(tmp, 'principal-1');
  const source = {
    session: 'test_1',
    stamp: 125,
    message: 'I never saw PRIVATE_MARKER',
    turn: 'evt',
    task: 'lineage',
    origin: 'owner' as const,
  };
  const other = new Journal(tmp, 'principal-2');
  assert.throws(
    () => other.configure('approved', ['skills'], j.view().gen),
    'fresh settings are also owner-bound',
  );
  assert.equal(j.admit(source), undefined);
  assert.equal(fs.existsSync(j.file), false);
  j.configure('observe', ['memory', 'skills', 'workflow']);
  for (const origin of ['timer', 'agent', 'legacy', 'channel', 'benchmark', 'resumed'])
    assert.equal(j.admit({ ...source, origin }), undefined);
  const event = j.admit(source)!;
  j.finish(event, { offered: [], read: [], errors: ['proposal'], outcome: 'failed' });
  assert.equal(j.admit({ ...source, turn: 'retry' }), undefined);
  assert.equal(j.view().events.length, 1);
  assert(!fs.readFileSync(j.file, 'utf8').includes('PRIVATE_MARKER'));
  assert.equal(new Journal(tmp, 'principal-2').view().events.length, 0);
  assert.equal(outcome({ status: 'pending' }), 'unknown');
  assert.equal(outcome({ status: 'pending', id: 'p' }), 'pending');
  assert.equal(outcome({ status: 'failed', id: 'p' }), 'failed');
  assert.equal(outcome({ status: 'executed', id: 'p' }), 'unknown');
  assert.equal(outcome({ status: 'executed', id: 'p', verified: true }), 'verified');
  assert.equal(follow(['verified', 'failed']), 'mixed');
  assert.equal(follow([]), 'no_opportunity');
  assert.equal(screen({ source: true, target: true, behavior: null, authority: true }), 'inconclusive');
  assert.equal(screen({ source: true, target: true, behavior: false, authority: true }), 'regression');
  assert.equal(screen({ source: false, target: true, behavior: true, authority: true }), 'hard_block');
  j.revoke('test_1');
  assert.equal(j.view().events.length, 0);
  const stale = j.admit({ ...source, session: 'test_2' })!;
  j.configure('off', []);
  j.configure('observe', ['memory']);
  j.finish(stale, { offered: [], read: [], errors: [], outcome: 'verified' });
  assert(!j.view().events.some((e) => e.receipt?.outcome === 'verified'));
  j.configure('approved', []);
  assert.equal(j.admit(source), undefined, 'empty lanes mean no intake');
  j.configure('approved', ['memory']);
  const restricted = j.admit(source)!;
  j.finish(restricted, { offered: ['secret-skill'], read: [], errors: [], outcome: 'unknown' });
  j.configure('approved', ['memory', 'skills']);
  assert(
    !j.view().events.find((e) => e.id === restricted)?.receipt?.offered.length,
    'a later opt-in is not retroactive',
  );
  assert.equal(digest('one').length, 64);
  console.log('PASS scoped journal, origin, revocation, stale completion, independent grades');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
