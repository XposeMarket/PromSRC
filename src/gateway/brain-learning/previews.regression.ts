import assert from 'node:assert/strict';
import { draftMemory } from './memory-change';
import { runReview } from './reviewer';
import { Journal, lanes } from './journal';
import { review } from './observe';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const profile =
  '# Profile\n## preferences\n- The project name is Maple [2025-04-20] <!-- m:fruit -->\n- Always use model A except for writing [2025-04-21] <!-- m:berry -->\n';
const c = { at: Date.now(), id: '12345678', kind: 'replace' };
const draft = draftMemory(c, 'The new project name is Cedar, replace Maple', profile)!;
assert(draft.next.includes('Cedar'));
assert(!draft.next.includes('Maple'));
assert(draft.next.includes('except for writing'));
assert(draft.next.includes('m:fruit'));
assert(
  !draftMemory(
    c,
    'The new project name is Cedar, replace Maple',
    profile.replace('m:fruit -->', 'm:fruit -->\n  - never remove'),
  ),
);
assert(!draftMemory(c, 'The new project name is Cedar, replace Maple', profile + profile));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
try {
  const j = new Journal(temp, 'owner');
  j.configure('observe', [...lanes]);
  let calls = 0;
  const route = {
    grant: () => true,
    maxInput: 30000,
    maxOutput: 2000,
    inputTokens: () => 42,
    send: async () => {
      calls++;
      return '{bad';
    },
  };
  async function probe() {
    assert.equal(await runReview(j, route), 'quiet');
    const id = j.admit({ message: 'Use Celsius', task: '1', turn: 'a', session: 's', stamp: 1, origin: 'owner' })!;
    j.finish(id, { errors: [], read: [], offered: [], outcome: 'unknown' });
    review(j, '', () => 'Use Celsius');
    assert.equal(await runReview(j, { ...route, grant: () => false }), 'deferred');
    assert.equal(await runReview(j, { ...route, inputTokens: () => 30001 }), 'deferred');
    assert.equal(await runReview(j, route), 'invalid');
    assert.equal(await runReview(new Journal(temp, 'owner'), route), 'spent');
    assert.equal(calls, 1);
    console.log(
      'PASS precise replacement, protected exceptions, quiet day, bounded lease, invalid result and restart',
    );
  }
  probe()
    .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
} catch (error) {
  fs.rmSync(temp, { recursive: true, force: true });
  throw error;
}
