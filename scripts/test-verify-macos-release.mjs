import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { verifyMacRelease } from './verify-macos-release.js';

// Exercise the verifier on any CI host, without Mac tools, native addons or a build.
function fixture(t, { arch = 'arm64', version = '1.2.3', channel = 'latest', legacy = false } = {}) {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-mac-release-'));
  t.after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
  const bundle = path.join(releaseDir, arch === 'arm64' ? 'mac-arm64' : 'mac', 'Prometheus.app');
  const resources = path.join(bundle, 'Contents', 'Resources');
  const app = path.join(resources, 'app');
  const modules = path.join(app, 'node_modules');
  const mach = arch === 'arm64' ? 'arm64' : 'x86_64';
  function put(file, data = mach) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  const stem = `Prometheus-${version}-mac-${arch}`;
  put(path.join(releaseDir, `${stem}.dmg`));
  put(path.join(releaseDir, `${stem}.zip`));
  const manifest = put(path.join(releaseDir, `${channel}-mac.yml`), `version: ${version}\nfiles:\n  - url: ${stem}.zip\n`);
  const electron = put(path.join(bundle, 'Contents', 'MacOS', 'Prometheus'), 'x86_64 arm64');
  put(path.join(app, 'package.json'), JSON.stringify({ version, prometheusBuild: 'public' }));
  put(path.join(resources, 'bundled-skills', 'skill.md'));
  const helper = put(path.join(resources, 'prometheus-desktop-helper'));
  const node = put(path.join(resources, 'node', 'node'));
  const sqlite = put(path.join(modules, 'better-sqlite3/build/Release/better_sqlite3.node'));
  const other = arch === 'arm64' ? 'x64' : 'arm64';
  const pty = put(path.join(modules, `node-pty/prebuilds/darwin-${arch}/pty.node`));
  put(path.join(modules, `node-pty/prebuilds/darwin-${other}/pty.node`), 'other CPU');
  put(path.join(modules, 'node-pty/prebuilds/win32-x64/pty.node'), 'PE');
  const onnx = path.join(modules, 'onnxruntime-node/bin/napi-v6');
  const binding = put(path.join(onnx, 'darwin', arch, 'onnxruntime_binding.node'));
  const library = put(path.join(onnx, 'darwin', arch, 'libonnxruntime.dylib'));
  put(path.join(onnx, 'darwin', other, 'onnxruntime_binding.node'), 'other CPU');
  put(path.join(onnx, 'linux', arch, 'onnxruntime_binding.node'), 'ELF');
  const media = ['ffmpeg', 'ffprobe'].map((name) => put(path.join(modules, `@${name}-installer/darwin-${arch}`, name)));
  const product = legacy ? 'Chromium' : 'Google Chrome for Testing';
  const browser = put(path.join(resources, 'playwright-browsers/chromium-1208', legacy ? 'chrome-mac' : `chrome-mac-${arch}`,
    `${product}.app`, 'Contents/MacOS', product));

  const calls = [];
  const replies = { identity: 'Authority=Developer ID Application: fixture', pong: true, ok: 1, cpu: arch };
  function run(command, args, options) {
    calls.push([command, ...args]);
    if (command === '/usr/bin/lipo') {
      assert.equal(args[0], '-archs');
      return fs.readFileSync(args[1], 'utf8');
    }
    if (command === '/usr/bin/codesign') return args[0] === '-dv' ? replies.identity : '';
    if (command === '/usr/sbin/spctl' || command === '/usr/bin/xcrun') return '';
    if (command === helper) {
      assert.equal(JSON.parse(options.input).method, 'ping');
      return JSON.stringify({ result: { pong: replies.pong } });
    }
    if (command === node) {
      assert.equal(options.cwd, app);
      assert.equal(args[0], '-e');
      let output, closed = false;
      runInNewContext(args[1], {
        process: { arch: replies.cpu },
        console: { log(...fields) { output = fields.join(' '); } },
        require(id) {
          assert.equal(id, './node_modules/better-sqlite3');
          return class Database {
            constructor(file) { assert.equal(file, ':memory:'); }
            prepare(sql) {
              assert.match(sql, /select 1 as ok/i);
              return { get: () => ({ ok: replies.ok }) };
            }
            close() { closed = true; }
          };
        },
      });
      assert(closed);
      return output;
    }
    assert(media.includes(command), `Unexpected command: ${command}`);
    assert.deepEqual(args, ['-version']);
    return '';
  }
  const verify = () => verifyMacRelease({ releaseDir, version, arch, run });
  const binaries = [electron, helper, node, sqlite, pty, binding, library, browser, ...media];
  return { verify, calls, replies, bundle, app, resources, binaries, node, pty, binding, media, browser, manifest };
}

