/**
 * Compiled-module pack: loads dist/ modules from one file instead of ~900.
 *
 * On Windows every require() of a compiled module costs several stat probes,
 * an open and a read, each inspected by real-time antivirus. Across the
 * gateway's ~840 startup modules that was ~1 s of a ~1.8 s import phase, and
 * V8 compiling them cold was another ~0.35 s.
 *
 * `npm run build:backend` writes dist/boot/module-pack.bin (scripts/build-module-pack.js):
 * every runtime .js file under dist/ with its size and mtime. This hook, imported
 * first by the gateway and by each runtime worker entry, answers relative
 * requires between dist modules from that index and compiles the packed source.
 *
 * Nothing about a module changes: same absolute filename, same require.cache
 * key, same __dirname/__filename, same `require` function shape (built exactly
 * like Node's makeRequireFunction). Each module is checked once against its file
 * on disk (one stat: size + mtime); a missing, rebuilt or hand-edited file falls
 * back to Node's normal loader, so a stale pack can never serve stale code. Bare
 * package requires, JSON and native addons always use Node's loader. Under tsx
 * (source mode) this is a no-op.
 *
 * Code cache: the gateway also keeps V8's compiled code for packed modules in
 * dist/boot/module-pack.v8cache (written once after a boot that had to compile,
 * read on later boots). V8 itself only checks a cache against the source length,
 * so every cache entry records the size and mtime of the source it came from and
 * is used only when those match the verified pack entry. V8 still rejects a
 * cache from another Node version or flag set, and rejected entries are rebuilt.
 *
 * PROMETHEUS_MODULE_PACK=0 disables the pack; PROMETHEUS_MODULE_CODE_CACHE=0
 * disables only the code cache.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import Module from 'module';

type PackEntry = { rel: string; offset: number; length: number; size: number; mtimeMs: number };
type CacheEntry = { offset: number; length: number; size: number; mtimeMs: number };

export const MODULE_PACK_FILE = 'module-pack.bin';
export const MODULE_PACK_MAGIC = 'PMPACK01';
export const MODULE_CODE_CACHE_FILE = 'module-pack.v8cache';
export const MODULE_CODE_CACHE_MAGIC = 'PMV8C001';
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
  released: boolean;
  codeCache: 'off' | 'unsupported' | 'active';
  codeCacheHits: number;
  codeCacheMisses: number;
  codeCacheRejected: number;
  codeCacheWritten: number;
}

const stats: ModulePackStats = {
  active: false, reason: 'not installed', entries: 0, packedLoads: 0, diskFallbacks: 0, released: false,
  codeCache: 'off', codeCacheHits: 0, codeCacheMisses: 0, codeCacheRejected: 0, codeCacheWritten: 0,
};

let flushCodeCache: (() => number) | null = null;

export function getModulePackStats(): ModulePackStats {
  return { ...stats };
}

/** Write any newly compiled code now (tests and shutdown). Returns entries written. */
export function writeModuleCodeCacheNow(): number {
  return flushCodeCache ? flushCodeCache() : 0;
}

/**
 * Read a pack's header from an open file. Module bytes stay on disk and are
 * read per module (one positional read), so a worker process that loads a few
 * hundred modules never holds the whole pack in memory.
 */
export function readModulePackHeader(fd: number): { entries: Record<string, [number, number, number, number]>; dataStart: number; fileSize: number } | null {
  const fileSize = fs.fstatSync(fd).size;
  const prefix = Buffer.alloc(12);
  if (fileSize < 12 || fs.readSync(fd, prefix, 0, 12, 0) !== 12 || prefix.toString('latin1', 0, 8) !== MODULE_PACK_MAGIC) return null;
  const headerLength = prefix.readUInt32LE(8);
  if (12 + headerLength > fileSize) return null;
  const raw = Buffer.alloc(headerLength);
  if (fs.readSync(fd, raw, 0, headerLength, 12) !== headerLength) return null;
  try {
    const header = JSON.parse(raw.toString('utf8'));
    if (header?.version !== 1 || !header.entries || typeof header.entries !== 'object') return null;
    return { entries: header.entries, dataStart: 12 + headerLength, fileSize };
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
    if (header?.version !== 1 || header.runtime !== codeCacheRuntimeKey() || !header.entries) return null;
    const dataStart = 12 + headerLength;
    const entries = new Map<string, CacheEntry>();
    for (const [rel, value] of Object.entries(header.entries as Record<string, unknown>)) {
      if (!Array.isArray(value) || value.length !== 4) continue;
      const [offset, length, size, mtimeMs] = value as number[];
      if (dataStart + offset + length > buffer.length) continue;
      entries.set(rel, { offset: dataStart + offset, length, size, mtimeMs });
    }
    return { buffer, entries };
  } catch {
    return null;
  }
}

