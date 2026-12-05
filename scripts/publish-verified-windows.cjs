// build:public verifies these exact outputs; never package a second installer.
const path = require('node:path');
const { version } = require('../package.json');
async function publishVerified(upload = require('electron-builder/out/publish').publishArtifactsWithOptions) {
  const root = path.join(__dirname, '..');
  const installer = path.join(root, 'release-public', `Prometheus-Setup-${version}.exe`);
  const files = [installer, `${installer}.blockmap`, path.join(root, 'release-public', 'latest.yml')];
  const completed = await upload(files.map(file => ({ file, arch: null })), version, path.join(root, 'electron-builder-public-win.cjs'));
  if (!Array.isArray(completed) || completed.length !== files.length) throw new Error('Verified Windows artifacts were not all published.');
}
module.exports = { publishVerified };
if (require.main === module) publishVerified().catch(error => { console.error(error.message); process.exitCode = 1; });
