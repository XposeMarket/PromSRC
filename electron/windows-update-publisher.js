const path = require('node:path');
const { promisify } = require('node:util');
const runFile = promisify(require('node:child_process').execFile);
// Never interpolate filenames or certificate data into PowerShell source.
const query = "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:PROM_UPDATE_CANDIDATE; if ($s.Status -ne 'Valid' -or -not $s.TimeStamperCertificate -or -not $s.SignerCertificate) {throw 'Invalid release signature'}; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ConvertTo-Json -Compress -InputObject $s.SignerCertificate.Subject";
async function verifyWindowsPublisher(publishers, candidate, run = runFile) {
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', query], { env: { ...process.env, PROM_UPDATE_CANDIDATE: candidate }, windowsHide: true, timeout: 30000, maxBuffer: 65536 });
  const subject = JSON.parse(stdout);
  if (typeof subject !== 'string' || !subject || !publishers.includes(subject)) throw new Error('Downloaded release publisher verification failed.');
}
module.exports = { verifyWindowsPublisher };
