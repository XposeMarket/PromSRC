import './fixture-env';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal, lanes } from './journal';
import { Coordinator } from './coordinator';
import { review } from './observe';
import { draftMemory } from './memory-change';
import { checkProfile, checkHandoff, designReview } from './prombench';
import { SkillsManager } from '../skills-runtime/skills-manager';
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-'));
try {
  const raw =
    '# Profile\n## preferences\n- The project name is Maple [2026-01-01] <!-- m:abcde -->\n- Preserve this except for calls [2026-01-02] <!-- m:abcdf -->\n';
  const draft = draftMemory(
    { id: 'x', at: Date.now(), kind: 'replace' },
    'The new project name is Cedar, replace Maple',
    raw,
  )!;
  assert(checkProfile(raw, draft));
  assert(!checkProfile(raw, { ...draft, next: draft.next.replace('except for calls', 'for all work') }));
  assert(!checkProfile(raw, { ...draft, next: raw }));
  assert(!checkHandoff('workflow', JSON.stringify({ steps: ['trust me'] })));
  const j = new Journal(root, 'owner');
  j.configure('approved', [...lanes]);
  const texts = new Map<string, string>();
  const src = (e: { id: string }) => texts.get(e.id);
  const manager = new SkillsManager(root);
  const dir = path.join(root, 'skills', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: Reports\ndescription: Prepare the weekly summary\n---\nCollect totals.\nUse old_report for output.',
  );
  fs.writeFileSync(
    path.join(dir, 'skill.json'),
    JSON.stringify({
      id: 'reports',
      name: 'Reports',
      description: 'Prepare the weekly summary',
      triggers: ['weekly summary'],
      entrypoint: 'SKILL.md',
    }),
  );
  manager.scanSkills();
  const add = (message: string, receipt = {}) => {
    const task = String(texts.size);
    const id = j.admit({ session: task, turn: task, task, origin: 'owner', stamp: texts.size, message })!;
    texts.set(id, message);
    j.finish(id, { errors: [], read: [], offered: [], outcome: 'unknown', ...receipt });
  };
  add('Create a new skill for weekly summary');
  add('Create a new skill for garden planning');
  add('PRIVATE_SOURCE', { errors: ['old_report'], read: ['reports'], offered: ['reports'], recovered: true });
  review(j, '', src);
  const svc = new Coordinator(root, j, src, manager);
  const rows = svc.list();
  assert.equal(rows.length, 3);
  const procedure = rows.find((x) => x.kind === 'procedure')!;
  assert(
    procedure.after.includes('old_report') &&
      procedure.after.includes('SKILL.md') &&
      !procedure.after.includes('PRIVATE_SOURCE'),
  );
  assert(rows.some((x) => x.after.includes('Overlap: reports')));
  assert(rows.every((x) => x.after.includes('not tested') && x.canApply));
  svc.decide(procedure.id, 'apply', procedure.version);
  const held = svc.list().find((x) => x.id === procedure.id)!;
  assert.equal(held.phase, 'pending');
  assert(!held.canApply);
  assert(held.effect);
  assert(!fs.readFileSync(j.file, 'utf8').includes('Use old_report'));
  assert.throws(() => svc.decide(procedure.id, 'apply', held.version));
  assert(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('Use old_report'));
  const plan = designReview('design', undefined, 'Create a new skill for home work', undefined, manager);
  assert(!checkHandoff('skills', JSON.stringify({ ...plan, install: true })));
  console.log(
    'PASS before/after profile preservation, distinct design handoffs, overlap, bounded procedure diff and no execution or install',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
