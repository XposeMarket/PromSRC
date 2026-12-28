import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultHelperIdleMs, helperIdleMs } from './idle-helper-policy';
import { terminalTrackerPool } from './terminal-workspace-worker-client';

async function main() {
  const gib = 1024 ** 3;
  assert.equal(defaultHelperIdleMs(8 * gib, 0), 90_000);
  assert.equal(defaultHelperIdleMs(16 * gib, 6 * gib), 90_000);
  assert.equal(defaultHelperIdleMs(16 * gib, 0), 0);
  assert.equal(defaultHelperIdleMs(0, 0), 0);
  const key = 'PROMETHEUS_TEST_HELPER_TTL_MS';
  process.env[key] = '0';
  assert.equal(helperIdleMs(key), 0);
  process.env[key] = '2';
  assert.equal(helperIdleMs(key), 1000);
  process.env[key] = '60000';
  assert.equal(helperIdleMs(key), 60_000);
  delete process.env[key];

  const retired: number[] = [];
  function pool(idleMs: number) {
    return terminalTrackerPool(index => ({
      ref() {}, unref() {},
      async shutdown() { retired.push(index); },
      async run<T>(kind: string, payload: unknown): Promise<T> {
        const { runId } = payload as { runId: string };
        if (kind === 'begin') return { active: runId !== 'inactive' } as T;
        return { runId } as T;
      },
    }), idleMs);
  }
  const input = (runId: string) => ({ runId, workspacePath: process.cwd() });
  const begin = pool(25);
  const first = await begin(input('first'));
  await first!.finalize();
  const next = await begin(input('long-running'));
  await sleep(75);
  assert.deepEqual(retired, [], 'new lease cancels retirement, including while the shell stays quiet');
  await next!.finalize();
  await next!.finalize();
  await sleep(75);
  assert.deepEqual(retired, [0], 'only one retirement after final release');
  assert.equal(await begin(input('inactive')), null);
  await sleep(75);
  assert.deepEqual(retired, [0, 0], 'inactive tracker releases its lease');
  await (await pool(0)(input('always-warm')))!.finalize();
  await sleep(75);
  assert.deepEqual(retired, [0, 0], 'explicit zero keeps the primary lane warm');
  console.log('idle helper policy and terminal lease regression passed');
}
process.exitCode = 1;
void main().then(() => { process.exitCode = 0; }, error => console.error(error));
