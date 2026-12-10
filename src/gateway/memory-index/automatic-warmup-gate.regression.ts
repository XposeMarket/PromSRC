// Automatic memory recall at boot: the gateway listener no longer waits for the
// automatic search workers, so a turn that starts while their warmup is still
// in flight must wait for it (bounded) instead of skipping recall with
// automatic_worker_not_ready. No in-flight warmup means no added wait, and a
// hung warmup is capped. Fakes only; no real worker processes.
import assert from 'node:assert/strict';
import { awaitPendingWarmup, resolveAutomaticWorkerReadiness } from './automatic-warmup-gate';

type Status = { ready: number; active: number; queued: number; workerCount: number };
const cold = (): Status => ({ ready: 0, active: 0, queued: 0, workerCount: 2 });

(async () => {
  // 1) Turn starts while the startup warmup is pending: it waits, then the slots are ready.
  let status = cold();
  let finishWarmup!: () => void;
  const warmup = new Promise<void>((resolve) => { finishWarmup = () => { status = { ...status, ready: 2 }; resolve(); }; });
  setTimeout(() => finishWarmup(), 150);
  const pending = await resolveAutomaticWorkerReadiness({ getStatus: () => status, getPendingWarmup: () => warmup, timeoutMs: 3_000 });
  assert.equal(pending.waited, 'settled', 'a turn inside the boot window waits for the in-flight warmup');
  assert.equal(pending.usable, true, 'recall runs once the warmup settles instead of being skipped');
  assert.equal(pending.status.ready, 2);
  assert.ok(pending.waitMs >= 120, `waited for the warmup (${pending.waitMs}ms)`);

  // 2) No warmup in flight: unchanged behavior, no wait (cold -> skip; warm -> run).
  const noWarm = await resolveAutomaticWorkerReadiness({ getStatus: cold, getPendingWarmup: () => null, timeoutMs: 3_000 });
  assert.deepEqual([noWarm.usable, noWarm.waited], [false, 'none']);
  assert.ok(noWarm.waitMs < 50, `no in-flight warmup adds no latency (${noWarm.waitMs}ms)`);
  let pendingAsked = false;
  const warm = await resolveAutomaticWorkerReadiness({
    getStatus: () => ({ ...cold(), ready: 1 }),
    getPendingWarmup: () => { pendingAsked = true; return new Promise<void>(() => {}); },
    timeoutMs: 3_000,
  });
  assert.deepEqual([warm.usable, warm.waited, warm.waitMs, pendingAsked], [true, 'none', 0, false], 'a warm gateway never waits');

  // 3) A hung warmup is capped.
  const startedAt = Date.now();
  const hung = await resolveAutomaticWorkerReadiness({ getStatus: cold, getPendingWarmup: () => new Promise<void>(() => {}), timeoutMs: 200 });
  const hungMs = Date.now() - startedAt;
  assert.deepEqual([hung.usable, hung.waited], [false, 'timeout']);
  assert.ok(hungMs >= 180 && hungMs < 2_000, `a hung warmup is capped (${hungMs}ms)`);

  // 4) A failed warmup still settles the wait; an abort ends it early.
  assert.equal(await awaitPendingWarmup(Promise.reject(new Error('boot failed')), 1_000), 'settled');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  assert.equal(await awaitPendingWarmup(new Promise<void>(() => {}), 5_000, controller.signal), 'aborted');

  console.log('automatic memory warmup gate: all checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
