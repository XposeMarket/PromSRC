// A supervisor/Electron-owned restart exits once stdout/stderr have drained:
// never before 60ms (restart notices to clients), never after 250ms, exactly once.
import assert from 'node:assert/strict';
import { exitAfterOutputFlush } from './lifecycle';

async function main(): Promise<void> {
  const calls: Array<{ code: number; at: number }> = [];
  const started = Date.now();
  console.log('[regression] a log line written just before the restart exit');
  exitAfterOutputFlush(42, (code) => { calls.push({ code, at: Date.now() - started }); });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(calls.length, 1, 'exits exactly once');
  assert.equal(calls[0].code, 42);
  assert.ok(calls[0].at >= 55, `kept the minimum grace (${calls[0].at}ms)`);
  assert.ok(calls[0].at <= 260, `never waits past the cap (${calls[0].at}ms)`);
  console.log(`lifecycle exit flush regression: PASS (exited once with 42 after ${calls[0].at}ms; previously a fixed 250ms)`);
}

main().catch((error) => { console.error(error); process.exit(1); });
