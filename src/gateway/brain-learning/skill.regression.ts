import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import './fixture-env';
import { Journal, lanes } from './journal';
import { review } from './observe';
import { Coordinator } from './coordinator';
import { SkillsManager, rankSkillMatches } from '../skills-runtime/skills-manager';
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'curator-bench-'));
async function main() {
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const skill = 'invoice-workflow',
    dir = path.join(root, 'skills', skill);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: Ledger\ndescription: Reconcile accounts\n---\nCheck totals and rows.',
  );
  fs.writeFileSync(
    path.join(dir, 'skill.json'),
    JSON.stringify({
      id: skill,
      name: 'Ledger',
      description: 'Reconcile accounts',
      triggers: ['billing archive', 'invoice workflow'],
      entrypoint: 'SKILL.md',
    }),
  );
  const manager = new SkillsManager(root);
  manager.scanSkills();
  assert(manager.get(skill));
  const j = new Journal(root, 'owner');
  j.configure('approved', [...lanes]);
  const input = new Map<string, string>();
  const source = (e: { id: string }) => input.get(e.id);
  const svc = new Coordinator(root, j, source, manager);
  function add(text: string, offered: boolean, read: boolean) {
    const task = String(input.size);
    const id = j.admit({
      message: text,
      origin: 'owner',
      turn: task,
      task,
      session: 'case' + task,
      stamp: input.size + 12,
    })!;
    input.set(id, text);
    j.finish(id, { offered: offered ? [skill] : [], read: read ? [skill] : [], errors: [], outcome: 'unknown' });
    return id;
  }
  const a = add('invoice export', false, true);
  review(j, '', source);
  const row = svc.list()[0];
  assert.equal(row.check, 'inconclusive');
  assert.throws(() => svc.decide(row.id, 'apply', row.version));
  const b = add('invoice export for April', false, true),
    d = add('check billing archive', true, true),
    n = add('water the garden', false, false);
  for (const id of [a, b, d, n]) svc.label(row.id, id, id === n ? 'irrelevant' : 'relevant');
  const ready = svc.list()[0];
  assert.equal(ready.check, 'pass', ready.reason);
  assert(ready.after.includes('invoice export'));
  assert(
    !rankSkillMatches(manager.getAll(), 'invoice export from June', { limit: 1 }).some(
      (m) => m.confidence === 'high',
    ),
  );
  svc.decide(row.id, 'apply', ready.version);
  const reload = require('node:child_process').spawnSync(
    process.execPath,
    [...process.execArgv, path.join(__dirname, 'reload-probe' + path.extname(__filename)), 'skills'],
    {
      encoding: 'utf8',
      timeout: 45000,
      env: { ...process.env, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root },
    },
  );
  assert.equal(reload.status, 0, String(reload.stderr));
  assert.match(reload.stdout, /PASS fresh process/);
  const fresh = new SkillsManager(root);
  fresh.scanSkills();
  assert.equal(rankSkillMatches(fresh.getAll(), 'invoice export from June', { limit: 1 })[0]?.id, skill);
  assert(
    fresh
      .buildTurnContext('invoice export from June', { sessionId: 'unseen', executionMode: 'interactive' })
      .includes(skill),
  );
  assert(
    !fresh
      .buildTurnContext('water the garden', { sessionId: 'negative', executionMode: 'interactive' })
      .includes(skill),
  );
  assert.equal(rankSkillMatches(fresh.getAll(), 'water the garden', { limit: 1 }).length, 0);
  assert.equal(rankSkillMatches(fresh.getAll(), 'billing archive', { limit: 1 })[0]?.id, skill);
  const { skillsCapabilityExecutor } = await import('../agents-runtime/capabilities/skills-executor');
  const found = rankSkillMatches(fresh.getAll(), 'invoice export from June', { limit: 1 })[0];
  const read = await skillsCapabilityExecutor.execute({
    name: 'skill_read',
    args: { id: found.id },
    sessionId: 'unseen',
    workspacePath: root,
    deps: { skillsManager: fresh } as any,
  });
  assert.equal(read.error, false);
  assert.match(String(read.result), /Check totals and rows\./);
  const installed = svc.list()[0];
  assert.equal(installed.phase, 'saved');
  // Native owner window for a routing undo uses the coordinator's saved view as-is.
  const { brainConsentView } = require('../../../electron/owner-consent.js');
  const gen = j.view().gen;
  const undoView = brainConsentView(
    { action: 'undo', generation: gen, id: row.id, version: installed.version },
    { generation: gen, case: installed },
  );
  assert(undoView.lanes.includes('skills'));
  assert(undoView.detail.includes(`Current:\n${installed.before}`));
  assert(undoView.detail.includes(`After undo:\n${installed.after}`));
  assert(installed.before.includes('invoice export'), 'current routing is the live saved trigger set');
  assert(!installed.after.includes('invoice export'), 'undo restores the prior trigger set');
  svc.decide(row.id, 'undo', installed.version);
  assert(!manager.get(skill)?.triggers.includes('invoice export'));
  const other = new Journal(root, 'second');
  other.configure('approved', ['skills']);
  const check = new Coordinator(root, other, source, manager);
  function sample(text: string, offer = false) {
    const task = String(input.size);
    const id = other.admit({ message: text, origin: 'owner', turn: task, task, session: 's', stamp: input.size })!;
    input.set(id, text);
    other.finish(id, { offered: offer ? [skill] : [], read: [], errors: [], outcome: 'unknown' });
    return id;
  }
  const extra = sample('billing archive', true),
    miss = sample('billing archive this quarter', true),
    good = sample('invoice workflow', true),
    quiet = sample('replant the garden');
  review(other, '', source);
  assert(!check.list().length, 'not reading is not a negative');
  assert.throws(() => check.reportOffer(quiet, skill));
  check.reportOffer(extra, skill);
  const over = check.list()[0];
  check.label(over.id, good, 'relevant');
  check.label(over.id, miss, 'irrelevant');
  check.label(over.id, quiet, 'irrelevant');
  const reduced = check.list()[0];
  assert.equal(reduced.check, 'pass', reduced.reason);
  assert(!reduced.after.includes('billing archive'));
  check.decide(over.id, 'apply', reduced.version);
  assert(!manager.get(skill)?.triggers.includes('billing archive'));
  const revert = check.list()[0];
  check.decide(over.id, 'undo', revert.version);
  assert(manager.get(skill)?.triggers.includes('billing archive'));
  console.log('PASS owner-reported over-trigger removed, valid route preserved and undo verified');
  console.log(
    'PASS Curator: cold gate, independent target + preservation + negative, approval, actual new routing task after reload and rollback',
  );
}
void main()
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
