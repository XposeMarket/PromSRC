#!/usr/bin/env node
// Pull-request regression suite runner. The suite itself lives in scripts/ci/regressions.json.
//
//   node scripts/ci/run-regressions.mjs --shard 2/4     run one CI shard (what GitHub runs)
//                  add --jobs 4 to run regressions side by side; failures are repeated alone
//                  add --reuse <dir> to skip commands that passed on main with identical inputs
//                  add --record <file> to record this run's passes (pushes to main only)
//   node scripts/ci/run-regressions.mjs --plan 4        show how the suite splits into 4 shards
//   node scripts/ci/run-regressions.mjs --list          list every regression with its estimate
//   node scripts/ci/run-regressions.mjs --only <regex>  run regressions whose name matches
//   node scripts/ci/run-regressions.mjs --all           run the whole suite in this process
//   node scripts/ci/run-regressions.mjs --related a.ts,b.js  run every regression whose test files
//                                                       reference a changed file (pr-finish gate)
//   node scripts/ci/run-regressions.mjs --plan-related a.ts,b.js  print that selection as JSON
//
// Every regression runs even after an earlier one fails, so one CI round reports every failure.
// Shards are balanced from each entry's `seconds` estimate; the plan is deterministic, so every
// shard job computes the same split from the same manifest.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPasses, recorder } from './passes/passes.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const manifestPath = path.join(repoRoot, 'scripts', 'ci', 'regressions.json');
export const DEFAULT_SECONDS = 5;
export const DEFAULT_TIMEOUT_SECONDS = 600;
export const TIMINGS_TITLE = 'Regression timings';
// `alone`: never run beside others (it measures time or uses something only one process can hold).
const ENTRY_KEYS = new Set(['name', 'run', 'needs', 'seconds', 'timeoutSeconds', 'alone', 'related', 'fixtures']);
const SETUP_KEYS = new Set(['description', 'run', 'seconds', 'timeoutSeconds']);

export function commandsOf(item) {
  const list = Array.isArray(item?.run) ? item.run : [item?.run];
  return list.filter((command) => typeof command === 'string' && command.trim()).map((command) => command.trim());
}

export function validateManifest(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('regression manifest must be a JSON object');
  const setups = manifest.setups || {};
  if (typeof setups !== 'object' || Array.isArray(setups)) problems.push('setups must be an object');
  for (const [id, setup] of Object.entries(setups)) {
    if (!/^[a-z][a-z0-9-]*$/.test(id)) problems.push(`setup "${id}" must be lower-case kebab-case`);
    for (const key of Object.keys(setup || {})) if (!SETUP_KEYS.has(key)) problems.push(`setup "${id}" has unknown key "${key}"`);
    if (!commandsOf(setup).length) problems.push(`setup "${id}" needs a run command`);
    if (setup?.seconds != null && !(Number.isFinite(setup.seconds) && setup.seconds > 0)) problems.push(`setup "${id}" seconds must be a positive number`);
  }
  if (!Array.isArray(manifest.regressions) || manifest.regressions.length === 0) problems.push('regressions must be a non-empty array');
  const names = new Set();
  for (const [index, entry] of (manifest.regressions || []).entries()) {
    const label = typeof entry?.name === 'string' && entry.name.trim() ? `"${entry.name}"` : `#${index + 1}`;
    if (label.startsWith('#')) problems.push(`regression ${label} needs a name`);
    else if (names.has(entry.name)) problems.push(`duplicate regression name ${label}`);
    else names.add(entry.name);
    for (const key of Object.keys(entry || {})) if (!ENTRY_KEYS.has(key)) problems.push(`regression ${label} has unknown key "${key}"`);
    if (!commandsOf(entry).length) problems.push(`regression ${label} needs a run command`);
    if (Array.isArray(entry?.run) && commandsOf(entry).length !== entry.run.length) problems.push(`regression ${label} has an empty command`);
    if (entry?.needs != null && !Array.isArray(entry.needs)) problems.push(`regression ${label} needs must be an array`);
    for (const need of entry?.needs || []) if (!Object.hasOwn(setups, need)) problems.push(`regression ${label} needs unknown setup "${need}"`);
    for (const key of ['related', 'fixtures']) {
      const paths = entry?.[key];
      if (paths !== undefined && (!Array.isArray(paths) || paths.some(file =>
        typeof file !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(file) || file.split('/').some(p => p === '.' || p === '..')))) {
        problems.push(label + ' ' + key + ' must contain exact repository paths');
      }
    }
    if (entry?.alone != null && entry.alone !== true) problems.push(`regression ${label} alone must be true or left out`);
    for (const key of ['seconds', 'timeoutSeconds']) {
      if (entry?.[key] != null && !(Number.isFinite(entry[key]) && entry[key] > 0)) problems.push(`regression ${label} ${key} must be a positive number`);
    }
  }
  if (problems.length) throw new Error(`Invalid regression manifest:\n- ${problems.join('\n- ')}`);
  return manifest;
}

