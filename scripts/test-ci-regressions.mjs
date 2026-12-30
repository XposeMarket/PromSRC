#!/usr/bin/env node
// Guards the sharded pull-request CI: manifest shape, deterministic shard plan, the workflow's
// required `verify` gate, and the runner's failure semantics (every failure reported, setups
// once, blocked dependents, timeouts, no false PASS).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadManifest, validateManifest, planShards, parseShard, runSuite, summarize, commandsOf, main, repoRoot, inspectGate, localJobs, relatedRegressions, planRelated, testFilesOf, timingNotes } from './ci/run-regressions.mjs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
let checks = 0;
const ok = (name) => { checks++; console.log(`ok ${checks} - ${name}`); };

// 1. Manifest: valid, and every command points at a real npm script or file.
const manifest = loadManifest();
for (const entry of [...manifest.regressions, ...Object.values(manifest.setups)]) {
  for (const key of ['related', 'fixtures']) {
    for (const file of entry[key] ?? []) {
      assert.ok(fs.statSync(path.join(repoRoot, file), { throwIfNoEntry: false })?.isFile(),
        entry.name + ': stale ' + key + ' path ' + file);
    }
  }
  for (const command of commandsOf(entry)) {
    for (const part of command.split('&&').map((p) => p.trim())) {
      const npm = /^npm run(?: -s)? ([\w:.-]+)/.exec(part);
      if (npm) { assert.ok(pkg.scripts[npm[1]], `${entry.name || entry.description}: unknown npm script "${npm[1]}"`); continue; }
      const file = /^(?:node(?: --test| --import tsx)?|npx(?: --no-install)? tsx|tsx) ([\w./-]+\.(?:m?js|cjs|ts))\b/.exec(part);
      if (file) assert.ok(fs.existsSync(path.join(repoRoot, file[1])), `${entry.name}: missing file ${file[1]}`);
    }
  }
}
// Keep the standalone audit and the worker pool's independently runnable files identical.
const mobileAudit = manifest.regressions.find(entry => entry.name === 'Verify mobile and desktop chat regression audit');
assert.ok(mobileAudit, 'mobile regression audit must stay registered');
assert.deepEqual(commandsOf(mobileAudit), pkg.scripts['test:mobile-regression-audit'].split(' && '),
  'keep the complete mobile audit in the same order as its standalone npm script');
ok(`manifest has ${manifest.regressions.length} valid regressions whose scripts and files exist`);

assert.throws(() => validateManifest({ setups: {}, regressions: [{ name: 'a', run: 'x' }, { name: 'a', run: 'y' }] }), /duplicate regression name/);
assert.throws(() => validateManifest({ setups: {}, regressions: [{ name: 'a', run: 'x', needs: ['nope'] }] }), /unknown setup "nope"/);
assert.throws(() => validateManifest({ setups: {}, regressions: [{ name: 'a', run: ['x', ''] }] }), /empty command/);
assert.throws(() => validateManifest({ setups: {}, regressions: [{ name: 'a', run: 'x', shard: 2 }] }), /unknown key "shard"/);
ok('manifest validation rejects duplicates, unknown setups, empty commands and unknown keys');

