/**
 * Compiled-module pack: loads dist/ modules from one file instead of ~900.
 *
 * On Windows every require() of a compiled module costs several stat probes,
 * an open and a read, each inspected by real-time antivirus. Across the
 * gateway's ~840 startup modules that was ~1 s of a ~1.8 s import phase, and
 * V8 compiling them cold was another ~0.35 s.
 *
 * `npm run build:backend` writes dist/boot/module-pack.bin (scripts/build-module-pack.js):
 * every runtime .js file under dist/ with its size, mtime, ctime and a content
 * digest. This hook, imported first by the gateway and by each runtime worker
 * entry, answers relative requires between dist modules from that index and
 * compiles the packed source.
 *
 * Nothing about a module changes: same absolute filename, same require.cache
 * key, same __dirname/__filename, same `require` function shape (built exactly
 * like Node's makeRequireFunction). Bare package requires, JSON, native addons
 * and trailing-slash requests always use Node's loader, and a request Node would
 * resolve elsewhere (extensionless X beside X.js; X.js, X.json, X.node or
 * X/package.json beside X/index.js) is left to Node. Under tsx (source mode)
 * this is a no-op.
 *
 * Freshness: a module is served from the pack only if its file matches at the
 * moment it loads (one stat when resolved; the load re-stats unless it directly
 * follows that resolve): size, mtime and ctime must equal the packed values, so
 * require.resolve() followed by a rebuild, or a require.cache eviction, never
 * serves old bytes. ctime (NTFS ChangeTime) moves on every write and on utimes,
 * so a same-length rewrite with its mtime restored is caught. Copying or
 * installing dist/ gives every file a new ctime; such a file (size and mtime
 * still matching) is read once and compared by digest, and the gateway records
 * that ctime in dist/boot/module-pack.local.json so later boots stay at one stat
 * per module. Residual assumption: a file whose size, mtime AND ctime all equal
 * the recorded values holds the packed bytes (forging ChangeTime is not possible
 * through normal file APIs). Bytes read from the pack are checked against their
 * digest before compiling; any mismatch falls back to Node's loader.
 *
 * Code cache: the gateway also keeps V8's compiled code for packed modules in
 * dist/boot/module-pack.v8cache (written once after a boot that had to compile,
 * read on later boots). V8 itself only checks a cache against the source length,
 * so every cache entry records the content digest of the source it came from and
 * is used only for a source with that digest. V8 still rejects a cache from
 * another Node version or flag set, and rejected entries are rebuilt. Modules
 * that use import() are never code-cached: Node 20 loses the import() loader of
 * a script compiled from cached data (ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING). With
 * source maps enabled (--enable-source-maps) modules compile through
 * module._compile so stack traces keep their TypeScript locations.
 *
 * PROMETHEUS_MODULE_PACK=0 disables the pack; PROMETHEUS_MODULE_CODE_CACHE=0
 * disables only the code cache.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import zlib from 'zlib';
import crypto from 'crypto';
import Module from 'module';

type PackEntry = { rel: string; offset: number; length: number; size: number; mtimeMs: number; ctimeMs: number; digest: string };
type CacheEntry = { offset: number; length: number; digest: string };
export type ModulePackHeaderEntry = [number, number, number, number, number, string];

export const MODULE_PACK_FILE = 'module-pack.bin';
export const MODULE_PACK_MAGIC = 'PMPACK01';
export const MODULE_PACK_VERSION = 2;
export const MODULE_CODE_CACHE_FILE = 'module-pack.v8cache';
export const MODULE_CODE_CACHE_MAGIC = 'PMV8C001';
/** Machine-local: ctimes of copied/installed files whose content was digest-verified. */
export const MODULE_PACK_LOCAL_FILE = 'module-pack.local.json';
/** Released this long after install so later lazy loads read from disk. */
const RELEASE_AFTER_MS = 3 * 60_000;
/** The gateway writes newly compiled code this long after it starts. */
const CODE_CACHE_WRITE_AFTER_MS = 30_000;

