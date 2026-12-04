/**
 * Regression: native desktop action-loop latency helpers.
 *   - monitor lookup prefers fresh context cache, then helper, then PowerShell
 *   - background verification: early fast path, unchanged/strict/late keep the
 *     baseline deadlines, capture failures never read as a change, abortable.
 * Run: npx tsx src/gateway/desktop/action-latency.regression.ts
 */
import assert from 'assert';
import {
  coerceJsonArray,
  resolveMonitorsFromSources,
  verifyBackgroundWindowChange,
  rejectsIgnoredPostedInput,
} from './action-latency';

const MON = [{ index: 0, left: 0, top: 0, width: 1920, height: 1080, primary: true, deviceName: '\\\\.\\DISPLAY1' }];
const MON2 = [...MON, { index: 1, left: 1920, top: 0, width: 2560, height: 1440, primary: false, deviceName: '\\\\.\\DISPLAY2' }];

/** Fake clock: delay advances time, each capture costs captureMs. */
function harness(frames: Array<string | null>, captureMs = 30, settleMs?: number) {
  let t = 1000;
  const delays: number[] = [];
  let i = 0;
  return {
    delays,
    run: () => verifyBackgroundWindowChange({
      before: 'A',
      actedAt: 1000,
      now: () => t,
      delay: async (ms) => { delays.push(ms); t += ms; },
      sample: async () => { t += captureMs; return frames[Math.min(i++, frames.length - 1)]; },
      settleMs,
    }),
    sampled: () => i,
  };
}

async function main() {
  // ── PowerShell singleton JSON (single-monitor host) ──
  const single = JSON.parse('{"index":0,"left":0,"top":0,"width":1920,"height":1080,"primary":true,"deviceName":"DISPLAY1"}');
  assert.deepEqual(coerceJsonArray(single), [single], 'lone monitor object becomes a one-element list');
  assert.equal(coerceJsonArray(JSON.parse('[{"index":0},{"index":1}]')).length, 2);
  assert.deepEqual(coerceJsonArray(null), []);
  assert.deepEqual(coerceJsonArray(''), []);
  assert.deepEqual(coerceJsonArray(undefined), []);

  // ── monitors ──
  let calls: string[] = [];
  const src = (cached: any, helper: any) => resolveMonitorsFromSources({
    cached: () => { calls.push('cache'); return cached; },
    helper: helper === undefined ? undefined : async () => { calls.push('helper'); if (helper instanceof Error) throw helper; return helper; },
    powershell: async () => { calls.push('ps'); return MON2; },
    isCancellation: (e: any) => e?.name === 'DesktopCancellationError',
  });
  let r = await src(MON, MON2);
  assert.equal(r.source, 'context_cache'); assert.deepEqual(calls, ['cache']);
  assert.notStrictEqual(r.monitors[0], MON[0], 'cache result is copied, not shared');
  calls = []; r = await src(null, MON2);
  assert.equal(r.source, 'helper'); assert.deepEqual(calls, ['cache', 'helper']);
  calls = []; r = await src([], []);
  assert.equal(r.source, 'powershell', 'empty helper list falls back to PowerShell');
  calls = []; r = await src(null, new Error('pipe closed'));
  assert.equal(r.source, 'powershell', 'helper failure falls back to PowerShell');
  calls = []; r = await src(null, undefined);
  assert.equal(r.source, 'powershell'); assert.deepEqual(calls, ['cache', 'ps']);
  const cancel = Object.assign(new Error('cancelled'), { name: 'DesktopCancellationError' });
  await assert.rejects(src(null, cancel), /cancelled/, 'cancellation is not swallowed');

  // ── early fast path ──
  let h = harness(['B']);
  let v = await h.run();
  assert.equal(v.verification, 'window_changed'); assert.equal(v.stage, 'early');
  assert.equal(h.sampled(), 1); assert.deepEqual(h.delays, [70]);
  assert.ok(v.decidedAtMs <= 110, `early decision ${v.decidedAtMs}ms`);

  // ── unchanged (auto) keeps the baseline settle + late deadlines ──
  h = harness(['A', 'A', 'A']);
  v = await h.run();
  assert.equal(v.verification, 'no_visible_change'); assert.equal(v.stage, 'late');
  assert.deepEqual(v.samples.map((s) => s.stage), ['early', 'settle', 'late']);
  const settle = v.samples[1];
  assert.equal(settle.atMs, 220 + 30, 'settle sample starts exactly at the baseline 220ms deadline');
  assert.equal(v.samples[2].atMs, settle.atMs + 350 + 30, 'late sample starts 350ms after the settle sample, like baseline');

  // ── strict no-op on posted input still rejects; UIA/no-change never does ──
  assert.equal(rejectsIgnoredPostedInput({ verification: v.verification, method: 'post_message', verifyMode: 'strict' }), true);
  assert.equal(rejectsIgnoredPostedInput({ verification: v.verification, method: 'edit_message', verifyMode: 'strict' }), true);
  assert.equal(rejectsIgnoredPostedInput({ verification: v.verification, method: 'uia_invoke', verifyMode: 'strict' }), false);
  assert.equal(rejectsIgnoredPostedInput({ verification: v.verification, method: 'post_message', verifyMode: 'auto' }), false);
  assert.equal(rejectsIgnoredPostedInput({ verification: 'window_changed', method: 'post_message', verifyMode: 'strict' }), false);

  // ── changed at settle / changed late (slow repaint) ──
  h = harness(['A', 'B']);
  v = await h.run();
  assert.equal(v.verification, 'window_changed'); assert.equal(v.stage, 'settle');
  h = harness(['A', 'A', 'B']);
  v = await h.run();
  assert.equal(v.verification, 'window_changed'); assert.equal(v.stage, 'late');

  // ── capture failure never counts as a change ──
  h = harness([null, 'A', 'A']);
  v = await h.run();
  assert.equal(v.verification, 'no_visible_change', 'null early sample is ignored');
  h = harness(['A', null]);
  v = await h.run();
  assert.equal(v.verification, 'capture_unavailable'); assert.equal(h.sampled(), 2, 'baseline: no late retry after a failed settle capture');
  h = harness(['A', 'A', null]);
  v = await h.run();
  assert.equal(v.verification, 'capture_unavailable');
  h = harness([null, null]);
  v = await h.run();
  assert.equal(v.verification, 'capture_unavailable');

  // ── tiny settle skips the early sample (baseline behaviour) ──
  h = harness(['B'], 30, 80);
  v = await h.run();
  assert.equal(v.stage, 'settle'); assert.deepEqual(h.delays, [80]);

  // ── slow early capture does not push the settle deadline out ──
  h = harness(['A', 'A', 'A'], 200);
  v = await h.run();
  assert.equal(h.delays[1], 0, 'settle deadline already passed -> sample immediately');

  // ── abortable waits ──
  await assert.rejects(verifyBackgroundWindowChange({
    before: 'A', actedAt: 0, now: () => 0,
    delay: async () => { throw Object.assign(new Error('Desktop action cancelled'), { name: 'DesktopCancellationError' }); },
    sample: async () => 'A',
  }), /cancelled/);

  console.log('action-latency regression: ok');
}

main().catch((error) => { console.error(error); process.exit(1); });
