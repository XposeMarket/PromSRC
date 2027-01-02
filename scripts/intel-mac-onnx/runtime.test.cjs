'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { isIntelMac, infer, stage } = require('./runtime.cjs');
const lock = require('./npm-shrinkwrap.json');
const pkg = require('./package.json');

test('only Intel macOS uses the compatible prebuild, never Windows, Linux or Apple Silicon', () => {
  assert.equal(isIntelMac('darwin', 'x64'), true);
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']]) {
    assert.equal(isIntelMac(platform, arch), false);
  }
  assert.deepEqual(pkg.cpu, ['x64']);
  assert.deepEqual(pkg.os, ['darwin']);
  for (const name of ['onnxruntime-common', 'onnxruntime-node']) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.equal(entry.version, '1.23.2');
    assert.equal(entry.version, pkg.dependencies[name]);
    assert.match(entry.integrity, /^sha512-/);
  }
  assert.equal(lock.packages['node_modules/adm-zip'].version, pkg.overrides['adm-zip']);
  assert.throws(() => stage(__dirname), /unpacked macOS|native x64 runner/);
});

test('Intel source and staged public layout both execute a CPU model', { skip: !isIntelMac() }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-onnx-layout-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const resources = path.join(temp, 'Prometheus Dev.app', 'Contents', 'Resources');
  const app = path.join(resources, 'app');
  const dest = path.join(app, 'node_modules', 'onnxruntime-node');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.mkdirSync(path.join(resources, 'node'));
  fs.symlinkSync(process.execPath, path.join(resources, 'node', 'node'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ prometheusBuild: 'public' }));
  fs.symlinkSync(__dirname, dest, 'dir');
  assert.throws(() => stage(resources), /non-symlinked/);
  fs.unlinkSync(dest);
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'old-version'), 'old');
  require('tsx/cjs');
  await infer(require('../../src/gateway/creative/onnx/runtime.ts'));
  stage(resources);
  assert.equal(fs.existsSync(path.join(dest, 'old-version')), false);
  assert.deepEqual(fs.readdirSync(path.join(dest, 'bin/napi-v6/darwin')), ['x64']);
  assert.deepEqual(fs.readdirSync(path.join(dest, 'node_modules')), ['onnxruntime-common']);
  assert.equal(fs.existsSync(path.join(dest, 'script')), false);
  assert.equal(require(path.join(dest, 'node_modules/onnxruntime-common/package.json')).version, '1.23.2');
  await infer(require(dest));
});
