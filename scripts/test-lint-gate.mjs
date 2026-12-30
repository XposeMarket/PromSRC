#!/usr/bin/env node
// Runs scripts/check-lint.mjs with the real .eslintrc.cjs on a small temporary project.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-gate-')));
const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const baseline = (problems) => put('scripts/lint.baseline.json', JSON.stringify({ problems }));
const readBaseline = () => JSON.parse(fs.readFileSync(path.join(root, 'scripts/lint.baseline.json'), 'utf8')).problems;
const check = (...args) => {
  const run = spawnSync(process.execPath, [path.join(repo, 'scripts/check-lint.mjs'), '--root', root, ...args], { encoding: 'utf8', windowsHide: true });
  return { code: run.status, text: run.stdout + run.stderr };
};
const FLOATING = '@typescript-eslint/no-floating-promises';
const save = 'export async function save(): Promise<void> { throw new Error("disk full"); }\n';

try {
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  fs.copyFileSync(path.join(repo, '.eslintrc.cjs'), path.join(root, '.eslintrc.cjs'));
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true, types: [] }, include: ['src/**/*'] }));
  put('src/save.ts', save);

  baseline([]);
  put('src/a.ts', 'import { save } from "./save";\nexport async function run() { await save(); save().catch(() => {}); }\n');
  let run = check();
  assert.equal(run.code, 0, `handled promises pass: ${run.text}`);

  put('src/a.ts', 'import { save } from "./save";\nexport function run() { save(); }\n');
  run = check();
  assert.equal(run.code, 1, 'a promise nobody handles fails');
  assert.match(run.text, /src\/a\.ts:2:\d+/, 'the report names the line');
  assert.equal(check('src/a.ts').code, 1, 'checking only that file finds it too');
  assert.equal(check('src/save.ts', 'README.md', 'src/deleted.ts').code, 0, 'other, non-TypeScript and deleted files do not');

  baseline([{ file: 'src/a.ts', rule: FLOATING, count: 1 }]);
  assert.equal(check().code, 0, 'a known problem passes');
  put('src/a.ts', 'import { save } from "./save";\nexport function run() { save(); save(); }\n');
  assert.equal(check().code, 1, 'one more in the same file fails');
  assert.equal(check('--shrink-baseline').code, 1, 'shrinking does not hide it');
  assert.equal(readBaseline()[0].count, 1, 'shrinking never raises a count');

  put('src/a.ts', 'import { save } from "./save";\nexport async function run() { await save(); }\n');
  run = check();
  assert.equal(run.code, 1, 'a fixed problem has to leave the baseline');
  assert.match(run.text, /--shrink-baseline/);
  assert.equal(check('--shrink-baseline').code, 0);
  assert.deepEqual(readBaseline(), [], 'and shrinking removes it');

  put('src/b.ts', 'export function dead() { return 1; console.log("never"); }\nexport function hides() { try { return 1; } finally { throw new Error("x"); } }\n');
  run = check();
  assert.match(run.text, /no-unreachable/);
  assert.match(run.text, /no-unsafe-finally/);
  put('src/b.ts', 'export function broken( {\n');
  run = check();
  assert.equal(run.code, 1);
  assert.match(run.text, /parse-error/, 'a file ESLint cannot read fails');
  console.log('lint gate: ok');
} finally {
  fs.rmSync(path.join(root, 'node_modules'), { force: true });
  fs.rmSync(root, { recursive: true, force: true });
}
