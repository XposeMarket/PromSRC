// Real-Chromium regression for in-app browser abilities: snapshot and clicks
// inside open shadow roots and iframes (same- and cross-origin), typing in a
// cross-origin frame, modifier key chords, HTML5 and pointer drags, and page
// size / phone emulation / zoom. Needs a desktop session, so it runs locally on
// Windows/macOS (not in the Linux CI shards):
//   node scripts/test-inapp-browser-abilities.mjs
// The pure-logic parts run in CI: node scripts/test-native-browser-abilities.cjs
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
const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-abilities-test-')), 'result.json');

// Electron treats ELECTRON_RUN_AS_NODE as set even when empty (Prometheus's own
// processes carry it), so remove it to get a real browser process.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const code = await new Promise((resolve) => {
  const child = spawn(electronPath, [path.join(here, 'inapp-browser-abilities.electron.cjs'), outFile], {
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
const check = (name, fn) => { try { fn(r[name]); console.log(`ok   ${name} ${JSON.stringify(r[name]).slice(0, 300)}`); } catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e.message}\n     ${JSON.stringify(r[name])}`); } };

check('snapshot', (v) => {
  assert.ok(v.shadowButton, 'the shadow DOM button is listed');
  assert.ok(v.shadowInput?.isInput, 'the shadow DOM input is listed as an input');
  assert.ok(v.sameFrameButton, 'the same-origin frame button is listed');
  assert.ok(v.xoButton, 'the cross-origin frame button is listed');
  assert.ok(v.xoInput?.isInput, 'the cross-origin frame input is listed');
  assert.ok(v.xoButton.ref > v.mainElements, 'frame refs follow the page refs');
  assert.match(v.xoLine, /\(in frame 127\.0\.0\.1:\d+\)/);
  assert.ok(v.framesScanned >= 2);
});
check('clickShadow', (v) => assert.equal(v.last, 'shadow clicked'));
check('clickSameOriginFrame', (v) => assert.equal(v.last, 'same-origin frame clicked'));
check('clickCrossOriginFrame', (v) => assert.match(v.out, /^xo clicked \d+/));
check('typeCrossOriginFrame', (v) => assert.equal(v.value, 'typed in a frame'));
check('chordSelectAll', (v) => { assert.equal(v.value, 'hello world', 'Ctrl+A typed no text'); assert.equal(v.start, 0); assert.equal(v.end, v.length); });
check('chordCtrlShiftK', (v) => assert.equal(v.last, 'key=Ctrl+Shift+K'));
check('dragHtml5', (v) => { assert.equal(v.method, 'html5'); assert.equal(v.dropped, true); assert.ok(v.events.includes('dropped')); });
check('dragPointer', (v) => {
  assert.equal(v.method, 'pointer');
  const at = Number(String(v.last).replace('slider at ', ''));
  assert.ok(at >= 120, `the knob moved with the pointer (at ${at})`);
});
check('dragPointer', () => {
  const h = r.dragHtml5; const p = r.dragPointer;
  assert.equal(h.guards.hover, 1, 'html5: one pre-hover guard');
  assert.equal(h.guards.press, 1, 'html5: one pre-press guard');
  assert.ok(h.guards.drop >= 4, `html5: every move, dragEnter, dragOver and the drop were guarded (${h.guards.drop})`);
  assert.equal(p.guards.hover, 1, 'pointer: one pre-hover guard');
  assert.equal(p.guards.press, 1, 'pointer: one pre-press guard');
  assert.equal(p.guards.drop, p.pathLength + 1, 'pointer: each move plus the target release were guarded');
});
check('dragHtml5RefusedThenWorks', (v) => {
  assert.equal(v.refusal, 'test refusal before drop', 'the final pre-drop guard refused');
  assert.equal(v.afterIntercept, 3);
  assert.equal(v.refusedDrop, 0, 'no drop event after the refusal');
  assert.equal(v.droppedEventsAfterRefusal, v.droppedEventsBefore, 'the page logged no new drop');
  assert.equal(v.then.method, 'html5'); assert.equal(v.then.dropped, true, 'a normal drag right after still drops');
});
check('dragPointerRefusedThenWorks', (v) => {
  assert.equal(v.refusal, 'test refusal before release');
  assert.equal(v.calls, v.finalGuard, 'refused exactly at the target release guard');
  assert.ok(Math.abs(v.refusedEndX - v.startX) <= 6, `the refused drag went back to the start (${v.startX} -> ${v.refusedEndX})`);
  assert.ok(v.refusedEndX - v.workedEndX >= 60, `a normal drag right after still moves the knob (${v.refusedEndX} -> ${v.workedEndX})`);
});
check('viewport', (v) => {
  assert.equal(v.before.width, 1280);
  assert.equal(v.phone.width, 390); assert.equal(v.phone.coarsePointer, true); assert.ok(v.phone.touch > 0);
  assert.equal(v.desktopAgain.width, 1280, 'mobile:false goes back to the tab size'); assert.equal(v.desktopAgain.coarsePointer, false);
  assert.equal(v.sized.width, 1024); assert.equal(v.sized.height, 700);
  assert.ok(Math.abs(v.zoomed.width - Math.round(1024 / 1.25)) <= 2, `zoom 125% narrows the CSS viewport (got ${v.zoomed.width})`);
  assert.equal(v.reset.width, 1280); assert.equal(v.zoomAfterReset, 1);
});

if (fails.length) {
  console.log(`\n${fails.length} in-app browser ability check(s) failed: ${fails.join(', ')}`);
  process.exit(1);
}
console.log('\nPASS real Electron: shadow DOM and iframe (same- and cross-origin) snapshot, click and typing; Ctrl+A and Ctrl+Shift+K chords; HTML5 and pointer drags; phone emulation, size, zoom and reset.');
