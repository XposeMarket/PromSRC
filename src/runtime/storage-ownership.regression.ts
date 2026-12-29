import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSkillInstallStateFile, resolveSkillLockFile, resolveSkillsRoot } from '../skills/store.js';
import { resolveUserPluginsDir } from '../extensions/loader.js';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.html', '.css', '.txt',
]);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'release', 'release-public']);

function auditGit(cwd: string, args: string[]): string {
  // A caller's Git hook may point at a different checkout or index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function assertNoForeignSkillStoreNamespace(repoRoot: string): void {
  const forbidden = ['claw', 'hub'].join('');
  // Audit tracked files (even if now ignored) and new source files. Walking
  // ignored runtime snapshots can read hundreds of thousands of old copies.
  // Keep the directory walk for source archives and to avoid following links.
  const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
  const included = new Set<string>();
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    const paths = auditGit(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    for (const file of paths.split('\0')) {
      if (!file || !TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
      let current = path.join(repoRoot, file);
      while (current !== repoRoot && !included.has(key(current))) {
        included.add(key(current));
        current = path.dirname(current);
      }
    }
    assert.ok(included.size, 'expected source files in the Git checkout');
  }
  const stack = [repoRoot];
  const matches: string[] = [];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (included.size && !included.has(key(file))) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(file);
        continue;
      }
      if (!entry.isFile() || !TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (text.toLowerCase().includes(forbidden)) matches.push(path.relative(repoRoot, file));
    }
  }

  assert.deepEqual(matches, [], `foreign skill-store namespace found in: ${matches.join(', ')}`);
}

function testGitScope(root: string): void {
  const fixture = path.join(root, 'repo');
  const marker = ['claw', 'hub'].join('');
  const history = path.join(fixture, '.prometheus', 'history');
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(history, 'manifest.json'), JSON.stringify(marker));
  auditGit(fixture, ['init', '-q']);
  fs.writeFileSync(path.join(fixture, '.gitignore'), '/.prometheus/\n');
  fs.writeFileSync(path.join(fixture, 'valid.ts'), 'export {};');
  assertNoForeignSkillStoreNamespace(fixture);
  const nested = path.join(fixture, 'src', '.prometheus');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'source.ts'), marker);
  assert.throws(() => assertNoForeignSkillStoreNamespace(fixture), /foreign skill-store namespace found/);

  fs.writeFileSync(path.join(nested, 'source.ts'), 'export {};');
  auditGit(fixture, ['add', '-f', '.prometheus/history/manifest.json']);
  assert.throws(() => assertNoForeignSkillStoreNamespace(fixture), /foreign skill-store namespace found/);
}

function run(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-storage-ownership-'));
  const previous = {
    data: process.env.PROMETHEUS_DATA_DIR,
    runtime: process.env.PROMETHEUS_RUNTIME_DIR,
    workspace: process.env.PROMETHEUS_WORKSPACE_DIR,
    mode: process.env.PROMETHEUS_STORAGE_LAYOUT,
  };

  try {
    process.env.PROMETHEUS_DATA_DIR = root;
    process.env.PROMETHEUS_STORAGE_LAYOUT = 'canonical';
    delete process.env.PROMETHEUS_RUNTIME_DIR;
    delete process.env.PROMETHEUS_WORKSPACE_DIR;

    const canonicalSkills = resolveSkillsRoot();
    const canonicalPlugins = resolveUserPluginsDir();
    const canonicalInstallState = resolveSkillInstallStateFile();

    assert.equal(canonicalSkills, path.join(root, 'workspace', 'skills'));
    assert.equal(canonicalPlugins, path.join(root, 'runtime', 'plugins'));
    assert.equal(canonicalInstallState, path.join(root, 'runtime', 'config', 'skills', 'lock.json'));
    assert.equal(resolveSkillLockFile(), canonicalInstallState);
    assert.notEqual(path.dirname(canonicalSkills), path.dirname(canonicalPlugins));
    assert.ok(fs.statSync(canonicalSkills).isDirectory());

    delete process.env.PROMETHEUS_STORAGE_LAYOUT;

    const legacySkills = resolveSkillsRoot();
    const legacyPlugins = resolveUserPluginsDir();
    const legacyInstallState = resolveSkillInstallStateFile();
    assert.equal(legacySkills, path.join(root, '.prometheus', 'skills'));
    assert.equal(legacyPlugins, path.join(root, '.prometheus', 'user-plugins'));
    assert.equal(legacyInstallState, path.join(root, '.prometheus', 'skill-state', 'lock.json'));
    assert.equal(resolveSkillLockFile(), legacyInstallState);

    if (fs.existsSync(path.join(process.cwd(), '.git'))) testGitScope(root);
    assertNoForeignSkillStoreNamespace(process.cwd());
    console.log('storage ownership regression passed');
  } finally {
    restoreEnv('PROMETHEUS_DATA_DIR', previous.data);
    restoreEnv('PROMETHEUS_RUNTIME_DIR', previous.runtime);
    restoreEnv('PROMETHEUS_WORKSPACE_DIR', previous.workspace);
    restoreEnv('PROMETHEUS_STORAGE_LAYOUT', previous.mode);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

run();