export interface ModulePackStats {
  active: boolean;
  reason: string;
  entries: number;
  packedLoads: number;
  diskFallbacks: number;
  attested: number;
  released: boolean;
  codeCache: 'off' | 'unsupported' | 'source-maps' | 'active';
  codeCacheHits: number;
  codeCacheMisses: number;
  codeCacheRejected: number;
  codeCacheWritten: number;
}

const stats: ModulePackStats = {
  active: false, reason: 'not installed', entries: 0, packedLoads: 0, diskFallbacks: 0, attested: 0, released: false,
  codeCache: 'off', codeCacheHits: 0, codeCacheMisses: 0, codeCacheRejected: 0, codeCacheWritten: 0,
};

let flushCodeCache: (() => number) | null = null;

export function getModulePackStats(): ModulePackStats {
  return { ...stats };
}

/** Write any newly compiled code (and verified ctimes) now (tests and shutdown). Returns code cache entries written. */
export function writeModuleCodeCacheNow(): number {
  return flushCodeCache ? flushCodeCache() : 0;
}

let crcTable: Int32Array | null = null;
/** zlib.crc32 where Node has it (>= 20.15 / 22.2), else the same CRC-32 in JS. */
function crc32(bytes: Buffer): number {
  const native = (zlib as any).crc32;
  if (typeof native === 'function') return native(bytes) >>> 0;
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
  }
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Content digest, identical to scripts/build-module-pack.js. */
export function moduleDigest(bytes: Buffer, algorithm: string): string {
  if (algorithm === 'crc32') return crc32(bytes).toString(16).padStart(8, '0');
  return crypto.createHash('sha1').update(bytes).digest('hex');
}

/**
 * Read a pack's header from an open file. Module bytes stay on disk and are
 * read per module (one positional read), so a worker process that loads a few
 * hundred modules never holds the whole pack in memory.
 */
export function readModulePackHeader(fd: number): { entries: Record<string, ModulePackHeaderEntry>; digest: string; createdAt: number; dataStart: number; fileSize: number } | null {
  const fileSize = fs.fstatSync(fd).size;
  const prefix = Buffer.alloc(12);
  if (fileSize < 12 || fs.readSync(fd, prefix, 0, 12, 0) !== 12 || prefix.toString('latin1', 0, 8) !== MODULE_PACK_MAGIC) return null;
  const headerLength = prefix.readUInt32LE(8);
  if (12 + headerLength > fileSize) return null;
  const raw = Buffer.alloc(headerLength);
  if (fs.readSync(fd, raw, 0, headerLength, 12) !== headerLength) return null;
  try {
    const header = JSON.parse(raw.toString('utf8'));
    if (header?.version !== MODULE_PACK_VERSION || !['crc32', 'sha1'].includes(header.digest) || !header.entries || typeof header.entries !== 'object') return null;
    return { entries: header.entries, digest: header.digest, createdAt: Number(header.createdAt) || 0, dataStart: 12 + headerLength, fileSize };
  } catch {
    return null;
  }
}

/** Code-cache identity: V8 rejects data from another version/arch anyway; skip reading it. */
function codeCacheRuntimeKey(): string {
  return `${process.version}|${process.arch}|${process.platform}|${process.execArgv.filter((arg) => arg.startsWith('--')).join(' ')}`;
}

function readCodeCache(file: string): { buffer: Buffer; entries: Map<string, CacheEntry> } | null {
  let buffer: Buffer;
  try { buffer = fs.readFileSync(file); } catch { return null; }
  if (buffer.length < 12 || buffer.toString('latin1', 0, 8) !== MODULE_CODE_CACHE_MAGIC) return null;
  const headerLength = buffer.readUInt32LE(8);
  if (12 + headerLength > buffer.length) return null;
  try {
    const header = JSON.parse(buffer.toString('utf8', 12, 12 + headerLength));
    if (header?.version !== 2 || header.runtime !== codeCacheRuntimeKey() || !header.entries) return null;
    const dataStart = 12 + headerLength;
    const entries = new Map<string, CacheEntry>();
    for (const [rel, value] of Object.entries(header.entries as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length !== 3 || typeof value[2] !== 'string') continue;
      const [offset, length, digest] = value as [number, number, string];
      if (dataStart + offset + length > buffer.length) continue;
      entries.set(rel, { offset: dataStart + offset, length, digest });
    }
    return { buffer, entries };
  } catch {
    return null;
  }
}

