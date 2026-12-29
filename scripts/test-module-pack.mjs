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

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-module-pack-'))); // macOS: /var is a link
const dist = path.join(root, 'dist');
// Fixed whole-second mtime so "same size, same mtime" rewrites are exact.
const T = 1_700_000_000;
const write = (rel, text, mtime = T) => { const p = path.join(dist, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); fs.utimesSync(p, mtime, mtime); return p; };
const hookPath = path.join(dist, 'boot', 'module-pack.js');
const mainPath = path.join(dist, 'app', 'main.js');
try {
  fs.mkdirSync(path.join(dist, 'boot'), { recursive: true });
  fs.copyFileSync(hookSource, hookPath);
  const utilFile = write('shared/util.js', "exports.hits = 0; exports.dir = __dirname; exports.file = __filename;\n");
  write('app/lib.js', "const u = require('../shared/util'); u.hits++; module.exports = { name: 'lib-v1', util: u };\n");
  write('app/dir/index.js', "module.exports = { name: 'dir-index', util: require('../../shared/util.js') };\n");
  write('app/shadow/index.js', "module.exports = { name: 'shadow-index' };\n");
  write('app/shadow.json', '{ "name": "shadow-json" }\n');
  write('app/foo.js', "module.exports = 'foo-file';\n");
  write('app/foo/index.js', "module.exports = 'foo-dir';\n");
  const lateFile = write('app/late.js', "module.exports = 'late-v1';\n");
  write('app/resolver.js', "exports.resolve = () => require.resolve('./late'); exports.load = () => require('./late');\n");
  write('other/lazy.js', "exports.util = () => require('../shared/util');\n");
  write('app/thrower.js', "module.exports = () => { throw new Error('boom'); };\n//# sourceMappingURL=thrower.js.map\n");
  write('app/thrower.js.map', JSON.stringify({ version: 3, file: 'thrower.js', sources: ['thrower.ts'], names: [], mappings: 'AAAA,yBAAyB' }));
  write('app/never.regression.js', "module.exports = 'test file';\n");
  write('app/main.js', [
    "const lib = require('./lib');",
    "const dir = require('./dir');",
    "const shadow = require('./shadow');",
    "const util = require('../shared/util');",
    "module.exports = {",
    "  lib: lib.name, dir: dir.name, shadow: shadow.name, slash: require('./foo/'), plain: require('./foo'),",
    "  dot: require('./foo/.'), dotdot: require('./foo/sub/..'),",
    "  sameUtil: lib.util === util && dir.util === util, hits: util.hits,",
    "  utilDir: util.dir, utilFile: util.file, mainDir: __dirname,",
    "  cacheKeys: Object.keys(require.cache).filter((k) => k.includes('prom-module-pack-')).map((k) => require('path').relative(require('path').join(__dirname, '..'), k).split(require('path').sep).join('/')).sort(),",
    "};",
  ].join('\n'));

  const pack = buildModulePack(root);
  assert.equal(pack.skipped, 1, 'shadow/index.js must stay on disk (Node prefers shadow.json)');
  // Exercise publication without depending on file sharing modes or wall-clock timing.
  const rename = fs.renameSync;
  const temp = `${pack.target}.${process.pid}.tmp`;
  function publish(code, failures) {
    let attempts = 0;
    const error = Object.assign(new Error('rename failed'), { code });
    fs.renameSync = (from, to) => {
      assert.equal(from, temp);
      assert.equal(to, pack.target);
      if (++attempts <= failures) throw error;
      return rename(from, to);
    };
    try {
      if (failures === Infinity) {
        const before = fs.readFileSync(pack.target);
        assert.throws(() => buildModulePack(root), e => e === error);
        assert.deepEqual(fs.readFileSync(pack.target), before);
      } else {
        buildModulePack(root);
      }
      assert.equal(fs.existsSync(temp), false);
      return attempts;
    } finally {
      fs.renameSync = rename;
    }
  }
  assert.equal(publish('EPERM', 0), 1);
  assert.equal(publish('ENOENT', Infinity), 1);
  if (process.platform === 'win32') {
    assert.equal(publish('EPERM', 2), 3);
    assert.equal(publish('EBUSY', 1), 2);
    assert.equal(publish('EACCES', 1), 2);
    assert.equal(publish('EPERM', Infinity), 6);
  } else {
    assert.equal(publish('EPERM', Infinity), 1);
  }
  const readHeader = () => {
    const buf = fs.readFileSync(pack.target);
    const length = buf.readUInt32LE(8);
    return { buf, dataStart: 12 + length, header: JSON.parse(buf.toString('utf8', 12, 12 + length)) };
  };
  const { entries } = readHeader().header;
  assert.ok(entries['app/main.js'] && entries['shared/util.js'] && entries['boot/module-pack.js']);
  assert.equal(entries['app/main.js'].length, 6, 'entries carry ctime and a content digest');
  assert.equal(entries['app/never.regression.js'], undefined, 'test files are not packed');
  assert.equal(entries['app/shadow/index.js'], undefined);

  // Runs `body` (which sets `out`) in a fresh process with the hook installed.
  const runScript = (body, env = {}, args = []) => {
    const script = [
      `const fs = require('fs');`,
      `const hook = require(${JSON.stringify(hookPath)});`,
      `let out, error;`,
      `try { ${body} } catch (e) { error = e.code || e.message; }`,
      `const written = hook.writeModuleCodeCacheNow();`,
      `process.stdout.write(JSON.stringify({ out, error, written, stats: hook.getModulePackStats() }));`,
    ].join('\n');
    const child = spawnSync(process.execPath, [...args, '-e', script], { env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const run = (env = {}, args = []) => runScript(`out = require(${JSON.stringify(mainPath)});`, env, args);
  const writer = { PROMETHEUS_MODULE_CODE_CACHE_WRITER: '1' };

  const disk = run({ PROMETHEUS_MODULE_PACK: '0' });
  assert.equal(disk.stats.active, false);
  assert.equal(disk.stats.packedLoads, 0);
  assert.equal(disk.out.slash, 'foo-dir');
  assert.equal(disk.out.plain, 'foo-file');
  const packed = run();
  assert.equal(packed.stats.active, true, packed.stats.reason);
  assert.ok(packed.stats.packedLoads >= 3, `expected packed loads, got ${JSON.stringify(packed.stats)}`);
  assert.equal(packed.stats.diskFallbacks, 0);
  assert.deepEqual(packed.out, disk.out, 'packed and disk loading must be indistinguishable');
  assert.equal(packed.out.shadow, 'shadow-json', 'Node resolution order (X.json before X/index.js) preserved');
  assert.equal(packed.out.slash, 'foo-dir', "require('./foo/') is a directory request, never the sibling foo.js");
  assert.equal(disk.out.dot, 'foo-dir');
  assert.equal(packed.out.dot, 'foo-dir', "require('./foo/.') is a directory request, never the sibling foo.js");
  assert.equal(packed.out.dotdot, 'foo-dir', "require('./foo/sub/..') is a directory request, never the sibling foo.js");
  assert.equal(packed.out.sameUtil, true, 'one module instance per file');
  assert.equal(packed.out.hits, 1);
  assert.equal(packed.out.utilDir, path.join(dist, 'shared'), '__dirname is the real module folder');

  const utilOld = fs.readFileSync(utilFile, 'utf8');
  const utilWith = (n) => utilOld.replace('exports.hits = 0;', `exports.hits = ${n};`);
  assert.equal(utilWith(7).length, utilOld.length);

  // V8 code cache: the gateway writes it once; later boots compile from it with identical results.
  const cacheFile = path.join(dist, 'boot', 'module-pack.v8cache');
  if (packed.stats.codeCache === 'active') {
    const first = run(writer);
    assert.ok(first.written >= 3, `code cache written: ${JSON.stringify(first.stats)}`);
    assert.ok(fs.existsSync(cacheFile));
    const cachedRun = run();
    assert.ok(cachedRun.stats.codeCacheHits >= 3, `code cache hits: ${JSON.stringify(cachedRun.stats)}`);
    assert.equal(cachedRun.stats.codeCacheRejected, 0);
    assert.deepEqual(cachedRun.out, disk.out, 'code-cached modules behave identically');
    // import() keeps working on a boot that reads the code cache (Node 20 drops
    // the import() loader of a script compiled from cached data).
    const importer = write('app/importer.js', "require('./lib'); const viaFunction = new Function('return import(\"node:os\")'); module.exports = () => Promise.all([import('node:os'), viaFunction()]);\n");
    buildModulePack(root);
    for (const boot of ['first', 'cached']) {
      const child = spawnSync(process.execPath, ['-e', [
        `const hook = require(${JSON.stringify(hookPath)});`,
        `const load = require(${JSON.stringify(importer)});`,
        `hook.writeModuleCodeCacheNow();`,
        `load().then(() => process.stdout.write(JSON.stringify(hook.getModulePackStats())), (e) => { console.error(e.code); process.exit(1); });`,
      ].join('\n')], { env: { ...process.env, ...writer }, encoding: 'utf8' });
      assert.equal(child.status, 0, `import() on the ${boot} boot: ${child.stderr}`);
      if (boot === 'cached') assert.ok(JSON.parse(child.stdout).codeCacheHits >= 1, 'other modules still use the code cache');
    }
    // Same-length source change with the SAME mtime + repack: V8 alone would
    // accept the old bytecode (it only checks length), and so would a size+mtime
    // key. The digest key must force a recompile.
    write('shared/util.js', utilWith(7));
    buildModulePack(root);
    const repacked = run();
    assert.equal(repacked.out.hits, 8, 'new source ran, not cached bytecode of the old source');
    assert.ok(repacked.stats.codeCacheMisses >= 1);
    assert.ok(repacked.stats.codeCacheHits >= 2, 'unchanged modules still hit the cache');
    // A corrupt cache is ignored.
    fs.writeFileSync(cacheFile, 'garbage');
    assert.deepEqual(run().out.lib, 'lib-v1');
    write('shared/util.js', utilOld);
    buildModulePack(root);
    fs.rmSync(cacheFile, { force: true });
  } else {
    console.log(`(code cache ${packed.stats.codeCache} on ${process.version}; cache checks skipped)`);
  }
  const noCache = run({ PROMETHEUS_MODULE_CODE_CACHE: '0' });
  assert.equal(noCache.stats.codeCache, 'off');
  assert.deepEqual(noCache.out, disk.out);

  // Source maps: modules compile through module._compile, so stacks keep TypeScript locations.
  const throwerPath = path.join(dist, 'app', 'thrower.js');
  const throwBody = `require(${JSON.stringify(mainPath)}); try { require(${JSON.stringify(throwerPath)})(); } catch (e) { out = e.stack; }`;
  for (const [env, args] of [[{}, ['--enable-source-maps']], [{ NODE_OPTIONS: '--enable-source-maps' }, []]]) {
    run(writer); // a cache exists for the plain runtime
    const mapped = runScript(throwBody, { ...writer, ...env }, args);
    assert.equal(mapped.stats.codeCache, 'source-maps', 'code cache path is skipped under --enable-source-maps');
    assert.equal(mapped.stats.codeCacheHits + mapped.stats.codeCacheMisses, 0);
    assert.ok(mapped.stats.packedLoads >= 3, 'still served from the pack');
    assert.match(mapped.out, /thrower\.ts:1/, `source-mapped stack: ${mapped.out}`);
  }
  fs.rmSync(cacheFile, { force: true });

  // Same size, same mtime, different content, no repack: ctime moved, so the
  // digest is checked and the new file is served from disk.
  write('shared/util.js', utilWith(5));
  assert.equal(fs.statSync(utilFile).mtimeMs, T * 1000);
  const forged = run();
  assert.equal(forged.out.hits, 6, 'a same-size same-mtime rewrite is never served from the stale pack');
  assert.equal(forged.stats.diskFallbacks, 1);
  // Copied/installed file (new ctime, same content): verified once by digest,
  // remembered by the gateway, then one stat again.
  write('shared/util.js', utilOld);
  const copied = run(writer);
  assert.equal(copied.out.hits, 1);
  assert.equal(copied.stats.attested, 1, 'a copied file is digest-verified');
  assert.equal(copied.stats.diskFallbacks, 0);
  const recopied = run();
  assert.equal(recopied.stats.attested, 0, 'the verified ctime is remembered');
  assert.equal(recopied.stats.diskFallbacks, 0);
  assert.deepEqual(recopied.out, disk.out);

  // require.resolve(), then a rebuild, then require(): the new file loads.
  const resolverPath = path.join(dist, 'app', 'resolver.js');
  const rebuilt = runScript([
    `const r = require(${JSON.stringify(resolverPath)});`,
    `const resolved = r.resolve();`,
    `fs.writeFileSync(${JSON.stringify(lateFile)}, "module.exports = 'late-v2';\\n"); fs.utimesSync(${JSON.stringify(lateFile)}, ${T}, ${T});`,
    `out = { abs: require(resolved), rel: r.load() };`,
  ].join('\n'));
  assert.deepEqual(rebuilt.out, { abs: 'late-v2', rel: 'late-v2' }, 'resolve-then-rebuild-then-require serves the new file');
  // A standalone require.resolve() never vouches for a later direct Module.load():
  // the file changed (same size, same mtime) or was deleted in between.
  write('app/late.js', "module.exports = 'late-v1';\n");
  const directLoad = (change) => runScript([
    `const Module = require('module');`,
    `const resolved = require(${JSON.stringify(resolverPath)}).resolve();`,
    change,
    // No require() between the resolve and the load: any require resets the mark.
    `const m = new Module(resolved, null); m.load(resolved); out = m.exports;`,
  ].join('\n'));
  const changed = directLoad(`fs.writeFileSync(${JSON.stringify(lateFile)}, "module.exports = 'late-v4';\\n"); fs.utimesSync(${JSON.stringify(lateFile)}, ${T}, ${T});`);
  assert.equal(changed.out, 'late-v4', 'resolve, change, direct load: the file on disk runs, not the packed bytes');
  write('app/late.js', "module.exports = 'late-v1';\n");
  const deleted = directLoad(`fs.rmSync(${JSON.stringify(lateFile)});`);
  assert.equal(deleted.out, undefined, 'resolve, delete, direct load: never served from the pack');
  assert.equal(deleted.error, 'ENOENT');
  write('app/late.js', "module.exports = 'late-v1';\n");
  // A require() inside a function that runs all the time costs no disk access
  // once its module is loaded, whoever loaded it first.
  const repeated = runScript([
    `const util = require(${JSON.stringify(mainPath)}) && require(${JSON.stringify(path.join(dist, 'shared', 'util.js'))});`,
    `const lazy = require(${JSON.stringify(path.join(dist, 'other', 'lazy.js'))});`,
    `const same = lazy.util() === util;`,
    `let stats = 0; const stat = fs.statSync; fs.statSync = (...args) => { stats++; return stat(...args); };`,
    `for (let i = 0; i < 100; i++) lazy.util();`,
    `out = { same, stats };`,
  ].join('\n'));
  assert.deepEqual(repeated.out, { same: true, stats: 0 }, 'repeated lazy requires never stat');
  // A require.cache eviction re-checks the file too.
  write('app/late.js', "module.exports = 'late-v1';\n");
  const evicted = runScript([
    `const r = require(${JSON.stringify(resolverPath)});`,
    `const first = r.load();`,
    `delete require.cache[r.resolve()];`,
    `fs.writeFileSync(${JSON.stringify(lateFile)}, "module.exports = 'late-v3';\\n"); fs.utimesSync(${JSON.stringify(lateFile)}, ${T}, ${T});`,
    `out = { first, second: r.load() };`,
  ].join('\n'));
  assert.deepEqual(evicted.out, { first: 'late-v1', second: 'late-v3' }, 'an evicted module reloads the file on disk');
  write('app/late.js', "module.exports = 'late-v1';\n");

  // Files added beside packed modules after packing follow Node's order.
  const dirJson = write('app/dir.json', '{ "name": "dir-json" }\n');
  const extless = write('app/lib', "const u = require('../shared/util'); u.hits++; module.exports = { name: 'lib-extless', util: u };\n");
  const added = run();
  assert.equal(added.out.dir, 'dir-json', 'a new X.json beats the packed X/index.js');
  assert.equal(added.out.lib, 'lib-extless', 'a new extensionless X beats the packed X.js');
  assert.deepEqual(added.out, run({ PROMETHEUS_MODULE_PACK: '0' }).out);
  fs.rmSync(dirJson); fs.rmSync(extless);

  // Same-length corruption of a packed module is caught by its digest.
  {
    const { buf, dataStart, header } = readHeader();
    const [offset] = header.entries['shared/util.js'];
    const at = buf.indexOf('hits = 0', dataStart + offset) + 7;
    buf[at] = '9'.charCodeAt(0);
    fs.writeFileSync(pack.target, buf);
    const corrupted = run();
    assert.equal(corrupted.out.hits, 1, 'corrupt packed bytes never run');
    assert.equal(corrupted.stats.diskFallbacks, 1);
    assert.deepEqual(corrupted.out, disk.out);
    buildModulePack(root);
  }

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
  const corrupt = run();
  assert.equal(corrupt.stats.active, false);
  assert.equal(corrupt.out.lib, 'lib-v2-edited');
  console.log(`Module pack PASS: ${packed.stats.packedLoads} packed loads match disk loading; digest-keyed code cache; same-size/same-mtime rewrites, resolve-then-rebuild, cache eviction and corrupt payloads served from disk; trailing-slash, '/.' and '/..', X.json and extensionless resolution follow Node; resolve-then-direct-load re-checks the file; source maps bypass the code cache; MODULE_NOT_FOUND and corrupt-pack fallbacks intact.`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