// Local selection must distinguish production dependencies from fixture filenames.
const select = file => planRelated(manifest, [file]).entries.flatMap(e => testFilesOf(e, pkg.scripts));
for (const [cpus, gib, serial, expected] of [[2,16,false,1],[16,2,false,1],[6,8,false,2],[16,16,false,3],[16,16,true,1]]) {
  assert.equal(localJobs({ cpus, free: gib * 1024 ** 3, serial }), expected);
}
for (const bad of ['a', ['../unsafe'], ['scripts/*'], [null]]) {
  assert.throws(() => validateManifest({regressions: [{name:'invalid', run:'x', fixtures:bad}]}), /exact repository paths/);
}
for (const workflow of ['pr-regression', 'storage-layout-contract']) {
  assert.ok(select('.github/workflows/' + workflow + '.yml').includes('scripts/test-ci-passes.mjs'));
}
// Both tests import a module called placement, from different directories.
// Construct fixture names without making this runner test a textual match itself.
const placementFile = (dir, ext) => [dir, 'placement'].join('/') + '.' + ext;
const mobilePlacement = placementFile('web-ui/src/mobile/chat/composer', 'js');
const computerPlacement = placementFile('src/gateway/computers', 'ts');
const mobileTest = ['scripts/test-mobile-composer', 'launcher.mjs'].join('-');
const computerTest = ['src/gateway/computers/projects', 'regression.ts'].join('.');
const mobileChecks = select(mobilePlacement);
const computerChecks = select(computerPlacement);
assert.ok(mobileChecks.includes(mobileTest) && !mobileChecks.includes(computerTest));
assert.ok(computerChecks.includes(computerTest) && !computerChecks.includes(mobileTest));
const both = planRelated(manifest, [mobilePlacement, computerPlacement]).entries.flatMap(e => testFilesOf(e, pkg.scripts));
assert.ok(both.includes(mobileTest) && both.includes(computerTest));
const html = select('web-ui/index.html');
assert.ok(html.includes('scripts/test-desktop-chat-layout-contract.mjs'));
assert.ok(!html.includes('src/gateway/coding/terminal-change-tracker.regression.ts'));
assert.ok(select('src/gateway/coding/terminal-change-tracker.ts').includes('src/gateway/coding/terminal-change-tracker.regression.ts'));
assert.ok(select('src/gateway/routes/chat/sessions.ts').includes('scripts/test-gateway-poll-load.cjs'));
for (const file of ['scripts/test-desktop-sources-dock.mjs', 'scripts/test-desktop-sources-timeline.mjs', 'scripts/test-subagent-sources-scope.mjs']) {
  assert.ok(select(file).includes(file));
  assert.ok(select('web-ui/src/pages/chat/sources/source-panel.js').includes(file));
}
ok('real markup, gateway polling and changed Sources tests are selected without unrelated fixtures');

const popoverTest = ['scripts/test-mobile-composer', 'popovers.mjs'].join('-');
const sheetGeometry = ['web-ui/src/mobile/mobile-reasoning-sheet', 'geometry.js'].join('-');
assert.ok(select(popoverTest).includes(popoverTest));
assert.ok(select(sheetGeometry).includes(popoverTest));
assert.ok(!select(['src/gateway/computers/placement', 'ts'].join('.')).includes(popoverTest));
ok('mobile popover coverage follows sheet geometry without adding it to gateway-only changes');

