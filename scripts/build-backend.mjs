#!/usr/bin/env node
/**
 * `npm run build:backend`: prune stale dist/ output, compile with tsc, copy runtime
 * assets, compact and pack the modules, then mark dist/ as a completed build of the
 * current source tree.
 *
 * The whole pipeline runs under the dist/ build lock (electron/compiled-build-freshness.js):
 * a concurrent build of the same checkout is refused instead of interleaving its output,
 * and a failed or interrupted build never leaves a completion stamp, so source checkouts
 * keep launching the gateway through tsx until the next good build.
 *
 * `npm run build:backend:fast` (--fast) swaps tsc for scripts/transpile-backend.mjs: the same
 * modules without type checking, one file at a time, and only the changed ones after the first
 * run. It is for source checkouts, which otherwise run src/ through tsx at about twice the memory.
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

export function isFastBuild(args, ci = process.env.CI) {
  return !ci && args.length === 1 && args[0] === '--fast';
}
const args = isMain ? process.argv.slice(2) : [];
const fast = isFastBuild(args);

// Each step runs as `node <script> ...args` with the checkout as cwd, in order.
export const BACKEND_BUILD_STEPS = [
  ['scripts/prune-dist.js', '--quiet'],
  [...compilerArgs(fast ? [] : args), ...(process.env.PROM_BUILD_TIMINGS === '1' ? ['--diagnostics'] : [])],
  ['scripts/copy-creative-renderers.js'],
  ['scripts/copy-runtime-prompt-assets.js'],
  ['scripts/copy-extension-descriptors.js'],
  ['scripts/build-computer-executor.mjs'],
  // Comments and two-byte strings cost heap in every process; before the pack, which stores final bytes.
  ['scripts/compact-dist.mjs'],
  // Last: packs the final dist/ modules for fast gateway startup (src/boot/module-pack.ts).
  ['scripts/build-module-pack.js'],
];

export const FAST_BUILD_STEPS = BACKEND_BUILD_STEPS.map((step) => (path.basename(step[0]) === 'tsc' ? ['scripts/transpile-backend.mjs'] : step));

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
  process.exitCode = runBackendBuild(repoRoot, fast ? FAST_BUILD_STEPS : BACKEND_BUILD_STEPS);
}
