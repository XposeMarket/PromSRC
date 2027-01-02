'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const yaml = require('js-yaml');
const { desktopEdition, isolatePreviewEnvironment, EDITIONS } = require('./desktop-edition.cjs');
const { matrix } = require('../scripts/desktop-preview-matrix.cjs');
const { inspectPreview } = require('../scripts/verify-desktop-preview.cjs');
const appData = path.resolve('fake app data');
const sha = 'a'.repeat(40);
const fromRepo = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const packaged = (channel, env = {}) => desktopEdition({ appData, packaged: true, env, metadata: { prometheusEdition: channel } });

function config(channel) {
  const key = require.resolve('../scripts/desktop-preview.cjs');
  const old = { ...process.env };
  try {
    process.env.GITHUB_SHA = sha;
    process.env.PREVIEW_EDITION = channel;
    delete require.cache[key];
    return require(key);
  } finally {
    delete require.cache[key];
    for (const name of ['GITHUB_SHA', 'PREVIEW_EDITION']) {
      if (old[name] == null) delete process.env[name]; else process.env[name] = old[name];
    }
  }
}

test('preserve installed and existing source vault roots; reject unknown metadata', () => {
  const stable = packaged(undefined, { PROMETHEUS_SOURCE_EDITION: 'dev' });
  assert.equal(stable.root, path.join(appData, 'Prometheus'));
  assert.equal(stable.id, 'com.prometheus.desktop');
  const env = { PROMETHEUS_INSTANCE_DATA_DIR: './custom', GATEWAY_PORT: '22222' };
  const source = desktopEdition({ appData, env, packaged: false });
  assert.equal(source.root, path.resolve('./custom'));
  isolatePreviewEnvironment(source, env);
  assert.equal(env.GATEWAY_PORT, '22222');
  for (const key of ['nightly', '../stable', 'constructor', '__proto__', '']) assert.throws(() => packaged(key));
  assert.throws(() => config('stable'));
});