// 2. Workflow: matrix shards run the manifest; `verify` stays the single required gate.
const workflow = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows/pr-regression.yml'), 'utf8'));
const shardJob = workflow.jobs.regressions;
const shards = shardJob.strategy.matrix.shard;
assert.equal(shardJob.strategy['fail-fast'], false, 'one failing shard must not cancel the others');
assert.deepEqual(shards, shards.map((_, i) => i + 1), 'matrix.shard must be 1..N');
assert.ok(shardJob.steps.find((s) => s.uses?.startsWith('actions/checkout')).with.ref.includes('inputs.ref'), 'shards check out the requested ref');
const runnerStep = shardJob.steps.find((s) => /run-regressions\.mjs/.test(s.run || '') && !/--print-setups/.test(s.run));
// Per-shard caches: the incremental backend build is restored only in shards whose plan needs it.
const planStep = shardJob.steps.find((s) => s.id === 'plan');
assert.match(planStep.run, /--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} --print-setups/);
const distRestore = shardJob.steps.find((s) => s.uses?.startsWith('actions/cache/restore') && s.with?.path === 'dist');
const distSave = shardJob.steps.find((s) => s.uses?.startsWith('actions/cache/save') && s.with?.path === 'dist');
assert.ok(distRestore && distSave, 'backend dist cache restore and save steps');
for (const step of [distRestore, distSave]) assert.match(String(step.if), /contains\(steps\.plan\.outputs\.setups, ',backend,'\)/, 'dist cache only in shards that build the backend');
assert.equal(distRestore.with.key, distSave.with.key);
assert.ok(shardJob.steps.indexOf(distRestore) < shardJob.steps.indexOf(runnerStep) && shardJob.steps.indexOf(runnerStep) < shardJob.steps.indexOf(distSave));
assert.match(runnerStep.run, /--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}/);
assert.match(runnerStep.run, /--web-ui-ready/, 'reuse the bundle built earlier in this job');
// npm's 900 MB download cache is restored only for a dependency change or the shard whose plan names it.
const npmCache = shardJob.steps.filter((s) => s.with?.cache === 'npm');
assert.equal(npmCache.length, 1);
assert.match(String(npmCache[0].if), /steps\.modules\.outputs\.cache-hit != 'true' \|\| contains\(steps\.plan\.outputs\.setups, ',npm-cache,'\)/);
for (const entry of manifest.regressions) {
  if (commandsOf(entry).some((command) => /test:embed/.test(command))) assert.ok(entry.needs.includes('npm-cache'), 'the packed consumer installs from npm');
  // A direct read of the generated static tree always needs the web bundle.
  const readsBundle = testFilesOf(entry, pkg.scripts).some((f) => fs.existsSync(path.join(repoRoot, f))
    && /['"`]generated\/public-web-ui\/static\//.test(fs.readFileSync(path.join(repoRoot, f), 'utf8')));
  if (readsBundle) assert.ok(entry.needs?.includes('web-ui'), entry.name + ' needs generated web assets');
}
const stepIndex = (re) => shardJob.steps.findIndex((s) => re.test(s.run || ''));
assert.ok(stepIndex(/npm ci/) < stepIndex(/sync:web-ui/) && stepIndex(/sync:web-ui/) < shardJob.steps.indexOf(runnerStep), 'install, then web UI build, then regressions');
for (const step of shardJob.steps) {
  if (!step.run || step === runnerStep) continue;
  assert.doesNotMatch(step.run, /npm run (-s )?test:|\.regression\.ts|scripts\/test-/, `regressions belong in scripts/ci/regressions.json, not workflow step "${step.name}"`);
}
// The dependency cache must hold every directory npm ci writes. Local file: packages keep their
// own node_modules (packages/claude-driver/node_modules); missing one broke a cache-hit run.
const restore = shardJob.steps.find((s) => s.id === 'modules');
const save = shardJob.steps.find((s) => s.uses?.startsWith('actions/cache/save') && s.with?.path !== 'dist');
const cachePaths = String(restore.with.path).split('\n').map((p) => p.trim()).filter(Boolean);
assert.deepEqual(String(save.with.path).split('\n').map((p) => p.trim()).filter(Boolean), cachePaths, 'save and restore must cover the same paths');
const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
const installDirs = new Set(['node_modules']);
for (const key of Object.keys(lock.packages || {})) {
  const at = key.indexOf('/node_modules/');
  if (key && !key.startsWith('node_modules/') && at > 0) installDirs.add(key.slice(0, at + '/node_modules'.length));
}
const globToRegExp = (glob) => new RegExp(`^${glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`);
for (const dir of installDirs) assert.ok(cachePaths.some((glob) => globToRegExp(glob).test(dir)), `dependency cache misses ${dir} (add it to the cache path list)`);
assert.match(restore.with.key, /hashFiles\('package-lock\.json'\)/);

const storage = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows/storage-layout-contract.yml'), 'utf8'));
for (const event of ['pull_request', 'push']) {
  assert.ok(storage.on[event].paths.includes('scripts/ci/probe-sqlite.cjs'));
}
for (const job of [shardJob, storage.jobs['storage-layout']]) {
  const probes = job.steps.filter(step => step.run?.includes('npm rebuild better-sqlite3'));
  assert.equal(probes.length, 1);
  assert.match(probes[0].run, /elif ! node scripts\/ci\/probe-sqlite\.cjs; then\s+npm rebuild better-sqlite3 --ignore-scripts=false\s+node scripts\/ci\/probe-sqlite\.cjs\s+fi/);
  assert.ok(job.steps.indexOf(probes[0]) > job.steps.findIndex(step => step.run?.includes('npm ci')));
}
// Execute the actual Actions shell snippet with controlled dependency outcomes.
if (process.platform !== 'win32' || process.env.CI_TEST_BASH) {
  const script = shardJob.steps.find(step => step.run?.includes('npm rebuild better-sqlite3')).run;
  assert.equal(script, storage.jobs['storage-layout'].steps.find(step => step.run?.includes('npm rebuild better-sqlite3')).run);
  for (const [warm, repair, repaired, expected, trace, legacy] of [
    [0, 1, 1, 0, 'P'], [1, 0, 0, 0, 'PRP'], [1, 1, 0, 1, 'PR'], [1, 0, 1, 1, 'PRP'],
    [1, 0, 1, 0, 'R', true], [1, 1, 1, 1, 'R', true]
  ]) {
    const shell = [
      'attempt=0',
      'node() { printf P; attempt=$((attempt+1)); if [ "$attempt" = 1 ]; then return ' + warm + '; fi; return ' + repaired + '; }',
      'npm() { printf R; return ' + repair + '; }', script,
    ].join('\n');
    const result = spawnSync(process.env.CI_TEST_BASH || 'bash', ['--noprofile', '--norc', '-ec', shell], {
      cwd: legacy ? path.join(repoRoot, 'scripts') : repoRoot, encoding: 'utf8',
    });
    assert.equal(result.status, expected, result.error?.message || result.stderr);
    assert.equal(result.stdout, trace);
  }
  ok('SQLite shell passed warm, repair, failure and legacy tag cases');
} else {
  console.log('skip: set CI_TEST_BASH to run SQLite shell cases on Windows');
}

const verify = workflow.jobs.verify;
assert.ok(verify && !verify.name, 'job id `verify` must keep its default check name (branch protection requires "verify")');
assert.match(String(verify.if), /always\(\)/, 'verify must run even when a shard fails (a skipped required check counts as passing)');
assert.deepEqual([].concat(verify.needs), ['regressions']);
assert.match(JSON.stringify(verify.steps), /needs\.regressions\.result/);
assert.match(JSON.stringify(verify.steps), /success/);
const audit = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows/privacy-secret-scan.yml'), 'utf8'));
assert.ok(audit.jobs.audit && !audit.jobs.audit.name, 'job id `audit` must keep its required check name');
ok(`workflow runs ${shards.length} shards and gates them behind the required verify check`);

// 3. Shard plan: every regression exactly once, deterministic, no empty shard.
const planA = planShards(manifest, shards.length);
const planB = planShards(manifest, shards.length);
assert.deepEqual(planA, planB, 'plan must be deterministic across shard jobs');
const assigned = planA.flatMap((shard) => shard.entries.map((entry) => entry.name)).sort();
assert.deepEqual(assigned, manifest.regressions.map((entry) => entry.name).sort());
for (const shard of planA) assert.ok(shard.entries.length > 0, `shard ${shard.index} is empty`);
assert.ok(manifest.regressions.some((entry) => (entry.needs || []).includes('backend')), 'some shard must run the backend build (it is the backend type-check)');
const affinity = planShards({ setups: { s: { run: 'x', seconds: 30 } }, regressions: [{ name: 'a', run: 'x', seconds: 20, needs: ['s'] }, { name: 'b', run: 'x', seconds: 10, needs: ['s'] }, { name: 'c', run: 'x', seconds: 40 }] }, 2);
assert.deepEqual(affinity.map((shard) => shard.entries.map((entry) => entry.name).join('+')).sort(), ['a+b', 'c'], 'entries sharing a setup share a shard when that is cheaper');
assert.deepEqual(affinity.find((shard) => shard.entries.length === 2).setups, ['s']);
assert.deepEqual(parseShard('2/4'), { index: 2, count: 4 });
for (const bad of ['0/4', '5/4', '2', 'a/b']) assert.throws(() => parseShard(bad));
ok('shard plan covers every regression once, is deterministic and keeps setups together');

// A panel edit must not build the backend merely because a server test
// imports its own session module. A mixed edit must still run both suites.
const panelDir = 'web-ui/src/pages/chat/browser/';
const panelTest = ['scripts/test-browser-panel', 'routing.mjs'].join('-');
const serverSession = 'src/gateway/' + 'session' + '.ts';
const serverTests = select(serverSession);
assert.ok(serverTests.length && !serverTests.includes(panelTest));
for (const name of ['session', 'control']) {
  const file = panelDir + name + '.js';
  const selected = select(file);
  assert.ok(selected.includes(panelTest));
  assert.ok(!selected.includes('scripts/test-main-chat-restart-retrigger.mjs'));
  const mixed = planRelated(manifest, [file, serverSession]).entries.flatMap(e => testFilesOf(e, pkg.scripts));
  assert.ok(mixed.includes(panelTest) && serverTests.every(test => mixed.includes(test)));
}
ok('browser panel and server session tests stay independent');

// 4. Runner semantics on fixture manifests (real child processes, quiet output).
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ci-runner-'));
const sink = { write() { return true; } };
const touch = (name) => `node -e "require('fs').appendFileSync('${name}','x')"`;
const exists = (name) => fs.existsSync(path.join(temp, name));
try {
  const fixture = validateManifest({
    setups: { good: { run: touch('setup-good') }, bad: { run: 'node -e "process.exit(3)"' } },
    regressions: [
      { name: 'first fails', run: [`node -e "process.exit(2)"`, touch('after-first-failure')] },
      { name: 'passes', run: touch('passes') },
      { name: 'uses good setup', run: touch('uses-good-1'), needs: ['good'] },
      { name: 'uses good setup again', run: touch('uses-good-2'), needs: ['good'] },
      { name: 'blocked by bad setup', run: touch('blocked'), needs: ['bad'] },
      { name: 'hangs', run: 'node -e "setTimeout(() => {}, 60000)"', timeoutSeconds: 1 },
      { name: 'last fails too', run: 'node -e "process.exit(1)"' },
    ],
  });
  const run = await runSuite({ manifest: fixture, entries: fixture.regressions, label: 'fixture', cwd: temp, out: sink, err: sink });
  const status = Object.fromEntries(run.results.map((result) => [result.name, result.status]));
  assert.equal(status['first fails'], 'failed');
  assert.equal(exists('after-first-failure'), false, 'a multi-command entry stops at its first failing command');
  assert.equal(status.passes, 'passed');
  assert.equal(exists('passes'), true);
  assert.equal(fs.readFileSync(path.join(temp, 'setup-good'), 'utf8'), 'x', 'a setup runs once for all of its users');
  assert.equal(status['uses good setup again'], 'passed');
  assert.equal(status['setup: bad'], 'failed');
  assert.equal(status['blocked by bad setup'], 'blocked');
  assert.equal(exists('blocked'), false, 'entries behind a failed setup never run');
  assert.equal(status.hangs, 'failed');
  assert.match(run.results.find((result) => result.name === 'hangs').detail, /timed out/);
  assert.equal(status['last fails too'], 'failed', 'entries after failures still run');
  const hung = run.results.find(result => result.name === 'hangs');
  assert.match(hung.detail, /timed out/);
  assert.ok(hung.seconds < 30, 'timeout must stop the hung command promptly');
  const summary = summarize(run);
  assert.equal(summary.verdict, 'FAIL');
  for (const name of ['first fails', 'blocked by bad setup', 'hangs', 'last fails too', 'setup: bad']) assert.ok(summary.text.includes(name), `summary lists ${name}`);
  assert.match(summary.markdown, /\| Result \| Seconds \|/);
  ok('runner reports every failure, runs setups once, blocks dependents and enforces timeouts');

  // Side by side: the same results, and a failure there is decided by a run on its own.
  const lines = [];
  const together = validateManifest({
    setups: fixture.setups,
    regressions: [
      ...fixture.regressions.map((entry) => ({ ...entry, name: `${entry.name} (jobs)` })),
      // The parallel pool isolates TMPDIR. The serial retry inherits the supplied
      // directory. No sleep or assumption about process startup speed is needed.
      { name: 'only alone', run: `node -e "const p=process.env.TMPDIR===process.cwd();require('fs').appendFileSync('attempts',p?'S':'P');if(!p)process.exit(1)"` },
      { name: 'marked alone', run: `node -e "require('fs').appendFileSync('alone-runs','x');if(process.env.TMPDIR!==process.cwd())process.exit(1)"`, alone: true, seconds: 40 },
    ],
  });
  const parallel = await runSuite({ manifest: together, entries: together.regressions, label: 'jobs', jobs: 4, cwd: temp, env: { ...process.env, TMPDIR: temp }, out: { write: (chunk) => lines.push(String(chunk)) }, err: sink });
  const parallelStatus = Object.fromEntries(parallel.results.map((result) => [result.name.replace(' (jobs)', ''), result.status]));
  for (const [name, value] of Object.entries(status)) assert.equal(parallelStatus[name], value, `${name} is ${value} with or without jobs`);
  assert.equal(parallel.results.length, together.regressions.length + 2, 'every regression and setup reported exactly once');
  assert.equal(parallelStatus['only alone'], 'passed');
  assert.equal(fs.readFileSync(path.join(temp, 'attempts'), 'utf8'), 'PS', 'one isolated failure followed by one serial retry');
  assert.equal(parallelStatus['marked alone'], 'passed');
  assert.equal(fs.readFileSync(path.join(temp, 'alone-runs'), 'utf8'), 'x', 'an alone entry runs once, after the others');
  assert.doesNotMatch(lines.join(''), /only when run alone[^\n]*marked alone/);
  assert.match(lines.join(''), /[Pp]assed only when run alone.*only alone/, 'a pass that needed a second run is reported');
  assert.equal(summarize(parallel).verdict, 'FAIL', 'real failures still fail');
  assert.throws(() => validateManifest({ setups: {}, regressions: [{ name: 'a', run: 'x', alone: 'yes' }] }), /alone must be true/);
  await assert.rejects(main(['--shard', '1/5', '--jobs', '0']), /--jobs expects/);
  ok('running side by side reports the same failures and repeats a failed regression alone');

  // An interrupt during the first of two setups starts neither the second one nor the entry. Own
  // process per case, because an interrupt is final for the process that received it.
  const runner = JSON.stringify(new URL('./ci/run-regressions.mjs', import.meta.url).href);
  for (const [label, jobs, alone] of [['serial', 1, false], ['side by side', 2, false], ['alone', 2, true]]) {
    const script = `import fs from 'node:fs';
      const { runSuite, interruptSuite } = await import(${runner});
      const setups = { one: { run: 'node -e "require(\\'fs\\').writeFileSync(\\'one\\',\\'\\');setTimeout(()=>{},60000)"' }, two: { run: 'node -e "require(\\'fs\\').writeFileSync(\\'two\\',\\'\\')"' } };
      const entries = [{ name: 'a', run: 'node -e "require(\\'fs\\').writeFileSync(\\'entry\\',\\'\\')"', needs: ['one', 'two']${alone ? ', alone: true' : ''} }];
      const poll = setInterval(() => { if (fs.existsSync('one')) { clearInterval(poll); interruptSuite('SIGTERM'); } }, 50);
      const quiet = { write: () => true };
      const run = await runSuite({ manifest: { setups, regressions: entries }, entries, jobs: ${jobs}, cwd: process.cwd(), out: quiet, err: quiet });
      console.log(JSON.stringify({ status: run.results.at(-1).status, two: fs.existsSync('two'), entry: fs.existsSync('entry') }));`;
    const dir = fs.mkdtempSync(path.join(temp, 'interrupt-'));
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    assert.deepEqual(JSON.parse(result), { status: 'not run', two: false, entry: false }, `${label}: nothing starts after an interrupt`);
  }
  ok('an interrupt during a setup starts no further setup or regression');

  const timings = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`regression "${i}" ${'x'.repeat(60)}`, i]));
  const notes = timingNotes(timings);
  assert.ok(notes.length > 1 && notes.every((note) => note.length <= 4096), 'no annotation reaches the length GitHub cuts');
  assert.deepEqual(Object.assign({}, ...notes.map((note) => JSON.parse(note))), timings);
  ok('timings annotations stay below the size GitHub truncates');

  const clean = await runSuite({ manifest: fixture, entries: fixture.regressions.filter((e) => e.name === 'passes'), label: 'clean', cwd: temp, out: sink, err: sink });
  assert.equal(summarize(clean).verdict, 'PASS');
  await assert.rejects(main(['--bogus']), /unknown argument/);
  ok('runner passes only when every selected regression passed, and rejects unknown flags');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
