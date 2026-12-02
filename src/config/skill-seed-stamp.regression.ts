// Gateway boot skips bundled-skill seeding + trigger-policy migration when every
// input is unchanged since the last clean run (stampFile). Any change to an
// input, and any failed run, must make the next boot do the full pass again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedBundledSkillsIntoDir } from './public-workspace.js';
import { hashJson } from './skill-trigger-migration.js';

const POLICY = { version: 2, mode: 'auto', rules: [{ allOf: ['render', 'portrait'], anyOf: ['photo'] }] };
const SHIPPED = { name: 'portrait-skill', description: 'Portrait rendering', version: '1.0.0' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-seed-stamp-'));
const bundled = path.join(root, 'bundled');
const installed = path.join(root, 'installed');
const stampFile = path.join(root, 'cache', 'skill-seed-stamps.json');
const baseline = { version: 1, skills: { 'portrait-skill': { priorManifestHash: hashJson(SHIPPED), triggerPolicy: POLICY } } };
const infos: string[] = [];
const originalInfo = console.info;
console.info = (...args: unknown[]) => { infos.push(args.join(' ')); };
const later = (file: string, offsetMs: number) => { const t = new Date(Date.now() + offsetMs); fs.utimesSync(file, t, t); };

try {
  fs.mkdirSync(path.join(bundled, 'portrait-skill'), { recursive: true });
  fs.writeFileSync(path.join(bundled, 'portrait-skill', 'skill.json'), JSON.stringify({ ...SHIPPED, triggerPolicy: POLICY }));
  fs.writeFileSync(path.join(bundled, 'portrait-skill', 'SKILL.md'), '# shipped\n');
  // A customized install: the migration preserves it (and says so) on every full pass.
  fs.mkdirSync(path.join(installed, 'portrait-skill'), { recursive: true });
  fs.writeFileSync(path.join(installed, 'portrait-skill', 'skill.json'), JSON.stringify({ ...SHIPPED, description: 'My portraits' }));
  fs.writeFileSync(path.join(installed, 'portrait-skill', 'SKILL.md'), '# mine\n');

  const fullPasses = () => infos.filter((line) => line.includes('Trigger policy migration preserved')).length;
  const boot = (base: unknown = () => baseline) => seedBundledSkillsIntoDir(installed, bundled, base, { stampFile });

  boot();
  assert.equal(fullPasses(), 1, 'first boot does the full pass');
  assert.ok(fs.existsSync(stampFile), 'a clean run is stamped');
  boot();
  assert.equal(fullPasses(), 1, 'unchanged inputs skip the pass');

  // New bundled skill: seeded on the next boot.
  fs.mkdirSync(path.join(bundled, 'new-skill'), { recursive: true });
  fs.writeFileSync(path.join(bundled, 'new-skill', 'SKILL.md'), '# new\n');
  boot();
  assert.ok(fs.existsSync(path.join(installed, 'new-skill', 'SKILL.md')), 'a newly shipped skill is seeded');
  assert.equal(fullPasses(), 2);
  boot();
  assert.equal(fullPasses(), 2, 'stable again after the seed');

  // Installed manifest edited (customization changed): full pass again.
  const installedManifest = path.join(installed, 'portrait-skill', 'skill.json');
  fs.writeFileSync(installedManifest, JSON.stringify({ ...SHIPPED, description: 'My portraits v2' }));
  later(installedManifest, 2000);
  boot();
  assert.equal(fullPasses(), 3, 'an edited installed manifest is re-reviewed');

  // Overlay added: full pass again.
  fs.mkdirSync(path.join(installed, '.manifests'), { recursive: true });
  fs.writeFileSync(path.join(installed, '.manifests', 'portrait-skill.skill.json'), JSON.stringify({ triggers: ['custom'] }));
  boot();
  assert.equal(fullPasses(), 4, 'a new overlay is re-reviewed');

  // Shipped manifest changed (app update): full pass again.
  const shippedManifest = path.join(bundled, 'portrait-skill', 'skill.json');
  fs.writeFileSync(shippedManifest, JSON.stringify({ ...SHIPPED, version: '1.0.1', triggerPolicy: POLICY }));
  later(shippedManifest, 4000);
  boot();
  assert.equal(fullPasses(), 5, 'an updated bundle is re-reviewed');

  // A deleted seeded skill comes back on the next boot.
  fs.rmSync(path.join(installed, 'new-skill'), { recursive: true });
  boot();
  assert.ok(fs.existsSync(path.join(installed, 'new-skill', 'SKILL.md')), 'a removed shipped skill is re-seeded');
  boot();
  const stable = fullPasses();

  // A failed migration is never stamped: the next boot runs the full pass even with unchanged inputs.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    fs.writeFileSync(installedManifest, JSON.stringify({ ...SHIPPED, description: 'My portraits v3' }));
    later(installedManifest, 6000);
    boot(() => ({ version: 9, skills: {} }));
  } finally { console.warn = originalWarn; }
  assert.ok(warnings.some((line) => line.includes('Trigger policy upgrade skipped')), 'the bad baseline is fatal');
  boot();
  assert.equal(fullPasses(), stable + 1, 'after a fatal run the next boot is a full pass');
  boot();
  assert.equal(fullPasses(), stable + 1);

  // Explicit baselines (scripts, tests) are never skipped.
  seedBundledSkillsIntoDir(installed, bundled, baseline, { stampFile });
  assert.equal(fullPasses(), stable + 2, 'an explicit baseline always runs');
  originalInfo('skill seed stamp regression: PASS (unchanged inputs skip; new/edited/overlay/updated/removed inputs and failed runs force the full pass)');
} finally {
  console.info = originalInfo;
  fs.rmSync(root, { recursive: true, force: true });
}
