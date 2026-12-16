// Local release operator fallback. Never rebuild or overwrite an existing release.
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { version } = require('../package.json');
const repo = 'XposeMarket/prometheus-releases';
const root = path.join(__dirname, '..');
const dir = path.join(root, 'release-public');
const tag = `v${version}`;
const installer = `Prometheus-Setup-${version}.exe`;
const files = [installer, `${installer}.blockmap`, 'latest.yml', 'beta.yml', 'rc.yml'];
async function digest(file) {
  const hash = createHash('sha256');
  for await (const part of fs.createReadStream(file)) hash.update(part);
  return `sha256:${hash.digest('hex')}`;
}
function run(cmd, args) { return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', windowsHide: true }); }
async function publishVerified(exec = run, hash = digest, exists = fs.existsSync) {
  const git = args => exec('git', args).trim();
  if (git(['rev-parse', `refs/tags/${tag}^{commit}`]) !== git(['rev-parse', 'HEAD']) || git(['status', '--porcelain', '--untracked-files=normal'])) throw Error('Release requires the clean, reviewed version tag.');
  exec(process.execPath, [path.join(__dirname, 'release-manifests.mjs'), dir, tag]);
  const expected = await Promise.all(files.map(file => hash(path.join(dir, file))));
  const gh = args => exec('gh', ['release', ...args, '--repo', repo]);
  const flags = version.includes('-') ? ['--prerelease', '--latest=false'] : ['--latest'];
  const changelog = path.join(root, 'CHANGELOG.md');
  const notes = exists(changelog) ? ['--notes-file', changelog] : ['--notes', `Public Windows release ${tag}.`];
  gh(['create', tag, '--draft', '--title', tag, ...notes, ...flags]);
  gh(['upload', tag, ...files.map(file => path.join(dir, file))]);
  const release = JSON.parse(gh(['view', tag, '--json', 'tagName,isDraft,assets']));
  if (release.tagName !== tag || release.isDraft !== true || !files.every((file, i) => release.assets?.some(asset => asset.name === file && asset.state === 'uploaded' && asset.digest === expected[i]))) throw Error('Verified Windows artifacts were not all published to the draft; leaving it unpublished.');
  gh(['edit', tag, '--draft=false', ...flags]);
}
module.exports = { publishVerified };
if (require.main === module) publishVerified().catch(error => { console.error(error.message); process.exitCode = 1; });
