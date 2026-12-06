// Real-Chromium regression for in-app browser correctness (dialogs, beforeunload,
// honest form fills, right-click, popup opener, blob downloads, slow / refused /
// hung / crashed pages). Needs a desktop session, so it runs locally on
// Windows/macOS (not in the Linux CI shards):
//   node scripts/test-inapp-browser-correctness.mjs
// The pure-logic parts are covered in CI by scripts/test-native-browser-helpers.mjs.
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
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-test-')), 'result.json');

// Electron treats ELECTRON_RUN_AS_NODE as set even when empty (Prometheus's own
// processes carry it), so remove it to get a real browser process.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const code = await new Promise((resolve) => {
  const child = spawn(electronPath, [path.join(here, 'inapp-browser-correctness.electron.cjs'), outFile], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env,
  });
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
const check = (name, fn) => { try { fn(r[name]); console.log(`ok   ${name}`); } catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e.message}\n     ${JSON.stringify(r[name])}`); } };

// (a) dialogs answer immediately, follow the armed choice, and never wedge the tab
check('alert', (v) => assert.equal(v.page, 'alert closed'));
check('confirmDefault', (v) => assert.equal(v.page, 'confirm=false'));
check('confirmArmed', (v) => assert.equal(v.page, 'confirm=true'));
check('promptDefault', (v) => assert.equal(v.page, 'prompt=null'));
check('promptArmed', (v) => assert.equal(v.page, 'prompt=hi there'));
check('confirmEmbedded', (v) => {
  assert.deepEqual(v.ready, [true, true]);
  assert.equal(v.xoAnswer, false, 'cross-origin embed confirm: Cancel');
  assert.equal(v.sameAnswer, false, 'same-origin embed confirm: Cancel');
  assert.equal(v.held, true, 'embed confirms leave the grant');
  assert.equal(v.page, 'confirm=true', 'top-level confirm with embeds present still answered');
  assert.equal(v.heldAfter, false);
});
check('readinessSelective', (v) => {
  assert.deepEqual(v.confirmOnly, [true, false]);
  assert.deepEqual(v.getter, [false, false]);
  assert.equal(v.getterRan, false, 'readiness ran no page getter');
  assert.equal(v.held, true, 'readiness used no answer');
});
check('notWedged', (v) => assert.equal(v.value, 42));
check('dialogReports', (v) => {
  assert.ok(Array.isArray(v), 'reports list');
  assert.ok(v.some((l) => /Page dialog \(alert\) "fixture alert": closed it with OK/.test(l)), 'alert reported');
  assert.ok(v.some((l) => /Page dialog \(confirm\).*answered Cancel\. To answer OK instead/.test(l)), 'default confirm reported with hint');
  assert.ok(v.some((l) => /Page dialog \(confirm\).*answered OK as requested/.test(l)), 'armed confirm reported');
  assert.ok(v.some((l) => /Page dialog \(prompt\)/.test(l)), 'prompt reported');
  assert.ok(v.some((l) => /Page dialog \(confirm\) "embedded confirm": answered Cancel\. It did not come from the main page's verified dialog channel/.test(l)), 'embedded confirm reported as unverified');
});
// (b) a beforeunload guard no longer fails the next navigation
check('beforeunloadNavigation', (v) => {
  assert.match(v.url, /\/light\?n=after-leave$/);
  assert.ok(!v.error, v.error);
});
// (c) honest fills + right-click verification
check('fillSelect', (v) => {
  assert.equal(v.byValue.ok, true); assert.equal(v.byValue.after, 'three');
  assert.equal(v.byLabel.after, 'two');
  assert.equal(v.missing.ok, false); assert.match(v.missing.error, /No option matches "nine"\. Options: One \(one\), Two \(two\), Three \(three\)/);
});
check('fillDate', (v) => {
  assert.equal(v.iso.after, '2026-12-02');
  assert.equal(v.us.after, '2026-12-24');
  assert.equal(v.bad.ok, false); assert.match(v.bad.error, /YYYY-MM-DD/);
});
check('fillRange', (v) => { assert.equal(v.exact.after, '77'); assert.equal(v.page, 'range=77'); });
check('fillColor', (v) => assert.equal(v.after, '#ff0000'));
check('contextMenu', (v) => assert.match(String(v.page), /^contextmenu at \d+,\d+$/));
// (d) popups keep window.opener (OAuth / payment flows answer their opener)
check('popupOpener', (v) => { assert.equal(v.page, 'msg=hello-from-popup'); assert.equal(v.adopted, 1); assert.equal(v.closedItself, 1); });
// (e) JS-generated (blob:) downloads complete
check('blobDownload', (v) => { assert.equal(v.filename, 'fixture-blob.csv'); assert.match(v.bytes, /^blob,data/); });
// (f) distinct failure reasons, slow pages keep loading
check('slowLoad', (v) => {
  assert.equal(v.stillLoading, true);
  assert.ok(v.returnedAfterMs < 3500, `returned after ${v.returnedAfterMs} ms`);
  assert.match(v.note, /still loading after 2 s/);
  assert.equal(v.finishedTitle, 'slow done');
});
check('refusedLoad', (v) => assert.match(v.message, /refused the connection \(ERR_CONNECTION_REFUSED -102\)/));
check('hungPage', (v) => assert.match(v.message, /did not answer the snapshot within 2 s|not responding/));
check('crashedPage', (v) => assert.match(v.message, /This tab's page crashed/));

if (fails.length) {
  console.log(`\n${fails.length} in-app browser check(s) failed: ${fails.join(', ')}`);
  process.exit(1);
}
console.log('\nPASS real Electron: dialogs, beforeunload, fills, right-click, popup opener, blob download, slow/refused/hung/crashed pages.');
