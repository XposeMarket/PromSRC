'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const yaml = require('js-yaml');

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function requirePath(target, label) {
  if (!fs.existsSync(target)) throw new Error(`Missing ${label}: ${target}`);
  return target;
}

function runCommand(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function findApp(releaseDir, arch) {
  const apps = [];
  const visit = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name === 'Prometheus.app') apps.push(full);
      else if (entry.isDirectory() && !entry.name.endsWith('.app')) visit(full);
    }
  };
  visit(releaseDir);
  const archNamed = apps.find((appPath) => path.relative(releaseDir, appPath).includes('arm64') === (arch === 'arm64'));
  return archNamed || apps[0];
}

function verifyArtifacts(releaseDir, version, arch) {
  const stem = `Prometheus-${version}-mac-${arch}`;
  requirePath(path.join(releaseDir, `${stem}.dmg`), 'DMG artifact');
  requirePath(path.join(releaseDir, `${stem}.zip`), 'ZIP updater artifact');

  // Match release-manifests.mjs before it publishes the channel aliases.
  const channel = /-(beta|rc)\./.exec(version)?.[1] || 'latest';
  const source = path.join(releaseDir, `${channel}-mac.yml`);
  const metadata = fs.existsSync(source) ? source : path.join(releaseDir, 'latest-mac.yml');
  const manifest = yaml.load(fs.readFileSync(requirePath(metadata, 'Mac updater metadata'), 'utf8'));
  if (manifest?.version !== version || !Array.isArray(manifest.files)
      || !manifest.files.some((file) => decodeURIComponent(file.url) === `${stem}.zip`)) {
    throw new Error(`${metadata} does not describe ${stem}.zip for version ${version}.`);
  }
}

function nativeBinaries(moduleRoot, arch) {
  return walk(moduleRoot).filter((file) => {
    if (!/\.(?:node|dylib)$/i.test(file)) return false;
    // node-pty and ONNX ship multiple platforms side by side. Only exclude
    // explicitly foreign prebuilds; unqualified builds must still match.
    const [dir, tag, platform, cpu] = path.relative(moduleRoot, file).split(path.sep);
    if (dir === 'prebuilds') return tag === `darwin-${arch}`;
    if (dir === 'bin' && /^napi-v\d+$/.test(tag)) return platform === 'darwin' && cpu === arch;
    return true;
  });
}

function findChromium(browsers, arch) {
  const revisions = fs.readdirSync(browsers, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('chromium-'));
  for (const [folder, name] of [
    [`chrome-mac-${arch}`, 'Google Chrome for Testing'],
    ['chrome-mac', 'Chromium'],
  ]) {
    for (const revision of revisions) {
      const binary = path.join(browsers, revision.name, folder, `${name}.app`, 'Contents', 'MacOS', name);
      if (fs.existsSync(binary)) return binary;
    }
  }
  throw new Error(`Bundled Playwright Chrome for Testing or Chromium executable was not found for ${arch}.`);
}

