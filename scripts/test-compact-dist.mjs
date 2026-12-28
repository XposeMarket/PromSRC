// scripts/compact-dist.mjs may change only how a compiled module is written, never what it
// does: same exports, names and mapped positions, for sources that mix every place a
// non-Latin-1 character can appear. Uses a temporary checkout; no build needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire, SourceMap } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'prom-compact-dist-'));
const at = (rel) => path.join(root, ...rel.split('/'));
const read = (rel) => fs.readFileSync(at(rel), 'utf8');
const write = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
const run = (...args) => spawnSync(process.execPath, [path.join(here, 'compact-dist.mjs'), '--root', root, ...args], { encoding: 'utf8' });
/** What tsc writes for this source: CommonJS plus an external map. */
const compile = (rel, source) => {
  write(`src/${rel}.ts`, source);
  const depth = '../'.repeat(rel.split('/').length);
  const out = ts.transpileModule(source, { fileName: `${rel}.ts`, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, sourceMap: true } });
  write(`dist/${rel}.js`, out.outputText);
  write(`dist/${rel}.js.map`, JSON.stringify({ ...JSON.parse(out.sourceMapText), sources: [`${depth}src/${rel}.ts`] }));
};

const WIDE = [
  '/** Module comment with an em dash — and an arrow →. */',
  "import { helper } from './helper';",
  '// boxes ─── and an emoji 🚀',
  "export const plain = 'dash — rocket 🚀 snowman ☃';",
  'export const template = `t — ${helper("→")} \\n end`;',
  "export const escaped = 'an escaped \\— dash';",
  'export const matches = [/^[–—]+$/.test("—–"), /\\p{L}—/u.test("é—"), /[🚀]/u.test("🚀"), /^.$/u.test("🚀"), /^\\—\\\\→$/.test("—\\\\→"), new RegExp(/^🚀$/.source, "u").test("🚀")];',
  'export const commented = [/* first — */ 1, // second →\n  2 /* ☃ */];',
  "export const keyed = { '→': 1, café: 2 };",
  "export const notComments = ['// text', '/* text */', 'https://example.test/a'];",
  'export class Shape {\n  /** member comment — kept by esbuild */\n  static kind = "s"; size = 1; #hidden = 2;\n  /** another → */\n  get hidden() { return this.#hidden; }\n}',
  'export function namedFunction() { return (this as any) === undefined; }',
  'export async function lazy() { return (await import("./helper")).helper("x"); }',
  'export function fails(): never {',
  '  // the next line must stay findable — in stack traces',
  '  throw new Error("boom");',
  '}',
].join('\n');

try {
  compile('app/helper', 'export const helper = (v: string): string => `<${v}>`;\n');
  compile('app/wide', WIDE);
  compile('app/licensed', '/*! Copyright — keep me */\nexport const ok = 1; // drop me\n');
  // A tag sees the raw text, so escaping it would change the value.
  compile('app/tagged', 'export const raw = String.raw`C:\\temp\\—`; // drop me\n');
  compile('app/thing.regression', '// — test file\nexport const t = 1;\n');
  // Not compiled from src/: never rewritten.
  const copied = '// a copied browser asset — leave alone\nself.x = 1;\n';
  write('dist/extensions/prometheus-personal-chrome/service-worker.js', copied);
  const test = read('dist/app/thing.regression.js');

  const probe = `const m = require(process.argv[1]); (async () => {
    const { fails, lazy, Shape, namedFunction, ...values } = m;
    let where; try { fails(); } catch (e) { where = /wide\\.js:(\\d+):(\\d+)/.exec(e.stack).slice(1).map(Number); }
    const s = new Shape();
    console.log(JSON.stringify({ values, lazy: await lazy(), shape: [Shape.name, Shape.kind, s.size, s.hidden], fn: [namedFunction.name, namedFunction()], keys: Object.keys(m), where }));
  })();`;
  const observe = () => {
    const r = spawnSync(process.execPath, ['-e', probe, at('dist/app/wide.js')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const { where, ...behaviour } = JSON.parse(r.stdout);
    const entry = new SourceMap(JSON.parse(read('dist/app/wide.js.map'))).findEntry(where[0] - 1, where[1] - 1);
    return { behaviour, origin: [entry.originalSource, entry.originalLine + 1] };
  };
  const before = observe();
  assert.equal(before.origin[1], WIDE.split('\n').findIndex((line) => line.includes('boom')) + 1, 'the fixture maps to its throw line');
  assert.match(read('dist/app/wide.js'), /[^\x00-\xff]/, 'the fixture is stored two-byte before compaction');

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Compacted 4 of 4 modules/);
  const compacted = read('dist/app/wide.js');
  assert.doesNotMatch(compacted, /[^\x00-\x7f]/, 'compacted modules are ASCII, so V8 stores one byte per character');
  assert.doesNotMatch(compacted, /Module comment|findable|member comment|another|first|second/, 'comments are gone');
  assert.match(compacted, /^"use strict";/);
  assert.match(compacted, /\n\/\/# sourceMappingURL=wide\.js\.map\n$/);
  assert.ok(compacted.split('\n').length > 15, 'line breaks stay: stack traces must remain readable');
  assert.match(read('dist/app/licensed.js'), /Copyright/, 'license comments stay');
  assert.doesNotMatch(read('dist/app/licensed.js'), /drop me/);
  assert.equal(require(at('dist/app/tagged.js')).raw, 'C:\\temp\\—');
  assert.deepEqual(observe(), before, 'same exports, names and mapped source position');
  assert.equal(read('dist/extensions/prometheus-personal-chrome/service-worker.js'), copied);
  assert.equal(read('dist/app/thing.regression.js'), test);

  // Incremental: nothing to do, then only what the compiler wrote again.
  const mtime = fs.statSync(at('dist/app/wide.js')).mtimeMs;
  assert.match(run().stdout, /Compacted 0 of 4 modules/);
  compile('app/helper', 'export const helper = (v: string): string => `<${v}>`; // edited —\n');
  assert.match(run().stdout, /Compacted 1 of 4 modules/);
  assert.equal(fs.statSync(at('dist/app/wide.js')).mtimeMs, mtime);
  // Without its state file a second pass must reproduce the same bytes, map included.
  const map = read('dist/app/wide.js.map');
  fs.rmSync(at('dist/.compact-state.json'));
  assert.match(run().stdout, /Compacted 4 of 4 modules/);
  assert.equal(read('dist/app/wide.js'), compacted);
  assert.equal(read('dist/app/wide.js.map'), map);
  assert.equal(fs.statSync(at('dist/app/wide.js')).mtimeMs, mtime, 'unchanged output is not rewritten');

  // A module that does not parse fails the build instead of being left half-written.
  write('dist/app/helper.js', 'exports.helper = (;\n');
  r = run();
  assert.notEqual(r.status, 0);
  assert.equal(read('dist/app/helper.js'), 'exports.helper = (;\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const pipeline = fs.readFileSync(path.join(here, 'build-backend.mjs'), 'utf8');
const order = ['typescript/bin/tsc', 'copy-extension-descriptors.js', 'build-computer-executor.mjs', 'compact-dist.mjs', "['scripts/build-module-pack.js']"].map((step) => pipeline.indexOf(step));
assert.ok(order.every((index, i) => index > (order[i - 1] ?? 0)), 'compaction runs after every step that writes modules and before the pack stores them');

console.log('compact dist regression passed');
