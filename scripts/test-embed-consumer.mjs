#!/usr/bin/env node
// Verify the public export from an installed npm tarball, never a source junction.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-embed-packed-'));
// Phase timings make the slowest CI regression's cost visible in the log.
let lapStart = Date.now();
const lap = (label) => { const now = Date.now(); console.log(`[embed-consumer] ${label}: ${((now - lapStart) / 1000).toFixed(1)}s`); lapStart = now; };
function npm(args, cwd) {
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd, encoding: 'utf8', timeout: 300_000, shell: process.platform === 'win32',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
  });
  if (result.status !== 0) {
    const detail = String(result.error || result.stderr || result.stdout);
    // The cache may have an older version list even when the package is published.
    // Only retry that specific online-install failure, and never change offline mode.
    if (args[0] === 'install' && args.includes('--prefer-offline') &&
        /\bETARGET\b|No matching version found for/i.test(detail)) {
      console.warn('[embed-consumer] Cached metadata missed a version; revalidating once.');
      return npm(args.map(flag => flag === '--prefer-offline' ? '--prefer-online' : flag), cwd);
    }
    if (process.env.GITHUB_ACTIONS === 'true') console.error(`::error title=Packed consumer install::${detail.slice(-6000).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
    throw new Error(`npm ${args.join(' ')} failed: ${detail}`);
  }
  return result.stdout;
}
const installFlags = [...(process.argv.includes('--online-install') ? ['--prefer-offline'] : ['--offline']), '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'];
// Fetches and unpacks the registry dependencies while npm packs. The real install below still resolves
// everything from the tarball's own package.json (no lockfile is left) and removes what it does not ask for.
function unpackDependencies() {
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  const registry = Object.fromEntries(Object.entries(dependencies).filter(([, range]) => !range.startsWith('file:')));
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ private: true, dependencies: registry }));
  return new Promise((resolve) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-package-lock', ...installFlags], { cwd: project, stdio: 'ignore', shell: process.platform === 'win32', env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } });
    child.on('error', resolve);
    child.on('close', resolve); // a failure only leaves the real install more to do
  });
}
try {
  if (!fs.existsSync(path.join(repo, 'dist/embed/index.js'))) throw new Error('Run npm run build:backend first');
  const unpacked = process.argv.includes('--online-install') ? unpackDependencies() : null;
  const packed = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', project], repo));
  await unpacked;
  for (const file of ['index.mjs', 'package.json']) fs.copyFileSync(path.join(repo, 'examples/embed-consumer', file), path.join(project, file));
  const tarball = path.join(project, packed[0].filename);
  if (!packed[0].files.some(file => file.path === 'dist/embed/index.js')) throw new Error('Packed public embedding export is missing');
  lap('npm pack');
  if (process.argv.includes('--shared-dependencies')) {
    // Explicit cache-independent diagnostic: real packed bytes, host dependency tree.
    // This is not evidence of an independent npm dependency installation.
    const target = path.join(project, 'node_modules/prometheus');
    fs.mkdirSync(target, { recursive: true });
    const unpack = spawnSync('tar', ['-xzf', tarball, '--strip-components=1', '-C', target], { encoding: 'utf8', timeout: 120_000 });
    if (unpack.status !== 0) throw new Error(`Tar extraction failed: ${unpack.error || unpack.stderr}`);
  } else {
    // --online-install: the registry serves anything the npm cache lacks, but cached package metadata is
    // used without revalidating each of the ~1,400 packages (--prefer-online did that and cost ~60 s in CI).
    npm(['install', ...installFlags, tarball], project);
    lap('npm install (independent consumer)');
    // node-pty ships a Windows binary, but Unix requires its native lifecycle
    // build. Keep general install scripts disabled and build this dependency
    // explicitly in the isolated consumer, as the CI checkout does.
    if (process.platform !== 'win32') { npm(['rebuild', 'node-pty'], project); lap('npm rebuild node-pty'); }
  }
  const installed = path.join(project, 'node_modules/prometheus');
  if (fs.lstatSync(installed).isSymbolicLink()) throw new Error('Expected installed package, not source link');
  const run = spawnSync(process.execPath, ['index.mjs'], {
    cwd: project, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, NODE_ENV: 'production', ...(process.argv.includes('--shared-dependencies') ? { NODE_PATH: path.join(repo, 'node_modules') } : {}) },
  });
  process.stdout.write(run.stdout || '');
  lap('consumer run');
  if (run.status !== 0 || !/embed-consumer: ok/.test(run.stdout || '')) {
    const detail = String(run.error || run.stderr || run.status);
    if (process.env.GITHUB_ACTIONS === 'true') console.error(`::error title=Packed consumer runtime::${detail.slice(0, 6000).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
    throw new Error(`Consumer failed: ${detail}`);
  }
  console.log(`packed consumer: PASS (${packed[0].filename}; ${process.argv.includes('--shared-dependencies') ? 'shared external dependencies (not independent install)' : process.argv.includes('--online-install') ? 'registry-assisted install; runtime network denied' : 'offline install'}; public export; no source link)`);
} finally {
  // GitHub runners are discarded after the job; deleting the consumer's ~1 GB node_modules there took ~10 s.
  if (process.env.GITHUB_ACTIONS !== 'true') {
    try { fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}