// 5. Rebalancing merges measured timings into the manifest (setups too) and ignores unknown names.
const { applyTimings } = await import('./ci/update-estimates.mjs');
const rebalance = { setups: { backend: { run: 'x', seconds: 35 } }, regressions: [{ name: 'a', run: 'x', seconds: 9 }, { name: 'b', run: 'x' }] };
const changes = applyTimings(rebalance, { 'setup: backend': 29.2, a: 0.3, b: 12.01, gone: 4, bad: Number.NaN });
assert.equal(rebalance.setups.backend.seconds, 30);
assert.equal(rebalance.regressions[0].seconds, 1, 'measured seconds round up with a floor of 1');
assert.equal(rebalance.regressions[1].seconds, 13);
assert.deepEqual(changes.map((change) => change.name), ['setup: backend', 'a', 'b']);
validateManifest(rebalance);
ok('ci:rebalance merges measured timings into setups and regressions');

// 6. --related (pr-finish CI parity): picks the regressions whose tests reference a changed file.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-related-'));
  try {
    const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
    // Fixture names are built at runtime so this file never contains them literally: otherwise
    // `--related` would select this very test whenever a real PR touched a matching file.
    const mod = ['fixture', 'widget', 'store'].join('-');
    const page = ['web-ui/fixture', 'page.html'].join('-');
    put('src/gateway/ledger.regression.ts', `import { Widget } from './${mod}';\n`);
    put('scripts/test-bot.mjs', `const html = fs.readFileSync('${page}', 'utf8'); // reads package.json too\n`);
    put('scripts/other.mjs', "console.log('unrelated');\n");
    const scripts = { 'test:bot': 'node scripts/test-bot.mjs', 'test:chain': 'npm run -s test:bot' };
    const fake = { setups: {}, regressions: [
      { name: 'ledger', run: 'npx tsx src/gateway/ledger.regression.ts' },
      { name: 'bot', run: 'npm run test:chain' },
      { name: 'other', run: ['node scripts/other.mjs'] },
      { name: 'eval', run: 'node ./evals/gateway-example.mjs' },
      { name: 'mobile', run: 'npx tsx --test apps/mobile/tests/example.test.ts' },
    ] };
    put('package.json', JSON.stringify({ scripts }));
    const changed = ['scripts/other.mjs', 'scripts/test-bot.mjs'];
    assert.equal(inspectGate(fake, changed, 'node scripts/other.mjs', root).covered, 'other');
    assert.equal(inspectGate(fake, changed, 'node scripts/other.mjs --different', root).covered, null);
    assert.equal(inspectGate(fake, changed, 'node scripts/other.mjs && exit 1', root).covered, null);
    const orphans = ['scripts/test-orphan.cjs', 'scripts/test-orphan.ts', 'electron/example.test.cjs'];
    for (const file of orphans) put(file, '');
    assert.deepEqual(inspectGate(fake, [...orphans, 'scripts/test-deleted.mjs', 'scripts/test-bot.mjs'], '', root).unregistered, orphans);
    const pick = (files) => relatedRegressions(fake, files, { root, scripts }).map((entry) => entry.name);
    assert.deepEqual(testFilesOf(fake.regressions[1], scripts), ['scripts/test-bot.mjs'], 'npm run scripts are followed transitively');
    assert.deepEqual(pick([`src/gateway/${mod}.ts`]), ['ledger'], 'import stem match');
    assert.deepEqual(pick([page]), ['bot'], 'repo path / file name match through npm run');
    assert.deepEqual(pick(['src\\gateway\\ledger.regression.ts']), ['ledger'], 'a changed test selects itself (Windows separators)');
    assert.deepEqual(pick(['package.json', 'scripts/ci/regressions.json', 'workspace/self/x.md']), [], 'suite-wide files and docs select nothing');
    assert.deepEqual(pick(['src/gateway/index.ts']), [], 'generic stems do not match imports');
    assert.deepEqual(pick(['evals/gateway-example.mjs']), ['eval']);
    assert.deepEqual(pick(['apps/mobile/tests/example.test.ts']), ['mobile']);
    const grouped = { regressions: [{ name: 'group', run: [fake.regressions[0].run, fake.regressions[1].run] }] };
    const groupedPlan = planRelated(grouped, [page, `src/gateway/${mod}.ts`, 'package.json'], { root, scripts });
    assert.deepEqual(groupedPlan, { entries: grouped.regressions, unmatchedFiles: ['package.json'] });
    put('package.json', '{');
    assert.throws(() => planRelated(fake, [page], { root }), SyntaxError, 'invalid package metadata must not silently omit npm regressions');
    const listFile = path.join(root, 'changed.txt');
    fs.writeFileSync(listFile, `\uFEFFsrc/${['no', 'match', process.pid, Date.now().toString(36)].join('-')}.ts\r\n`);
    const log = []; const realLog = console.log; console.log = (line) => log.push(String(line));
    let code;
    try { code = await main(['--related', `@${listFile}`]); } finally { console.log = realLog; }
    assert.equal(code, 0);
    assert.match(log.join('\n'), /no CI regression references these files/, '@file list is read (BOM and CRLF tolerated)');

    // Plan a real regression that needs a setup. Stdout must be exactly the JSON record.
    const withSetup = manifest.regressions.find((entry) => entry.needs?.length && testFilesOf(entry, pkg.scripts).length);
    const file = testFilesOf(withSetup, pkg.scripts)[0];
    const missing = ['no-match/fixture', 'with;punctuation.ts'].join(',');
    const preview = () => execFileSync(process.execPath, ['scripts/ci/run-regressions.mjs', '--plan-related', `@${listFile}`], { cwd: repoRoot, encoding: 'utf8' }).trimEnd();
    fs.writeFileSync(listFile, `\uFEFF${file.replaceAll('/', '\\')}\r\n${missing}\r\n${file}\r\n`);
    const first = preview();
    fs.writeFileSync(listFile, `${missing}\n./${file}\n`);
    assert.equal(preview(), first, 'file order, duplicates and platform spelling do not change the plan');
    const expected = relatedRegressions(manifest, [file, missing]);
    assert.ok(expected.includes(withSetup));
    assert.equal(first, JSON.stringify({ regressions: expected.map((entry) => entry.name), setups: [...new Set(expected.flatMap((entry) => entry.needs || []))], unmatchedFiles: [missing] }));
    fs.writeFileSync(listFile, missing);
    assert.deepEqual(JSON.parse(preview()), { regressions: [], setups: [], unmatchedFiles: [missing] });
    for (const args of [[], ['--all'], [file, '--all']]) {
      await assert.rejects(main(['--plan-related', ...args]), /expects only a path list/);
    }
    ok('--plan-related emits stable execution selections and unmatched paths without running checks');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  ok('--related selects regressions by changed test, repo path, file name and import stem');
}

console.log(`PASS: ${checks} CI regression runner checks`);
