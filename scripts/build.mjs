#!/usr/bin/env node
// `npm run build`: compile the backend and sync the public web UI at the same time.
// The halves write disjoint outputs (backend: dist/; web: generated/public-web-ui and
// web-ui/src/vendor/thinking-orb.js) and neither reads the other's output, so running
// them concurrently produces the same files as `npm run build:serial` in less time.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
// Only flatten the known build graph. Custom commands and npm lifecycle hooks
// must keep their original ordering and environment.
const web = {
  'build:web': 'npm run sync:web-ui',
  'sync:web-ui': 'npm run build:thinking-orb && node scripts/prepare-public-build.js --web-only && npm run check:web-ui',
  'build:thinking-orb': 'node scripts/build-thinking-orb.mjs',
  'check:web-ui': 'node scripts/check-public-web-ui-sync.js && node scripts/check-web-ui-names.mjs && npm run test:theme-tokens',
  'test:theme-tokens': 'node scripts/test-theme-tokens.mjs && node scripts/test-mobile-theme-tone-parity.mjs',
};
const standard = (name, command) => scripts[name] === command && !scripts['pre'+name] && !scripts['post'+name];

function spawnNpmScript(script) {
  const options = { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
  const npmCli = process.env.npm_execpath;
  // Under `npm run`, npm_execpath is npm's JS entry: run it with this Node, no shell needed.
  if (npmCli && /\.[cm]?js$/i.test(npmCli)) return spawn(process.execPath, [npmCli, 'run', '-s', script], options);
  if (process.platform === 'win32') return spawn('npm.cmd', ['run', '-s', script], { ...options, shell: true });
  return spawn('npm', ['run', '-s', script], options);
}

function forward(stream, target, label) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) target.write(`[${label}] ${line}\n`);
  });
  stream.on('end', () => { if (pending) target.write(`[${label}] ${pending}\n`); });
}

function run({ label, script, args }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (code, detail) => {
      if (settled) return;
      settled = true;
      resolve({ label, script, code, detail, seconds: (Date.now() - started) / 1000 });
    };
    const child = args ? spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) : spawnNpmScript(script);
    forward(child.stdout, process.stdout, label);
    forward(child.stderr, process.stderr, label);
    child.on('error', (error) => done(1, error.message));
    child.on('close', (code, signal) => done(signal ? 1 : (code ?? 1), signal ? `terminated by ${signal}` : ''));
  });
}

async function buildWeb() {
  if (availableParallelism() < 6 || freemem() < 4 * 1024 ** 3 ||
      !Object.entries(web).every(([name, command]) => standard(name, command))) {
    return run({ label: 'web', script: 'build:web' });
  }
  const start = Date.now();
  async function series(...steps) {
    for (const args of steps) {
      const result = await run({ label: 'web', script: 'build:web', args });
      if (result.code) {
        console.error('[build] Web step failed:', args[0], 'exit', result.code);
        return result;
      }
    }
  }
  const orb = await series(['scripts/build-thinking-orb.mjs']);
  if (orb) return orb;
  // Names and themes only read source files. The sync check needs the generated bundle.
  const results = await Promise.all([
    series(['scripts/prepare-public-build.js', '--web-only'], ['scripts/check-public-web-ui-sync.js']),
    series(['scripts/check-web-ui-names.mjs'], ['scripts/test-theme-tokens.mjs'], ['scripts/test-mobile-theme-tone-parity.mjs']),
  ]);
  return { label: 'web', script: 'build:web', code: 0, ...results.find(Boolean), seconds: (Date.now() - start) / 1000 };
}

const backendArgs = ['scripts/build-backend.mjs'];
if (process.argv.length > 2) {
  if (process.argv[2] !== '--ts7' || process.argv.length !== 4) throw new Error('Usage: npm run build -- --ts7 <absolute-package-path>');
  if (!standard('build:backend', 'node scripts/build-backend.mjs')) throw new Error('Custom backend scripts require the standard npm build.');
  backendArgs.push(...process.argv.slice(2));
}
const started = Date.now();
const results = await Promise.all([
  run({ label: 'backend', script: 'build:backend', args: standard('build:backend', 'node scripts/build-backend.mjs') ? backendArgs : undefined }),
  buildWeb(),
]);
for (const result of results) {
  const status = result.code === 0 ? 'ok' : `FAILED (npm run ${result.script}: exit ${result.code}${result.detail ? `, ${result.detail}` : ''})`;
  console.log(`[build] ${result.label}: ${status} in ${result.seconds.toFixed(1)}s`);
}
console.log(`[build] total ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exitCode = results.every((result) => result.code === 0) ? 0 : 1;
