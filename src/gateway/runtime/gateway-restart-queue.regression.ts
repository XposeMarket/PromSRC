import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  setGatewayRestartQueueStateDir,
  queueGatewayRestart,
  readPendingGatewayRestart,
  isGatewayRestartDrainActive,
  isPendingRestartOwnedByThisProcess,
  clearPendingGatewayRestart,
  evaluateQueuedRestart,
  activeRestartBlockers,
  queuedRestartMessage,
  describePendingGatewayRestart,
  scheduleQueuedRestartContinuations,
  startGatewayRestartQueueRunner,
  toQueuedRestartContext,
  readPendingWakeups,
  maxQuietWaitMs,
  restartFollowUpCovers,
  chatAwaitsQueuedRestart,
  turnAwaitsRestart,
} from './gateway-restart-queue';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-queue-'));
setGatewayRestartQueueStateDir(() => dir);
const file = path.join(dir, 'pending-gateway-restart.json');
const baseCtx = { reason: 'manual' as const, timestamp: Date.now(), summary: 'Deploy A', quickRestart: true, previousSessionId: 'chat_a' };
const running = (sessionId: string, label = 'Team dispatch - Ledger') => ({ sessionId, label, status: 'running' });

// 1. Nothing queued: no drain, status says so.
assert.equal(readPendingGatewayRestart(), null);
assert.equal(isGatewayRestartDrainActive(), false);
assert.match(describePendingGatewayRestart([]), /No gateway restart is queued/);

// 2. Queue: persisted, drain active, turn-scoped fields stripped.
const first = queueGatewayRestart({
  ctx: { ...baseCtx, taskId: 'task_1', taskInitiatedTool: 'gateway_restart' } as any,
  requester: { sessionId: 'chat_a', reason: 'Deploy A', continuation: 'verify HEAD', requestedAt: 1 },
});
assert.equal(first.merged, false);
assert.ok(fs.existsSync(file));
assert.equal(isGatewayRestartDrainActive(), true);
assert.equal((first.pending.ctx as any).taskId, undefined);
assert.equal(first.pending.ctx.suppressStandaloneRestartMessage, true);
assert.match(queuedRestartMessage(first.pending, [running('team_x')], false), /Restart queued .*Do NOT set timers/);

// 3. Second request merges (one pending restart), widens scope, dedupes requester.
const second = queueGatewayRestart({
  ctx: { ...baseCtx, summary: 'Deploy B', quickRestart: false, restartScope: 'supervisor', affectedFiles: ['src/cli/index.ts'] } as any,
  requester: { sessionId: 'chat_b', reason: 'Deploy B', requestedAt: 2 },
});
assert.equal(second.merged, true);
assert.equal(second.pending.id, first.pending.id);
assert.deepEqual(second.pending.requesters.map((r) => r.sessionId), ['chat_a', 'chat_b']);
assert.equal(second.pending.ctx.restartScope, 'supervisor');
assert.equal(second.pending.ctx.quickRestart, false);
assert.match(String(second.pending.ctx.summary), /Deploy A \+ Deploy B/);
const again = queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_a', reason: 'retry', requestedAt: 3 } });
assert.equal(again.pending.requesters.length, 2);
assert.equal(again.pending.requesters.find((r) => r.sessionId === 'chat_a')?.continuation, 'verify HEAD', 'continuation survives re-request');
assert.equal(again.pending.ctx.summary, 'Deploy A + Deploy B', 'merged summary is deduped');

// 4. Quiet-window decision: busy resets, quiet must hold for quietMs.
assert.deepEqual(evaluateQueuedRestart({ runtimes: [running('x')], quietSince: 5, now: 100, quietMs: 10 }).fire, false);
assert.equal(evaluateQueuedRestart({ runtimes: [running('x')], quietSince: 5, now: 100, quietMs: 10 }).quietSince, null);
const startQuiet = evaluateQueuedRestart({ runtimes: [{ ...running('x'), status: 'completed' }], quietSince: null, now: 100, quietMs: 10 });
assert.deepEqual([startQuiet.fire, startQuiet.quietSince], [false, 100]);
assert.equal(evaluateQueuedRestart({ runtimes: [], quietSince: 100, now: 110, quietMs: 10 }).fire, true);
assert.equal(evaluateQueuedRestart({ runtimes: [{ ...running('x'), abortRequestedAt: 1 }], quietSince: 100, now: 111, quietMs: 10 }).fire, true);

