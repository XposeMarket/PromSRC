// Real-Chromium regression for in-app browser memory guardrails: built-in ad
// and tracker blocking (renderer processes and requests saved on an ad-heavy
// page, per-site exceptions) and the check that keeps pages with edited
// fields, a non-empty editor or playing audio from being put to sleep.
// Needs a desktop session, so it runs locally on Windows/macOS (not in the
// Linux CI shards):
//   node scripts/test-inapp-browser-memory.mjs
// The pure-logic parts run in CI: node scripts/test-native-browser-memory.cjs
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
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-memory-test-')), 'result.json');

// Electron treats ELECTRON_RUN_AS_NODE as set even when empty (Prometheus's own
// processes carry it), so remove it to get a real browser process.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const code = await new Promise((resolve) => {
  const child = spawn(electronPath, [path.join(here, 'inapp-browser-memory.electron.cjs'), outFile], {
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
const check = (name, fn) => { try { fn(r[name]); console.log(`ok   ${name} ${JSON.stringify(r[name])}`); } catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e.message}\n     ${JSON.stringify(r[name])}`); } };

// Without blocking, every ad network's iframe loads in its own renderer process.
check('adsUnblocked', (v) => {
  assert.equal(v.adFrames, 6, 'all 6 ad iframes requested');
  assert.equal(v.adScriptRan, true);
  assert.ok(v.extraRenderers >= 5, `ad iframes add renderers (got ${v.extraRenderers})`);
});
// With blocking, no ad request reaches a server and the page runs in one process.
check('adsBlocked', (v) => {
  assert.equal(v.adFrames, 0, 'no ad iframe request');
  assert.equal(v.adScripts, 0, 'no ad script request');
  assert.equal(v.adScriptRan, false);
  assert.equal(v.firstPartyRan, true, 'the page\'s own script still runs');
  assert.ok(v.extraRenderers <= 1, `one renderer for the page (got ${v.extraRenderers})`);
  assert.ok(v.blockedRequests >= 7);
  assert.ok(r.adsUnblocked.extraRenderers - v.extraRenderers >= 5, 'at least 5 fewer processes');
});
check('adsAllowedSite', (v) => { assert.equal(v.adFrames, 6, 'an allowed site shows its ads'); assert.equal(v.adScriptRan, true); });
// Sleep safety: only an untouched, silent page may be unloaded.
check('sleepSafeClean', (v) => assert.equal(v.safe, true));
check('sleepSafeEditedField', (v) => { assert.equal(v.fill, '2026-12-02'); assert.equal(v.safe, false); assert.equal(v.dirty, true); });
check('sleepSafeChangedSelect', (v) => { assert.equal(v.fill, 'three'); assert.equal(v.safe, false); assert.equal(v.dirty, true); });
check('sleepSafeEditor', (v) => {
  assert.equal(v.untouched.safe, true, 'an editor that loaded with text may sleep');
  assert.match(v.text, /my draft reply/);
  assert.equal(v.typed.safe, false, 'an editor someone typed into may not');
  assert.equal(v.typed.dirty, true);
});
check('sleepSafeAudio', (v) => {
  assert.equal(v.playing, true);
  assert.equal(v.whilePlaying.safe, false); assert.equal(v.whilePlaying.media, true);
  assert.equal(v.afterPause.safe, true);
});

if (fails.length) {
  console.log(`\n${fails.length} in-app browser memory check(s) failed: ${fails.join(', ')}`);
  process.exit(1);
}
console.log(`\nPASS real Electron: ad blocking saved ${r.adsUnblocked.extraRenderers - r.adsBlocked.extraRenderers} renderer processes on a 6-ad page; sleep safety protects edited fields, editors and playing audio.`);
