// Real-Chromium regression for in-app browser site permissions: nothing
// sensitive is granted before an answer; Block, Allow this time and Always
// allow behave; no answer means denied; permission checks never grant;
// clipboard writing still works. Needs a desktop session, so it runs locally on
// Windows/macOS (not in the Linux CI shards):
//   node scripts/test-inapp-browser-permissions.mjs
// The pure-logic parts run in CI: node scripts/test-native-browser-permissions.cjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const electronPath = require('electron');
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-perms-test-')), 'result.json');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const code = await new Promise((resolve) => {
  const child = spawn(electronPath, [path.join(here, 'inapp-browser-permissions.electron.cjs'), outFile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', () => {});
  const killer = setTimeout(() => child.kill(), 120_000);
  child.on('exit', (c) => { clearTimeout(killer); if (c) process.stderr.write(stderr.slice(-2000)); resolve(c); });
});

assert.ok(fs.existsSync(outFile), `Electron run produced no result (exit ${code})`);
const r = JSON.parse(fs.readFileSync(outFile, 'utf8'));
fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
assert.equal(r.fatal, undefined, r.fatal);
assert.equal(r.watchdog, undefined, r.watchdog);

const fails = [];
const check = (name, fn) => { try { fn(r[name]); console.log(`ok   ${name} ${JSON.stringify(r[name])}`); } catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e.message}\n     ${JSON.stringify(r[name])}`); } };

// Before any answer, checks report "prompt"/"denied", never "granted".
check('defaultQuery', (v) => { assert.notEqual(v.geolocation, 'granted'); assert.notEqual(v.notifications, 'granted'); });
check('geoBlock', (v) => { assert.equal(v.page, 'denied:1'); assert.equal(v.remembered, 'block'); });
check('geoBlockedAgain', (v) => { assert.equal(v.page, 'denied:1'); assert.equal(v.pendingAfter, 0, 'a blocked site is not asked again'); });
check('notifOnce', (v) => { assert.equal(v.page, 'granted'); assert.equal(v.remembered, null, 'Allow this time is not remembered'); });
check('notifAlways', (v) => { assert.equal(v.page, 'granted'); assert.equal(v.remembered, 'allow'); });
check('notifRemembered', (v) => { assert.equal(v.page, 'granted'); assert.equal(v.pending, 0, 'no new request'); assert.equal(v.query, 'granted'); });
check('clipboardReadTimeout', (v) => { assert.match(v.page, /^denied:/); assert.equal(v.timedOut, true, 'no answer = denied'); });
check('clipboardWrite', (v) => { assert.equal(v.page, 'written'); assert.equal(v.pending, 0); });
check('hiddenTabAsksAgain', (v) => {
  // Permission granted; Electron has no location provider, so the position
  // itself may be unavailable (code 2). Code 1 would mean denied.
  assert.match(v.onScreenPage, /^(granted|denied:2)$/, 'a remembered allow works on the tab on screen');
  assert.equal(v.waiting.length, 1, 'a hidden tab is asked again');
  assert.equal(v.waiting[0].onScreen, false);
  assert.equal(v.hiddenPage, 'denied:1');
});
check('screenCapture', (v) => { assert.match(v.page, /^denied:/); assert.equal(v.pending, 0, 'screen capture is refused without asking'); });
check('storeFile', (v) => {
  assert.equal(v.keys.length, 1);
  assert.match(v.keys[0], /^persist:perm-test\|http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(v.entries, ['geolocation:block', 'notifications:allow'].filter((e) => !e.startsWith('geolocation')), 'only explicit Always/Block answers are stored (geolocation was forgotten)');
});
check('tabClosedDenies', (v) => assert.equal(v.page, 'denied:1'));
check('asked', (v) => { for (const name of ['geolocation', 'notifications', 'clipboard-read']) assert.ok(v.includes(name), `the page asked for ${name}`); });

if (fails.length) {
  console.log(`\n${fails.length} in-app browser permission check(s) failed: ${fails.join(', ')}`);
  process.exit(1);
}
console.log('\nPASS real Electron: nothing granted before an answer; Block, Allow this time and Always allow behave; no answer denies; checks never grant; clipboard write still works.');
