const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

module.exports = async function signWindowsRelease(configuration) {
  await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'windows-release-signature.ps1'), '-FilePath', configuration.path],
  { windowsHide: true, timeout: 180_000 });
};
