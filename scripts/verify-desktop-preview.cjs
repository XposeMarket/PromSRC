'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { EDITIONS } = require('../electron/desktop-edition.cjs');

function inspectPreview(out, channel, sha, platform, arch) {
  assert.ok(['dev', 'beta'].includes(channel), 'Preview edition required');
  assert.match(sha, /^[a-f0-9]{40}$/);
  const { name, id } = EDITIONS[channel];
  const mac = platform === 'darwin';
  assert.ok(mac ? ['arm64', 'x64'].includes(arch) : platform === 'win32' && arch === 'x64');
  const folder = mac ? (arch === 'arm64' ? 'mac-arm64' : 'mac') : 'win-unpacked';
  const bundle = mac ? path.join(out, folder, name + '.app') : path.join(out, folder);
  const resources = mac ? path.join(bundle, 'Contents', 'Resources') : path.join(bundle, 'resources');
  const app = path.join(resources, 'app');
  const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const pkg = json(path.join(app, 'package.json'));
  assert.equal(pkg.prometheusEdition, channel);
  assert.equal(pkg.prometheusRevision, sha);
  assert.equal(pkg.prometheusBuild, 'public');
  assert.equal(pkg.productName, name);
  const runtime = json(path.join(resources, 'node', 'runtime.json'));
  assert.equal(runtime.arch, arch);
  assert.equal(runtime.platform, platform);
  const node = path.join(resources, 'node', mac ? 'node' : 'node.exe');
  const exe = mac ? path.join(bundle, 'Contents', 'MacOS', name) : path.join(bundle, name + '.exe');
  for (const file of [node, exe, path.join(resources, 'prometheus-desktop-helper' + (mac ? '' : '.exe')),
    ...['electron/main.js', 'electron/desktop-edition.cjs', 'dist/cli/index.js', 'generated/public-web-ui/asset-manifest.json'].map(f => path.join(app, f))]) {
    assert.ok(fs.statSync(file).isFile(), `Not a file: ${file}`);
  }
  for (const dir of ['playwright-browsers', 'bundled-skills']) {
    assert.ok(fs.readdirSync(path.join(resources, dir)).length, `Empty ${dir}`);
  }
  for (const file of ['.env', '.git', '.prometheus', 'src', 'workspace', 'dist/tools/source-access.js']) {
    assert.ok(!fs.existsSync(path.join(app, file)), `Private path packaged: ${file}`);
  }
  assert.ok(!fs.existsSync(path.join(resources, 'app-update.yml')), 'Preview has a public update feed');
  return { bundle, resources, app, node, name, id, version: pkg.version };
}

async function main() {
  const { PREVIEW_EDITION: edition, GITHUB_SHA: sha, PREVIEW_PLATFORM: platform, PREVIEW_ARCH: arch } = process.env;
  assert.equal(process.platform, platform);
  assert.equal(process.arch, arch);
  const root = path.resolve(__dirname, '..', 'release-preview');
  const preview = inspectPreview(path.join(root, edition), edition, sha, platform, arch);
  const { bundle, node, app, id, version } = preview;
  const run = (bin, args, options = {}) => execFileSync(bin, args, { encoding: 'utf8', timeout: 240000, ...options });
  // Resolve from the packaged directory, never the checkout's node_modules.
  const probe = run(node, ['-e', `
    const Database = require(process.argv[1]);
    const db = new Database(':memory:');
    try { console.log([process.platform, process.arch, db.prepare('SELECT 1').pluck().get()].join('/')); }
    finally { db.close(); }
  `, path.join(app, 'node_modules', 'better-sqlite3')], { cwd: app });
  assert.equal(probe.trim(), `${platform}/${arch}/1`);
  const dest = path.join(root, 'artifacts');
  fs.mkdirSync(dest, { recursive: true });
  const filename = `Prometheus-${edition}-${platform}-${arch}-${sha.slice(0, 12)}.zip`;
  const archive = path.join(dest, filename);
  if (platform === 'darwin') {
    const plist = path.join(bundle, 'Contents', 'Info.plist');
    assert.equal(run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist]).trim(), id);
    // Internal test build only. Ad hoc signing is not Developer ID or notarization.
    run('codesign', ['--force', '--deep', '--sign', '-', bundle]);
    run('codesign', ['--verify', '--deep', '--strict', bundle]);
    run('ditto', ['-c', '-k', '--keepParent', bundle, archive], { timeout: 600000 });
  } else {
    run('7z', ['a', '-tzip', '-mx=3', '-bso0', archive, '.'], { cwd: bundle, timeout: 600000 });
  }
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) digest.update(chunk);
  const evidence = { edition, id, version, sha, platform, arch, filename, sha256: digest.digest('hex'), publicRelease: false };
  fs.writeFileSync(path.join(dest, 'build.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(evidence);
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { inspectPreview };
