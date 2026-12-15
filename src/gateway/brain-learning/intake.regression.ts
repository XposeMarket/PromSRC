import './fixture-env';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { extractReceipt, resolveOriginal } from './intake';
import { digest, Journal, lanes } from './journal';
import { inspect, review } from './observe';
const row = { stamp: 77, version: digest('Never do that') };
const msg = { timestamp: 77, role: 'user', content: 'Never do that' };
assert.equal(resolveOriginal(row, [msg], digest), msg.content);
for (const history of [[msg, msg], [{ ...msg, role: 'assistant' }], [{ ...msg, content: 'changed' }], []])
  assert.equal(resolveOriginal(row, history, digest), undefined);
assert.equal(
  extractReceipt(
    [
      { name: 'send', error: true },
      { name: 'send', error: false },
    ],
    [],
    true,
  ).outcome,
  'unknown',
);
assert.equal(extractReceipt([{ name: 'send', error: true }], [], true).outcome, 'failed');
assert.equal(extractReceipt([], [], false).partial, true);

// Verdict fixture: export failed, search failed then succeeded. The search retry
// must not mark the export recovered or route the episode to skill design.
const mixed = extractReceipt(
  [
    { name: 'export', args: { path: 'report.csv' }, error: true },
    { name: 'search', args: { query: 'monthly totals' }, error: true },
    { name: 'search', args: { query: 'monthly totals' }, error: false },
  ],
  [],
  true,
);
assert.equal(mixed.recovered, false);
assert.deepEqual(mixed.unresolved, ['export']);
// Without a known target, the full argument set is the effect: a different query is not a recovery.
const query = extractReceipt(
  [
    { name: 'search', args: { query: 'totals' }, error: true },
    { name: 'search', args: { query: 'weather' }, error: false },
  ],
  [],
  true,
);
assert.equal(query.recovered, false);
assert.deepEqual(query.unresolved, ['search']);
// Argument order does not change the identity.
assert.equal(
  extractReceipt(
    [
      { name: 'search', args: { query: 'totals', limit: 5 }, error: true },
      { name: 'search', args: { limit: 5, query: 'totals' }, error: false },
    ],
    [],
    true,
  ).recovered,
  true,
);
// Different actions on the same target are different effects.
const action = extractReceipt(
  [
    { name: 'file_op', args: { action: 'delete', path: 'a.csv' }, error: true },
    { name: 'file_op', args: { action: 'read', path: 'a.csv' }, error: false },
  ],
  [],
  true,
);
assert.equal(action.recovered, false);
assert.deepEqual(action.unresolved, ['file_op']);
assert.deepEqual(inspect('Export the monthly totals', '', { ...mixed, routingUnknown: false }), {
  lane: 'workflow',
  kind: 'investigate',
  target: 'export',
});
// A success for a different target of the same tool is a different effect.
const other = extractReceipt(
  [
    { name: 'export', args: { path: 'a.csv' }, error: true },
    { name: 'export', args: { path: 'b.csv' }, error: false },
  ],
  [],
  true,
);
assert.equal(other.recovered, false);
assert.deepEqual(other.unresolved, ['export']);
// The same effect retried successfully is a genuine recovery.
const same = extractReceipt(
  [
    { name: 'export', args: { path: 'a.csv' }, error: true },
    { name: 'export', args: { path: 'a.csv' }, error: false },
  ],
  [],
  true,
);
assert.equal(same.recovered, true);
assert.deepEqual(same.unresolved, []);
assert.equal(inspect('Export the totals', '', { ...same, routingUnknown: false })?.kind, 'design');

// End to end through the journal and review: the unresolved export stays visible.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-intake-'));
try {
  const j = new Journal(tmp, 'owner');
  j.configure('approved', [...lanes]);
  const text = 'Export the monthly totals';
  const id = j.admit({ origin: 'owner', task: 't', turn: 't', session: 's', stamp: 1, message: text })!;
  j.finish(id, mixed);
  const stored = j.view().events.find((e) => e.id === id)!.receipt!;
  assert.equal(stored.recovered, false);
  assert.deepEqual(stored.unresolved, ['export']);
  review(j, '', (e) => (e.id === id ? text : undefined));
  const cases = j.view().cases;
  assert.equal(cases.length, 1);
  assert.equal(cases[0].lane, 'workflow');
  assert.equal(cases[0].target, 'export');
  assert(!cases.some((c) => c.lane === 'skills'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(
  'PASS exact originals, ambiguous source refusal, tool failure is not terminal success, recovery is tracked per intended effect',
);
