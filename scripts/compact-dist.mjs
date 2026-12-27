#!/usr/bin/env node
/**
 * Rewrites compiled dist/ modules without comments and with ASCII-only source.
 * Runs in `npm run build:backend` between tsc and the module pack.
 *
 * V8 keeps the source text of every loaded module for the life of the process.
 * One character outside Latin-1 (a dash or arrow in a comment is enough) makes
 * it store the whole file with two bytes per character. About 310 of the ~1,080
 * runtime modules were stored that way, so 31 MB of heap strings held 16 MB of
 * code. The gateway and each worker process pays for the modules it loads.
 *
 * Only comments, whitespace and escapes change. Names, statements and line
 * breaks stay, so stack traces remain readable, and each .js.map still points at
 * the original TypeScript line. A tagged template keeps its characters, because
 * its raw text is visible to the tag.
 *
 * Files already compacted are skipped by size and mtime, so an incremental
 * build only touches what tsc wrote again.
 *
 *   node scripts/compact-dist.mjs [--root <repo>] [--quiet]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const COMPACT_STATE_FILE = '.compact-state.json';
// Bump when the options below change: every module is then compacted again.
const COMPACT_VERSION = 1;
const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
// Tests and harnesses are never loaded by the gateway.
const EXCLUDED = /\.(regression|test|spec|integration|stress)\.js$/;
const MAP_COMMENT = /\n?\/\/# sourceMappingURL=[^\n]*\s*$/;
// What V8 cannot store with one byte per character.
const WIDE = /[^\x00-\xff]/;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*/g;
const LEGAL_COMMENT = /^\/[/*]!|@license|@preserve/;
const CONCURRENCY = 16;

function parseArgs(argv) {
  const opts = { root: repoRoot, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') opts.root = path.resolve(argv[++i]);
    else if (argv[i] === '--quiet') opts.quiet = true;
    else throw new Error(`compact-dist: unknown argument ${argv[i]}`);
  }
  return opts;
}

/** Modules tsc compiled from src/. Copied assets (extensions, renderers) keep their exact bytes. */
function listCompiledModules(root) {
  const dist = path.join(root, 'dist');
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js') && !EXCLUDED.test(entry.name)) {
        const rel = path.relative(dist, full);
        const stem = path.join(root, 'src', rel.slice(0, -3));
        if (SOURCE_EXTS.some((ext) => fs.existsSync(stem + ext))) out.push({ file: full, rel: rel.split(path.sep).join('/') });
      }
    }
  };
  walk(dist);
  return out;
}

/** Per-file build records written under the same key, or none. Shared with scripts/transpile-backend.mjs. */
export function readBuildState(file, key) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state?.key === key && state.files && typeof state.files === 'object' ? state.files : {};
  } catch { return {}; }
}

/** One rename: a running gateway may load the module at any moment. */
export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

const readOrNull = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

const escapeUnits = (text) => text.replace(/[^\x00-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
// A surrogate pair written as two escapes is still one character under the u flag, and
// `\—` (an identity escape) must become `\u2014`, not an escaped backslash.
const escapeRegex = (text) => text.replace(/\\([\s\S])|[^\x00-\x7f]/g, (match, escaped) => (escaped && escaped <= '\x7f' ? match : escapeUnits(escaped ?? match)));

/**
 * esbuild keeps regular expressions as written, and comments on class members and
 * inside expressions. Escape the first and blank the second. Blanks keep every line
 * and column, so the module's source map still applies.
 */
function rewriteWideTokens(source) {
  const ts = require('typescript');
  const file = ts.createSourceFile('module.js', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  let out = '';
  let end = ts.getShebang(source)?.length ?? 0;
  out += source.slice(0, end);
  const visit = (node) => {
    const children = node.getChildren(file).filter((child) => !ts.isJSDoc(child));
    if (children.length) { children.forEach(visit); return; }
    if (node.kind === ts.SyntaxKind.SyntaxList) return;
    const start = Math.max(end, node.getStart(file));
    out += source.slice(end, start).replace(COMMENT, (comment) => (LEGAL_COMMENT.test(comment) ? comment : comment.replace(/[^\r\n]/g, ' ')));
    const text = source.slice(start, Math.max(start, node.end));
    out += node.kind === ts.SyntaxKind.RegularExpressionLiteral ? escapeRegex(text) : text;
    end = Math.max(start, node.end);
  };
  visit(file);
  return out + source.slice(end);
}

/** @returns {Promise<{ code: string, map: string | null }>} code has no sourceMappingURL comment */
export async function compactModule(esbuild, source, map, sourcefile) {
  const body = source.replace(MAP_COMMENT, '\n');
  // esbuild follows an inline map, so the result maps to the TypeScript, not to tsc's output.
  const inlineMap = map ? `//# sourceMappingURL=data:application/json;base64,${Buffer.from(map, 'utf8').toString('base64')}\n` : '';
  const transform = (text) => esbuild.transform(`${text}${inlineMap}`, {
    loader: 'js',
    target: 'esnext',
    platform: 'node',
    charset: 'ascii',
    legalComments: 'inline',
    sourcemap: map ? 'external' : false,
    sourcesContent: false,
    sourcefile,
    logLevel: 'silent',
  });
  let result = await transform(body);
  // Rare (about 1 module in 18), so only those pay for a full parse.
  if (WIDE.test(result.code)) result = await transform(rewriteWideTokens(body));
  if (!map) return { code: result.code, map: null };
  // esbuild leaves "file" out; keep the shape tsc writes.
  return { code: result.code, map: JSON.stringify({ ...JSON.parse(result.map), file: path.basename(sourcefile) }) };
}

export async function compactDist({ root = repoRoot } = {}) {
  const esbuild = require('esbuild');
  const statePath = path.join(root, 'dist', COMPACT_STATE_FILE);
  const key = `${COMPACT_VERSION}|${esbuild.version}`;
  const previous = readBuildState(statePath, key);
  const files = {};
  const pending = [];
  for (const item of listCompiledModules(root)) {
    const st = fs.statSync(item.file);
    const seen = previous[item.rel];
    if (seen && seen[0] === st.size && seen[1] === st.mtimeMs) files[item.rel] = seen;
    else pending.push(item);
  }
  let before = 0;
  let after = 0;
  const compactOne = async ({ file, rel }) => {
    const source = fs.readFileSync(file, 'utf8');
    const map = readOrNull(`${file}.map`);
    const result = await compactModule(esbuild, source, map, path.basename(file));
    const text = result.map ? `${result.code}//# sourceMappingURL=${path.basename(file)}.map\n` : result.code;
    before += Buffer.byteLength(source);
    after += Buffer.byteLength(text);
    if (text !== source) {
      if (result.map) writeAtomic(`${file}.map`, result.map);
      writeAtomic(file, text);
    }
    const st = fs.statSync(file);
    files[rel] = [st.size, st.mtimeMs];
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, async () => {
    while (next < pending.length) await compactOne(pending[next++]);
  }));
  writeAtomic(statePath, JSON.stringify({ key, files }));
  await esbuild.stop?.();
  return { modules: Object.keys(files).length, compacted: pending.length, before, after };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  const result = await compactDist(opts);
  const mb = (bytes) => (bytes / 1048576).toFixed(1);
  if (!opts.quiet) console.log(`[build] Compacted ${result.compacted} of ${result.modules} modules${result.compacted ? ` (${mb(result.before)} -> ${mb(result.after)} MB)` : ''}`);
}