function writeAtomic(file: string, data: Buffer | string): void {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

function writeCodeCacheFile(file: string, items: Array<{ rel: string; digest: string; data: Buffer }>): void {
  const entries: Record<string, [number, number, string]> = {};
  let offset = 0;
  for (const item of items) {
    entries[item.rel] = [offset, item.data.length, item.digest];
    offset += item.data.length;
  }
  const header = Buffer.from(JSON.stringify({ version: 2, runtime: codeCacheRuntimeKey(), createdAt: Date.now(), entries }), 'utf8');
  const prefix = Buffer.alloc(12);
  prefix.write(MODULE_CODE_CACHE_MAGIC, 0, 'latin1');
  prefix.writeUInt32LE(header.length, 8);
  writeAtomic(file, Buffer.concat([prefix, header, ...items.map((item) => item.data)]));
}

/** Verified ctimes for this pack (rel -> [digest, ctimeMs]); empty for another pack. */
function readAttestations(file: string, packKey: string): Map<string, [string, number]> {
  const out = new Map<string, [string, number]>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.version !== 1 || parsed.pack !== packKey || !parsed.entries) return out;
    for (const [rel, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'number') out.set(rel, [value[0], value[1]]);
    }
  } catch { /* none yet */ }
  return out;
}

/** Exactly Node's makeRequireFunction (lib/internal/modules/helpers.js) for a CommonJS module. */
function makeRequireFunction(mod: any): any {
  const M = mod.constructor as any;
  const require: any = function require(id: string) { return mod.require(id); };
  function resolve(request: string, options?: any) {
    if (typeof request !== 'string') throw new TypeError(`The "request" argument must be of type string. Received ${typeof request}`);
    return M._resolveFilename(request, mod, false, options);
  }
  require.resolve = resolve;
  function paths(request: string) {
    if (typeof request !== 'string') throw new TypeError(`The "request" argument must be of type string. Received ${typeof request}`);
    return M._resolveLookupPaths(request, mod);
  }
  resolve.paths = paths;
  Object.defineProperty(require, 'main', { value: process.mainModule, writable: true, enumerable: true, configurable: true });
  require.extensions = M._extensions;
  require.cache = M._cache;
  return require;
}

const isFile = (file: string): boolean => !!fs.statSync(file, { throwIfNoEntry: false })?.isFile();

const sourceMapFlag = process.execArgv.includes('--enable-source-maps')
  || /(^|\s)--enable-source-maps(\s|$)/.test(process.env.NODE_OPTIONS || '');
/** Source-mapped stacks need Node's own compile (module._compile), not vm.Script. */
const sourceMapsEnabled = (): boolean => sourceMapFlag || (process as any).sourceMapsEnabled === true;