// 4b. Wait limit: running turns are carried from carryAt on, and only when all of them can be.
const busyGateway = { runtimes: [running('x')], quietSince: null, quietMs: 10, carryAt: 100 };
assert.equal(evaluateQueuedRestart({ ...busyGateway, now: 99, canCarry: () => true }).fire, false);
assert.equal(evaluateQueuedRestart({ ...busyGateway, now: 100, canCarry: () => true }).fire, true);
assert.equal(evaluateQueuedRestart({ ...busyGateway, now: 100, canCarry: () => false }).fire, false);
assert.equal(evaluateQueuedRestart({ ...busyGateway, now: 100, carryAt: undefined, canCarry: () => true }).fire, false);
assert.deepEqual(['', 'x', '-1', '0', '5000'].map((v) => maxQuietWaitMs({ PROMETHEUS_RESTART_QUIET_WAIT_MS: v } as any)), [900_000, 900_000, 900_000, 0, 5000]);

// 5. A record from a previous process is stale (not draining) and wakes its requesters once on boot.
const stale = { ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1 };
assert.equal(isPendingRestartOwnedByThisProcess(stale), false);
fs.writeFileSync(file, JSON.stringify(stale));
setGatewayRestartQueueStateDir(() => dir);
assert.equal(isGatewayRestartDrainActive(), false);
const timers: any[] = [];
const timerDeps = {
  createTimer: (t: any) => timers.push(t),
  hasTimer: (key: string) => timers.some((t) => t.origin?.restartQueueKey === key),
};
const created = scheduleQueuedRestartContinuations(null, timerDeps, 1_000_000);
assert.equal(created, 2);
const wakeA = timers.find((t) => t.sessionId === 'chat_a');
const wakeB = timers.find((t) => t.sessionId === 'chat_b');
assert.match(wakeA.instruction, /restarted before your queued restart fired/);
assert.match(wakeA.instruction, /Continue with: verify HEAD/);
assert.match(wakeB.instruction, /Verify the gateway is healthy/);
assert.ok(!fs.existsSync(file), 'stale record cleared');

// 5b. A stale record whose app relaunch never happened (a stall-recovery warm
// handoff replaced the gateway first) is adopted here, not dropped.
queueGatewayRestart({
  ctx: { ...baseCtx, affectedFiles: ['electron/main.js'] } as any,
  requester: { sessionId: 'chat_e', reason: 'deploy electron', continuation: 'check F5', requestedAt: 8 },
});
fs.writeFileSync(file, JSON.stringify({ ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1, lastError: 'old' }));
setGatewayRestartQueueStateDir(() => dir);
timers.length = 0;
const asked: string[] = [];
const stillNeeded = { ...timerDeps, restartStillNeeded: (p: any) => { asked.push(p.id); return true; } };
assert.equal(scheduleQueuedRestartContinuations(null, stillNeeded, 1_000_000), 0, 'no wake-ups for a restart that still has to run');
assert.equal(timers.length, 0);
const adopted = readPendingGatewayRestart()!;
assert.equal(adopted.gatewayPid, process.pid, 'adopted by this process');
assert.ok(adopted.adoptedAt);
assert.equal(adopted.lastError, undefined);
assert.equal(isGatewayRestartDrainActive(), true, 'adopted record drains and fires here');
assert.deepEqual(adopted.ctx.affectedFiles, ['electron/main.js'], 'relaunch scope kept');
assert.equal(adopted.requesters[0].continuation, 'check F5', 'requester and continuation kept');
assert.equal(scheduleQueuedRestartContinuations(null, stillNeeded, 1_000_100), 0);
assert.equal(asked.length, 1, 'an owned record is not re-evaluated by the 30s retry');
// Once the relaunch has happened (or the check fails), a stale record is woken and dropped as before.
fs.writeFileSync(file, JSON.stringify({ ...adopted, gatewayPid: process.pid + 1, adoptedAt: undefined }));
setGatewayRestartQueueStateDir(() => dir);
const throwing = { ...timerDeps, restartStillNeeded: () => { throw new Error('ps failed'); } };
assert.equal(scheduleQueuedRestartContinuations(null, throwing, 1_000_200), 1);
assert.match(timers[0].instruction, /restarted before your queued restart fired/);
assert.equal(readPendingGatewayRestart(), null, 'dropped once nothing is left to do');

