#!/usr/bin/env node
// Regression for the gateway boot/restart speed work:
//  1. compiled-build freshness + the dist/ build lock decide dist/ vs tsx correctly (behavioral, temp tree)
//  2. a planned restart exit (42) relaunches without crash backoff or the netstat port scan
//  3. the desktop dev launcher uses dist/ when current instead of always forcing tsx
//  4. boot-path costs stay off the critical path (vault decrypt for the banner, document
//     parsers at import, double skill seeding, skill recovery forcing a scan mid-warm)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const freshnessPath = path.join(repo, 'electron', 'compiled-build-freshness.js');
const freshness = require(freshnessPath);
const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');

// ── 1. freshness + build lock ──────────────────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-boot-freshness-'));
const lockFile = path.join(root, 'dist', '.build-in-progress.json');
const completeFile = path.join(root, 'dist', '.build-complete.json');
const setTime = (p, ms) => fs.utimesSync(p, ms / 1000, ms / 1000);
const write = (rel, body = 'x', mtimeMs) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  if (mtimeMs) setTime(p, mtimeMs);
};
// Folder mtimes count (add/delete/rename), so fixtures backdate the whole source tree.
const ageTree = (dir, ms) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) ageTree(p, ms);
    setTime(p, ms);
  }
  setTime(dir, ms);
};
const ageSources = (ms) => { ageTree(path.join(root, 'src'), ms); ageTree(path.join(root, 'extensions'), ms); };
const build = (startMs, completeMs) => {
  const lock = freshness.acquireBuildLock(root, { now: startMs });
  assert.equal(freshness.completeBuild(root, lock, completeMs), true);
  freshness.releaseBuildLock(root, lock);
};
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid; // exited by the time we use it