test('isolated previews ignore inherited paths and listener pins before single-instance lock', () => {
  const roots = new Set([packaged().root]);
  const ids = new Set([packaged().id]);
  for (const channel of ['dev', 'beta']) {
    const env = { PROMETHEUS_ELECTRON_DATA_DIR: 'main', PROMETHEUS_INSTANCE_DATA_DIR: 'main', PROMETHEUS_RUNTIME_DIR: 'main',
      PROMETHEUS_APP_DATA_DIR: 'main', PROMETHEUS_DATA_DIR: 'main', PROMETHEUS_WORKSPACE_DIR: 'main', PROMETHEUS_STORAGE_MIGRATION_AUTO: '1',
      PROMETHEUS_GATEWAY_PORT: '27123', GATEWAY_PORT: '27123', PROMETHEUS_SOURCE_EDITION: 'stable' };
    const edition = packaged(channel, env);
    assert.equal(edition.isolated, true);
    assert.equal(edition.customProfile, true);
    assert.equal(edition.root, path.join(appData, EDITIONS[channel].name));
    assert.equal(desktopEdition({ appData, packaged: false, env: { ...env, PROMETHEUS_SOURCE_EDITION: channel } }).root, edition.root);
    isolatePreviewEnvironment(edition, env);
    for (const key of ['PROMETHEUS_RUNTIME_DIR', 'PROMETHEUS_STORAGE_MIGRATION_AUTO', 'PROMETHEUS_GATEWAY_PORT', 'GATEWAY_PORT']) assert.equal(env[key], undefined);
    assert.equal(env.PROMETHEUS_DATA_DIR, edition.root);
    assert.equal(env.PROMETHEUS_WORKSPACE_DIR, path.join(edition.root, 'workspace'));
    assert.equal(env.PROMETHEUS_DISABLE_UPDATE_CHECK, '1');
    roots.add(edition.root); ids.add(edition.id);
  }
  assert.equal(roots.size, 3); assert.equal(ids.size, 3);
  const main = fromRepo('electron/main.js');
  assert.match(main, /isolatePreviewEnvironment\(EDITION, process.env\)[\s\S]*?const requestedGatewayPort/);
  assert.match(main, /app.setPath\('userData', ELECTRON_PROFILE_DIR\)[\s\S]*?app.requestSingleInstanceLock\(/);
  assert.match(main, /IS_PUBLIC_BUILD && !EDITION.isolated\) \{\s*try \{\s*autoUpdater = require/);
  assert.match(main, /isIsolated: EDITION.customProfile/);
  assert.match(main, /function synchronizeTailscaleFunnelTarget\(\) \{[^{}]*if \(EDITION.isolated\) return;/);
});

test('both preview configs validate against electron-builder and retain the public sandbox', async () => {
  const { validateConfiguration } = require('app-builder-lib/out/util/config/config');
  const base = yaml.load(fromRepo('electron-builder-public.yml'));
  for (const channel of ['dev', 'beta']) {
    const cfg = config(channel);
    await validateConfiguration(cfg, { isEnabled: false });
    assert.equal(cfg.publish, null);
    assert.equal(cfg.appId, packaged(channel).id);
    assert.equal(cfg.productName, packaged(channel).name);
    assert.equal(cfg.extraMetadata.prometheusEdition, channel);
    assert.equal(cfg.extraMetadata.prometheusBuild, 'public');
    assert.equal(cfg.extraMetadata.prometheusRevision, sha);
    assert.deepEqual(cfg.files, base.files);
    assert.deepEqual(cfg.extraResources, base.extraResources);
    assert.equal(cfg.npmRebuild, false);
    assert.equal(cfg.asar, false);
    assert.notEqual(cfg.directories.output, base.directories.output);
  }
  assert.equal(base.mac.forceCodeSigning, true);
  assert.equal(base.mac.notarize, true);
});

test('manual packaging only; no public publishing, secret access or unbounded target input', () => {
  const text = fromRepo('.github/workflows/desktop-preview.yml');
  const workflow = yaml.load(text);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.on.workflow_dispatch.inputs.package.default, false);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.edition.options, ['dev', 'beta']);
  assert.doesNotMatch(text, /secrets\.|pull_request_target|--publish(?![= ]never)/);
  const steps = workflow.jobs.native.steps;
  for (const step of steps.filter(s => s.run?.includes('electron-builder') || s.uses?.startsWith('actions/upload-artifact'))) {
    assert.match(step.if, /workflow_dispatch.*inputs.package/);
  }
  assert.equal(steps.find(s => s.uses?.startsWith('actions/upload-artifact')).with['retention-days'], 7);
  assert.equal(matrix('all').include.length, 3);
  assert.equal(matrix('windows-x64').include[0].runner, 'windows-2022', 'match the native helper toolchain');
  for (const key of workflow.on.workflow_dispatch.inputs.target.options.filter(x => x !== 'all')) assert.equal(matrix(key).include.length, 1);
  assert.throws(() => matrix('self-hosted'));
});

test('reject mismatched commits, leaked public feeds and workspace content in all three native layouts', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop preview '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const { platform, arch, target } of matrix('all').include) {
    const mac = platform === 'darwin';
    const out = path.join(temp, target);
    const bundle = mac ? path.join(out, arch === 'arm64' ? 'mac-arm64' : 'mac', 'Prometheus Dev.app') : path.join(out, 'win-unpacked');
    const resources = mac ? path.join(bundle, 'Contents', 'Resources') : path.join(bundle, 'resources');
    const put = (file, content = '') => {
      const full = path.join(resources, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };
    put('app/package.json', JSON.stringify(config('dev').extraMetadata));
    put('node/runtime.json', JSON.stringify({ platform, arch }));
    for (const f of ['app/electron/main.js', 'app/electron/desktop-edition.cjs', 'app/dist/cli/index.js', 'app/generated/public-web-ui/asset-manifest.json',
      'playwright-browsers/fixture', 'bundled-skills/fixture', mac ? 'node/node' : 'node/node.exe', mac ? 'prometheus-desktop-helper' : 'prometheus-desktop-helper.exe',
      mac ? '../MacOS/Prometheus Dev' : '../Prometheus Dev.exe']) put(f);
    const inspect = () => inspectPreview(out, 'dev', sha, platform, arch);
    assert.equal(inspect().bundle, bundle);
    assert.throws(() => inspectPreview(out, 'dev', 'b'.repeat(40), platform, arch));
    const feed = put('app-update.yml');
    assert.throws(inspect, /update feed/);
    fs.unlinkSync(feed);
    put('app/workspace/private.txt');
    assert.throws(inspect, /Private path/);
  }
});
