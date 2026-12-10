// Post-listen warmups wait for the UI's first request burst to pause, never
// start before their original delay, and are never starved past the cap.
import assert from 'node:assert/strict';
import { noteGatewayRequest, whenRequestsQuiet } from './startup-quiet-window';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function elapsed(run: () => Promise<void>): Promise<number> {
  const startedAt = Date.now();
  await run();
  return Date.now() - startedAt;
}

// The helper's timers are unref'd (the gateway's listener keeps its loop
// alive); hold the loop open here so the checks actually run. Upper bounds are
// loose (a loaded CI runner delays timers); the lower bounds prove the waiting.
const keepAlive = setInterval(() => {}, 1_000);

(async () => {
  // No traffic since long ago: starts at the original fixed delay.
  noteGatewayRequest(Date.now() - 60_000);
  const idle = await elapsed(() => whenRequestsQuiet({ minDelayMs: 60, quietMs: 50, maxDelayMs: 2_000 }));
  assert.ok(idle >= 55 && idle < 1_200, `idle gateway starts at its min delay (took ${idle}ms)`);

  // A burst keeps it waiting until requests pause for quietMs.
  noteGatewayRequest();
  const burst = setInterval(() => noteGatewayRequest(), 20);
  setTimeout(() => clearInterval(burst), 300);
  const busy = await elapsed(() => whenRequestsQuiet({ minDelayMs: 0, quietMs: 120, maxDelayMs: 3_000 }));
  assert.ok(busy >= 380, `waits for the burst plus the quiet window (took ${busy}ms)`);
  assert.ok(busy < 2_900, `starts soon after the burst ends (took ${busy}ms)`);

  // Endless traffic never starves the warmup past maxDelayMs.
  const endless = setInterval(() => noteGatewayRequest(), 10);
  const capped = await elapsed(() => whenRequestsQuiet({ minDelayMs: 0, quietMs: 200, maxDelayMs: 250 }));
  clearInterval(endless);
  assert.ok(capped >= 240 && capped < 2_700, `maxDelayMs caps the wait (took ${capped}ms)`);

  // A request that arrives just before minDelay still gets its quiet window.
  noteGatewayRequest(Date.now() - 60_000);
  setTimeout(() => noteGatewayRequest(), 40);
  const late = await elapsed(() => whenRequestsQuiet({ minDelayMs: 50, quietMs: 150, maxDelayMs: 2_000 }));
  assert.ok(late >= 180, `a late first request restarts the quiet window (took ${late}ms)`);

  await sleep(0);
  clearInterval(keepAlive);
  console.log('startup quiet window: all checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