function writeCodeCacheFile(file: string, items: Array<{ rel: string; size: number; mtimeMs: number; data: Buffer }>): void {
  const entries: Record<string, [number, number, number, number]> = {};
  let offset = 0;
  for (const item of items) {
    entries[item.rel] = [offset, item.data.length, item.size, item.mtimeMs];
    offset += item.data.length;
  }
  const header = Buffer.from(JSON.stringify({ version: 1, runtime: codeCacheRuntimeKey(), createdAt: Date.now(), entries }), 'utf8');
  const prefix = Buffer.alloc(12);
  prefix.write(MODULE_CODE_CACHE_MAGIC, 0, 'latin1');
  prefix.writeUInt32LE(header.length, 8);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, Buffer.concat([prefix, header, ...items.map((item) => item.data)]));
  fs.renameSync(temp, file);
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

  // Keys are relative to dist/. Resolve them against this module's own
  // filename, which Node derived exactly the way it derives every sibling
  // module's filename, so lookups match Node's require.cache keys.
  const distRoot = path.dirname(__dirname);
  const index = new Map<string, PackEntry>();
  for (const [rel, value] of Object.entries(parsed.entries)) {
    if (!Array.isArray(value) || value.length !== 4) continue;
    const [offset, length, size, mtimeMs] = value;
    if (parsed.dataStart + offset + length > packSize || length !== size) continue;
    index.set(path.join(distRoot, ...rel.split('/')), { rel, offset: parsed.dataStart + offset, length, size, mtimeMs });
  }
  if (!index.size) { try { fs.closeSync(fd); } catch {} stats.reason = 'empty pack'; return; }
  const byRel = new Map<string, PackEntry>([...index.values()].map((entry) => [entry.rel, entry]));
  // A pack entry is used only after its file matched on disk (verified) and
  // is dropped for good after any mismatch (rejected).
  const verified = new Map<string, PackEntry>();
  const rejected = new Set<string>();
  const check = (filename: string): string | null => {
    if (verified.has(filename)) return filename;
    if (rejected.has(filename) || fd === null) return null;
    const entry = index.get(filename);
    if (!entry) return null;
    const st = fs.statSync(filename, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size !== entry.size || st.mtimeMs !== entry.mtimeMs) {
      rejected.add(filename);
      stats.diskFallbacks++;
      return null;
    }
    verified.set(filename, entry);
    return filename;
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
  else {
    stats.codeCache = 'active';
    codeCache = readCodeCache(codeCacheFile);
  }

  const compileWithCodeCache = (module: any, filename: string, source: string, entry: PackEntry): unknown => {
    const cached = codeCache?.entries.get(entry.rel);
    const cachedData = cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs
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

  // Only the gateway writes the shared cache; workers load a subset and read it.
  // (PROMETHEUS_MODULE_CODE_CACHE_WRITER=1 lets the regression act as the gateway.)
  const mainFile = String((require.main as any)?.filename || process.argv[1] || '');
  const writer = stats.codeCache === 'active'
    && (/[\\/]gateway[\\/]server-v2\.js$/.test(mainFile) || process.env.PROMETHEUS_MODULE_CODE_CACHE_WRITER === '1');
  flushCodeCache = () => {
    if (!writer || !compiled.size) return 0;
    const needsWrite = [...compiled.values()].some((item) => !item.accepted);
    if (!needsWrite) { compiled.clear(); return 0; }
    const items: Array<{ rel: string; size: number; mtimeMs: number; data: Buffer }> = [];
    const seen = new Set<string>();
    for (const { data, entry, accepted } of compiled.values()) {
      if (accepted) continue; // carried over from the existing cache below
      if (!data) continue; // leave this module uncached
      items.push({ rel: entry.rel, size: entry.size, mtimeMs: entry.mtimeMs, data });
      seen.add(entry.rel);
    }
    // Keep still-valid entries for modules this process did not load (worker-only modules).
    if (codeCache) {
      for (const [rel, cached] of codeCache.entries) {
        if (seen.has(rel)) continue;
        const current = byRel.get(rel);
        if (!current || current.size !== cached.size || current.mtimeMs !== cached.mtimeMs) continue;
        items.push({ rel, size: cached.size, mtimeMs: cached.mtimeMs, data: Buffer.from(codeCache.buffer.subarray(cached.offset, cached.offset + cached.length)) });
      }
    }
    compiled.clear();
    try {
      writeCodeCacheFile(codeCacheFile, items);
      stats.codeCacheWritten = items.length;
    } catch { /* read-only install: keep running without a cache */ }
    return items.length;
  };
  if (writer) {
    const writeTimer = setTimeout(() => { try { flushCodeCache?.(); } catch {} }, CODE_CACHE_WRITE_AFTER_MS);
    writeTimer.unref?.();
  }

  const M = Module as any;
  const originalResolve = M._resolveFilename;
  M._resolveFilename = function resolveFromModulePack(request: unknown, parent: any, isMain: boolean, options?: any) {
    if (fd !== null && typeof request === 'string' && parent && typeof parent.filename === 'string' && !options?.paths
      && (request.startsWith('./') || request.startsWith('../'))) {
      const base = path.resolve(path.dirname(parent.filename), request);
      // Node's file-before-directory order for a relative request: X, X.js, X/index.js.
      const hit = check(base) ?? check(`${base}.js`) ?? check(path.join(base, 'index.js'));
      if (hit) return hit;
    }
    return originalResolve.apply(this, arguments as any);
  };

  const originalJs = M._extensions['.js'];
  M._extensions['.js'] = function loadFromModulePack(module: any, filename: string) {
    const entry = fd !== null ? verified.get(filename) : undefined;
    if (!entry || fd === null) return originalJs.call(this, module, filename);
    const bytes = Buffer.allocUnsafe(entry.length);
    let read = 0;
    try { read = fs.readSync(fd, bytes, 0, entry.length, entry.offset); } catch { read = -1; }
    if (read !== entry.length) {
      stats.diskFallbacks++;
      return originalJs.call(this, module, filename);
    }
    stats.packedLoads++;
    const source = bytes.toString('utf8');
    if (stats.codeCache === 'active') return compileWithCodeCache(module, filename, source, entry);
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
    verified.clear();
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