for (const [arch, version, channel, legacy] of [
  ['arm64', '1.2.3', 'latest', false],
  ['x64', '1.2.3-beta.1', 'beta', false],
  ['arm64', '1.2.3-rc.2', 'rc', true],
  ['x64', '1.2.3-rc.3', 'latest', true],
]) {
  test(`${arch} ${version}: ${channel}-mac.yml, ${legacy ? 'Chromium' : 'Chrome for Testing'} and mixed prebuilds`, (t) => {
    const f = fixture(t, { arch, version, channel, legacy });
    assert.equal(f.verify(), f.app);
    assert.deepEqual(f.calls[0], ['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', f.bundle]);
    const inspected = f.calls.filter(([command]) => command === '/usr/bin/lipo').map((call) => call[2]);
    for (const binary of f.binaries) assert(inspected.includes(binary));
    for (const executable of [f.node, ...f.media]) assert(f.calls.some(([command]) => command === executable));
  });
}

test('channel metadata takes precedence; reject a stale version, another architecture or another channel', (t) => {
  const f = fixture(t, { version: '1.2.3-beta.1', channel: 'beta' });
  const valid = fs.readFileSync(f.manifest, 'utf8');
  const latest = path.join(path.dirname(f.manifest), 'latest-mac.yml');
  fs.writeFileSync(latest, valid);
  fs.writeFileSync(f.manifest, valid.replace('version: 1.2.3-beta.1', 'version: 1.2.2'));
  assert.throws(f.verify, /beta-mac.yml does not describe/);
  fs.rmSync(f.manifest);
  fs.writeFileSync(latest, valid.replace('arm64.zip', 'x64.zip'));
  assert.throws(f.verify, /latest-mac.yml does not describe/);
  fs.renameSync(latest, path.join(path.dirname(latest), 'rc-mac.yml'));
  assert.throws(f.verify, /Missing Mac updater metadata/);
});

test('an asar-only layout or missing bundled Node cannot use the checkout instead', (t) => {
  const f = fixture(t);
  fs.rmSync(f.node);
  assert.throws(f.verify, /Missing bundled gateway Node/);
  fs.renameSync(f.app, path.join(f.resources, 'app.asar.unpacked'));
  fs.writeFileSync(path.join(f.resources, 'app.asar'), 'stale');
  assert.throws(f.verify, /Missing public app directory/);
});

test('a foreign addon or a target dylib alone cannot satisfy the native addon check', (t) => {
  const f = fixture(t, { arch: 'x64' });
  fs.rmSync(f.binding);
  assert.throws(f.verify, /onnxruntime-node has no native addon for darwin-x64/);
  fs.rmSync(f.pty);
  assert.throws(f.verify, /node-pty has no native addon for darwin-x64/);
});

test('verify every target slice even when its filename already contains arm64', (t) => {
  const f = fixture(t);
  for (const binary of f.binaries) {
    fs.writeFileSync(binary, 'x86_64');
    assert.throws(f.verify, /missing arm64/);
    fs.writeFileSync(binary, 'arm64');
  }
  fs.rmSync(f.browser);
  assert.throws(f.verify, /Playwright Chrome for Testing or Chromium/);
});

test('reject a bad SQLite query result or a gateway running on the wrong architecture', (t) => {
  const f = fixture(t);
  f.replies.ok = 0;
  assert.throws(f.verify, /better-sqlite3 probe/);
  f.replies.ok = 1;
  f.replies.cpu = 'x64';
  assert.throws(f.verify, /better-sqlite3 probe/);
});

test('require Developer ID, Gatekeeper and stapling before executing the helper, and check pong', (t) => {
  const previous = process.env.PROMETHEUS_REQUIRE_MAC_SIGNING;
  process.env.PROMETHEUS_REQUIRE_MAC_SIGNING = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PROMETHEUS_REQUIRE_MAC_SIGNING;
    else process.env.PROMETHEUS_REQUIRE_MAC_SIGNING = previous;
  });
  const f = fixture(t);
  f.replies.pong = false;
  assert.throws(f.verify, /Desktop helper ping failed/);
  assert.deepEqual(f.calls.slice(1, 4), [
    ['/usr/bin/codesign', '-dv', '--verbose=4', f.bundle],
    ['/usr/sbin/spctl', '--assess', '--verbose=2', '--type', 'execute', f.bundle],
    ['/usr/bin/xcrun', 'stapler', 'validate', f.bundle],
  ]);
  f.replies.identity = 'Signature=adhoc';
  assert.throws(f.verify, /Developer ID Application certificate/);
});
