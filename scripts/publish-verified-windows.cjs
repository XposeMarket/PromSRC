// The build:public prerequisite verifies these exact outputs. Never package a second installer.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { version } = require('../package.json');
const installer = `release-public/Prometheus-Setup-${version}.exe`;
execFileSync(process.execPath, [require.resolve('electron-builder/cli.js'), 'publish', '--config', 'electron-builder-public-win.cjs', '--version', version, '--files', installer, `${installer}.blockmap`, 'release-public/latest.yml'], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
