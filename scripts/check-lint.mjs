#!/usr/bin/env node
// ESLint over src/**/*.ts with the rules in .eslintrc.cjs. Problems that existed when the
// gate was added are listed in scripts/lint.baseline.json as {file, rule, count}; anything
// beyond those counts fails. A count that is higher than the real number fails too, so a
// fixed problem cannot come back unnoticed.
//
//   node scripts/check-lint.mjs                  all of src (CI, about a minute)
//   node scripts/check-lint.mjs src/a.ts ...     only these files, for a quick local check
//   node scripts/check-lint.mjs --shrink-baseline  lower the baseline after fixing problems
//   node scripts/check-lint.mjs --baseline-only  fail if the baseline allows more than the base branch's
//   node scripts/check-lint.mjs --root <dir>     another checkout (tests)
//
// --shrink-baseline never raises a count. When a listed file is renamed, edit its entry by hand:
// --baseline-only compares the total per rule. Comments in source cannot switch a rule off.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const args = process.argv.slice(2);
const rootAt = args.indexOf('--root');
const root = path.resolve(rootAt >= 0 ? args.splice(rootAt, 2)[1] : path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const shrink = args.includes('--shrink-baseline');
const files = args.filter((arg) => !arg.startsWith('--')).map((file) => path.relative(root, path.resolve(root, file)).split(path.sep).join('/'));
const baselinePath = path.join(root, 'scripts', 'lint.baseline.json');

if (args.includes('--baseline-only')) process.exit(compareWithBase());

function compareWithBase() {
  const git = (...params) => execFileSync('git', params, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let base;
  if (process.env.GITHUB_BASE_REF) {
    // A pull request's checkout is one merge commit; its first parent is the base branch.
    git('fetch', '-q', '--depth=2', 'origin', git('rev-parse', 'HEAD'));
    base = git('rev-parse', 'HEAD^1');
  } else {
    try { base = git('merge-base', 'origin/main', 'HEAD'); } catch { console.log('check-lint: no base branch here, baseline not compared'); return 0; }
  }
  if (!git('ls-tree', '--name-only', base, 'scripts/lint.baseline.json')) { console.log('check-lint: the base branch has no baseline yet'); return 0; }
  const totals = (text) => JSON.parse(text).problems.reduce((sum, entry) => sum.set(entry.rule, (sum.get(entry.rule) || 0) + entry.count), new Map());
  const before = totals(git('show', `${base}:scripts/lint.baseline.json`));
  const raised = [...totals(fs.readFileSync(baselinePath, 'utf8'))].filter(([rule, total]) => total > (before.get(rule) || 0));
  for (const [rule, total] of raised) console.error(`scripts/lint.baseline.json allows ${total} ${rule}, the base branch ${before.get(rule) || 0}. Fix the new problem instead.`);
  if (!raised.length) console.log('check-lint: the baseline did not grow');
  return raised.length ? 1 : 0;
}

async function lint() {
  const eslint = new ESLint({ cwd: root, extensions: ['.ts'], allowInlineConfig: false });
  const targets = [];
  for (const file of files) {
    if (/^src\/.*\.ts$/.test(file) && fs.existsSync(path.join(root, file)) && !(await eslint.isPathIgnored(file))) targets.push(file);
  }
  if (files.length && !targets.length) return [];
  return eslint.lintFiles(files.length ? targets : ['src']);
}

const keyOf = (file, rule) => `${file}\u0000${rule}`;
const found = new Map();
for (const result of await lint()) {
  const file = path.relative(root, result.filePath).split(path.sep).join('/');
  for (const message of result.messages) {
    if (message.severity !== 2) continue;
    const rule = message.ruleId || 'parse-error';
    const entry = found.get(keyOf(file, rule)) || { file, rule, places: [] };
    entry.places.push(`${file}:${message.line || 1}:${message.column || 1} ${message.message}`);
    found.set(keyOf(file, rule), entry);
  }
}

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const allowed = new Map(baseline.problems.map((entry) => [keyOf(entry.file, entry.rule), entry.count]));
const count = (entry) => found.get(keyOf(entry.file, entry.rule))?.places.length || 0;

if (shrink) {
  if (files.length) throw new Error('--shrink-baseline checks all of src; do not pass files');
  baseline.problems = baseline.problems.map((entry) => ({ ...entry, count: Math.min(entry.count, count(entry)) })).filter((entry) => entry.count > 0);
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  for (const entry of baseline.problems) allowed.set(keyOf(entry.file, entry.rule), entry.count);
}

const added = [...found].filter(([key, entry]) => entry.places.length > (allowed.get(key) || 0));
const stale = baseline.problems.filter((entry) => (!files.length || files.includes(entry.file)) && count(entry) < entry.count);

for (const [key, entry] of added) {
  console.error(`${entry.rule}: ${entry.places.length} in ${entry.file}, ${allowed.get(key) || 0} allowed`);
  for (const place of entry.places) console.error(`  ${place}`);
}
if (added.length) console.error('Fix the new problem. For a promise that is meant to run on its own, handle its rejection with .catch(...).');
for (const entry of stale) console.error(`fixed: ${entry.file} now has ${count(entry)} ${entry.rule}, the baseline says ${entry.count}`);
if (stale.length) console.error('Run: node scripts/check-lint.mjs --shrink-baseline');

if (added.length || stale.length) process.exitCode = 1;
else console.log(`check-lint: ok (${[...found.values()].reduce((sum, entry) => sum + entry.places.length, 0)} known problems, no new ones)`);
