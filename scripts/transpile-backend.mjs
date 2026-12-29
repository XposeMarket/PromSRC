#!/usr/bin/env node
/**
 * Compiles src/ to dist/ one file at a time, without type checking: the compile
 * step of `npm run build:backend:fast` (scripts/build-backend.mjs --fast).
 *
 * For source checkouts. Under tsx every process keeps the transform result and
 * source map of each module on its heap (about half of the gateway's), and a full
 * tsc build holds the whole program in memory. This writes the same modules tsc
 * would, from the same tsconfig.json, and after the first run only the files that
 * changed. Type errors are left to `npm run build:backend` and CI; release builds
 * never use this step.
 *
 * One file at a time, it cannot see that a name re-exported from another module
 * is only a type, so that name stays as an export whose value is undefined.
 *
 * No .d.ts files (nothing loads them), and no tests (they run from src/).
 * dist/.tsbuildinfo goes away, so the next tsc build writes every file instead of
 * trusting output it did not write.
 *
 *   node scripts/transpile-backend.mjs [--root <repo>] [--quiet]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBuildState, writeAtomic } from './compact-dist.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TRANSPILE_STATE_FILE = '.transpile-state.json';
// Bump when this script writes something different for the same source and options.
const TRANSPILE_VERSION = 1;
const SOURCE = /\.tsx?$/;
const SKIPPED = /\.d\.ts$|\.(regression|test|spec|integration)\.tsx?$/;

function parseArgs(argv) {
  const opts = { root: repoRoot, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') opts.root = path.resolve(argv[++i]);
    else if (argv[i] === '--quiet') opts.quiet = true;
    else throw new Error(`transpile-backend: unknown argument ${argv[i]}`);
  }
  return opts;
}

/** tsconfig.json as tsc reads it, minus what needs a whole program or names an output path. */
function emitOptions(ts, root) {
  const configPath = path.join(root, 'tsconfig.json');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  // Only the options matter here, so do not walk the include globs.
  const { options } = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, root);
  for (const name of ['declaration', 'declarationMap', 'incremental', 'composite', 'tsBuildInfoFile', 'outDir', 'rootDir', 'configFilePath']) delete options[name];
  return { ...options, isolatedModules: true, sourceMap: true, inlineSourceMap: false };
}

function listSources(root) {
  const src = path.join(root, 'src');
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); continue; }
      const json = entry.name.endsWith('.json');
      if (!entry.isFile() || (!json && (!SOURCE.test(entry.name) || SKIPPED.test(entry.name)))) continue;
      const rel = path.relative(src, full).split(path.sep).join('/');
      out.push({ file: full, rel, json, target: path.join(root, 'dist', ...(json ? rel : rel.replace(SOURCE, '.js')).split('/')) });
    }
  };
  walk(src);
  return out;
}

export function transpileBackend({ root = repoRoot, onStart = () => {} } = {}) {
  const ts = require('typescript');
  const compilerOptions = emitOptions(ts, root);
  const statePath = path.join(root, 'dist', TRANSPILE_STATE_FILE);
  const key = `${TRANSPILE_VERSION}|${ts.version}|${JSON.stringify(compilerOptions)}`;
  const previous = readBuildState(statePath, key);
  const files = {};
  const pending = [];
  const sources = listSources(root);
  for (const item of sources) {
    const st = fs.statSync(item.file);
    // ctime also changes when an older copy is moved into place with its old mtime.
    item.stamp = [st.size, st.mtimeMs, st.ctimeMs];
    const seen = previous[item.rel];
    if (seen && item.stamp.every((value, i) => value === seen[i]) && fs.existsSync(item.target)) files[item.rel] = seen;
    else pending.push(item);
  }
  onStart(pending.length, sources.length);
  if (pending.length) fs.rmSync(path.join(root, 'dist', '.tsbuildinfo'), { force: true });

  const errors = [];
  for (const { file, rel, json, target, stamp } of pending) {
    const text = fs.readFileSync(file, 'utf8');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (json) {
      writeAtomic(target, text);
    } else {
      const { outputText, sourceMapText, diagnostics } = ts.transpileModule(text, { fileName: file, compilerOptions, reportDiagnostics: true });
      const problem = diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error);
      if (problem) {
        const line = problem.file && problem.start !== undefined ? `:${problem.file.getLineAndCharacterOfPosition(problem.start).line + 1}` : '';
        errors.push(`src/${rel}${line}: ${ts.flattenDiagnosticMessageText(problem.messageText, ' ')}`);
        continue;
      }
      // transpileModule names only the file; tsc writes the path from the output to the source.
      const map = { ...JSON.parse(sourceMapText), sources: [path.relative(path.dirname(target), file).split(path.sep).join('/')] };
      writeAtomic(`${target}.map`, JSON.stringify(map));
      writeAtomic(target, outputText);
    }
    files[rel] = stamp;
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  // What did compile stays recorded, so the next run repeats only the failures.
  writeAtomic(statePath, JSON.stringify({ key, files }));
  return { total: sources.length, compiled: pending.length - errors.length, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const result = transpileBackend({
    root: opts.root,
    onStart: (pending, total) => { if (!opts.quiet && pending > 200) console.log(`[build] Transpiling ${pending} of ${total} files; later runs only repeat changed ones`); },
  });
  for (const error of result.errors.slice(0, 20)) console.error(`[build] ${error}`);
  if (!opts.quiet) console.log(`[build] Transpiled ${result.compiled} of ${result.total} files in ${((Date.now() - started) / 1000).toFixed(1)}s (no type check)`);
  process.exitCode = result.errors.length ? 1 : 0;
}