try {
  const t0 = Date.now() - 60_000;
  write('src/gateway/server-v2.ts', 'a', t0);
  write('src/config/soul.md', 'a', t0);
  write('extensions/prometheus-personal-chrome/manifest.json', '{}', t0);
  ageSources(t0);

  let r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, false);
  assert.match(r.reason, /dist\/cli\/index\.js is missing/);

  write('dist/cli/index.js');
  write('dist/gateway/server-v2.js');
  r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, false, 'entries without a completed build stamp are not current');
  assert.match(r.reason, /no completed backend build stamp/);

  // A build in progress is never current; completing + releasing makes it current.
  const lock = freshness.acquireBuildLock(root, { now: t0 + 1_000 });
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, false);
  assert.match(freshness.checkCompiledBuildFreshness(root).reason, /a backend build started and has not completed/);
  assert.equal(freshness.completeBuild(root, lock, t0 + 5_000), true);
  freshness.releaseBuildLock(root, lock);
  assert.ok(!fs.existsSync(lockFile));
  r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, true, r.reason);
  assert.deepEqual(JSON.parse(fs.readFileSync(completeFile, 'utf8')).sourceRoots, ['src', 'extensions/prometheus-personal-chrome']);

  // An edit made while the build was running (after start, before complete) keeps tsx.
  write('src/config/soul.md', 'b', t0 + 2_000);
  r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, false);
  assert.match(r.reason, /src\/config\/soul\.md changed after the last backend build/);

  // Copied trees outside src/ are build inputs too.
  ageSources(t0);
  build(t0 + 10_000, t0 + 12_000);
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, true);
  write('extensions/prometheus-personal-chrome/service-worker.js', 'x', t0 + 20_000);
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, false, 'the copied chrome extension tree is a build input');

  // Deleting a source file (no surviving file is newer) is caught by its folder mtime.
  ageSources(t0);
  build(t0 + 30_000, t0 + 31_000);
  fs.rmSync(path.join(root, 'src', 'config', 'soul.md'));
  r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, false, 'a deleted source file must invalidate dist/');
  assert.match(r.reason, /src\/config\/ changed after the last backend build/);

  // Renaming a file keeps its own mtime but changes its folder's.
  ageSources(t0);
  build(t0 + 40_000, t0 + 41_000);
  fs.renameSync(path.join(root, 'src', 'gateway', 'server-v2.ts'), path.join(root, 'src', 'gateway', 'server-v3.ts'));
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, false, 'a renamed source file must invalidate dist/');
  fs.renameSync(path.join(root, 'src', 'gateway', 'server-v3.ts'), path.join(root, 'src', 'gateway', 'server-v2.ts'));

  // Deleting or renaming a whole source root (its parent is not scanned) still invalidates dist/.
  ageSources(t0);
  build(t0 + 45_000, t0 + 46_000);
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, true);
  const chrome = path.join(root, 'extensions', 'prometheus-personal-chrome');
  fs.renameSync(chrome, `${chrome}-old`);
  r = freshness.checkCompiledBuildFreshness(root);
  assert.equal(r.fresh, false, 'a renamed source root must invalidate dist/');
  assert.match(r.reason, /extensions\/prometheus-personal-chrome\/ was removed or renamed after the last backend build/);
  fs.renameSync(`${chrome}-old`, chrome);
  ageSources(t0);
  build(t0 + 47_000, t0 + 48_000);
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, true);

  // Acquiring the lock drops the previous completion stamp.
  const held = freshness.acquireBuildLock(root, { now: t0 + 50_000 });
  assert.ok(!fs.existsSync(completeFile));
  // A live owner is never taken over, however old its lock is.
  fs.writeFileSync(lockFile, JSON.stringify({ startedAtMs: 1, ownerPid: process.pid, token: 'ancient-but-alive' }));
  assert.throws(() => freshness.acquireBuildLock(root, { pid: process.pid + 1 }), /another backend build \(pid \d+\) is writing dist\//);
  // A build that lost its lock may neither publish nor delete the new owner's lock.
  assert.equal(freshness.completeBuild(root, held, t0 + 52_000), false);
  freshness.releaseBuildLock(root, held);
  assert.ok(fs.existsSync(lockFile), 'release must only remove our own lock');
  assert.ok(!fs.existsSync(completeFile));
  // An abandoned lock (owner process gone, e.g. a hard-killed build) is replaced.
  fs.writeFileSync(lockFile, JSON.stringify({ startedAtMs: Date.now(), ownerPid: deadPid(), token: 'abandoned' }));
  const takeover = freshness.acquireBuildLock(root, { now: t0 + 53_000 });
  assert.equal(freshness.completeBuild(root, takeover, t0 + 54_000), true);
  freshness.releaseBuildLock(root, takeover);
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, true);

  // Race window 1: a lock created but not yet written is never treated as abandoned.
  let contenderError = null;
  const paused = freshness.acquireBuildLock(root, {
    pid: process.pid,
    hooks: { afterCreate: () => {
      assert.equal(fs.readFileSync(lockFile, 'utf8'), '', 'the lock is still empty at this point');
      try { freshness.acquireBuildLock(root, { pid: deadPid() }); } catch (e) { contenderError = e; }
    } },
  });
  assert.match(String(contenderError && contenderError.message), /is empty or unreadable/, 'an empty lock fails closed');
  assert.ok(freshness.completeBuild(root, paused), 'the paused winner still owns its lock');
  freshness.releaseBuildLock(root, paused);
  fs.writeFileSync(lockFile, '{ not json');
  assert.throws(() => freshness.acquireBuildLock(root), /is empty or unreadable/, 'a malformed lock fails closed');
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{ not json', 'a malformed lock is never deleted');
  fs.rmSync(lockFile);

  // Race window 2: two reclaimers of the same abandoned lock. B reclaims and acquires while A is
  // between inspecting the dead lock and reclaiming it; A must not delete B's fresh lock.
  fs.writeFileSync(lockFile, JSON.stringify({ startedAtMs: 1, ownerPid: deadPid(), token: 'abandoned-2' }));
  let lockB = null;
  assert.throws(() => freshness.acquireBuildLock(root, {
    pid: process.pid + 2_000_000,
    hooks: { beforeReclaim: () => { if (!lockB) lockB = freshness.acquireBuildLock(root, { pid: process.pid }); } },
  }), /another backend build \(pid \d+\)/, 'A sees B as the live owner after B reclaimed');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, lockB.token, "B's lock survived A's reclaim attempt");
  // A reclaim already in progress (its mutex exists) makes other reclaimers back off without deleting.
  freshness.releaseBuildLock(root, lockB);
  fs.writeFileSync(lockFile, JSON.stringify({ startedAtMs: 1, ownerPid: deadPid(), token: 'abandoned-3' }));
  fs.writeFileSync(`${lockFile}.reclaim`, '');
  assert.throws(() => freshness.acquireBuildLock(root), /another build is reclaiming/);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'abandoned-3');
  fs.rmSync(`${lockFile}.reclaim`);
  const reclaimed = freshness.acquireBuildLock(root);
  assert.ok(!fs.existsSync(`${lockFile}.reclaim`), 'the reclaim mutex is released');
  freshness.releaseBuildLock(root, reclaimed);

  // Simultaneous builds: of four processes acquiring at the same instant, exactly one wins.
  const startAt = Date.now() + 1_500;
  const contender = `
    const f = require(${JSON.stringify(freshnessPath)});
    const wait = ${startAt} - Date.now(); const spinUntil = ${startAt};
    setTimeout(() => {
      while (Date.now() < spinUntil) {}
      let lock;
      try { lock = f.acquireBuildLock(${JSON.stringify(root)}); }
      catch (e) { process.exit(/another backend build|could not acquire|is empty or unreadable|another build is reclaiming/.test(e.message) ? 3 : 1); }
      setTimeout(() => { f.releaseBuildLock(${JSON.stringify(root)}, lock); process.exit(0); }, 800);
    }, Math.max(0, wait - 50));
  `;
  const exits = await Promise.all([1, 2, 3, 4].map(() => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', contender], { stdio: 'ignore' });
    child.on('exit', (code) => resolve(code));
  })));
  assert.deepEqual(exits.slice().sort(), [0, 3, 3, 3], `exactly one concurrent build may hold the lock (exits ${exits})`);
  assert.ok(!fs.existsSync(lockFile), 'the winner released the lock');

  // The build pipeline: a failing step leaves no completion stamp and releases the lock.
  const { runBackendBuild, compilerArgs } = await import(pathToFileURL(path.join(repo, 'scripts', 'build-backend.mjs')).href);
  assert.deepEqual(compilerArgs([]), [require.resolve('typescript/bin/tsc')]);
  assert.throws(() => compilerArgs(['--ts7=bad'], ''), /Local builds only/);
  const native = path.join(root, 'typescript');
  write('typescript/package.json', JSON.stringify({ name: 'typescript', version: '7.1.2' }));
  assert.deepEqual(compilerArgs(['--ts7', native], ''), [path.join(native, 'bin', 'tsc'), '--moduleResolution', 'bundler']);
  assert.throws(() => compilerArgs(['--ts7', native], 'true'), /Local builds only/);
  assert.throws(() => compilerArgs(['--ts7', './untrusted'], ''), /absolute path/);
  write('other/package.json', JSON.stringify({ name: 'typescript', version: '5.3.3' }));
  assert.throws(() => compilerArgs(['--ts7', path.join(root, 'other')], ''), /Expected typescript/);
  write('ok-step.js', 'process.exit(0)');
  write('fail-step.js', 'process.exit(7)');
  assert.equal(runBackendBuild(root, [['ok-step.js'], ['fail-step.js'], ['ok-step.js']]), 7);
  assert.ok(!fs.existsSync(completeFile), 'a failed build must not be marked complete');
  assert.ok(!fs.existsSync(lockFile), 'a failed build must release the lock');
  assert.equal(runBackendBuild(root, [['ok-step.js']]), 0);
  assert.ok(fs.existsSync(completeFile) && !fs.existsSync(lockFile));
  // A second build while one holds the lock is refused before running any step.
  const blocker = freshness.acquireBuildLock(root);
  write('marker-step.js', `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'ran.txt'))}, '1')`);
  assert.equal(runBackendBuild(root, [['marker-step.js']]), 1);
  assert.ok(!fs.existsSync(path.join(root, 'ran.txt')), 'a refused build runs no steps');
  freshness.releaseBuildLock(root, blocker);

  // prune-dist outside a build: deleting orphaned output drops the completion stamp.
  ageSources(t0);
  build(t0 + 60_000, t0 + 61_000);
  write('dist/gateway/retired-module.js');
  const prune = spawnSync(process.execPath, [path.join(repo, 'scripts', 'prune-dist.js'), '--quiet', '--root', root], { encoding: 'utf8' });
  assert.equal(prune.status, 0, prune.stderr);
  assert.ok(!fs.existsSync(path.join(root, 'dist', 'gateway', 'retired-module.js')));
  assert.ok(!fs.existsSync(completeFile), 'pruning output must invalidate the completed build');
  assert.equal(freshness.checkCompiledBuildFreshness(root).fresh, false);

  // Exercise the actual orchestrator with tiny independent build steps.
  const plan = JSON.parse(read('package.json')).scripts;
  write('scripts/build.mjs', read('scripts/build.mjs'));
  write('pool.cjs', `const os = require('node:os');
    os.availableParallelism = () => 8;
    os.freemem = () => 8 * 1024 ** 3;
    require('node:module').syncBuiltinESMExports();`);
  const steps = ['build-backend.mjs', 'build-thinking-orb.mjs', 'prepare-public-build.js',
    'check-public-web-ui-sync.js', 'check-web-ui-names.mjs', 'test-theme-tokens.mjs', 'test-mobile-theme-tone-parity.mjs'];
  for (const step of steps) write('scripts/' + step, `
    console.log('step:' + '${step}');
    if (process.env.FAIL_STEP.split(',').includes('${step}')) process.exit(7);
  `);
  write('npm.cjs', "console.log('fallback:' + process.argv.at(-1))");
  const exercise = (overrides, fail = '') => {
    write('package.json', JSON.stringify({ scripts: { ...plan, ...overrides } }));
    const r = spawnSync(process.execPath, ['-r', './pool.cjs', 'scripts/build.mjs'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, npm_execpath: path.join(root, 'npm.cjs'), FAIL_STEP: fail },
    });
    assert.equal(r.status, fail ? 1 : 0, r.stderr + r.stdout);
    return r.stdout + r.stderr;
  };
  const output = exercise({});
  for (const step of steps) assert.equal(output.split('step:' + step).length, 2, output);
  assert.ok(output.indexOf('step:build-thinking-orb') < output.indexOf('step:prepare-public-build'));
  assert.ok(output.indexOf('step:prepare-public-build') < output.indexOf('step:check-public-web-ui-sync'));
  assert.doesNotMatch(exercise({}, 'prepare-public-build.js'), /step:check-public-web-ui-sync/);
  assert.match(exercise({}, 'check-web-ui-names.mjs'), /step:check-public-web-ui-sync/);
  const both = exercise({}, 'prepare-public-build.js,check-web-ui-names.mjs');
  assert.match(both, /Web step failed: scripts\/prepare-public-build/);
  assert.match(both, /Web step failed: scripts\/check-web-ui-names/);
  const invalid = spawnSync(process.execPath, ['scripts/build.mjs', '--ts7=bad'], { cwd: root, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage: npm run build/);
  const hooks = exercise({ 'prebuild:backend': 'custom', 'postsync:web-ui': 'custom' });
  assert.match(hooks, /fallback:build:backend/);
  assert.match(hooks, /fallback:build:web/);
  assert.doesNotMatch(hooks, /step:/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// ── 2. planned restart fast path (CLI supervisor) ─────────────────────────
const cli = read('src/cli/index.ts');
assert.match(cli, /const GATEWAY_PLANNED_RESTART_EXIT_CODE = 42;/);
assert.match(cli, /const plannedRestart = code === GATEWAY_PLANNED_RESTART_EXIT_CODE;/);
assert.match(cli, /const portOwnerPids = plannedRestart \? \[\] : getGatewayPortOwnerPids\(\);/, 'planned exits skip the netstat owner scan');
assert.match(cli, /scheduleLaunch\(hasExplicitQuickRestartContext\(supervisorStateDir\), plannedRestart\);/);
assert.match(cli, /: plannedRestart\s*\n\s*\? 100\s*\n\s*: Math\.min\(10_000, 1000 \+ restartCount \* 1000\)/, 'planned exits relaunch after 100ms, crash loops still back off first');
assert.match(cli, /if \(!explicitQuickRestart && !plannedRestart(?: && !consumeFreshPortPrecheck\(\))?\) await clearUnhealthyGatewayPort/, 'planned relaunch skips the port-clearing probe');
assert.match(cli, /\.\.\.\(explicitQuickRestart \? \{ PROMETHEUS_HOT_RESTART: '1' \} : \{\}\)/, 'only explicit quick restarts boot hot');
assert.match(cli, /checkCompiledBuildFreshness\(rootDir\)/);
assert.match(cli, /entry\.endsWith\('\.ts'\) \? \[\.\.\.sourceLoaderExecArgv\(\), \.\.\.heapFlags, entry\]/, 'a compiled supervisor adds tsx when it relaunches from source');
assert.doesNotMatch(cli, /function sourceTreeNewerThanCompiled/);

// ── 3. desktop dev launcher + build wiring ─────────────────────────────────
const main = read('electron/main.js');
assert.match(main, /const \{ checkCompiledBuildFreshness \} = require\('\.\/compiled-build-freshness'\);/);
assert.match(main, /path\.join\(APP_ROOT, 'dist', 'cli', 'index\.js'\)/);
assert.doesNotMatch(main, /PROMETHEUS_GATEWAY_USE_SOURCE: '1'/, 'dev launches must not force tsx');
assert.doesNotMatch(main, /execFileSync\(tailscaleBin/, 'the Funnel retarget must not block the gateway launch');
assert.match(main, /const rendererPrepared = prepareSourceElectronRenderer\(\);\s*\n(?:\s*\/\/[^\n]*\n)*(?:\s*createWindow\(\{ deferLoad: true \}\);\s*\n\s*desktopStartupMark\([^\n]*\n)?\s*await waitForGateway\(\);\s*\n(?:\s*desktopStartupMark\([^\n]*\n)?\s*await rendererPrepared;/);
const lifecycle = read('src/gateway/lifecycle.ts');
assert.match(lifecycle, /checkCompiledBuildFreshness\(root\)\.fresh/);
assert.doesNotMatch(lifecycle, /function isSourceTreeNewerThanCompiled/);
const pkg = JSON.parse(read('package.json'));
assert.equal(pkg.scripts['build:backend'], 'node scripts/build-backend.mjs');

// ── 4. boot-path costs ─────────────────────────────────────────────────────
const startup = read('src/gateway/core/startup.ts');
assert.doesNotMatch(startup, /resolveSecret\(searchCfg\./, 'the terminal banner must not decrypt vault entries before listen');
const attachments = read('src/gateway/chat/attachment-context.ts');
assert.doesNotMatch(attachments, /^const \w+: any = require\('(?:xlsx|mammoth|pdf-parse)'\);/m, 'document parsers load on first use');
const server = read('src/gateway/server-v2.ts');
assert.match(server, /seenFolders\.has\(folderKey\(dir\)\)/, 'each real skills folder is seeded once');
assert.match(server, /seedBundledSkillsIntoDir\(dir, bundledSkillsDir, triggerBaseline, \{ stampFile \}\)/, 'boot seeding skips unchanged inputs (stamp)');
// Only the owner-secret scrub may precede the compiled module pack in the gateway.
assert.deepEqual(server.match(/^import .*$/gm).slice(0, 3).map(s=>s.trim()), ["import '../security/secure-access-owner-boot.js';", "import '../boot/module-pack.js';", "import '../security/vault-key-bootstrap.js';"], 'scrub inherited credentials first, then install pack before runtime imports');
assert.match(read('src/cli/index.ts'), /^#!\/usr\/bin\/env node\n\n\/\/[^\n]*\nimport '\.\.\/boot\/module-pack\.js';/, 'module pack is the first CLI import');
for (const worker of ['process/context-build-worker', 'process/memory-search-worker', 'process/memory-index-worker', 'process/model-call-worker',
  'process/terminal-workspace-worker', 'audit/audit-ops-worker', 'brain/activity-package-worker', 'threads/session-search-worker']) {
  assert.match(read(`src/gateway/${worker}.ts`), /^\/\/[^\n]*\nimport '\.\.\/\.\.\/boot\/module-pack\.js';/, `${worker} imports the module pack first`);
}
assert.match(read('scripts/build-backend.mjs'), /\['scripts\/build-module-pack\.js'\],\n\];/, 'the module pack is the last build step');
// Recovered background results are delivered after the listener binds, without rewriting snapshots.
assert.match(startup, /recoverBackgroundExecutions\(\{ isHostedElsewhere: isRuntimeHostedByLiveHandoffHost, deferTerminalDelivery: true \}\)/);
assert.match(startup, /awaitBackgroundExecutionPrefetch\(\)/);
assert.match(server, /const onMainListenerReady = \(\): void => \{\s*\n\s*startupMark\('server listen callback'\);[\s\S]{0,400}const recoveredResultsQueued[^\n]*\n\s*: drainRecoveredBackgroundResults\(\)/);
// Foreground recovery (detached-turn resume, main-chat recovery) waits for the recovered-result drain.
assert.match(server, /void recoveryGate\.then\(\(\) => \{\s*\n\s*try \{\s*\n\s*const resumed = [^\n]*resumeDurableDetachedTurns\(/, 'detached turns resume after recovered results are queued');
assert.match(server, /void recoveryGate\.then\(\(\) => scheduleRecoveryDrain\(firstDelayMs\)\);/, 'main-chat recovery starts after recovered results are queued');
assert.match(server, /const recoveryGate: Promise<void> = Promise\.all\(\[recoveredResultsQueued, startupWorkersSettled\]\)/, 'the recovery gate also waits for the worker warmups');
assert.match(server, /\n\s*if \(!shuttingDown && !draining && !skipInPreview\('mobile-main-chat-queue'\)\) \{\s*\n\s*try \{ getChatRouterModule\(\)\.startMobileMainChatQueue\(/, 'the mobile main-chat queue starts at listen (its recall waits for the workers itself)');
assert.doesNotMatch(server, /recoveryGate\.then\(\(\) => \{\s*\n[^\n]*\n\s*try \{ getChatRouterModule\(\)\.startMobileMainChatQueue\(/, 'new mobile turns are not held behind the recovery drain');
// Post-BOOT resumes (planned-restart foreground turns, goals) wait on the same gate.
assert.match(server, /const recoveredResultsQueued[\s\S]{0,900}\n\s*setRecoveredBackgroundResultsGate\(recoveryGate\);/, 'the listener hands its drain gate to the BOOT hook');
{
  const helpers = read('src/gateway/chat/chat-helpers.ts');
  const hook = helpers.slice(helpers.indexOf("hookBus.register('gateway:startup'"), helpers.indexOf("hookBus.register('command:new'"));
  const gate = hook.indexOf('await recoveredBackgroundResultsQueued;');
  assert.ok(gate > 0, 'the BOOT hook awaits the recovered-result gate');
  for (const resume of ['_resumeMainChatGoalsAfterBoot?.(', '_resumePlannedRestartMainChats?.(']) {
    assert.ok(hook.indexOf(resume) > gate, `${resume} runs only after recovered background results are queued`);
  }
}
// Synchronous GPU probing (nvidia-smi) and the stall sampler start after the listener, not before it.
assert.doesNotMatch(startup, /setImmediate\(\(\) => \{\s*\n\s*try \{\s*\n\s*logGpuStatus\(\);/, 'GPU probe must not run in a pre-listen setImmediate');
assert.doesNotMatch(startup.slice(startup.indexOf('export async function runStartup')), /logGpuStatus\(\)|detectGpu\(\)/, 'runStartup never probes the GPU (it can still be before listen)');
assert.match(server, /const onMainListenerReady = \(\): void => \{[\s\S]{0,1500}scheduleGpuProbeAfterListen\(\);/, 'GPU probe is scheduled from the listener-ready path');
assert.match(read('src/gateway/comms/broadcaster.ts'), /setTimeout\(startStallProfiler, STALL_PROFILER_START_DELAY_MS\)/);
// The default model template rewrites config.json only when it changes something.
assert.match(startup, /if \(changed\) cm2\.updateConfig\(patch as any\);/);
// The empty-catalog recovery reads the catalog, so a fixed timer that fired mid-warm forced the
// whole skill scan synchronously (~1.3 s event-loop stall right after every restart).
assert.doesNotMatch(server, /setTimeout\(\(\) => \{ try \{ recoverSkillsIfEmpty\(\); \} catch \{\} \}, \d/, 'no fixed-delay skill recovery that can fire mid-warm');
assert.doesNotMatch(server, /setTimeout\(recoverSkillsAfterWarm,/, 'the late skill recovery never reads a cold catalog');
assert.match(server, /setTimeout\(\(\) => \{ void skillsManager\.ensureCatalogReady\(\)\.then\(recoverSkillsAfterWarm,/, 'the late skill recovery waits for the sliced warm');
assert.match(server, /warmInBackground\(\(count, ms\) => \{[\s\S]{0,200}recoverSkillsAfterWarm\(\)/, 'skill recovery runs when the sliced warm completes');

// Desktop cold start (Dec 10 2026): the listener never idles on child-worker boot,
// post-listen warmups wait for the UI's first request burst, and Electron builds
// the main window while the gateway boots.
assert.doesNotMatch(server, /await Promise\.allSettled\(\[\s*\n\s*earlyWorkerWarmups\?\.context/, 'the listener does not await child worker warmups');
assert.match(server, /const startupWorkerWarmups = Promise\.allSettled\(\[\s*\n\s*earlyWorkerWarmups\?\.context/, 'child worker warmups still run, unawaited');
assert.match(server, /const startupWorkersSettled = Promise\.race\(\[\s*\n\s*startupWorkerWarmups\.then\(\(\) => undefined\),\s*\n\s*new Promise<void>\(\(resolve\) => \{ setTimeout\(resolve, 4_000\)/, 'recovered turns wait for the warmups, capped');
assert.match(server, /server\.on\('request', \(\) => noteGatewayRequest\(\)\);/, 'requests feed the startup quiet window');
assert.match(server, /secureBundle\?\.server\.on\('request', \(\) => noteGatewayRequest\(\)\);/, 'HTTPS requests feed the quiet window too');
assert.match(read('src/gateway/prompt-context.ts'), /await resolveAutomaticWorkerReadiness\(\{[\s\S]{0,200}getPendingWarmup: getAutomaticMemoryWarmupInFlight/, 'automatic recall waits for an in-flight warmup instead of skipping');
for (const [label, re] of [
  ['skill warm', /whenRequestsQuiet\(\{ minDelayMs: 0 \}\)\.then\(\(\) => \{\s*\n\s*skillsManager\.warmInBackground/],
  ['memory atoms', /whenRequestsQuiet\(\{ minDelayMs: 500 \}\)\.then\(\(\) => \{\s*\n\s*import\('\.\/memory-index\/memory-atoms-hybrid\.js'\)/],
  ['internal watch', /whenRequestsQuiet\(\{ minDelayMs: 250 \}\)\.then\(\(\) => \{[\s\S]{0,120}internal watch callback entered/],
  ['thread supervision', /whenRequestsQuiet\(\{ minDelayMs: 750 \}\)\.then\(\(\) => \{[\s\S]{0,120}thread supervision callback entered/],
]) assert.match(server, re, `${label} waits for the UI request burst`);
assert.match(startup, /whenRequestsQuiet\(\{ minDelayMs: delayMs \}\)\.then\(\(\) => \{\s*\n\s*try \{\s*\n\s*logGpuStatus\(\);/, 'GPU probe waits for the UI request burst');
{
  const main = read('electron/main.js');
  const boot = main.slice(main.indexOf('app.whenReady().then(async () => {'));
  assert.ok(boot.indexOf('createWindow({ deferLoad: true });') > 0 && boot.indexOf('createWindow({ deferLoad: true });') < boot.indexOf('await waitForGateway();'), 'the main window is created before the gateway wait');
  assert.ok(boot.indexOf('loadMainWindow();') > boot.indexOf('await waitForGateway();'), 'the UI loads only after the gateway answers');
  assert.match(boot, /const closeLoader = \(\) => \{ if \(!loader\.isDestroyed\(\)\) loader\.close\(\); \};/, 'splash closes are guarded against a user-closed splash');
  assert.match(boot, /loader\.once\('closed', \(\) => \{\s*\n\s*if \(desktopStartupComplete \|\| isQuitting\) return;[\s\S]{0,80}app\.quit\(\);/, 'closing the splash during boot quits');
  assert.doesNotMatch(boot.slice(0, boot.indexOf("app.on('window-all-closed'")), /\n\s*loader\.close\(\);/, 'no unguarded loader.close()');
  assert.match(main, /PROMETHEUS_GATEWAY_PORT_PRECHECK: String\(gatewayPortVerifiedFreeAt \|\| 0\)/, 'the launcher hands its port check to the supervisor');
  const nodeLookup = main.slice(main.indexOf('function resolveSourceGatewayNode'), main.indexOf('function resolveSourceGatewayNode') + 1500);
  assert.ok(nodeLookup.indexOf('for (const dir of') > 0 && nodeLookup.indexOf('for (const dir of') < nodeLookup.indexOf("'where.exe'"), 'the in-process PATH lookup runs before the where.exe fallback');
}
{
  const cli = read('src/cli/index.ts');
  assert.match(cli, /!explicitQuickRestart && !plannedRestart && !consumeFreshPortPrecheck\(\)\) await clearUnhealthyGatewayPort/, 'a fresh desktop port check skips only the first launch port scan');
  assert.match(cli, /delete process\.env\.PROMETHEUS_GATEWAY_PORT_PRECHECK;/, 'the port precheck is one-shot and never reaches gateway children');
}
for (const file of ['src/config/config.ts', 'src/config/config-classic.ts']) {
  assert.doesNotMatch(read(file), /const SECRET_FIELD_MAP: Array<\[string\[\], string\]> = \[/, `${file}: provider secret fields are not listed at import`);
}

console.log('gateway boot speed: all checks passed');