// 6. A queued restart that ran: requesters woken, no duplicates when a stale file also lists them.
timers.length = 0;
scheduleQueuedRestartContinuations(
  { ...baseCtx, timestamp: 600_000, queuedRestart: { id: 'q1', requestedAt: 0, requesters: [{ sessionId: 'chat_a', reason: 'r', requestedAt: 0, continuation: 'report to Raul' }] } } as any,
  timerDeps,
  700_000,
);
assert.equal(timers.length, 1);
assert.match(timers[0].instruction, /queued has now run .*about 10 min/);
assert.match(timers[0].instruction, /Do not call gateway_restart again/);

// 6b. Partial delivery failure: undelivered requester persisted (never drains), retry is idempotent.
timers.length = 0;
let failSession = 'chat_y';
const flakyDeps = {
  createTimer: (t: any) => { if (t.sessionId === failSession) throw new Error('disk full'); timers.push(t); },
  hasTimer: (key: string) => timers.some((t) => t.origin?.restartQueueKey === key),
};
const ranCtx = { ...baseCtx, timestamp: 600_000, queuedRestart: { id: 'q2', requestedAt: 0, requesters: [
  { sessionId: 'chat_x', reason: 'r', requestedAt: 0 }, { sessionId: 'chat_y', reason: 'r', requestedAt: 0 },
] } } as any;
assert.equal(scheduleQueuedRestartContinuations(ranCtx, flakyDeps, 700_000), 1);
assert.deepEqual(readPendingWakeups().map((w) => w.sessionId), ['chat_y'], 'undelivered wake-up persisted separately');
assert.equal(readPendingGatewayRestart(), null, 'restart queue untouched by wake-up retries');
// A new restart queued meanwhile must not erase the undelivered wake-up.
queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_new', reason: 'n', requestedAt: 7 } });
failSession = '';
assert.equal(scheduleQueuedRestartContinuations(null, flakyDeps, 800_000), 1);
assert.deepEqual(timers.map((t) => t.sessionId).sort(), ['chat_x', 'chat_y']);
assert.match(timers.find((t) => t.sessionId === 'chat_y').instruction, /queued has now run/);
assert.deepEqual(readPendingWakeups(), [], 'wake-ups cleared after delivery');
assert.deepEqual(readPendingGatewayRestart()?.requesters.map((r) => r.sessionId), ['chat_new'], 'new restart still queued');
assert.equal(scheduleQueuedRestartContinuations(ranCtx, flakyDeps, 900_000), 0, 'idempotent: no duplicate wake-ups');
clearPendingGatewayRestart();

// 6b2. The same chat asks again during the attempt: one follow-up with the newer request, in either boot order.
const versioned = { createTimer: timerDeps.createTimer, hasTimer: (key: string) => timers.some((t) => restartFollowUpCovers(t.origin?.restartQueueKey, key)) };
const asks = (requestedAt: number, continuation: string) => ({ sessionId: 'chat_v', reason: 'v', requestedAt, continuation });
for (const order of [['runner', 'boot'], ['boot', 'runner']]) {
  timers.length = 0;
  queueGatewayRestart({ ctx: baseCtx as any, requester: asks(1, 'verify A') });
  const attempt = readPendingGatewayRestart()!;
  let bootCtx: any = { ...baseCtx, queuedRestart: { id: attempt.id, requestedAt: 0, requesters: attempt.requesters } };
  const captured = bootCtx;
  queueGatewayRestart({ ctx: baseCtx as any, requester: asks(2, 'verify B') });
  fs.writeFileSync(file, JSON.stringify({ ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1 }));
  setGatewayRestartQueueStateDir(() => dir);
  for (const pass of order) {
    scheduleQueuedRestartContinuations(bootCtx, versioned);
    if (pass === 'boot') bootCtx = null;
  }
  scheduleQueuedRestartContinuations(captured, versioned);
  assert.equal(timers.length, 1, `${order.join(' then ')}: one follow-up`);
  assert.match(timers[0].instruction, /verify B/);
  assert.equal(readPendingGatewayRestart(), null);
}