function verifyMacRelease({ releaseDir, version, arch, run = runCommand }) {
  if (!['arm64', 'x64'].includes(arch)) throw new Error(`Unsupported Mac architecture: ${arch}`);
  const machArch = arch === 'x64' ? 'x86_64' : 'arm64';
  function assertMachArchitecture(target, label) {
    // Inspect the actual slices, not the filename (which can itself contain "arm64").
    const slices = run('/usr/bin/lipo', ['-archs', target]).trim().split(/\s+/);
    if (!slices.includes(machArch)) {
      throw new Error(`${label} is missing ${machArch}: ${target} (${slices.join(', ')})`);
    }
  }

  const appPath = requirePath(findApp(releaseDir, arch) || '', 'unpacked Prometheus.app');
  const resources = path.join(appPath, 'Contents', 'Resources');
  // Public builds use asar: false. The gateway runs on Node, not Electron.
  const appDir = requirePath(path.join(resources, 'app'), 'public app directory');
  const packaged = JSON.parse(fs.readFileSync(requirePath(path.join(appDir, 'package.json'), 'app package.json'), 'utf8'));
  if (packaged.prometheusBuild !== 'public' || packaged.version !== version) {
    throw new Error(`Expected a public app at version ${version}: ${appDir}`);
  }
  const modules = requirePath(path.join(appDir, 'node_modules'), 'app/node_modules');
  const node = requirePath(path.join(resources, 'node', 'node'), 'bundled gateway Node');
  const helper = requirePath(path.join(resources, 'prometheus-desktop-helper'), 'macOS desktop helper');
  const browsers = requirePath(path.join(resources, 'playwright-browsers'), 'bundled Playwright browsers');
  requirePath(path.join(resources, 'bundled-skills'), 'bundled skills');

  verifyArtifacts(releaseDir, version, arch);

  // Verify the bundle before executing anything from it.
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  if (process.env.PROMETHEUS_REQUIRE_MAC_SIGNING === '1') {
    const details = run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath]);
    if (!/Authority=Developer ID Application:/m.test(details)) {
      throw new Error('Prometheus.app is not signed with a Developer ID Application certificate.');
    }
    run('/usr/sbin/spctl', ['--assess', '--verbose=2', '--type', 'execute', appPath]);
    run('/usr/bin/xcrun', ['stapler', 'validate', appPath]);
  }

  assertMachArchitecture(path.join(appPath, 'Contents', 'MacOS', 'Prometheus'), 'Electron executable');
  assertMachArchitecture(helper, 'desktop helper');
  assertMachArchitecture(node, 'bundled gateway Node');

  const ping = run(helper, [], {
    input: '{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}\n',
  });
  const response = JSON.parse(ping.trim().split(/\r?\n/).find((line) => line.trim().startsWith('{')) || '{}');
  if (response?.result?.pong !== true) throw new Error(`Desktop helper ping failed: ${ping.trim()}`);

  for (const moduleName of ['better-sqlite3', 'node-pty', 'onnxruntime-node']) {
    const moduleRoot = requirePath(path.join(modules, moduleName), `${moduleName} module`);
    const binaries = nativeBinaries(moduleRoot, arch);
    if (!binaries.some((file) => file.endsWith('.node'))) {
      throw new Error(`${moduleName} has no native addon for darwin-${arch}.`);
    }
    for (const binary of binaries) assertMachArchitecture(binary, `${moduleName} native binary`);
  }

  // A matching CPU isn't sufficient: load the packaged addon on the gateway's ABI.
  // A relative require prevents falling back to the checkout's node_modules.
  const sqlite = run(node, ['-e', `
    const Database = require('./node_modules/better-sqlite3');
    const db = new Database(':memory:');
    try { console.log(process.arch, db.prepare('SELECT 1 AS ok').get().ok); }
    finally { db.close(); }
  `], { cwd: appDir });
  if (!sqlite.split(/\r?\n/).includes(`${arch} 1`)) {
    throw new Error(`Bundled Node failed the ${arch} better-sqlite3 probe: ${sqlite.trim()}`);
  }

  assertMachArchitecture(findChromium(browsers, arch), 'Playwright Chromium');
  for (const name of ['ffmpeg', 'ffprobe']) {
    const binary = requirePath(path.join(modules, `@${name}-installer`, `darwin-${arch}`, name), `${name} executable`);
    assertMachArchitecture(binary, name);
    run(binary, ['-version']);
  }
  return appDir;
}

module.exports = { verifyMacRelease };

if (require.main === module) {
  if (process.platform !== 'darwin') throw new Error('Mac release verification must run on macOS.');
  const arch = process.argv.find((arg) => arg.startsWith('--arch='))?.slice('--arch='.length) ?? process.arch;
  const appDir = verifyMacRelease({
    releaseDir: path.join(__dirname, '..', 'release-public'),
    version: require('../package.json').version,
    arch,
  });
  console.log(`[verify-macos-release] OK: ${arch} app, gateway Node/SQLite, native dependencies, helper, updater ZIP, and DMG`);
  console.log(`[verify-macos-release] app: ${appDir}`);
}
