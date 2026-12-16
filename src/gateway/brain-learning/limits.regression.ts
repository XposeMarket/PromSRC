import './fixture-env';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Journal, lanes, DAY } from './journal';
import { review, inspect } from './observe';
import { Coordinator } from './coordinator';
import { runReview } from './reviewer';
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-limits-'));
  let now = Date.now();
  const j = new Journal(tmp, 'owner', () => now);
  const src = new Map<string, string>();
  const resolve = (e: { id: string }) => src.get(e.id);
  const svc = new Coordinator(tmp, j, resolve);
  try {
    j.configure('approved', [...lanes]);
    const blank = { errors: [], read: [], offered: [], outcome: 'unknown' as const };
    const add = (message: string, receipt = {}) => {
      const task = String(++now);
      const id = j.admit({ message, task, turn: task, stamp: now, session: task, origin: 'owner' })!;
      src.set(id, message);
      j.finish(id, { ...blank, ...receipt });
    };
    const profile =
      '# User\n## preferences\n- Keep estimates short [2026-01-01] <!-- m:aaa11 -->\n- Keep estimates short [2026-01-01] <!-- m:bbb22 -->\n';
    fs.writeFileSync(svc.file, profile);
    review(j, profile, resolve);
    const dup = svc.list()[0];
    assert.equal(dup.kind, 'duplicate');
    svc.decide(dup.id, 'apply', dup.version);
    assert(fs.readFileSync(svc.file, 'utf8').includes('aaa11'));
    assert(!fs.readFileSync(svc.file, 'utf8').includes('bbb22'));
    const saved = svc.list()[0];
    svc.decide(saved.id, 'undo', saved.version);
    assert.equal(fs.readFileSync(svc.file, 'utf8'), profile);
    assert(!inspect('invoice export', '', { ...blank, read: ['invoice'], routingUnknown: true }));
    assert.equal(
      inspect('I never saw the browser card', '', { ...blank, routingUnknown: true })?.lane,
      'workflow',
    );
    assert.equal(
      inspect('Create a new skill to prepare reports', '', { ...blank, routingUnknown: true })?.lane,
      'skills',
    );
    add('Create a new skill to prepare reports');
    review(j, profile, resolve);
    const design = svc.list()[0];
    assert.equal(design.kind, 'design');
    svc.decide(design.id, 'apply', design.version);
    assert.equal(svc.list()[0].phase, 'pending');
    assert(!fs.existsSync(path.join(tmp, 'skills')));
    svc.decide(design.id, 'withdraw', svc.list()[0].version);
    assert.equal(svc.list()[0].phase, 'declined');
    svc.reconcile();
    assert.equal(
      svc.list().find((x) => x.id === dup.id)?.phase,
      'undone',
      'pending index cannot restore an undone change',
    );
    add('I never saw the browser card');
    review(j, profile, resolve);
    const issue = svc.list()[0];
    svc.decide(issue.id, 'snooze', issue.version);
    review(j, profile, resolve);
    assert.equal(svc.list()[0].phase, 'snoozed');
    now += 8 * DAY;
    review(j, profile, resolve);
    const again = svc.list()[0];
    assert.equal(again.phase, 'open');
    assert.notEqual(again.version, issue.version);
    svc.decide(issue.id, 'decline', again.version);
    review(j, profile, resolve);
    assert.equal(svc.list()[0].phase, 'declined');
    add('I prefer metric units');
    review(j, profile, resolve);
    const trial = svc.list()[0];
    let calls = 0;
    const port = {
      grant: () => true,
      maxInput: 30000,
      maxOutput: 2000,
      inputTokens: () => 54,
      send: async () => {
        calls++;
        j.configure('off', []);
        return '[]';
      },
    };
    assert.equal(await runReview(j, { ...port, maxInput: NaN }), 'deferred');
    assert.equal(await runReview(j, port), 'stale');
    assert.equal(calls, 1);
    assert.throws(() => svc.decide(trial.id, 'apply', trial.version));
    assert.equal(j.view().cases.length, 0);
    console.log(
      'PASS duplicate consolidation/undo, unknown routing, design not install, stale snooze, declined suppression, revoked in-flight review',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
