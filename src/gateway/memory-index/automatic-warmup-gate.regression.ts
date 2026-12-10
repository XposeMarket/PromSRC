// Automatic memory recall at boot: the gateway listener no longer waits for the
// automatic search workers, so a turn that starts while their warmup is still
// pending must wait for it (bounded) instead of skipping recall with
// automatic_worker_not_ready. Modelled on production: the startup warmup runs
// with awaitPrewarm:false, so it settles while every slot is still 'busy' with
// its first-query prewarm (ready 0, active 0, queued 0); only when a prewarm
// settles does a slot go back to 'ready'. One overall deadline caps the whole
// wait; nothing pending means no added wait. Fakes only; no worker processes.
import assert from 'node:assert/strict';
import { awaitPendingWarmup, resolveAutomaticWorkerReadiness } from './automatic-warmup-gate';

type Status = { ready: number; active: number; queued: number; workerCount: number };
const cold = (): Status => ({ ready: 0, active: 0, queued: 0, workerCount: 2 });

/** Fake of search-worker-client's warmup/prewarm state machine and pending getter. */
function fakeAutomaticSlots(options: { warmupMs: number; prewarmMs: number | null }) {
  let status = cold();
  let warmup: Promise<void> | null = null;
  let prewarm: Promise<void> | null = null;
  const prewarmMs = options.prewarmMs;
  warmup = new Promise<void>((resolve) => {
    setTimeout(() => {
      // Process ready -> prewarm query starts (broker 'busy'); the warmup
      // promise settles and is cleared while the slots are still busy.
      prewarm = prewarmMs === null
        ? new Promise<void>(() => {})
        : new Promise<void>((done) => setTimeout(() => { status = { ...status, ready: 2 }; prewarm = null; done(); }, prewarmMs));
      warmup = null;
      resolve();
    }, options.warmupMs);
  });
  return {
    getStatus: () => status,
    getPendingWarmup: () => warmup ?? prewarm,
    phase: () => (warmup ? 'warmup' : prewarm ? 'prewarm' : 'idle'),
  };
}

(async () => {
  // 1) Turn starts during the startup warmup: it waits through the warmup AND
  //    the busy-slot prewarm, then recall runs.
  const boot = fakeAutomaticSlots({ warmupMs: 150, prewarmMs: 150 });
  const pending = await resolveAutomaticWorkerReadiness({ getStatus: boot.getStatus, getPendingWarmup: boot.getPendingWarmup, timeoutMs: 3_000 });
  assert.equal(pending.usable, true, 'recall runs once the prewarm settles instead of being skipped while the slots are busy');
  assert.equal(pending.waited, 'settled');
  assert.equal(pending.status.ready, 2);
  assert.ok(pending.waitMs >= 270 && pending.waitMs < 2_000, `waited through warmup + prewarm (${pending.waitMs}ms)`);

  // 1b) Turn starts after the warmup settled, while the slots run their prewarm
  //     (a startup-recovered turn released by the recovery gate).
  const prewarming = fakeAutomaticSlots({ warmupMs: 0, prewarmMs: 150 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(prewarming.phase(), 'prewarm');
  const recovered = await resolveAutomaticWorkerReadiness({ getStatus: prewarming.getStatus, getPendingWarmup: prewarming.getPendingWarmup, timeoutMs: 3_000 });
  assert.deepEqual([recovered.usable, recovered.waited], [true, 'settled'], 'a turn released while only the prewarm is pending waits for it');

  // 2) Nothing pending: unchanged behavior, no wait (cold -> skip; warm -> run).
  const noWarm = await resolveAutomaticWorkerReadiness({ getStatus: cold, getPendingWarmup: () => null, timeoutMs: 3_000 });
  assert.deepEqual([noWarm.usable, noWarm.waited], [false, 'none']);
  assert.ok(noWarm.waitMs < 50, `nothing pending adds no latency (${noWarm.waitMs}ms)`);
  let pendingAsked = false;
  const warm = await resolveAutomaticWorkerReadiness({
    getStatus: () => ({ ...cold(), ready: 1 }),
    getPendingWarmup: () => { pendingAsked = true; return new Promise<void>(() => {}); },
    timeoutMs: 3_000,
  });
  assert.deepEqual([warm.usable, warm.waited, warm.waitMs, pendingAsked], [true, 'none', 0, false], 'a warm gateway never waits');

  // 3) A hung prewarm after a settled warmup is capped by the ONE overall deadline.
  const hungPrewarm = fakeAutomaticSlots({ warmupMs: 100, prewarmMs: null });
  const hungStartedAt = Date.now();
  const hung = await resolveAutomaticWorkerReadiness({ getStatus: hungPrewarm.getStatus, getPendingWarmup: hungPrewarm.getPendingWarmup, timeoutMs: 300 });
  const hungMs = Date.now() - hungStartedAt;
  assert.deepEqual([hung.usable, hung.waited], [false, 'timeout']);
  assert.ok(hungMs >= 280 && hungMs < 1_000, `warmup + hung prewarm share one 300ms deadline (${hungMs}ms)`);

  // 4) Abort stops the wait; a failed warmup still settles it.
  const controller = new AbortController();
  const aborting = fakeAutomaticSlots({ warmupMs: 50, prewarmMs: null });
  setTimeout(() => controller.abort(), 120);
  const abortStartedAt = Date.now();
  const aborted = await resolveAutomaticWorkerReadiness({ getStatus: aborting.getStatus, getPendingWarmup: aborting.getPendingWarmup, timeoutMs: 5_000, signal: controller.signal });
  assert.deepEqual([aborted.usable, aborted.waited], [false, 'aborted']);
  assert.ok(Date.now() - abortStartedAt < 1_000, 'abort ends the wait early');
  assert.equal(await awaitPendingWarmup(Promise.reject(new Error('boot failed')), 1_000), 'settled');

  console.log('automatic memory warmup gate: all checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
