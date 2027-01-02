import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { OwnershipJournal, preview, inventoryDigest } from './ownership';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
const item = (key: string, body: string) => ({ key, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') });
const entries = [item('thread', 'first\nsecond'), item('context', 'notes')];
const journal = (id: string) => new OwnershipJournal(path.join(root, id), id);
try {
  assert.equal(inventoryDigest(entries), inventoryDigest([...entries].reverse()));
  assert.throws(() => inventoryDigest([...entries, item('THREAD', 'collision')]));
  for (const kind of ['project', 'chat'] as const) {
    for (const fault of ['freeze', 'stage', 'retire', 'activate', 'corrupt', 'edit', 'cancel', 'none']) {
      const p = preview({ source: 'a', destination: 'b', kind, subject: 'example', epoch: 4 }, entries);
      let writer = 'a', retired = false, active = false, stopped = false, staged = false, activations = 0;
      function interrupt(step: string) {
        if (step === fault && !stopped) { stopped = true; throw new Error('interrupted'); }
      }
      const source = {
        freeze() { assert.notEqual(writer, 'b'); writer = ''; interrupt('freeze'); },
        release() { assert(!retired && !active); writer = 'a'; },
        inventory() { return fault === 'edit' && staged ? [item('thread', 'changed')] : entries; },
        retire() { assert.notEqual(writer, 'a'); retired = true; interrupt('retire'); },
      };
      const target = {
        stage() { assert.equal(writer, ''); staged = true; interrupt('stage'); },
        inventory() { assert(staged); return fault === 'corrupt' ? [item('thread', 'bad')] : entries; },
        activate() { assert(retired); if (!active) activations++; active = true; writer = 'b'; interrupt('activate'); },
        discard() { assert(!active); staged = false; },
      };
      const resume = () => journal('a').resume(p, source, journal('b'), target);
      assert.throws(() => journal('b').start(p, source));
      if (fault === 'cancel') {
        journal('a').start(p, source);
        journal('b').prepare(p, target);
      } else if (fault !== 'none') assert.throws(resume, /interrupted|contents changed/);
      if (['cancel', 'corrupt', 'edit'].includes(fault)) {
        journal('a').cancel(p, source);
        resume();
        assert.equal(writer, 'a'); assert(!staged); assert.equal(journal('b').status(p), 'cancelled');
        assert.throws(() => journal('b').prepare(p, target));
        continue;
      }
      if (['retire', 'activate'].includes(fault)) assert.throws(() => journal('a').cancel(p, source));
      resume(); resume();
      assert.equal(writer, 'b'); assert.equal(activations, 1);
      assert.equal(journal('a').status(p), 'forwarded'); assert.equal(journal('b').status(p), 'active');
      assert.throws(() => journal('a').cancel(p, source));
      assert.throws(() => journal('a').status({ ...p, epoch: 5 }));
      assert.throws(() => journal('a').status({ ...p, id: '../../wrong' }));
    }
  }
  console.log('Ownership journal: 16 simulated handoffs, interruption, cancellation, stale receipts and inventory checks passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
