#!/usr/bin/env node
/**
 * `npm run build:backend`: prune stale dist/ output, compile with tsc, copy runtime
 * assets, then mark dist/ as a completed build of the current source tree.
 *
 * The whole pipeline runs under the dist/ build lock (electron/compiled-build-freshness.js):
 * a concurrent build of the same checkout is refused instead of interleaving its output,
 * and a failed or interrupted build never leaves a completion stamp, so source checkouts
 * keep launching the gateway through tsx until the next good build.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { acquireBuildLock, completeBuild, releaseBuildLock } = require('../electron/compiled-build-freshness.js');

// Explicit local opt-in only. CI and releases keep the repository compiler.
export function compilerArgs(args, ci = process.env.CI) {
  if (!args.length) return [require.resolve('typescript/bin/tsc')];
  if (args[0] !== '--ts7' || ci || args.length !== 2 || !path.isAbsolute(args[1])) {
    throw new Error('Local builds only: --ts7 requires the absolute path to the TypeScript 7.1.2 package directory.');
  }
  const pkg = require(path.join(args[1], 'package.json'));
  if (pkg.name !== 'typescript' || pkg.version !== '7.1.2') throw new Error('Expected typescript@7.1.2');
  // TS7 removed node10 resolution. Keep the CommonJS output and strict checks.
  return [path.join(args[1], 'bin', 'tsc'), '--moduleResolution', 'bundler'];
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

// Each step runs as `node <script> ...args` with the checkout as cwd, in order.
export const BACKEND_BUILD_STEPS = [
  ['scripts/prune-dist.js', '--quiet'],
  [...compilerArgs(isMain ? process.argv.slice(2) : []), ...(process.env.PROM_BUILD_TIMINGS === '1' ? ['--diagnostics'] : [])],
  ['scripts/copy-creative-renderers.js'],
  ['scripts/copy-runtime-prompt-assets.js'],
  ['scripts/copy-extension-descriptors.js'],
  ['scripts/build-computer-executor.mjs'],
  // Last: packs the final dist/ modules for fast gateway startup (src/boot/module-pack.ts).
  ['scripts/build-module-pack.js'],
];

/** Runs the steps while holding the build lock. Returns the process exit code. */
export function runBackendBuild(rootDir = repoRoot, steps = BACKEND_BUILD_STEPS) {
  let lock;
  try {
    lock = acquireBuildLock(rootDir);
  } catch (error) {
    console.error(`[build] ${error.message}`);
    return 1;
  }
  const release = () => releaseBuildLock(rootDir, lock);
  const onSignal = () => { release(); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let code = 0;
  try {
    for (const [script, ...args] of steps) {
      const run = spawnSync(process.execPath, [script, ...args], { cwd: rootDir, stdio: 'inherit' });
      if (run.status !== 0) {
        code = run.status ?? 1;
        console.error(`[build] ${path.basename(script)} failed (${run.status ?? run.signal}); dist/ is not marked as a completed build.`);
        break;
      }
    }
    if (code === 0 && !completeBuild(rootDir, lock)) {
      console.error('[build] Lost the dist/ build lock; dist/ is not marked as a completed build.');
      code = 1;
    }
  } finally {
    release();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  return code;
}

if (isMain) {
  process.exitCode = runBackendBuild();
}
