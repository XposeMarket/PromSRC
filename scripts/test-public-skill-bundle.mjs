import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Regression for the public skill bundle (run after
// `node scripts/prepare-public-build.js --skills-only`).
// Which skills ship is decided by each skill's declared "visibility"
// (scripts/public-skill-policy.js), never by a content denylist.
const require = createRequire(import.meta.url);
const policy = require('./public-skill-policy.js');

const repo = path.resolve(import.meta.dirname, '..');
const sourceDir = path.join(repo, 'workspace', 'skills');
const root = path.join(repo, 'generated', 'bundled-skills');

// 1. Every source skill declares a valid visibility.
const source = policy.classifySourceSkills(sourceDir);
const untagged = source.filter((skill) => !skill.visibility).map((skill) => skill.id);
assert.deepEqual(untagged, [], `skills without a valid "visibility": ${untagged.join(', ')}`);

const expectedPublic = source.filter((skill) => skill.visibility === 'public').map((skill) => skill.id).sort();
const hidden = new Set(source.filter((skill) => skill.visibility !== 'public').map((skill) => skill.id));

// 2. The bundle is exactly the public set.
const shipped = fs.readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  .map((entry) => entry.name)
  .sort();
assert.deepEqual(shipped, expectedPublic, 'bundled skills differ from the skills tagged visibility:"public"');

// Snapshot so an accidental public-surface change needs an intentional update.
assert.equal(shipped.length, 186, 'unexpected public skill count');

const ids = new Set(shipped);
// Generic skills the old content denylist wrongly dropped must ship.
for (const id of [
  'fast-coding-loop', 'test-first-development', 'git-workflow', 'docx', 'spec-writing', 'receiving-code-review', 'file-surgery',
  'self-repair-protocol', 'chatgpt-desktop-restart', 'prometheus-ash-archive-style', 'webhook-receiver-framework',
  'pptx-writer', 'hyperframes', 'hyperframes-cli', 'media-use', 'website-to-video', 'scheduler-operations-playbook',
  'x-browser-automation-playbook', 'local-lead-hunting', 'exact-logo-brand-kit-workflow',
]) assert(ids.has(id), `missing required public skill: ${id}`);

// Both coding workflows must ship the instructions users see in source.
for (const id of ['fast-coding-loop', 'test-first-development']) {
  const instructions = (base) => fs.readFileSync(path.join(base, id, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(instructions(root), instructions(sourceDir), 'stale bundled instructions for ' + id);
}

// Personal / dev / retired skills must never ship.
for (const id of [
  'prometheus-x-growth-operator', 'ps-vita-vitashell-ftp-deploy', 'x-video-vertical-social-cut',
  'ai-surface-smoke-research', 'promsrc-pr-worktree', 'dev-debugging', 'tool-failure-audit',
  'subagent-system-prompt-design', 'codex-desktop-restart', 'hyperframes-media', 'website-to-hyperframes',
  'src-edit-proposal-rigor',
]) assert(!ids.has(id), `private, dev, or retired skill leaked: ${id}`);

// 3. Excluded resources are stripped and dropped from the shipped manifest.
for (const skill of source.filter((item) => item.visibility === 'public' && item.excludedResources.size)) {
  const manifestPath = path.join(root, skill.id, 'skill.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  assert(!('publicExcludeResources' in manifest), `${skill.id}: publicExcludeResources leaked into shipped manifest`);
  for (const rel of skill.excludedResources) {
    assert(!fs.existsSync(path.join(root, skill.id, rel)), `${skill.id}: excluded resource shipped: ${rel}`);
    const listed = (manifest.resources || []).some((resource) => resource?.path === rel);
    assert(!listed, `${skill.id}: shipped manifest still lists excluded resource ${rel}`);
  }
}
assert(!fs.existsSync(path.join(root, 'self-repair-protocol', 'references', 'dev-escalation.md')), 'self-repair dev reference leaked');
assert(!fs.existsSync(path.join(root, 'git-workflow', 'references', 'prometheus-public-release-pointer.md')), 'private release pointer leaked');

// 4. No owner-specific content and no pointers to skills that do not ship.
const leaks = [];
for (const id of shipped) {
  const dir = path.join(root, id);
  for (const hit of policy.scanSkillDirForLeaks(dir)) leaks.push(`${id}/${hit.file}:${hit.line} [${hit.pattern}]`);
  for (const hit of policy.scanSkillDirForHiddenSkillRefs(dir, hidden)) leaks.push(`${id}/${hit.file}:${hit.line} [non-public skill ${hit.skillId}]`);
}
assert.deepEqual(leaks, [], `owner-specific content in public skills:\n${leaks.join('\n')}`);

// 5. The policy itself catches what it claims to (guards against a regex regression).
const probe = fs.mkdtempSync(path.join(repo, 'generated', '.skill-policy-probe-'));
try {
  const lines = [
    'Ask Raul first.', 'Post as @raulinvests.', 'Xpose Market client.', 'C:\\Users\\rafel\\x',
    'route openai_codex/gpt-6-sol', 'see PromSRC', 'workspace/self/index.md', 'call prom_apply_dev_changes',
    'D:\\Prometheus\\workspace',
  ];
  fs.writeFileSync(path.join(probe, 'SKILL.md'), `${lines.join('\n')}\n`);
  const hits = policy.scanSkillDirForLeaks(probe);
  assert.equal(new Set(hits.map((hit) => hit.line)).size, lines.length, `policy missed probe lines: ${JSON.stringify(hits)}`);
  fs.writeFileSync(path.join(probe, 'SKILL.md'), 'Use C:\\Users\\<user>\\x or C:\\Users\\Test User\\y. Telegram is fine. Radar chart.\n');
  assert.deepEqual(policy.scanSkillDirForLeaks(probe), [], 'policy flags placeholders or generic terms');
} finally {
  fs.rmSync(probe, { recursive: true, force: true });
}

console.log(`Public skill bundle regression passed: ${shipped.length} public skills, ${hidden.size} personal/dev kept out, no owner-specific content.`);

// Exercise the actual generator even on LF-only checkouts, without touching the real bundle.
{
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const fixture = fs.mkdtempSync(path.join(tmpdir(), 'public-skill-eol-'));
  try {
    const input = path.join(fixture, 'workspace/skills/sample');
    const output = path.join(fixture, 'generated/bundled-skills/sample');
    fs.mkdirSync(input, { recursive: true });
    fs.mkdirSync(path.join(fixture, 'scripts'));
    for (const file of ['prepare-public-build.js', 'public-skill-policy.js']) {
      fs.copyFileSync(path.join(repo, 'scripts', file), path.join(fixture, 'scripts', file));
    }
    fs.writeFileSync(path.join(input, 'skill.json'), '{"id":"sample","visibility":"public"}\r\n');
    fs.writeFileSync(path.join(input, 'SKILL.md'), 'first  \r\nsecond\n');
    fs.writeFileSync(path.join(input, 'example.py'), 'x = 1  \r\n');
    const binary = Buffer.from([0, 13, 10, 255]);
    fs.writeFileSync(path.join(input, 'opaque.bin'), binary);
    const utf16 = Buffer.from('\ufeffWrite-Host "café"\r\n', 'utf16le');
    const legacy = Buffer.from('# café\r\n', 'latin1');
    fs.writeFileSync(path.join(input, 'windows.ps1'), utf16);
    fs.writeFileSync(path.join(input, 'legacy.py'), legacy);
    fs.writeFileSync(path.join(input, '.gitignore'), 'cache/\r\n');
    execFileSync(process.execPath, ['scripts/prepare-public-build.js', '--skills-only'], { cwd: fixture });
    assert.equal(fs.readFileSync(path.join(output, 'SKILL.md'), 'utf8'), 'first\nsecond\n');
    assert.equal(fs.readFileSync(path.join(output, 'example.py'), 'utf8'), 'x = 1  \n');
    assert.deepEqual(fs.readFileSync(path.join(output, 'opaque.bin')), binary);
    assert.deepEqual(fs.readFileSync(path.join(output, 'windows.ps1')), utf16);
    assert.deepEqual(fs.readFileSync(path.join(output, 'legacy.py')), legacy);
    assert.equal(fs.readFileSync(path.join(output, '.gitignore'), 'utf8'), 'cache/\n');

    // A build that fails or is stopped partway never costs a shipped skill.
    const bundle = path.dirname(output);
    const build = (...flags) => execFileSync(process.execPath, [...flags, 'scripts/prepare-public-build.js', '--skills-only'], { cwd: fixture, stdio: 'pipe', env: { ...process.env, TEMP: fixture, TMP: fixture, TMPDIR: fixture } });
    const shippedText = () => Object.fromEntries(fs.readdirSync(bundle).sort().map((id) => [id, fs.readFileSync(path.join(bundle, id, 'SKILL.md'), 'utf8')]));
    const write = (id, text) => {
      const dir = path.join(fixture, 'workspace/skills', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'skill.json'), `{"id":"${id}","visibility":"public"}\n`);
      fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
    };
    for (const id of ['alpha', 'sample', 'zeta']) write(id, 'one\n');
    build();
    const before = { alpha: 'one\n', sample: 'one\n', zeta: 'one\n' };
    assert.deepEqual(shippedText(), before);

    write('alpha', 'Ask Raul first.\n');
    assert.throws(() => build(), /owner-specific/);
    assert.deepEqual(shippedText(), before, 'a failed build changed the shipped skills');

    for (const id of ['alpha', 'sample', 'zeta']) write(id, 'two\n');
    const stop = path.join(fixture, 'stop.cjs');
    fs.writeFileSync(stop, `const fs = require('fs'); const rename = fs.renameSync;
fs.renameSync = (from, to) => { rename(from, to); if (/bundled-skills/.test(to)) process.exit(7); };\n`);
    assert.throws(() => build('--require', stop), (error) => error.status === 7);
    const partway = shippedText();
    assert.deepEqual(Object.keys(partway), ['alpha', 'sample', 'zeta'], 'a stopped build lost shipped skills');
    assert.equal(Object.values(partway).filter((text) => text === 'two\n').length, 1, 'the build was not stopped partway');

    // The next full build finishes the job and drops skills and files that no longer ship.
    fs.rmSync(path.join(fixture, 'workspace/skills/zeta'), { recursive: true });
    fs.writeFileSync(path.join(output, 'old.md'), 'old\n');
    build();
    assert.deepEqual(shippedText(), { alpha: 'two\n', sample: 'two\n' });
    assert(!fs.existsSync(path.join(output, 'old.md')), 'a file that no longer ships was kept');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
}
