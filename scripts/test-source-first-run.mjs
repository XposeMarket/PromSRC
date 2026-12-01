import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import policy from './public-skill-policy.js';
import { resolveSkillBundle } from '../electron/bundled-skills-path.js';
import { createRequire } from 'node:module';
const { ensurePublicWorkspaceScaffold, seedBundledSkills } = createRequire(import.meta.url)('../src/config/public-workspace.ts');

const {ownersFromWindowsNetstat} = createRequire(import.meta.url)('../src/cli/windows-port-owners.ts');
const tcp = 'TCP  127.0.0.1:51234  0.0.0.0:0  LISTENING  300';
assert.deepEqual(ownersFromWindowsNetstat(tcp, 5123), []);
const listener = 'TCP  [::]:8123  [::]:0  LISTENING  301';
const client = 'TCP  [::1]:8123  [::1]:51345  ESTABLISHED  301';
for (const snapshot of [[listener, client], [client, listener]]) assert.deepEqual(ownersFromWindowsNetstat(snapshot.join('\r\n'), 8123), [301]);
assert.deepEqual(ownersFromWindowsNetstat('TCP  [::]:8123  [::]:0  LISTENING  301',8123), [301]);
assert.deepEqual(ownersFromWindowsNetstat('TCP  127.0.0.1:1234  127.0.0.1:8123  ESTABLISHED  300',8123), []);
assert.equal(ownersFromWindowsNetstat('TCP  [::]:8123  [::]:0  LOKALISIERT  301',8123), null);
assert.equal(ownersFromWindowsNetstat('truncated or unrecognized output',8123), null);
const repo = path.resolve(import.meta.dirname, '..');
const bundle = resolveSkillBundle(false, repo, undefined);
assert.equal(bundle, path.join(repo, 'generated', 'bundled-skills'));
assert.equal(resolveSkillBundle(true, undefined, '/resources'), path.join('/resources', 'bundled-skills'));
const expected = policy.classifySourceSkills(path.join(repo, 'workspace', 'skills'));
const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', 'workspace/skills'], {cwd: repo, encoding:'utf8'}).split('\0'));
for (const skill of expected) {
  const prefix = `workspace/skills/${skill.id}/`;
  if (![...tracked].some(file => file.startsWith(prefix))) continue;
  assert.equal(skill.visibility, 'public', `${skill.id}: private source directory tracked`);
  for (const rel of skill.excludedResources) assert(!tracked.has(prefix + rel), 'excluded resource tracked');
}
const ids = expected.filter(s => s.visibility === 'public').map(s => s.id).sort();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'source-first-run-'));
try {
  ensurePublicWorkspaceScaffold(temp);
  seedBundledSkills(temp, bundle);
  const skills = path.join(temp, 'skills');
  assert.deepEqual(fs.readdirSync(skills).filter(n => !n.startsWith('.')).sort(), ids);
  for (const id of ids) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(skills,id,'skill.json'))).visibility, 'public');
    assert.deepEqual(policy.scanSkillDirForLeaks(path.join(skills, id)), []);
  }
  const user = path.join(temp, 'USER.md');
  assert.match(fs.readFileSync(user,'utf8'), /^- Name:[ \t]*$/m);
  for (const dir of ['memory', 'projects']) assert.deepEqual(fs.readdirSync(path.join(temp,dir)), []);
  const custom = path.join(skills, 'git-workflow', 'SKILL.md');
  fs.writeFileSync(custom, 'locally edited'); fs.writeFileSync(user, 'existing profile');
  ensurePublicWorkspaceScaffold(temp); seedBundledSkills(temp, bundle);
  assert.equal(fs.readFileSync(custom,'utf8'), 'locally edited');
  assert.equal(fs.readFileSync(user,'utf8'), 'existing profile');
  const {seedBundledSkillsIntoDir} = createRequire(import.meta.url)('../src/config/public-workspace.ts');
  const {deriveTriggerBaseline} = createRequire(import.meta.url)('../src/config/skill-trigger-migration.ts');
  let reviews = 0;
  const review = () => { reviews++; return deriveTriggerBaseline(bundle).baseline; };
  seedBundledSkillsIntoDir(skills, bundle, review);
  assert.equal(reviews, 0, 'unmodified manifests need no policy migration; SKILL.md is user-owned');
  const baseline = deriveTriggerBaseline(bundle).baseline;
  const id = Object.keys(baseline.skills)[0]; assert.ok(id);
  const mf = path.join(skills, id, 'skill.json');
  const shipped = JSON.parse(fs.readFileSync(mf));
  const old = {...shipped}; delete old.triggerPolicy;
  fs.writeFileSync(mf, JSON.stringify(old));
  seedBundledSkillsIntoDir(skills, bundle, review);
  assert.equal(reviews, 1); assert.deepEqual(JSON.parse(fs.readFileSync(mf)), shipped, 'eligible old install upgraded');
  const overlay = path.join(skills, '.manifests', `${id}.skill.json`);
  fs.mkdirSync(path.dirname(overlay), {recursive:true}); fs.writeFileSync(overlay, '{');
  fs.writeFileSync(mf, JSON.stringify(old));
  seedBundledSkillsIntoDir(skills, bundle, review);
  assert.equal(reviews, 2); assert.deepEqual(JSON.parse(fs.readFileSync(mf)), old, 'malformed overlay prevents migration');
  console.log(`Fresh source startup: ${ids.length} public skills, blank profile, local edits preserved.`);
} finally { fs.rmSync(temp, {recursive:true, force:true}); }