export function loadManifest(file = manifestPath) {
  return validateManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
}

const estimate = (item) => (Number.isFinite(item?.seconds) && item.seconds > 0 ? item.seconds : DEFAULT_SECONDS);

// Greedy longest-first balancing. Placing an entry on a shard that has not yet run one of its
// setups costs that setup's estimate too, so entries sharing a setup tend to share a shard.
export function planShards(manifest, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer (got ${count})`);
  const setups = manifest.setups || {};
  const shards = Array.from({ length: count }, (_, index) => ({ index: index + 1, load: 0, setups: new Set(), items: [] }));
  const order = manifest.regressions
    .map((entry, position) => ({ entry, position }))
    .sort((a, b) => (estimate(b.entry) - estimate(a.entry)) || (a.position - b.position));
  for (const item of order) {
    let best = null;
    let bestCost = Infinity;
    for (const shard of shards) {
      const setupCost = (item.entry.needs || []).filter((need) => !shard.setups.has(need)).reduce((sum, need) => sum + estimate(setups[need]), 0);
      const cost = shard.load + setupCost + estimate(item.entry);
      if (cost < bestCost) { best = shard; bestCost = cost; }
    }
    best.load = bestCost;
    for (const need of item.entry.needs || []) best.setups.add(need);
    best.items.push(item);
  }
  return shards.map((shard) => ({
    index: shard.index,
    estimatedSeconds: Math.round(shard.load),
    setups: [...shard.setups].sort(),
    entries: shard.items.sort((a, b) => a.position - b.position).map((item) => item.entry),
  }));
}

export function parseShard(value) {
  const match = /^(\d+)\/(\d+)$/.exec(String(value || ''));
  if (!match) throw new Error(`--shard expects <index>/<count>, for example 2/4 (got "${value}")`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || index < 1 || index > count) throw new Error(`--shard ${value} is out of range`);
  return { index, count };
}

const inActions = () => process.env.GITHUB_ACTIONS === 'true';
const escapeData = (value) => String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const activeChildren = new Set();
let interrupted = null;

/** Stops every running command; nothing new starts afterwards. */
export function interruptSuite(signal) {
  interrupted = signal;
  for (const child of activeChildren) killTree(child);
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

// Runs one shell command, streaming its output and keeping the tail for failure reports.
export function runCommand(command, { cwd = repoRoot, env = process.env, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, out = process.stdout, err = process.stderr } = {}) {
  return new Promise((resolve) => {
    let tail = '';
    let timedOut = false;
    let settled = false;
    const keep = (chunk) => { tail = (tail + chunk).slice(-24000); };
    // POSIX: own process group, so a timeout or cancel can stop the whole command tree.
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    activeChildren.add(child);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutSeconds * 1000);
    child.stdout.on('data', (chunk) => { out.write(chunk); keep(String(chunk)); });
    child.stderr.on('data', (chunk) => { err.write(chunk); keep(String(chunk)); });
    const done = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ code: timedOut ? 124 : (signal ? 1 : (code ?? 1)), signal: signal || null, timedOut, error: error ? String(error.message || error) : null, tail });
    };
    child.on('error', (error) => done(1, null, error));
    child.on('close', (code, signal) => done(code, signal));
  });
}

/**
 * Drops commands that already passed on main with the inputs this checkout has. `setups` are the ones
 * still needed: by a regression that runs, or because what they build changed.
 */
export function withoutPassed(manifest, entries, passes) {
  const reused = [];
  const run = entries.flatMap((entry) => {
    const left = commandsOf(entry).filter((command) => !passes.passed(command));
    if (!left.length) { reused.push(entry.name); return []; }
    return [{ ...entry, run: left, whole: entry }];
  });
  const setups = Object.keys(manifest.setups || {}).filter((need) => run.some((entry) => entry.needs?.includes(need))
    || (need !== 'npm-cache' && entries.some((entry) => entry.needs?.includes(need)) && !passes.unchanged(need)));
  return { entries: run, reused, setups };
}

function describeFailure(failure) {
  if (failure.timedOut) return `timed out running: ${failure.command}`;
  if (failure.error) return `could not start "${failure.command}": ${failure.error}`;
  if (failure.signal) return `terminated by ${failure.signal} running: ${failure.command}`;
  if (interrupted) return `interrupted by ${interrupted} running: ${failure.command}`;
  return `exit ${failure.code} running: ${failure.command}`;
}

// Runs entries in order, running each needed setup once (lazily) before its first user.
// jobs > 1 first runs up to that many entries side by side. Only a pass counts there: whatever did
// not pass goes through the ordinary one-at-a-time run below, and that run alone decides.
export async function runSuite({ manifest, entries, label = 'suite', webUiReady = false, jobs = 1, cwd = repoRoot, env = process.env, out = process.stdout, err = process.stderr, always = [], record = null } = {}) {
  const setups = manifest.setups || {};
  const setupState = new Map();
  if (webUiReady) setupState.set('web-ui', { ok: true });
  const results = [];
  const started = Date.now();
  const actions = inActions();

  const reportFailure = (name, detail, tail) => {
    if (actions) out.write(`::error title=Regression failed::${escapeData(`${name}: ${detail}`)}\n`);
    out.write(`\n✖ FAIL ${name}: ${detail}\n`);
    const lines = String(tail || '').trimEnd().split(/\r?\n/).slice(-60);
    if (lines.length && lines[0]) out.write(`--- last output of ${name} ---\n${lines.join('\n')}\n--- end of ${name} ---\n`);
  };

  async function runItem(title, item, io = { out, err, env }) {
    const t0 = Date.now();
    io.out.write(actions ? `::group::${title}\n` : `\n=== ${title}\n`);
    let failure = null;
    for (const command of commandsOf(item)) {
      io.out.write(`$ ${command}\n`);
      const execute = (childEnv) => runCommand(command, { cwd, out: io.out, err: io.err, env: childEnv, timeoutSeconds: item.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS });
      const result = io.record ? await io.record.run(command, execute, { env: io.env, built: [...(item.needs || []), ...(webUiReady ? ['web-ui'] : [])] }) : await execute(io.env);
      if (result.code !== 0 || interrupted) { failure = { command, ...result }; break; }
    }
    if (actions) io.out.write('::endgroup::\n');
    return { ok: !failure, failure, seconds: (Date.now() - t0) / 1000 };
  }

  async function runSetup(need) {
    const setup = setups[need];
    const outcome = await runItem(`setup: ${need}${setup.description ? ` (${setup.description})` : ''}`, setup, record ? { out, err, env, record: { run: (command, execute, options) => record.build(need, execute, options) } } : undefined);
    setupState.set(need, outcome);
    const detail = outcome.failure ? describeFailure(outcome.failure) : '';
    results.push({ name: `setup: ${need}`, setup: true, status: outcome.ok ? 'passed' : 'failed', seconds: outcome.seconds, estimate: setup.seconds, detail });
    if (!outcome.ok) reportFailure(`setup: ${need}`, detail, outcome.failure.tail);
    else out.write(`✔ setup ${need} (${outcome.seconds.toFixed(1)}s)\n`);
  }

  for (const need of always) if (!setupState.has(need) && !interrupted) await runSetup(need);

  // Side by side: longest first, so one slow entry does not start last. Output is held per entry.
  const passedTogether = new Set();
  const failedTogether = new Map();
  if (jobs > 1) {
    const queue = entries.filter((entry) => !entry.alone).sort((a, b) => estimate(b) - estimate(a));
    for (const need of new Set(queue.flatMap((entry) => entry.needs || []))) if (!setupState.has(need) && !interrupted) await runSetup(need);
    const ready = queue.filter((entry) => (entry.needs || []).every((need) => setupState.get(need)?.ok));
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (ready.length && !interrupted) {
        const entry = ready.shift();
        const chunks = [];
        const held = { write: (chunk) => { chunks.push(String(chunk)); return true; } };
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-'));
        const outcome = await runItem(entry.name, entry, { out: held, err: held, record, env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* still held by a leftover process: only temp files */ }
        if (!outcome.ok) { failedTogether.set(entry, outcome); continue; }
        passedTogether.add(entry);
        results.push({ name: entry.name, status: 'passed', seconds: outcome.seconds, estimate: entry.seconds, detail: '' });
        out.write(`${chunks.join('')}✔ PASS ${entry.name} (${outcome.seconds.toFixed(1)}s)\n`);
      }
    }));
  }

  for (const entry of entries) {
    if (passedTogether.has(entry)) continue;
    let blockedBy = null;
    for (const need of entry.needs || []) {
      if (interrupted) break;
      if (!setupState.has(need)) await runSetup(need);
      if (!setupState.get(need).ok && !blockedBy) blockedBy = need;
    }
    if (interrupted) {
      results.push({ name: entry.name, status: 'not run', seconds: 0, detail: `interrupted by ${interrupted}` });
      continue;
    }
    if (blockedBy) {
      const detail = `not run because setup "${blockedBy}" failed`;
      results.push({ name: entry.name, status: 'blocked', seconds: 0, estimate: entry.seconds, detail });
      if (actions) out.write(`::error title=Regression blocked::${escapeData(`${entry.name}: ${detail}`)}\n`);
      continue;
    }
    // Recorded first for a later pull request; the plain run decides whatever does not pass that way.
    const recorded = record && entry.alone ? await runItem(entry.name, entry, { out, err, env, record }) : null;
    const outcome = recorded?.ok ? recorded : await runItem(entry.name, entry.whole || entry);
    const detail = outcome.failure ? describeFailure(outcome.failure) : '';
    results.push({ name: entry.name, status: outcome.ok ? 'passed' : (interrupted ? 'interrupted' : 'failed'), seconds: outcome.seconds, estimate: entry.seconds, detail });
    if (outcome.ok) {
      out.write(`✔ PASS ${entry.name} (${outcome.seconds.toFixed(1)}s)\n`);
      // Visible, not silent: a name that keeps showing up here belongs behind `"alone": true`.
      const first = failedTogether.get(entry);
      if (first) out.write(`${actions ? '::warning title=Passed only when run alone::' : '! passed only when run alone: '}${escapeData(`${entry.name}: side by side it had ${describeFailure(first.failure)}\n${first.failure.tail.slice(-1500)}`)}\n`);
    } else reportFailure(entry.name, detail, outcome.failure.tail);
  }
  return { label, results, seconds: (Date.now() - started) / 1000, interrupted };
}

export function summarize(run) {
  const bad = run.results.filter((result) => result.status !== 'passed');
  const passed = run.results.filter((result) => result.status === 'passed' && !result.setup).length;
  const verdict = bad.length === 0 && !run.interrupted ? 'PASS' : 'FAIL';
  const icon = (result) => (result.status === 'passed' ? '✅' : result.status === 'failed' ? '❌' : '⚠️');
  const sorted = [...run.results].sort((a, b) => (a.status === 'passed') - (b.status === 'passed') || b.seconds - a.seconds);
  const text = [
    `Regression ${run.label}: ${verdict} (${passed} passed, ${bad.length} not passing) in ${run.seconds.toFixed(1)}s`,
    ...bad.map((result) => `  ✖ ${result.status.toUpperCase()} ${result.name}: ${result.detail}`),
  ].join('\n');
  const markdown = [
    `### Regression ${run.label}: ${verdict} in ${run.seconds.toFixed(1)}s`,
    '',
    '| Result | Seconds | Estimate | Regression |',
    '|---|---:|---:|---|',
    ...sorted.map((result) => `| ${icon(result)} ${result.status} | ${result.seconds.toFixed(1)} | ${result.estimate ?? DEFAULT_SECONDS} | ${result.name.replace(/\|/g, '/')} |`),
    '',
  ].join('\n');
  const timings = Object.fromEntries(run.results.map((result) => [result.name, Number(result.seconds.toFixed(1))]));
  return { verdict, text, markdown, timings };
}

