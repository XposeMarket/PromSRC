// The startup module pack must be invisible: same modules, same filenames, same
// require.cache keys and the same Node resolution order as loading from disk,
// and a pack that no longer matches a file on disk must never serve that file.
// Uses the compiled hook (dist/boot/module-pack.js): run after build:backend.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookSource = path.join(repo, 'dist', 'boot', 'module-pack.js');
assert.ok(fs.existsSync(hookSource), 'run npm run build:backend first (dist/boot/module-pack.js missing)');
const { buildModulePack } = require('./build-module-pack.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-module-pack-'));
const dist = path.join(root, 'dist');
const write = (rel, text) => { const p = path.join(dist, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
try {
  fs.mkdirSync(path.join(dist, 'boot'), { recursive: true });
  fs.copyFileSync(hookSource, path.join(dist, 'boot', 'module-pack.js'));
  write('shared/util.js', "exports.hits = 0; exports.dir = __dirname; exports.file = __filename;\n");
  write('app/lib.js', "const u = require('../shared/util'); u.hits++; module.exports = { name: 'lib-v1', util: u };\n");
  write('app/dir/index.js', "module.exports = { name: 'dir-index', util: require('../../shared/util.js') };\n");
  write('app/shadow/index.js', "module.exports = { name: 'shadow-index' };\n");
  write('app/shadow.json', '{ "name": "shadow-json" }\n');
  write('app/never.regression.js', "module.exports = 'test file';\n");
  write('app/main.js', [
    "const lib = require('./lib');",
    "const dir = require('./dir');",
    "const shadow = require('./shadow');",
    "const util = require('../shared/util');",
    "module.exports = {",
    "  lib: lib.name, dir: dir.name, shadow: shadow.name,",
    "  sameUtil: lib.util === util && dir.util === util, hits: util.hits,",
    "  utilDir: util.dir, utilFile: util.file, mainDir: __dirname,",
    "  cacheKeys: Object.keys(require.cache).filter((k) => k.includes('prom-module-pack-')).map((k) => require('path').relative(require('path').join(__dirname, '..'), k).split(require('path').sep).join('/')).sort(),",
    "};",
  ].join('\n'));

  const pack = buildModulePack(root);
  assert.equal(pack.skipped, 1, 'shadow/index.js must stay on disk (Node prefers shadow.json)');
  const header = fs.readFileSync(pack.target);
  const entries = JSON.parse(header.toString('utf8', 12, 12 + header.readUInt32LE(8))).entries;
  assert.ok(entries['app/main.js'] && entries['shared/util.js'] && entries['boot/module-pack.js']);
  assert.equal(entries['app/never.regression.js'], undefined, 'test files are not packed');
  assert.equal(entries['app/shadow/index.js'], undefined);

  const run = (env = {}) => {
    const script = [
      `const hook = require(${JSON.stringify(path.join(dist, 'boot', 'module-pack.js'))});`,
      `let out, error;`,
      `try { out = require(${JSON.stringify(path.join(dist, 'app', 'main.js'))}); } catch (e) { error = e.code || e.message; }`,
      `process.stdout.write(JSON.stringify({ out, error, stats: hook.getModulePackStats() }));`,
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  const disk = run({ PROMETHEUS_MODULE_PACK: '0' });
  assert.equal(disk.stats.active, false);
  assert.equal(disk.stats.packedLoads, 0);
  const packed = run();
  assert.equal(packed.stats.active, true, packed.stats.reason);
  assert.ok(packed.stats.packedLoads >= 3, `expected packed loads, got ${JSON.stringify(packed.stats)}`);
  assert.equal(packed.stats.diskFallbacks, 0);
  assert.deepEqual(packed.out, disk.out, 'packed and disk loading must be indistinguishable');
  assert.equal(packed.out.shadow, 'shadow-json', 'Node resolution order (X.json before X/index.js) preserved');
  assert.equal(packed.out.sameUtil, true, 'one module instance per file');
  assert.equal(packed.out.hits, 1);
  assert.equal(packed.out.utilDir, path.join(dist, 'shared'), '__dirname is the real module folder');

  // V8 code cache: the gateway writes it once; later boots compile from it with identical results.
  const cacheFile = path.join(dist, 'boot', 'module-pack.v8cache');
  const runWriter = () => {
    const script = [
      `const hook = require(${JSON.stringify(path.join(dist, 'boot', 'module-pack.js'))});`,
      `const out = require(${JSON.stringify(path.join(dist, 'app', 'main.js'))});`,
      `const written = hook.writeModuleCodeCacheNow();`,
      `process.stdout.write(JSON.stringify({ out, written, stats: hook.getModulePackStats() }));`,
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, PROMETHEUS_MODULE_CODE_CACHE_WRITER: '1' }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  if (packed.stats.codeCache === 'active') {
    const first = runWriter();
    assert.ok(first.written >= 3, `code cache written: ${JSON.stringify(first.stats)}`);
    assert.ok(fs.existsSync(cacheFile));
    const cachedRun = run();
    assert.ok(cachedRun.stats.codeCacheHits >= 3, `code cache hits: ${JSON.stringify(cachedRun.stats)}`);
    assert.equal(cachedRun.stats.codeCacheRejected, 0);
    assert.deepEqual(cachedRun.out, disk.out, 'code-cached modules behave identically');
    // Same-length source change + repack: V8 alone would accept the old bytecode
    // (it only checks length). The size+mtime key must force a recompile.
    const utilFile = path.join(dist, 'shared', 'util.js');
    const utilOld = fs.readFileSync(utilFile, 'utf8');
    const utilNew = utilOld.replace('exports.hits = 0;', 'exports.hits = 7;');
    assert.equal(utilNew.length, utilOld.length);
    fs.writeFileSync(utilFile, utilNew);
    const bumped = new Date(Date.now() + 3000);
    fs.utimesSync(utilFile, bumped, bumped);
    buildModulePack(root);
    const repacked = run();
    assert.equal(repacked.out.hits, 8, 'new source ran, not cached bytecode of the old source');
    assert.ok(repacked.stats.codeCacheMisses >= 1);
    assert.ok(repacked.stats.codeCacheHits >= 2, 'unchanged modules still hit the cache');
    // A corrupt cache is ignored.
    fs.writeFileSync(cacheFile, 'garbage');
    assert.deepEqual(run().out.lib, 'lib-v1');
    fs.writeFileSync(utilFile, utilOld);
    const restored = new Date(Date.now() + 6000);
    fs.utimesSync(utilFile, restored, restored);
    buildModulePack(root);
    fs.rmSync(cacheFile, { force: true });
  } else {
    console.log(`(code cache ${packed.stats.codeCache} on ${process.version}; cache checks skipped)`);
  }
  const noCache = run({ PROMETHEUS_MODULE_CODE_CACHE: '0' });
  assert.equal(noCache.stats.codeCache, 'off');
  assert.deepEqual(noCache.out, disk.out);

  // A file rebuilt or hand-edited after packing is served from disk, never from the stale pack.
  const lib = path.join(dist, 'app', 'lib.js');
  fs.writeFileSync(lib, "const u = require('../shared/util'); u.hits++; module.exports = { name: 'lib-v2-edited', util: u };\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(lib, later, later);
  const edited = run();
  assert.equal(edited.out.lib, 'lib-v2-edited', 'stale pack entry must not be served');
  assert.equal(edited.stats.diskFallbacks, 1);
  assert.ok(edited.stats.packedLoads >= 2, 'unchanged modules still come from the pack');

  // A deleted module still fails exactly like Node.
  fs.rmSync(path.join(dist, 'app', 'dir'), { recursive: true });
  const missing = run();
  assert.equal(missing.error, 'MODULE_NOT_FOUND');
  assert.equal(run({ PROMETHEUS_MODULE_PACK: '0' }).error, 'MODULE_NOT_FOUND');

  // A truncated pack drops the entries it cannot hold instead of serving garbage.
  const full = fs.readFileSync(pack.target);
  fs.writeFileSync(pack.target, full.subarray(0, full.length - 40));
  fs.mkdirSync(path.join(dist, 'app', 'dir'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'app', 'dir', 'index.js'), "module.exports = { name: 'dir-index', util: require('../../shared/util.js') };\n");
  const truncated = run();
  assert.equal(truncated.error, undefined, String(truncated.error));
  assert.equal(truncated.out.lib, 'lib-v2-edited');

  // A corrupt pack disables itself; loading still works.
  fs.writeFileSync(pack.target, 'not a pack');
  fs.mkdirSync(path.join(dist, 'app', 'dir'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'app', 'dir', 'index.js'), "module.exports = { name: 'dir-index', util: require('../../shared/util.js') };\n");
  const corrupt = run();
  assert.equal(corrupt.stats.active, false);
  assert.equal(corrupt.out.lib, 'lib-v2-edited');
  console.log(`Module pack PASS: ${packed.stats.packedLoads} packed loads match disk loading; stale file served from disk; MODULE_NOT_FOUND and corrupt-pack fallbacks intact.`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