/** import() in code or in a new Function() string. A match in a comment only costs that module its cache. */
const USES_DYNAMIC_IMPORT = /\bimport\s*\(/;

function install(): void {
  if (process.env.PROMETHEUS_MODULE_PACK === '0') { stats.reason = 'disabled by PROMETHEUS_MODULE_PACK=0'; return; }
  // Source mode (tsx) runs src/**/*.ts; only the compiled tree has a pack.
  if (!__filename.endsWith('.js')) { stats.reason = 'source mode'; return; }
  let fd: number | null;
  try { fd = fs.openSync(path.join(__dirname, MODULE_PACK_FILE), 'r'); } catch { stats.reason = 'no pack'; return; }
  let parsed: ReturnType<typeof readModulePackHeader> = null;
  try { parsed = readModulePackHeader(fd); } catch { parsed = null; }
  if (!parsed) { try { fs.closeSync(fd); } catch {} stats.reason = 'unreadable pack'; return; }
  const packSize = parsed.fileSize;
  const algorithm = parsed.digest;

  // Keys are relative to dist/. Resolve them against this module's own
  // filename, which Node derived exactly the way it derives every sibling
  // module's filename, so lookups match Node's require.cache keys.
  const distRoot = path.dirname(__dirname);
  const index = new Map<string, PackEntry>();
  for (const [rel, value] of Object.entries(parsed.entries)) {
    if (!Array.isArray(value) || value.length !== 6 || typeof value[5] !== 'string') continue;
    const [offset, length, size, mtimeMs, ctimeMs, digest] = value;
    if (parsed.dataStart + offset + length > packSize || length !== size) continue;
    index.set(path.join(distRoot, ...rel.split('/')), { rel, offset: parsed.dataStart + offset, length, size, mtimeMs, ctimeMs, digest });
  }
  if (!index.size) { try { fs.closeSync(fd); } catch {} stats.reason = 'empty pack'; return; }
  const byRel = new Map<string, PackEntry>([...index.values()].map((entry) => [entry.rel, entry]));

  const localFile = path.join(__dirname, MODULE_PACK_LOCAL_FILE);
  const packKey = `${parsed.createdAt}:${packSize}`;
  const attested = readAttestations(localFile, packKey);
  let attestedChanged = false;
  // Dropped for good after any mismatch: Node's loader serves that file.
  const rejected = new Set<string>();
  /** Does the file on disk hold the packed bytes right now? One stat in the common case. */
  const matches = (filename: string, entry: PackEntry): boolean => {
    if (fd === null || rejected.has(filename)) return false;
    const st = fs.statSync(filename, { throwIfNoEntry: false });
    let ok = !!st && st.isFile() && st.size === entry.size && st.mtimeMs === entry.mtimeMs;
    if (ok && st!.ctimeMs !== entry.ctimeMs) {
      // Copied/installed (or rewritten with its mtime restored): verify the content once.
      const seen = attested.get(entry.rel);
      if (!seen || seen[0] !== entry.digest || seen[1] !== st!.ctimeMs) {
        let bytes: Buffer | null = null;
        try { bytes = fs.readFileSync(filename); } catch { bytes = null; }
        ok = !!bytes && bytes.length === entry.size && moduleDigest(bytes, algorithm) === entry.digest;
        if (ok) { attested.set(entry.rel, [entry.digest, st!.ctimeMs]); attestedChanged = true; stats.attested++; }
      }
    }
    if (!ok) { rejected.add(filename); stats.diskFallbacks++; }
    return ok;
  };
  /** The packed file Node would pick for this base path, or null to let Node decide. */
  const packedTarget = (base: string): string | null => {
    let entry = index.get(base);
    if (entry) return matches(base, entry) ? base : null; // './x.js'
    const js = `${base}.js`;
    entry = index.get(js);
    // Node tries an extensionless file X before X.js.
    if (entry) return !isFile(base) && matches(js, entry) ? js : null;
    const indexFile = path.join(base, 'index.js');
    entry = index.get(indexFile);
    if (!entry) return null;
    // ...and X.js, X.json, X.node and X/package.json before X/index.js.
    if ([js, `${base}.json`, `${base}.node`, path.join(base, 'package.json')].some(isFile)) return null;
    return matches(indexFile, entry) ? indexFile : null;
  };

  // ── Code cache ──────────────────────────────────────────────────────────
  // vm.Script needs the main-context loader for import() inside a module to
  // behave exactly as under Node's own compile; without it, skip the cache.
  const dynamicImportLoader = (vm as any).constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER;
  const codeCacheFile = path.join(__dirname, MODULE_CODE_CACHE_FILE);
  let codeCache: ReturnType<typeof readCodeCache> = null;
  const compiled = new Map<string, { data: Buffer | null; entry: PackEntry; accepted: boolean }>();
  if (process.env.PROMETHEUS_MODULE_CODE_CACHE === '0') stats.codeCache = 'off';
  else if (dynamicImportLoader === undefined) stats.codeCache = 'unsupported';
  else if (sourceMapsEnabled()) stats.codeCache = 'source-maps';
  else {
    stats.codeCache = 'active';
    codeCache = readCodeCache(codeCacheFile);
  }

  /** `source` has already been checked against entry.digest. */
  const compileWithCodeCache = (module: any, filename: string, source: string, entry: PackEntry): unknown => {
    const cached = codeCache?.entries.get(entry.rel);
    const cachedData = cached && cached.digest === entry.digest
      ? codeCache!.buffer.subarray(cached.offset, cached.offset + cached.length)
      : undefined;
    const script = new vm.Script((Module as any).wrap(source), {
      filename,
      cachedData,
      importModuleDynamically: dynamicImportLoader,
    } as any);
    const accepted = !!cachedData && !script.cachedDataRejected;
    if (accepted) stats.codeCacheHits++;
    else if (cachedData) stats.codeCacheRejected++;
    else stats.codeCacheMisses++;
    if (writer) {
      // Taken before the module runs: top-level code only. A cache taken after
      // execution also holds every function that ran, and deserializing that
      // eagerly at the next boot cost more than compiling those functions lazily.
      let data: Buffer | null = null;
      if (!accepted) { try { data = script.createCachedData(); } catch { data = null; } }
      compiled.set(entry.rel, { data, entry, accepted });
    }
    const wrapper = script.runInThisContext({ displayErrors: true });
    return Reflect.apply(wrapper, module.exports, [module.exports, makeRequireFunction(module), module, filename, path.dirname(filename)]);
  };

  // Only the gateway writes the shared cache and verified ctimes; workers load a
  // subset and read them. (PROMETHEUS_MODULE_CODE_CACHE_WRITER=1 lets the regression act as the gateway.)
  const mainFile = String((require.main as any)?.filename || process.argv[1] || '');
  const isGateway = /[\\/]gateway[\\/]server-v2\.js$/.test(mainFile) || process.env.PROMETHEUS_MODULE_CODE_CACHE_WRITER === '1';
  const writer = isGateway && stats.codeCache === 'active';
  const writeCodeCache = (): number => {
    if (!writer || !compiled.size) return 0;
    const needsWrite = [...compiled.values()].some((item) => !item.accepted);
    if (!needsWrite) { compiled.clear(); return 0; }
    const items: Array<{ rel: string; digest: string; data: Buffer }> = [];
    const seen = new Set<string>();
    for (const { data, entry, accepted } of compiled.values()) {
      if (accepted) continue; // carried over from the existing cache below
      if (!data) continue; // leave this module uncached
      items.push({ rel: entry.rel, digest: entry.digest, data });
      seen.add(entry.rel);
    }
    // Keep still-valid entries for modules this process did not load (worker-only modules).
    if (codeCache) {
      for (const [rel, cached] of codeCache.entries) {
        if (seen.has(rel) || byRel.get(rel)?.digest !== cached.digest) continue;
        items.push({ rel, digest: cached.digest, data: Buffer.from(codeCache.buffer.subarray(cached.offset, cached.offset + cached.length)) });
      }
    }
    compiled.clear();
    try {
      writeCodeCacheFile(codeCacheFile, items);
      stats.codeCacheWritten = items.length;
    } catch { /* read-only install: keep running without a cache */ }
    return items.length;
  };
  flushCodeCache = () => {
    if (isGateway && attestedChanged) {
      attestedChanged = false;
      try { writeAtomic(localFile, JSON.stringify({ version: 1, pack: packKey, entries: Object.fromEntries(attested) })); } catch { /* re-verified next boot */ }
    }
    return writeCodeCache();
  };
  if (isGateway) {
    const writeTimer = setTimeout(() => { try { flushCodeCache?.(); } catch {} }, CODE_CACHE_WRITE_AFTER_MS);
    writeTimer.unref?.();
  }

  // The file a resolve just matched; its load (which follows immediately inside
  // the same require()) skips a second stat. Only the first resolve of a
  // Module._load call may set it, and that call clears it on return, so a
  // standalone require.resolve() or a cache hit never vouches for a later
  // direct Module.load(): any other load re-stats.
  let fresh: string | null = null;
  let loadResolvePending = false;
  const M = Module as any;
  // Node remembers every path it has resolved and never looks at the disk for
  // it again. Do the same while the module stays loaded: a require() inside a
  // hot function otherwise paid for two stats on every call.
  const resolvedTargets = new Map<string, string>();
  const originalLoad = M._load;
  M._load = function loadWithModulePack(this: any) {
    loadResolvePending = true;
    try { return originalLoad.apply(this, arguments as any); } finally { loadResolvePending = false; fresh = null; }
  };
  const originalResolve = M._resolveFilename;
  M._resolveFilename = function resolveFromModulePack(request: unknown, parent: any, isMain: boolean, options?: any) {
    const fromLoad = loadResolvePending;
    loadResolvePending = false;
    fresh = null;
    // Like Node, a request ending in '/', '/.' or '/..' (or '.', '..') names a
    // directory only: never a sibling X.js. Leave those to Node.
    if (fd !== null && typeof request === 'string' && parent && typeof parent.filename === 'string' && !options?.paths
      && (request.startsWith('./') || request.startsWith('../')) && !/(?:[\\/]|(?:^|[\\/])\.\.?)$/.test(request)) {
      const base = path.resolve(path.dirname(parent.filename), request);
      const known = resolvedTargets.get(base);
      if (known && M._cache[known]) return known;
      const hit = packedTarget(base);
      if (hit) { resolvedTargets.set(base, hit); if (fromLoad) fresh = hit; return hit; }
    }
    return originalResolve.apply(this, arguments as any);
  };

  const originalJs = M._extensions['.js'];
  M._extensions['.js'] = function loadFromModulePack(module: any, filename: string) {
    const justResolved = fresh === filename;
    fresh = null;
    const entry = fd !== null ? index.get(filename) : undefined;
    // Served from the pack only if the file matches at the moment it loads.
    if (!entry || fd === null || (justResolved ? rejected.has(filename) : !matches(filename, entry))) {
      return originalJs.call(this, module, filename);
    }
    const bytes = Buffer.allocUnsafe(entry.length);
    let read = 0;
    try { read = fs.readSync(fd, bytes, 0, entry.length, entry.offset); } catch { read = -1; }
    if (read !== entry.length || moduleDigest(bytes, algorithm) !== entry.digest) {
      rejected.add(filename);
      stats.diskFallbacks++;
      return originalJs.call(this, module, filename);
    }
    stats.packedLoads++;
    const source = bytes.toString('utf8');
    if (stats.codeCache === 'active' && !sourceMapsEnabled() && !USES_DYNAMIC_IMPORT.test(source)) return compileWithCodeCache(module, filename, source, entry);
    return module._compile(source, filename);
  };

  stats.active = true;
  stats.reason = 'active';
  stats.entries = index.size;
  // Startup is when nearly every module loads; after that, close the pack and
  // let later lazy requires use Node's loader.
  const release = setTimeout(() => {
    const open = fd;
    fd = null;
    fresh = null;
    codeCache = null;
    stats.released = true;
    if (open !== null) { try { fs.closeSync(open); } catch { /* already closed */ } }
  }, RELEASE_AFTER_MS);
  release.unref?.();
}

try {
  install();
} catch (error: any) {
  // Never block startup: Node's loader still works without the pack.
  stats.reason = `install failed: ${error?.message || error}`;
}