// 6b2b. The newer request's timer keeps failing: only that request stays pending, and it is delivered once.
{
  timers.length = 0;
  queueGatewayRestart({ ctx: baseCtx as any, requester: asks(1, 'verify A') });
  const attempt = readPendingGatewayRestart()!;
  const captured: any = { ...baseCtx, queuedRestart: { id: attempt.id, requestedAt: 0, requesters: attempt.requesters } };
  queueGatewayRestart({ ctx: baseCtx as any, requester: asks(2, 'verify B') });
  fs.writeFileSync(file, JSON.stringify({ ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1 }));
  setGatewayRestartQueueStateDir(() => dir);
  let failures = 2;
  const flaky = { ...versioned, createTimer: (input: any) => {
    if (/verify B/.test(input.instruction) && failures-- > 0) throw new Error('timer store busy');
    return timerDeps.createTimer(input);
  } };
  scheduleQueuedRestartContinuations(null, flaky);
  scheduleQueuedRestartContinuations(captured, flaky);
  assert.equal(timers.length, 0, 'the older request is not delivered on its own');
  scheduleQueuedRestartContinuations(null, flaky);
  assert.equal(timers.length, 1);
  assert.match(timers[0].instruction, /verify B/);
  assert.deepEqual(readPendingWakeups(), []);
}

// 6b3. A request that reaches the new gateway before its boot pass keeps the previous gateway's requesters.
for (const ranAsQueued of [undefined, true]) {
  timers.length = 0;
  queueGatewayRestart({ ctx: { ...baseCtx, affectedFiles: ['electron/main.js'] } as any, requester: { sessionId: 'chat_old', reason: 'o', requestedAt: 1 } });
  fs.writeFileSync(file, JSON.stringify({ ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1, ranAsQueued }));
  setGatewayRestartQueueStateDir(() => dir);
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_relayed', reason: 'n', requestedAt: 2 } });
  const joined = readPendingGatewayRestart()!;
  assert.equal(isGatewayRestartDrainActive(), true, 'owned by this gateway');
  assert.deepEqual(joined.requesters.map((r) => r.sessionId), ['chat_old', 'chat_relayed']);
  assert.deepEqual(joined.ctx.affectedFiles, ranAsQueued ? undefined : ['electron/main.js'], 'an app relaunch that is still owed is kept');
  scheduleQueuedRestartContinuations(null, versioned);
  assert.ok(readPendingGatewayRestart(), 'the boot pass leaves the owned request queued');
  clearPendingGatewayRestart();
}

// 6c. Parked supervisor does not block; executing supervisor does.
const sup = (toolAction: string) => ({ ...running('sup', 'Prometheus active supervision'), recoveryData: { supervisionId: 's1' }, checkpoint: { event: 'tool_call', toolAction } });
assert.equal(evaluateQueuedRestart({ runtimes: [sup('supervision_wait')], quietSince: 0, now: 20, quietMs: 10 }).fire, true);
assert.equal(evaluateQueuedRestart({ runtimes: [sup('send')], quietSince: 0, now: 20, quietMs: 10 }).fire, false);
assert.equal(evaluateQueuedRestart({ runtimes: [{ ...sup('supervision_wait'), checkpoint: { event: 'tool_result', toolAction: 'supervision_wait' } }], quietSince: 0, now: 20, quietMs: 10 }).fire, false);

// 6d. A mirror of a previous gateway's turn blocks only while that process lives
// (2026-12-02: four mirrors of a dead gateway held a restart for 218 minutes).
const mirror = { ...running('chat_m', 'Main chat'), remoteHostPid: 4242 };
assert.equal(activeRestartBlockers([mirror], () => true).length, 1, 'a live host\'s carried turn still blocks');
assert.equal(activeRestartBlockers([mirror], () => false).length, 0, 'a dead host\'s mirror never holds a restart');
assert.equal(activeRestartBlockers([running('chat_l')], () => false).length, 1, 'local runtimes are not host-checked');
assert.equal(evaluateQueuedRestart({ runtimes: [{ ...mirror, remoteHostPid: process.pid }], quietSince: 0, now: 20, quietMs: 10 }).fire, false, 'the default liveness check keeps a live host\'s mirror blocking');

// 7. Cancel clears the drain.
queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_c', reason: 'c', requestedAt: 4 } });
assert.equal(isGatewayRestartDrainActive(), true);
assert.ok(clearPendingGatewayRestart());
assert.equal(isGatewayRestartDrainActive(), false);
assert.equal(toQueuedRestartContext({ ...baseCtx, forwardedToPid: 9 } as any).forwardedToPid, undefined);

