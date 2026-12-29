// scripts/transpile-backend.mjs must write what tsc writes from the same tsconfig.json, and after
// the first run touch only what changed. Uses a temporary checkout with this repo's compiler options.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKEND_BUILD_STEPS, FAST_BUILD_STEPS, isFastBuild } from './build-backend.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'prom-transpile-'));
const at = (rel) => path.join(root, ...rel.split('/'));
const read = (rel) => fs.readFileSync(at(rel), 'utf8');
const write = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
const run = () => node(path.join(here, 'transpile-backend.mjs'), '--root', root);
const emitted = () => {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.js(\.map)?$/.test(entry.name)) out[path.relative(at('dist'), full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(at('dist'));
  return out;
};

try {
  const { compilerOptions } = JSON.parse(fs.readFileSync(path.join(repo, 'tsconfig.json'), 'utf8'));
  // The fixture has no node_modules to take @types from.
  write('tsconfig.json', JSON.stringify({ compilerOptions: { ...compilerOptions, types: [] }, include: ['src/**/*'] }));
  write('src/types.ts', 'export interface Options { name: string }\nexport type Id = string;\n');
  write('src/deep/base.ts', [
    "import type { Options } from '../types';",
    "import { Id } from '../types';",
    'export enum Mode { A = 1, B }',
    'export abstract class Base<T> { protected value?: T; constructor(public readonly options: Options, private id: Id) {} label() { return `${this.id} â€” ${this.options.name}`; } }',
    'export default function run(): Mode { return Mode.B; }',
  ].join('\n'));
  write('src/data.json', '{\n  "answer": 42\n}\n');
  write('src/index.ts', [
    "import run, { Base, Mode } from './deep/base';",
    "import * as base from './deep/base';",
    "import data from './data.json';",
    "export * from './deep/base';",
    "export type { Options } from './types';",
    'export class Impl extends Base<number> { size = 1; }',
    'export const total = data.answer + run() + Mode.A + Object.keys(base).length;',
    "export const lazy = async () => (await import('./deep/base')).default();",
    'export const maybe = (v?: { a?: number }) => v?.a ?? 7;',
  ].join('\n'));
  write('src/thing.regression.ts', 'export const t = 1;\n');
  write('src/ambient.d.ts', 'declare const ambient: string;\n');

  // tsc is the reference.
  const tsc = node(require.resolve('typescript/bin/tsc'), '-p', root);
  assert.equal(tsc.status, 0, tsc.stdout);
  const reference = emitted();
  delete reference['thing.regression.js'];
  delete reference['thing.regression.js.map'];
  assert.ok(fs.existsSync(at('dist/.tsbuildinfo')));
  fs.rmSync(at('dist'), { recursive: true });
  write('dist/.tsbuildinfo', '{}');

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Transpiled 4 of 4 files/);
  assert.deepEqual(emitted(), reference, 'modules and maps are byte-identical to tsc output');
  assert.deepEqual(JSON.parse(read('dist/data.json')), { answer: 42 });
  assert.ok(!fs.existsSync(at('dist/.tsbuildinfo')), 'the next tsc build must not trust output it did not write');
  assert.equal(node('-e', "console.log(require('./dist/index.js').total)").stdout.trim(), String(42 + 2 + 1 + 3));

  // Unchanged files stay; the later build steps rewrite dist/ modules without triggering a repeat.
  fs.appendFileSync(at('dist/index.js'), '// compacted\n');
  assert.match(run().stdout, /Transpiled 0 of 4 files/);
  assert.match(read('dist/index.js'), /compacted/);
  write('src/types.ts', 'export interface Options { name: string; more?: 1 }\nexport type Id = string;\n');
  fs.rmSync(at('dist/deep/base.js'));
  assert.match(run().stdout, /Transpiled 2 of 4 files/, 'one edit and one missing output');
  // An older copy moved into place keeps its old mtime.
  const old = fs.statSync(at('src/types.ts'));
  write('src/older.tmp', read('src/types.ts').replace('more', 'less'));
  fs.utimesSync(at('src/older.tmp'), old.atime, old.mtime);
  fs.renameSync(at('src/older.tmp'), at('src/types.ts'));
  assert.match(run().stdout, /Transpiled 1 of 4 files/);
  // Different options mean different output.
  write('tsconfig.json', JSON.stringify({ compilerOptions: { ...compilerOptions, types: [], removeComments: true }, include: ['src/**/*'] }));
  assert.match(run().stdout, /Transpiled 4 of 4 files/);

  // A syntax error names its line, fails the build, leaves the old module and is tried again.
  const good = read('dist/index.js');
  write('src/index.ts', 'export const ok = 1;\nexport const broken = (;\n');
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/index\.ts:2: Expression expected/);
  assert.equal(read('dist/index.js'), good);
  assert.equal(run().status, 1);
  write('src/index.ts', 'export const ok = 1;\n');
  assert.match(run().stdout, /Transpiled 1 of 4 files/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// The fast pipeline differs from the release one only in its compile step.
assert.equal(isFastBuild(['--fast'], ''), true);
assert.equal(isFastBuild(['--fast'], 'true'), false);
assert.equal(isFastBuild(['--fast', '--ts7'], ''), false);
assert.equal(isFastBuild(['--ts7', '/local'], ''), false);
const changed = BACKEND_BUILD_STEPS.flatMap((step, i) => (step === FAST_BUILD_STEPS[i] ? [] : [[path.basename(step[0]), FAST_BUILD_STEPS[i][0]]]));
assert.deepEqual(changed, [['tsc', 'scripts/transpile-backend.mjs']]);
assert.equal(FAST_BUILD_STEPS.length, BACKEND_BUILD_STEPS.length);
const { scripts } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
assert.equal(scripts['build:backend:fast'], 'node scripts/build-backend.mjs --fast');
for (const [name, command] of Object.entries(scripts)) {
  if (/^(build|prepare|dist|release|pack)/.test(name) && name !== 'build:backend:fast') assert.doesNotMatch(command, /--fast|backend:fast/, `${name} must type-check`);
}

console.log('transpile backend regression passed');
