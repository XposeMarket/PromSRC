#!/usr/bin/env node
/**
 * Writes dist/boot/module-pack.bin: every runtime .js module under dist/ in one
 * file, so the gateway (src/boot/module-pack.ts) can load ~900 modules without
 * per-file stat/open/read on startup. Run by `npm run build:backend` after tsc
 * and the copy steps.
 *
 * Format: 8-byte magic "PMPACK01", uint32 LE header length, UTF-8 JSON header
 * { version: 2, digest: "crc32"|"sha1", createdAt,
 *   entries: { "<posix path rel. to dist>": [offset, length, size, mtimeMs, ctimeMs, digest] } },
 * then the concatenated module bytes. size/mtimeMs/ctimeMs are each file's stat
 * at pack time and digest is its content digest (zlib.crc32 where this Node has
 * it, else sha1); the runtime serves a module from the pack only while the stat
 * still matches (or the file's digest does) and the packed bytes match digest.
 *
 *   node scripts/build-module-pack.js [--root <repo>] [--quiet]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAGIC = 'PMPACK01';
const PACK_REL = path.join('boot', 'module-pack.bin');
// Tests and the regression harnesses are never imported by the gateway.
const EXCLUDED = /\.(regression|test|spec|integration)\.js$/;
const DIGEST = typeof zlib.crc32 === 'function' ? 'crc32' : 'sha1';

/** Same digest as moduleDigest() in src/boot/module-pack.ts. */
function digestOf(bytes, algorithm = DIGEST) {
  if (algorithm === 'crc32') return (zlib.crc32(bytes) >>> 0).toString(16).padStart(8, '0');
  return crypto.createHash('sha1').update(bytes).digest('hex');
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..'), quiet: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') opts.root = path.resolve(argv[++i]);
    else if (argv[i] === '--quiet') opts.quiet = true;
    else throw new Error(`build-module-pack: unknown argument ${argv[i]}`);
  }
  return opts;
}

function isFile(p) {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
}

/** Real files only: never follow symlinks or junctions out of dist/. */
function listModules(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) listModules(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js') && !EXCLUDED.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Skip entries whose bare request Node would resolve somewhere else:
 *  - "<x>.js" when an extensionless file "<x>" exists (Node tries X first);
 *  - "<dir>/index.js" when "<dir>.json", "<dir>.node" or "<dir>/package.json" exists.
 * The runtime then falls back to Node's resolver for those requests.
 */
function shadowed(file) {
  const base = file.slice(0, -3);
  if (isFile(base)) return true;
  if (path.basename(file) === 'index.js') {
    const dir = path.dirname(file);
    if (isFile(`${dir}.json`) || isFile(`${dir}.node`) || isFile(path.join(dir, 'package.json'))) return true;
  }
  return false;
}

// A Windows reader can briefly deny replacement. Retry just the atomic rename
// in this synchronous build step, never unlinking the last good pack.
function publishPack(temp, target) {
  const delays = [20, 40, 80, 160, 320];
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(temp, target);
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= delays.length ||
          !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
    }
  }
}

function buildModulePack(root) {
  const dist = path.join(root, 'dist');
  const target = path.join(dist, PACK_REL);
  const entries = {};
  const chunks = [];
  let offset = 0;
  let skipped = 0;
  for (const file of listModules(dist).sort()) {
    if (shadowed(file)) { skipped++; continue; }
    const before = fs.statSync(file);
    const bytes = fs.readFileSync(file);
    const after = fs.statSync(file);
    // Changed while reading: leave it out; the runtime loads it from disk.
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes.length !== after.size) { skipped++; continue; }
    const rel = path.relative(dist, file).split(path.sep).join('/');
    entries[rel] = [offset, bytes.length, after.size, after.mtimeMs, after.ctimeMs, digestOf(bytes)];
    chunks.push(bytes);
    offset += bytes.length;
  }
  const header = Buffer.from(JSON.stringify({ version: 2, digest: DIGEST, createdAt: Date.now(), entries }), 'utf8');
  const prefix = Buffer.alloc(12);
  prefix.write(MAGIC, 0, 'latin1');
  prefix.writeUInt32LE(header.length, 8);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, Buffer.concat([prefix, header, ...chunks]));
    publishPack(temp, target);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* Preserve the original build error. */ }
    throw err;
  }
  return { target, modules: Object.keys(entries).length, bytes: offset, skipped };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const result = buildModulePack(opts.root);
  if (!opts.quiet) console.log(`[build] Module pack: ${result.modules} modules, ${(result.bytes / 1048576).toFixed(1)} MB${result.skipped ? `, ${result.skipped} left on disk` : ''} -> ${path.relative(opts.root, result.target)}`);
}

module.exports = { buildModulePack, digestOf, DIGEST, MAGIC, PACK_REL };