// 8. Runner: waits while busy, fires once quiet, passes requesters, re-queues on failure.
async function runnerScenario(): Promise<void> {
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_r', reason: 'r', requestedAt: 5 } });
  let busy = true;
  const calls: any[] = [];
  let failNext = true;
  const runner = startGatewayRestartQueueRunner({
    listRuntimes: () => (busy ? [running('team_y')] : []),
    restart: async (ctx) => { calls.push(ctx); if (failNext) { failNext = false; throw new Error('boom'); } },
    tickMs: 500,
    quietMs: 0,
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const count = (): number => calls.length;
  await sleep(1200);
  assert.equal(count(), 0, 'never fires while busy');
  busy = false;
  await sleep(1200);
  assert.ok(count() >= 1);
  assert.equal(calls[0].queuedRestart.requesters[0].sessionId, 'chat_r');
  if (count() === 1) await sleep(1200);
  assert.equal(count(), 2, 'failed attempt stays queued and retries');
  assert.equal(readPendingGatewayRestart()?.ranAsQueued, true, 'the record survives until the restart is accepted');
  assert.match(describePendingGatewayRestart([]), /is running now/);
  runner.stop();
  // The next process finds the record: one follow-up, whether or not the restart context was written.
  const left = readPendingGatewayRestart()!;
  for (const restartCtx of [null, calls[1]]) {
    timers.length = 0;
    fs.writeFileSync(file, JSON.stringify({ ...left, gatewayPid: process.pid + 1 }));
    setGatewayRestartQueueStateDir(() => dir);
    const neverAgain = { ...timerDeps, restartStillNeeded: () => true };
    assert.equal(scheduleQueuedRestartContinuations(restartCtx, neverAgain), 1);
    assert.equal(scheduleQueuedRestartContinuations(restartCtx, neverAgain), 0, 'no duplicate follow-up');
    assert.match(timers[0].instruction, /queued has now run/);
    assert.equal(readPendingGatewayRestart(), null, 'a restart that ran is not adopted and run again');
  }

  // Restart that resolves without the process exiting (spawn/handoff failure) is restored.
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_s', reason: 's', requestedAt: 6 } });
  let resolvedCalls = 0;
  const runner2 = startGatewayRestartQueueRunner({
    listRuntimes: () => [],
    restart: async () => { resolvedCalls += 1; },
    tickMs: 500,
    quietMs: 0,
    acceptanceMs: 300,
  });
  await sleep(900);
  assert.ok(resolvedCalls >= 1);
  const restored = readPendingGatewayRestart();
  assert.ok(restored, 'silent launch failure keeps the restart queued');
  assert.match(String(restored?.lastError), /still running/);
  runner2.stop();
  clearPendingGatewayRestart();

  // Continuous work never leaves a quiet moment (2026-12-24: 94 and 145+ min).
  // After the wait limit the restart carries the running turns, or keeps waiting.
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_w', reason: 'w', requestedAt: 1 } });
  let carryable = false;
  const firedAt: number[] = [];
  const queuedAt = Date.now();
  const busyRunner = startGatewayRestartQueueRunner({
    listRuntimes: () => [running('chat_long', 'Main chat')],
    restart: async () => { firedAt.push(Date.now()); return 'handoff_aborted'; },
    canCarryRunningTurns: (ctx) => { assert.equal(ctx.queuedRestart?.firedByQueue, true); return carryable; },
    maxQuietWaitMs: 2000,
    tickMs: 500,
    quietMs: 0,
    acceptanceMs: 700,
  });
  const until = async (test: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 8000;
    while (!test()) { assert.ok(Date.now() < deadline, `timed out: ${what}`); await sleep(20); }
  };
  await sleep(3000);
  assert.equal(firedAt.length, 0, 'a turn that cannot be carried is never interrupted');
  carryable = true;
  await until(() => firedAt.length === 1, 'restart carries the running turn');
  assert.ok(firedAt[0] - queuedAt >= 2000, 'not before the wait limit');
  assert.equal(isGatewayRestartDrainActive(), true, 'scheduled runs stay held during the attempt');
  // A chat that queues during the attempt joins the restored request; nobody is dropped.
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_late', reason: 'l', requestedAt: 2 } });
  await until(() => !!readPendingGatewayRestart()?.lastError, 'failed attempt restored');
  assert.deepEqual(readPendingGatewayRestart()?.requesters.map((r) => r.sessionId), ['chat_w', 'chat_late']);
  assert.equal(readPendingGatewayRestart()?.ranAsQueued, undefined);
  await until(() => firedAt.length === 2, 'retried');
  assert.ok(firedAt[1] - firedAt[0] >= 2000, 'a failed attempt waits a full limit before carrying turns again');
  // Cancelled during the attempt: the failed attempt must not bring it back.
  assert.ok(clearPendingGatewayRestart());
  await sleep(1300);
  assert.equal(readPendingGatewayRestart(), null, 'cancelled restart stays cancelled');
  assert.equal(firedAt.length, 2);
  busyRunner.stop();

  // A failed write of the in-flight record is a failed attempt, not a wedged queue.
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_disk', reason: 'd', requestedAt: 1 } });
  const realWrite = fs.writeFileSync;
  let diskFull = true;
  let restarts = 0;
  (fs as any).writeFileSync = (target: any, ...rest: any[]) => {
    if (diskFull && String(target).startsWith(file)) throw new Error('ENOSPC');
    return (realWrite as any)(target, ...rest);
  };
  const diskRunner = startGatewayRestartQueueRunner({ listRuntimes: () => [], restart: async () => { restarts += 1; }, tickMs: 500, quietMs: 0 });
  try {
    await until(() => !!readPendingGatewayRestart()?.lastError, 'failed write restored');
    assert.equal(restarts, 0, 'no restart without a durable record');
    diskFull = false;
    await until(() => restarts === 1, 'retries once the disk recovers');
  } finally {
    (fs as any).writeFileSync = realWrite;
    diskRunner.stop();
    clearPendingGatewayRestart();
  }

  // A gateway draining after a warm handoff leaves the replacement's queue alone:
  // it neither fires it nor wakes its requesters and deletes it as stale.
  queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_h', reason: 'h', requestedAt: 9 } });
  fs.writeFileSync(file, JSON.stringify({ ...readPendingGatewayRestart()!, gatewayPid: process.pid + 1 }));
  setGatewayRestartQueueStateDir(() => dir);
  let delivered = 0;
  let fired = 0;
  const runner3 = startGatewayRestartQueueRunner({
    listRuntimes: () => [],
    restart: async () => { fired += 1; },
    isHandoffDraining: () => true,
    deliverContinuations: () => { delivered += 1; },
    tickMs: 500,
    quietMs: 0,
  });
  await sleep(1200);
  runner3.stop();
  assert.equal(delivered, 0, 'draining host never runs the stale-record pass');
  assert.equal(fired, 0);
  assert.ok(readPendingGatewayRestart(), 'replacement restart still queued');
  clearPendingGatewayRestart();
}

// A chat waits only for a restart it asked for, that can still run here, and not for ever.
clearPendingGatewayRestart();
assert.equal(chatAwaitsQueuedRestart('chat_w'), false);
const awaited = queueGatewayRestart({ ctx: baseCtx as any, requester: { sessionId: 'chat_w', reason: 'w', requestedAt: 1 } }).pending;
assert.equal(chatAwaitsQueuedRestart('chat_w'), true);
assert.equal(chatAwaitsQueuedRestart('chat_other'), false, 'other chats keep working');
assert.equal(chatAwaitsQueuedRestart('chat_w', awaited.createdAt + 60_000, 60_000), false, 'bounded');
assert.equal(chatAwaitsQueuedRestart('chat_w', awaited.createdAt + 24 * 3_600_000, 0), false, 'bounded without a carry deadline too');
fs.writeFileSync(file, JSON.stringify({ ...awaited, lastError: 'spawn failed' }));
setGatewayRestartQueueStateDir(() => dir);
assert.equal(chatAwaitsQueuedRestart('chat_w'), false, 'a failed attempt lets the Goal go on');
clearPendingGatewayRestart();
assert.equal(chatAwaitsQueuedRestart('chat_w'), false);

assert.equal(turnAwaitsRestart({ data: { restart_queued: true } }), true);
assert.equal(turnAwaitsRestart({ args: { action: 'cancel' } }), false);
assert.equal(turnAwaitsRestart({ args: { action: 'cancel' }, error: true }), undefined, 'a failed cancel changes nothing');
assert.equal(turnAwaitsRestart({ args: { action: 'status' } }), undefined);

runnerScenario().then(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('gateway restart queue regressions passed');
}).catch((error) => { console.error(error); process.exit(1); });
