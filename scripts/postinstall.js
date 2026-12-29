/**
 * scripts/postinstall.js
 *
 * Runs automatically after `npm install` via the "postinstall" package.json hook.
 * Also called explicitly by the Electron first-run setup in main.js.
 *
 * Ensures all document skill runtime dependencies are installed:
 *   mammoth   — DOCX reading
 *   docx      — DOCX writing
 *   pdf-parse — PDF text extraction
 *   xlsx      — Excel read/write (SheetJS)
 *
 * playwright and tesseract.js are already in package.json dependencies
 * and will be installed by the normal `npm install` — no action needed here.
 *
 * Safe to run multiple times — checks before installing.
 */

'use strict';

const { execSync } = require('child_process');
const path = require('path');
const fs   = require('fs');

const ROOT     = path.join(__dirname, '..');
const NM       = path.join(ROOT, 'node_modules');
const PACKAGES = ['mammoth', 'docx', 'pdf-parse', 'xlsx'];

const green  = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const red    = (s) => `\x1b[31m${s}\x1b[0m`;
const dim    = (s) => `\x1b[2m${s}\x1b[0m`;

function isInstalled(pkg) {
  try {
    require.resolve(path.join(NM, pkg, 'package.json'));
    return true;
  } catch {
    return false;
  }
}

function installPackage(pkg) {
  // First attempt with offline cache preference (faster for subsequent installs)
  try {
    execSync(`npm install ${pkg} --save --prefer-offline --no-audit --no-fund`, {
      cwd: ROOT, stdio: 'pipe',
    });
    return true;
  } catch {
    // Second attempt — full network install
    try {
      execSync(`npm install ${pkg} --save --no-audit --no-fund`, {
        cwd: ROOT, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }
}

function patchHyperframesEsm() {
  // @hyperframes/core 0.5.x ships extensionless ESM imports; patch in place
  // so .mjs scripts and ESM consumers can load it. Idempotent.
  try {
    const { execSync } = require('child_process');
    execSync('node scripts/patch-hyperframes-esm.mjs', { stdio: 'ignore' });
  } catch {
    /* best-effort; gateway is CJS so this is only needed for ESM consumers */
  }
}

function run() {
  console.log('\n' + dim('─'.repeat(52)));
  console.log('  Prometheus — document skill dependency check');
  console.log(dim('─'.repeat(52)));
  patchHyperframesEsm();

  const missing = PACKAGES.filter(p => !isInstalled(p));
  const present = PACKAGES.filter(p =>  isInstalled(p));

  present.forEach(p => console.log(`  ${green('✓')} ${p}`));

  if (!missing.length) {
    console.log(`\n  ${green('All document skill packages present.')}`);
    console.log(dim('─'.repeat(52)) + '\n');
    return;
  }

  console.log(`\n  ${yellow('Installing:')} ${missing.join(', ')}`);
  console.log(dim('  (runs once — subsequent launches are instant)\n'));

  const failed = [];
  for (const pkg of missing) {
    process.stdout.write(`  Installing ${pkg}...`);
    if (installPackage(pkg)) {
      console.log(` ${green('done')}`);
    } else {
      console.log(` ${red('FAILED')}`);
      failed.push(pkg);
    }
  }

  if (failed.length) {
    console.warn(`\n  ${yellow('Warning:')} could not install: ${failed.join(', ')}`);
    console.warn('  Fix manually: npm install ' + failed.join(' '));
  } else {
    console.log(`\n  ${green('All packages installed.')}`);
  }

  console.log(dim('─'.repeat(52)) + '\n');
}

run();
// This is a separate, locked dependency tree, never a rewrite of root node_modules.
// Do not run the upstream installer (the CPU binding ships in the tarball).
if (process.platform === 'darwin' && process.arch === 'x64') {
  try {
    require('./intel-mac-onnx/runtime.cjs').install();
  } catch (error) {
    // Image extraction is optional for source users. Packaging must fail closed.
    console.warn('[intel-mac-onnx] Local image extraction unavailable. Retry: node scripts/intel-mac-onnx/runtime.cjs');
  }
}
ensurePublicWebUi();

// generated/public-web-ui is untracked build output. A fresh clone has none, and the
// gateway falls back to it for vendor assets, so build it once when it is missing.
// Packaged installs ship it prebuilt, so this is a no-op there. Never fails install.
function ensurePublicWebUi() {
  const index = path.join(ROOT, 'generated', 'public-web-ui', 'index.html');
  if (fs.existsSync(index)) return;
  if (!fs.existsSync(path.join(ROOT, 'web-ui', 'index.html'))) return;
  if (!fs.existsSync(path.join(ROOT, 'scripts', 'prepare-public-build.js'))) return;
  console.log(dim('  Building web UI bundle (generated/public-web-ui)...'));
  try {
    execSync('npm run -s prepare:public-web', { cwd: ROOT, stdio: 'inherit' });
  } catch (error) {
    console.warn(`  ${yellow('Warning:')} web UI bundle build failed. Run: npm run sync:web-ui`);
  }
}
