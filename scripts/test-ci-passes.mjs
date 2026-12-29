#!/usr/bin/env node
// Pass reuse (scripts/ci/passes) must never hide a break. Every case records with the real recorder in a
// small repository, edits it, and asks whether the command would be skipped.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { loadPasses, observedEnv, recorder } from './ci/passes/passes.mjs';
import { loadManifest, runCommand, runSuite, withoutPassed } from './ci/run-regressions.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = fs.mkdtempSync(path.join(os.homedir(), '.prom-ci-passes-')); // not under the temp folder: temp files are never inputs
const root = path.join(base, 'repo');
const store = path.join(base, 'passes');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const quiet = { write: () => true };
const execute = (command) => (env) => runCommand(command, { cwd: root, env, out: quiet, err: quiet });
const record = async (command, options = {}) => {
  const book = recorder(root);
  if (options.built?.includes('backend')) await book.build('backend', execute('npm run build:backend'), { env: process.env });
  const result = await book.run(command, execute(command), { env: process.env, ...options });
  const count = book.write(path.join(store, 'shard-1.json'));
  return { code: result.code, count };
};
const skips = (command) => Boolean(loadPasses(store, root).passed(command));
let checks = 0;
const ok = (name) => console.log(`ok ${++checks} - ${name}`);

