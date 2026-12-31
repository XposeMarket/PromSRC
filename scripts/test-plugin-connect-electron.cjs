'use strict';
// Isolated development-Electron test; never launches the product app or a live profile.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const base = path.join(root, '.pr', 'native-fixture');
const resultPath = path.join(base, 'results.json');
const synthetic = 'PR852_SYNTHETIC_NOT_A_CREDENTIAL';
if (!process.versions.electron) {
  fs.mkdirSync(base, { recursive: true });
  const profile = fs.mkdtempSync(path.join(base, 'profile-'));
  const binary = require('electron');
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env, PR852_NATIVE_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const runs = [];
  for (const mode of ['exercise', 'decrypt']) {
    const child = spawnSync(binary, [__filename, '--native-mode=' + mode], { cwd: root, env, timeout: 60000, encoding: 'utf8' });
    runs.push({ mode, status: child.status, signal: child.signal, error: child.error?.message, stdout: child.stdout, stderr: child.stderr });
    if (child.status !== 0) break;
  }
  const report = { timestamp: new Date().toISOString(), binary, profile, packagedArtifact: 'Not established: this is a development Electron executable and explicit test entrypoint.', runs, exercise: read('exercise.json'), decrypt: read('decrypt.json') };
  function read(name) { try { return JSON.parse(fs.readFileSync(path.join(profile, name), 'utf8')); } catch { return null; } }
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = runs.length === 2 && runs.every(r => r.status === 0) ? 0 : 1;
} else {
  const { app, safeStorage } = require('electron');
  const profile = process.env.PR852_NATIVE_PROFILE;
  assert(profile && path.resolve(profile).startsWith(base + path.sep), 'fixture-only profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', path.join(profile, 'session'));
  app.setPath('crashDumps', path.join(profile, 'crashes'));
  app.setAppLogsPath(path.join(profile, 'logs'));
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  const mode = process.argv.find(a => a.startsWith('--native-mode='))?.split('=')[1];
  const checks = [];
  const pass = label => checks.push(label);
  const deadline = setTimeout(() => { console.error('Native test deadline exceeded'); app.exit(2); }, 45000);
  app.whenReady().then(async () => {
    assert.equal(app.isPackaged, false); pass('explicit development harness, not packaged app');
    assert.equal(safeStorage.isEncryptionAvailable(), true); pass('actual Electron safeStorage encryption available');
    const cipherPath = path.join(profile, 'synthetic.enc');
    if (mode === 'decrypt') {
      assert.equal(safeStorage.decryptString(fs.readFileSync(cipherPath)), synthetic);
      pass('persisted synthetic ciphertext decrypts in a fresh Electron process');
    } else {
      const cipher = safeStorage.encryptString(synthetic);
      assert(Buffer.isBuffer(cipher)); assert(!cipher.includes(Buffer.from(synthetic)));
      assert.equal(safeStorage.decryptString(cipher), synthetic);
      fs.writeFileSync(cipherPath, cipher);
      pass('actual OS-backed encrypt/decrypt roundtrip; ciphertext excludes plaintext');
      assert.throws(() => safeStorage.decryptString(Buffer.from('invalid synthetic ciphertext')));
      pass('invalid ciphertext rejected');
      const { createProtectedEntryLock } = require(path.join(root, 'electron', 'protected-entry-lock.js'));
      const owner = 'PR852_SYNTHETIC_OWNER_TOKEN_ONLY';
      const locks = []; let acceptLock = true;
      // No gateway, socket or live endpoint: only the transport boundary is stubbed.
      global.fetch = async (url, opts) => {
        assert.equal(url, 'https://native-fixture.invalid/api/owner-consent/lock');
        const lock = JSON.parse(opts.body);
        const key = crypto.createHmac('sha256', owner).update('prometheus-owner-consent-v1').digest();
        assert.equal(lock.mac, crypto.createHmac('sha256', key).update(`lock|${lock.active ? 1 : 0}|${lock.ts}`).digest('hex'));
        if (locks.length) assert(lock.ts > locks.at(-1).ts);
        locks.push(lock); return { ok: acceptLock };
      };
      const withDesktopToolsPaused = createProtectedEntryLock({ app, ownerToken: owner, getGatewayUrl: () => 'https://native-fixture.invalid' });
      let opened = 0;
      const open = () => withDesktopToolsPaused(async () => { opened++; assert.equal(locks.at(-1).active, true); return 'typed'; });
      acceptLock = false;
      await assert.rejects(open(), /unavailable/); assert.equal(opened, 0); pass('a refused lock opens no form');
      acceptLock = true;
      const first = open();
      await assert.rejects(open(), /already open/); pass('only one form at a time');
      assert.equal(await first, 'typed'); assert.equal(locks.at(-1).active, false);
      await assert.rejects(withDesktopToolsPaused(async () => { throw new Error('form failed'); }), /form failed/);
      assert.equal(locks.at(-1).active, false); pass('desktop tools resume after a save and after a failure');
      app.commandLine.appendSwitch('remote-debugging-port', '0');
      await assert.rejects(open(), /unavailable/);
      app.commandLine.removeSwitch('remote-debugging-port'); pass('remote debugging flag fails closed (no debug listener started)');
    }
    fs.writeFileSync(path.join(profile, mode + '.json'), JSON.stringify({ electron: process.versions.electron, platform: process.platform, appIsPackaged: app.isPackaged, checks }, null, 2));
    clearTimeout(deadline); app.exit(0);
  }).catch(error => { fs.writeFileSync(path.join(profile, mode + '.json'), JSON.stringify({ checks, error: error.stack }, null, 2)); clearTimeout(deadline); app.exit(1); });
}