// GitHub cuts an annotation at 4,096 characters, which would leave broken JSON: split before that.
export function timingNotes(timings, limit = 3800) {
  const parts = [{}];
  for (const [name, seconds] of Object.entries(timings)) {
    if (JSON.stringify({ ...parts.at(-1), [name]: seconds }).length > limit) parts.push({});
    parts.at(-1)[name] = seconds;
  }
  return parts.map((part) => JSON.stringify(part));
}

const TEST_FILE = /(?:^|[\s"'=])((?:\.\/)?[\w-][\w.-]*\/[\w./-]+\.(?:ts|tsx|mjs|cjs|js))\b/g;
const NPM_RUN = /\bnpm(?:\.cmd)? run(?: -s| --silent)? ([\w:.-]+)/g;
// Files every test mentions; changing them would select the whole suite without saying anything useful.
const IGNORED_NEEDLES = /^(?:package(?:-lock)?\.json$|scripts\/ci\/regressions\.json$|\.github\/|tsconfig[\w.-]*\.json$)/;

/** Repo files (tests and helpers) that an entry's commands execute, following `npm run` scripts. */
export function testFilesOf(entry, scripts = {}) {
  const files = new Set();
  const visit = (command, depth) => {
    for (const match of command.matchAll(TEST_FILE)) files.add(match[1].replace(/^\.\//, ''));
    if (depth >= 4) return;
    for (const match of command.matchAll(NPM_RUN)) if (typeof scripts[match[1]] === 'string') visit(scripts[match[1]], depth + 1);
  };
  for (const command of commandsOf(entry)) visit(command, 0);
  return [...files];
}

/**
 * Regressions that exercise any of `changedFiles`: a test file itself changed, or its source
 * mentions a changed file by repo path, by file name, or (for code) by import stem
 * (for example a relative import). Explicit related paths cover indirect dependencies.
 * Fixture paths suppress incidental text matches locally, never the executable itself
 * or an explicit related path. Hosted shard membership is independent of this selector.
 */
export function planRelated(manifest, changedFiles, { root = repoRoot, scripts } = {}) {
  const pkgScripts = scripts ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {};
  const changed = [...new Set(changedFiles.map((file) => String(file).replace(/\\/g, '/').replace(/^\.\//, '').trim()).filter(Boolean))];
  const candidates = changed.map((file) => {
    if (IGNORED_NEEDLES.test(file)) return { file, needles: [] };
    const name = path.posix.basename(file);
    const stem = name.replace(/\.(?:ts|tsx|js|mjs|cjs)$/, '');
    const out = [file, name];
    if (stem !== name && stem.length >= 4 && stem !== 'index') out.push(`/${stem}'`, `/${stem}"`, `/${stem}.js`, `/${stem}\``);
    return { file, needles: out };
  });
  const unmatched = new Set(changed);
  // Cache file contents, not decisions. A grouped test may appear in more than one
  // entry with different fixture paths. A changed executable always selects itself.
  const sources = new Map();
  const entries = manifest.regressions.filter(entry => {
    const tests = testFilesOf(entry, pkgScripts);
    const bodies = tests.map(test => {
      if (!sources.has(test)) {
        let body = '';
        try { body = fs.readFileSync(path.join(root, test), 'utf8'); } catch { /* generated or absent */ }
        sources.set(test, body);
      }
      return sources.get(test);
    });
    let matched = false;
    for (const { file, needles } of candidates) {
      if (tests.includes(file) || entry.related?.includes(file) ||
          (!entry.fixtures?.includes(file) && bodies.some(body => needles.some(n => body.includes(n))))) {
        unmatched.delete(file);
        matched = true;
      }
    }
    return matched;
  });
  return { entries, unmatchedFiles: [...unmatched].sort() };
}

// The standalone Windows gate uses --related. Explicit --jobs and the workspace
// scheduler keep their own limits. Avoid fan-out on small or memory-constrained hosts.
export function localJobs({ cpus = os.availableParallelism(), free = os.freemem(),
  serial = process.env.PROM_CI_JOBS === '1' } = {}) {
  if (serial || cpus < 4 || free < 4 * 1024 ** 3) return 1;
  return cpus >= 8 && free >= 8 * 1024 ** 3 ? 3 : 2;
}

export function relatedRegressions(manifest, changedFiles, options) {
  return planRelated(manifest, changedFiles, options).entries;
}

// Inspect the selected commands rather than guessing from a filename mention.
// A compound command, a different flag or an npm alias is not proof of equivalence.
export function inspectGate(manifest, changed, spec, root = repoRoot) {
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts || {};
  const { entries } = planRelated(manifest, changed, { root, scripts });
  const executed = new Set(entries.flatMap(e => testFilesOf(e, scripts)));
  const unregistered = changed.filter(file =>
    /^(?:(?:scripts\/test-[^/]+|electron\/.+\.test)\.(?:[cm]?js|tsx?)|src\/.+\.regression\.tsx?)$/.test(file)
    && fs.existsSync(path.join(root, file)) && !executed.has(file));
  const duplicate = entries.find(e => commandsOf(e).length === 1 && commandsOf(e)[0] === spec);
  return { unregistered, covered: duplicate?.name || null };
}

function usage() {
  return 'usage: run-regressions.mjs --shard <i>/<n> [--print-setups] | --plan <n> | --list | --only <regex> | --related <paths> | --plan-related <paths> | --all';
}

export async function main(argv) {
  if (argv.includes('--plan-related') && (argv.length !== 2 || argv[0] !== '--plan-related' || !argv[1]?.trim() || argv[1].startsWith('--'))) {
    throw new Error('--plan-related expects only a path list or @file');
  }
  const args = { };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--web-ui-ready') { args.webUiReady = true; continue; }
    if (flag === '--jobs') {
      args.jobs = Number(argv[++i]);
      if (!Number.isInteger(args.jobs) || args.jobs < 1) throw new Error('--jobs expects a positive integer');
      continue;
    }
    if (flag === '--reuse' || flag === '--record') {
      args[flag.slice(2)] = argv[++i];
      if (!args[flag.slice(2)]) throw new Error(`${flag} expects a path`);
      continue;
    }
    if (flag === '--list' || flag === '--all' || flag === '--print-setups') args[flag.slice(2)] = true;
    else if (flag === '--shard' || flag === '--plan' || flag === '--only' || flag === '--related' || flag === '--plan-related') args[flag.slice(2)] = argv[++i];
    else throw new Error(`unknown argument "${flag}"\n${usage()}`);
  }
  const manifest = loadManifest();
  if (args.list) {
    for (const entry of manifest.regressions) console.log(`${String(estimate(entry)).padStart(4)}s  ${entry.name}${entry.needs?.length ? `  [needs ${entry.needs.join(', ')}]` : ''}`);
    return 0;
  }
  if (args.plan) {
    for (const shard of planShards(manifest, Number(args.plan))) {
      console.log(`shard ${shard.index}/${args.plan}: ~${shard.estimatedSeconds}s, ${shard.entries.length} regressions${shard.setups.length ? `, setups: ${shard.setups.join(', ')}` : ''}`);
      for (const entry of shard.entries) console.log(`  ${String(estimate(entry)).padStart(4)}s  ${entry.name}`);
    }
    return 0;
  }
  if (args.reuse && args.record) throw new Error('--record runs everything; it cannot be combined with --reuse');
  let entries;
  let label;
  let always = [];
  const skipPassed = () => {
    if (!args.reuse) return null;
    const passes = loadPasses(args.reuse, repoRoot);
    const plan = withoutPassed(manifest, entries, passes);
    entries = plan.entries;
    always = plan.setups;
    return { ...plan, reasons: entries.map((entry) => `${entry.name}: ${passes.reason(entry.run[0])}`) };
  };
  if (args.shard) {
    const { index, count } = parseShard(args.shard);
    const shard = planShards(manifest, count)[index - 1];
    entries = shard.entries;
    label = `shard ${index}/${count}`;
    const plan = skipPassed();
    // --print-setups lets the workflow prepare per-shard caches (e.g. the incremental backend build)
    // only where a regression needs them, before any regression runs.
    if (args['print-setups']) {
      // "none": nothing to run and nothing to build, so the workflow can skip installing.
      console.log(plan ? (plan.setups.join(',') || (entries.length ? '' : 'none')) : shard.setups.join(','));
      return 0;
    }
    if (plan) {
      const line = `${plan.reused.length} of ${shard.entries.length} regressions already passed on main with identical inputs; ${entries.length} run here`;
      console.log(`${inActions() ? `::notice title=Reused passes ${label}::` : ''}${line}`);
      console.log([...plan.reused.map((name) => `  = ${name}`), ...plan.reasons.map((line) => `  > ${line}`)].join('\n'));
    }
    console.log(`Regression ${label}: ${entries.length} regressions, estimated ~${shard.estimatedSeconds}s${shard.setups.length ? ` (setups: ${shard.setups.join(', ')})` : ''}`);
  } else if (args.only) {
    const pattern = new RegExp(args.only, 'i');
    entries = manifest.regressions.filter((entry) => pattern.test(entry.name));
    if (!entries.length) throw new Error(`no regression name matches /${args.only}/i`);
    label = `--only ${args.only}`;
  } else if (args.related != null || args['plan-related'] != null) {
    // `--related @file` reads the list (one path per line) so a large diff never hits the Windows
    // command-line limit; otherwise a comma-separated list.
    const raw = args.related ?? args['plan-related'];
    const changed = raw.startsWith('@')
      ? fs.readFileSync(raw.slice(1).replace(/^"|"$/g, ''), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
      : raw.split(/[,;\r\n]+/);
    if (args.related != null && process.platform === 'win32' && !inActions()) {
      try {
        const belowNormal = os.constants.priority.PRIORITY_BELOW_NORMAL;
        if (os.getPriority() < belowNormal) os.setPriority(0, belowNormal);
      } catch { /* advisory only */ }
    }
    const selection = planRelated(manifest, changed);
    if (args.related != null && args.jobs == null) args.jobs = selection.entries.length > 1 ? localJobs() : 1;
    entries = selection.entries;
    if (args['plan-related'] != null) {
      const setups = [...new Set(entries.flatMap((entry) => entry.needs || []))];
      console.log(JSON.stringify({ regressions: entries.map((entry) => entry.name), setups, unmatchedFiles: selection.unmatchedFiles }));
      return 0;
    }
    label = `related to ${changed.filter(Boolean).length} changed file(s)`;
    if (!entries.length) {
      console.log(`Regression ${label}: no CI regression references these files.`);
      return 0;
    }
    console.log(`Regression ${label}: ${entries.length} regressions\n${entries.map((entry) => `  - ${entry.name}`).join('\n')}`);
  } else if (args.all) {
    entries = manifest.regressions;
    label = 'full suite';
  } else {
    console.error(usage());
    return 2;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => interruptSuite(signal));
  const record = args.record ? recorder(repoRoot) : null;
  const run = await runSuite({ manifest, entries, label, webUiReady: args.webUiReady, jobs: args.jobs, always, record });
  const summary = summarize(run);
  console.log(`\n${summary.text}`);
  console.log(`CI_TIMINGS_JSON=${JSON.stringify(summary.timings)}`);
  // Annotations are readable through the public API (logs are not), so `npm run ci:rebalance -- <run id>`
  // can refresh the manifest's seconds from a real run.
  if (inActions()) for (const part of timingNotes(summary.timings)) console.log(`::notice title=${TIMINGS_TITLE} ${label.replace(/[:,]/g, ' ')}::${escapeData(part)}`);
  if (record && summary.verdict === 'PASS') console.log(`Recorded ${record.write(args.record)} passes`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.markdown);
  if (run.interrupted) return run.interrupted === 'SIGINT' ? 130 : 143;
  return summary.verdict === 'PASS' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(error?.message || error); process.exitCode = 2; },
  );
}