try {
  fs.mkdirSync(root);
  git('init', '-q');
  put('.gitignore', 'dist/\ngenerated/\nnode_modules/\n');
  const pkg = { name: 'fixture', version: '1.0.0', type: 'module', scripts: { t: 'node test/text.mjs', pack: 'npm pack --dry-run', 'build:backend': 'node scripts/build-backend.mjs', 'sync:web-ui': 'node scripts/prepare-public-build.js && npm run check', check: 'node scripts/test-theme.mjs' } };
  put('package.json', JSON.stringify(pkg));
  put('package-lock.json', '{}');
  put('tsconfig.json', '{}');
  put('src/a.ts', 'safe');
  put('src/b.ts', 'other');
  put('src/dep.mjs', 'export const v = 1;');
  put('docs/x.md', 'x');
  put('scripts/prepare-public-build.js', '1');
  put('scripts/clean-dist.js', '1');
  put('scripts/test-theme.mjs', '1');
  put('extensions/x.json', '1');
  // Like the real one: sources, a file from outside src, and git for the commit it stamps.
  put('scripts/build-backend.mjs', "import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; fs.mkdirSync('dist', { recursive: true }); fs.copyFileSync('src/a.ts', 'dist/a.js'); fs.copyFileSync('extensions/x.json', 'dist/x.json'); execFileSync('git', ['rev-parse', 'HEAD']);");
  put('web-ui/src/x.js', '1');
  const built = ['generated', 'public-web-ui', 'static', 'x.js'].join('/'); // spelled out, test:ci-runner would ask this test for a web build
  put(built, '1');
  put('test/web.mjs', `import fs from 'node:fs'; fs.readFileSync('${built}');`);
  put('scripts/ci/run-regressions.mjs', '1');
  put('.github/workflows/pr-regression.yml', '1');
  put('test/text.mjs', "import fs from 'node:fs'; if (!fs.readFileSync('src/a.ts', 'utf8').includes('safe')) process.exit(1);");
  put('test/import.mjs', "import { v } from '../src/dep.mjs'; if (v !== 1) process.exit(1);");
  put('test/list.mjs', "import fs from 'node:fs'; fs.readdirSync('src');");
  put('test/absent.mjs', "import fs from 'node:fs'; if (fs.existsSync('src/evil.ts')) process.exit(1);");
  put('test/child.mjs', "import { spawnSync } from 'node:child_process'; process.exit(spawnSync(process.execPath, ['test/text.mjs'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } }).status);");
  put('test/worker.mjs', "import { Worker } from 'node:worker_threads'; new Worker(new URL('./text.mjs', import.meta.url)).on('exit', (code) => process.exit(code));");
  put('test/git.mjs', "import { execFileSync } from 'node:child_process'; execFileSync('git', ['status', '--short']);");
  put('test/names.mjs', "import { execFileSync } from 'node:child_process'; execFileSync('git', ['ls-files', '-z', 'docs']);");
  put('test/shell.mjs', `import { execSync } from 'node:child_process'; execSync(process.platform === 'win32' ? 'type docs\\\\x.md' : 'cat docs/x.md');`);
  put('test/dist.mjs', "import fs from 'node:fs'; fs.readFileSync('dist/a.js');");
  put('test/edits.mjs', "import fs from 'node:fs'; fs.readFileSync('src/b.ts'); await new Promise((done) => setTimeout(done, 200)); fs.writeFileSync('src/b.ts', `edited ${Date.now()}`);");
  // What test-embed-consumer.mjs does: a copy installed elsewhere, read there.
  put('test/installed.mjs', "import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-')); const at = path.join(dir, 'node_modules/fixture/src'); fs.mkdirSync(at, { recursive: true }); fs.writeFileSync(path.join(at, 'a.ts'), 'safe'); fs.readFileSync(path.join(at, 'a.ts')); fs.rmSync(dir, { recursive: true });");
  put('dist/a.js', 'safe');
  git('add', '-A');
  git('commit', '-qm', 'x');
  const restore = () => { git('checkout', '--', '.'); git('clean', '-fdq'); };

  // [command, what it depends on, an edit it must notice, options]
  const cases = [
    ['node test/text.mjs', 'a file read as text', () => put('src/a.ts', 'broken')],
    ['node test/text.mjs', 'the test itself', () => put('test/text.mjs', 'process.exit(1)')],
    ['node test/import.mjs', 'an imported module', () => put('src/dep.mjs', 'export const v = 2;')],
    ['node test/list.mjs', 'a new file in a listed folder', () => put('src/new.ts', '')],
    ['node test/absent.mjs', 'a file that did not exist', () => put('src/evil.ts', '')],
    ['node test/child.mjs', 'a file read only by a child process', () => put('src/a.ts', 'broken')],
    ['node test/worker.mjs', 'a file read only by a worker', () => put('src/a.ts', 'broken')],
    ['node test/git.mjs', 'anything, after a git call', () => put('docs/x.md', 'y')],
    ['node test/names.mjs', 'the names git lists', () => { put('docs/new.md', ''); git('add', '-N', 'docs/new.md'); }],
    ['node test/shell.mjs', 'anything, after a shell tool', () => put('docs/x.md', 'y')],
    ['npm run t', 'the npm script text', () => put('package.json', JSON.stringify({ ...pkg, scripts: { t: 'exit 1' } }))],
    ['node test/dist.mjs', 'the source behind build output', () => put('src/a.ts', 'broken'), { built: ['backend'] }],
    ['node test/dist.mjs', 'a script the backend build may use', () => put('scripts/clean-dist.js', '2'), { built: ['backend'] }],
    ['node test/dist.mjs', 'a file outside src that the backend build copies', () => put('extensions/x.json', '2'), { built: ['backend'] }],
    ['node test/web.mjs', 'a test the web build runs', () => put('scripts/test-theme.mjs', '2'), { built: ['web-ui'] }],
    ['node test/web.mjs', 'the source of a generated web file', () => put('web-ui/src/x.js', '2'), { built: ['web-ui'] }],
    ['node test/web.mjs', 'the script that generates it', () => put('scripts/prepare-public-build.js', '2'), { built: ['web-ui'] }],
    ['node test/web.mjs', 'an npm hook on the web build', () => put('package.json', JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, 'postsync:web-ui': 'node x.mjs' } })), { built: ['web-ui'] }],
    ['node test/import.mjs', 'a package.json that changes how a file loads', () => put('src/package.json', '{"type":"commonjs"}')],
    ['node test/installed.mjs', 'the source of an installed copy', () => put('src/a.ts', 'broken')],
    ['npm run pack', 'the names npm packs', () => put('src/new.ts', '')],
    ['node test/text.mjs', 'the lockfile', () => put('package-lock.json', '{"a":1}')],
    ['node test/text.mjs', 'a dependency in package.json', () => put('package.json', JSON.stringify({ ...pkg, dependencies: { a: '1' } }))],
    ['node test/text.mjs', 'the TypeScript settings', () => put('tsconfig.json', '{"a":1}')],
    ['node test/text.mjs', 'the runner', () => put('scripts/ci/run-regressions.mjs', '2')],
    ['node test/text.mjs', 'the workflow', () => put('.github/workflows/pr-regression.yml', '2')],
  ];
  for (const [command, name, edit, options] of cases) {
    assert.deepEqual(await record(command, options), { code: 0, count: 1 }, `${command} is recorded`);
    assert.ok(skips(command), `${command}: skipped while nothing changed`);
    edit();
    assert.equal(skips(command), false, `${command} runs again after a change to ${name}`);
    git('add', '-A');
    assert.equal(skips(command), false, `${command}: the same when the change is committed`);
    git('reset', '-q');
    restore();
    ok(`a change to ${name} runs the regression again`);
  }
  await record('node test/text.mjs');
  put('src/b.ts', 'unrelated');
  assert.ok(skips('node test/text.mjs'));
  restore();
  await record('npm run pack');
  put('src/b.ts', 'npm pack copies bytes; it does not judge them');
  assert.ok(skips('npm run pack'));
  restore();
  ok('an unrelated edit does not');

  // Reuse of the builds themselves: any input of a build makes a shard build it again.
  await record('node test/dist.mjs', { built: ['backend'] });
  const unchanged = () => { const passes = loadPasses(store, root); return ['backend', 'web-ui'].filter((output) => passes.unchanged(output)); };
  assert.deepEqual(unchanged(), ['backend', 'web-ui']);
  for (const [file, left] of [['src/b.ts', ['web-ui']], ['extensions/x.json', ['web-ui']], ['web-ui/src/x.js', ['backend']], ['scripts/test-theme.mjs', ['backend']], ['scripts/clean-dist.js', []], ['docs/x.md', ['backend', 'web-ui']]]) {
    put(file, '2');
    assert.deepEqual(unchanged(), left, `${file} decides which outputs are built again`);
    restore();
  }
  await record('node test/text.mjs');
  assert.deepEqual(unchanged(), ['web-ui'], 'a backend build nobody observed is not reused');
  ok('an output is built again when anything its build reads changed');

  // A log entry that cannot be written: nothing is recorded, though the check itself still passes.
  const stub = path.join(base, 'full-disk.cjs').replace(/\\/g, '/');
  for (const [name, body] of Object.entries({ failed: "throw new Error('ENOSPC')", short: 'return 1' })) {
    fs.writeFileSync(stub, `const fs = require('fs'); const write = fs.writeSync; fs.writeSync = (fd, data, ...rest) => { if (/a\\.ts/.test(String(data))) { ${body}; } return write(fd, data, ...rest); };`);
    assert.deepEqual(await record('node test/text.mjs', { env: { ...process.env, NODE_OPTIONS: `--require "${stub}"` } }), { code: 0, count: 0 }, `${name} write`);
  }
  const { env: { PROM_OBS_DIR: observation } } = observedEnv();
  const { writeSync } = fs;
  try {
    const hooks = await import('./ci/passes/observe-esm.mjs');
    hooks.initialize({ dir: observation });
    const load = (name) => hooks.load(`file:///${process.platform === 'win32' ? 'C:/' : ''}${name}.mjs`, {}, async () => 'loaded');
    await load('a');
    assert.ok(fs.existsSync(path.join(observation, 'whole')));
    fs.writeSync = () => { throw new Error('ENOSPC'); };
    assert.equal(await load('c'), 'loaded');
    assert.equal(fs.existsSync(path.join(observation, 'whole')), false, 'the module hooks discard it too');
  } finally {
    fs.writeSync = writeSync;
    try { fs.rmSync(observation, { recursive: true, force: true }); } catch { /* Windows: the hooks still hold their log */ }
  }
  // Neither completed nor discarded: catching the failure and trying again must not let the check pass.
  const { env: { PROM_OBS_DIR: stuck } } = observedEnv();
  const passes = path.join(repo, 'scripts/ci/passes').replace(/\\/g, '/');
  const broken = "const fs = require('fs'); const write = fs.writeSync; fs.writeSync = (fd, data, ...rest) => { if (/a\\.ts/.test(String(data))) throw new Error('ENOSPC'); return write(fd, data, ...rest); }; fs.unlinkSync = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };";
  fs.writeFileSync(stub, broken);
  for (const [name, body] of Object.entries({
    'observe.cjs': `require('${passes}/observe.cjs'); for (let i = 0; i < 2; i += 1) try { fs.readFileSync('src/a.ts'); } catch {}`,
    'observe-esm.mjs': `import('${process.platform === 'win32' ? 'file:///' : ''}${passes}/observe-esm.mjs').then(async (hooks) => { hooks.initialize({ dir: process.env.PROM_OBS_DIR }); for (let i = 0; i < 2; i += 1) try { await hooks.load('file:///${process.platform === 'win32' ? 'C:/' : ''}a.ts', {}, async () => 1); } catch {} });`,
  })) {
    // The outer runner may already preload an observer. Install the simulated
    // disk fault before the child observer captures fs.writeSync and unlinkSync.
    const lost = spawnSync(process.execPath, ['-e', "const fs = require('fs'); " + body], {
      cwd: root, env: { ...process.env, PROM_OBS_DIR: stuck,
        NODE_OPTIONS: `--require "${stub}" --require "${passes}/observe.cjs"` },
    });
    assert.ifError(lost.error);
    assert.ok(fs.existsSync(path.join(stuck, 'whole')));
    assert.equal(lost.stderr.toString(), '', name);
    assert.notEqual(lost.status, 0, `${name}: a swallowed logging failure still fails the check`);
  }
  fs.rmSync(stuck, { recursive: true, force: true });
  // The same in a child whose parent ignores how it ended. Windows cannot tell a killed child, and never records in CI.
  if (process.platform !== 'win32') {
    fs.writeFileSync(stub, broken.replace('fs.unlinkSync =', "if (!process.env.PARENT_CAN || /text\\.mjs/.test(process.argv[1])) fs.unlinkSync ="));
    for (const [name, body] of Object.entries({
      spawnSync: "import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, ['test/text.mjs']);",
      spawn: "import { spawn } from 'node:child_process'; spawn(process.execPath, ['test/text.mjs']);",
      shell: "import { spawnSync } from 'node:child_process'; spawnSync('sh', ['-c', 'node test/text.mjs && true']);",
    })) {
      put('test/ignores.mjs', body);
      const env = { ...process.env, NODE_OPTIONS: `--require "${stub}"` };
      assert.deepEqual(await record('node test/ignores.mjs', { env: { ...env, PARENT_CAN: '1' } }), { code: 0, count: 0 }, `${name}: the parent discards it`);
      const { code, count } = await record('node test/ignores.mjs', { env });
      assert.ok(code !== 0 && count === 0, `${name}: the parent dies too`);
    }
    // A shell line that hides the status is not trusted to be complete: any change runs the check again.
    for (const line of ['node test/text.mjs || true', 'node test/text.mjs; true', 'node test/text.mjs | cat']) {
      put('test/ignores.mjs', `import { spawnSync } from 'node:child_process'; spawnSync('sh', ['-c', '${line}']);`);
      await record('node test/ignores.mjs', { env: { ...process.env, NODE_OPTIONS: `--require "${stub}"` } });
      put('src/a.ts', 'broken');
      assert.equal(skips('node test/ignores.mjs'), false, line);
      put('src/a.ts', 'safe');
    }
    restore();
  }
  ok('an incomplete observation is never recorded');

  assert.equal((await record('node test/dist.mjs')).count, 0, 'dist/ nobody rebuilt may be old');
  assert.equal((await record('node test/edits.mjs')).count, 0, 'an input edited during the run');
  restore();
  assert.deepEqual(await record('node -e "process.exit(1)"'), { code: 1, count: 0 });
  ok('failures, stale build output and moving inputs are never recorded');

  await record('node test/text.mjs');
  const file = path.join(store, 'shard-1.json');
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [name, bad] of Object.entries({
    damaged: '{"passes":', old: JSON.stringify({ ...good, at: Date.now() - 8 * 86_400_000 }), future: JSON.stringify({ ...good, at: Date.now() + 86_400_000 }),
    foreign: JSON.stringify({ ...good, env: 'x' }), empty: '{}', 'without inputs': JSON.stringify({ ...good, passes: Object.fromEntries(Object.entries(good.passes).map(([key, pass]) => [key, { ...pass, inputs: {} }])) }),
  })) {
    fs.writeFileSync(file, bad);
    assert.equal(skips('node test/text.mjs'), false, `${name} record`);
  }
  assert.equal(loadPasses(path.join(base, 'missing'), root).size, 0);
  ok('a missing, damaged, old, foreign or empty record skips nothing');

  // The runner: partly passed entries keep their other commands, and an output
  // whose sources changed is built even when every regression that needs it already passed.
  const manifest = { setups: { backend: { run: 'node -e "process.exit(4)"' }, 'web-ui': { run: 'x' } }, regressions: [
    { name: 'passed', run: 'p1', needs: ['backend'] }, { name: 'half', run: ['p1', 'new'] }, { name: 'alone', run: 'new', alone: true }] };
  const known = (unchanged) => ({ passed: (command) => command === 'p1', unchanged: () => unchanged });
  const plan = withoutPassed(manifest, manifest.regressions, known(true));
  assert.deepEqual(plan.reused, ['passed']);
  assert.deepEqual(plan.entries.map((entry) => [entry.name, entry.run]), [['half', ['new']], ['alone', ['new']]]);
  assert.deepEqual(plan.setups, []);
  const changed = withoutPassed(manifest, [manifest.regressions[0]], known(false));
  assert.deepEqual([changed.entries, changed.setups], [[], ['backend']]);
  const run = await runSuite({ manifest, entries: changed.entries, always: changed.setups, cwd: root, out: quiet, err: quiet });
  assert.deepEqual(run.results.map((result) => [result.name, result.status]), [['setup: backend', 'failed']], 'a type error still fails the shard');
  ok('entries, setups and build checks are planned from what passed');

  // The workflow: only main writes the record, only pull requests read it.
  const { jobs } = yaml.load(fs.readFileSync(path.join(repo, '.github/workflows/pr-regression.yml'), 'utf8'));
  const steps = jobs.regressions.steps;
  const uses = (step, action) => step.uses?.startsWith(action);
  const readers = steps.filter((step) => uses(step, 'actions/cache') && /ci-passes/.test(step.with.path));
  assert.equal(readers.length, 1);
  assert.ok(uses(readers[0], 'actions/cache/restore'));
  assert.match(readers[0].if, /^github\.event_name == 'pull_request' && !inputs\.ref && !contains\(/);
  const onMain = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  assert.equal(steps.find((step) => uses(step, 'actions/upload-artifact')).if, onMain);
  assert.equal(jobs['store-passes'].if, onMain);
  assert.deepEqual([].concat(jobs['store-passes'].needs), ['regressions'], 'only a fully green push is stored');
  assert.deepEqual([].concat(jobs.verify.needs), ['regressions']);
  const runner = steps.find((step) => /--web-ui-ready/.test(step.run || ''));
  assert.equal(runner.if, undefined, 'the shard always reports its regressions');
  assert.match(runner.run, /github\.event_name == 'push' && format\('--record /);
  ok('main alone writes the record, and pull requests alone read it');
  const storage = yaml.load(fs.readFileSync(path.join(repo, '.github/workflows/storage-layout-contract.yml'), 'utf8')).jobs['storage-layout'].steps;
  assert.match(storage.find((step) => /tsc --noEmit/.test(step.run || '')).run, /\|\| code=\$\?/, 'bash -e must not end the background type-check before it reports a failure');
  assert.ok(loadManifest().regressions.some((entry) => String(entry.run).includes('test-ci-passes')), 'this test is in the suite');
  console.log(`PASS: ${checks} pass-reuse checks`);
} finally {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
