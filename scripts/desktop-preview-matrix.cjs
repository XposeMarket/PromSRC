'use strict';

const targets = [
  { target: 'mac-intel', runner: 'macos-15-intel', platform: 'darwin', arch: 'x64' },
  { target: 'mac-arm64', runner: 'macos-15', platform: 'darwin', arch: 'arm64' },
  { target: 'windows-x64', runner: 'windows-latest', platform: 'win32', arch: 'x64' },
];

function matrix(target) {
  const include = targets.filter(item => target === 'all' || item.target === target);
  if (!include.length) throw new Error('Unsupported native target');
  return { include };
}

if (require.main === module) console.log(`matrix=${JSON.stringify(matrix(process.env.PREVIEW_TARGET))}`);
module.exports = { matrix };
