/**
 * Supervisor drain guard: a draining gateway with a hung event loop is killed
 * from outside (its in-process drain cap can never fire), and nothing that is
 * still making progress is killed before its cap.
 *
 * 2026-12-02: draining gateway 24980 stayed alive headless; on Windows its
 * handoff pipe stayed open, so its held turns blocked queued restarts with no
 * time limit until the pid was killed by hand.
 *
 *   npx tsx src/cli/draining-gateway-guard.regression.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS,
  DEFAULT_DRAINING_GATEWAY_STALL_MS,
  DEFAULT_SUPERVISOR_EXIT_PROBE_MS,
  DrainingGatewayGuard,
  KILL_DEADLINE_MARGIN_MS,
  awaitPendingKillEscalations,
  collectDescendantPids,
  descendantsSafeToKill,
  exitSupervisorForDesktop,
  formatDeadline,
  hastenPendingKillEscalations,
  killGatewayProcessTree,
  killGatewayProcessTreeAndWait,
  parsePsPidPpid,
  parsePsProcessTable,
  pendingKillEscalationCount,
  probeDrainingGatewaysBeforeExit,
  resolveDrainingGatewayLimits,
  resolveSupervisorExitBudget,
  resolveSupervisorExitProbeMs,
  retireDrainingGateways,
  type KillableProcess,
  type ProcessTableRow,
} from './draining-gateway-guard';
import { MAX_TIMER_DELAY_MS, setLongTimeout } from '../gateway/runtime/long-timeout';
import {
  GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE,
  GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE,
  isGatewayHandoffDrainBeat,
  isGatewayHandoffDrainBeatRequest,
} from '../gateway/runtime/gateway-handoff-protocol';

let finished = false;
process.on('exit', (code) => {
  if (code === 0 && !finished) {
    console.error('draining gateway guard regression: exited before finishing');
    process.exitCode = 1;
  }
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error(`timed out after ${timeoutMs}ms: ${label}`);
}

function fakeClockGuard(limits: { graceMs: number; stallMs: number }, onKill?: (pid: number, guard: DrainingGatewayGuard) => void) {
  let now = 1_000_000;
  const killed: number[] = [];
  const logs: string[] = [];
  const guard: DrainingGatewayGuard = new DrainingGatewayGuard({ now: () => now, kill: (pid) => { killed.push(pid); onKill?.(pid, guard); }, log: (line) => logs.push(line), limits });
  /** Advance in small steps, sweeping each step like the supervisor timer does. */
  const advance = (ms: number, step = 200) => {
    const kills = [] as ReturnType<DrainingGatewayGuard['sweep']>;
    for (let left = ms; left > 0; left -= step) {
      now += Math.min(step, left);
      kills.push(...guard.sweep());
    }
    return kills;
  };
  return { guard, killed, logs, advance, jump: (ms: number) => { now += ms; return guard.sweep(); }, tick: (ms: number) => { now += ms; }, now: () => now };
}

function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> {
  return Promise.race([promise, sleep(ms).then(() => 'pending' as const)]);
}

/** A fake child handle; pids are huge non-multiples of 4 so no real process can match. */
function fakeChild(pid: number) {
  const signals: string[] = [];
  const child: KillableProcess & { signals: string[] } = {
    pid,
    exitCode: null,
    signalCode: null,
    signals,
    kill(signal?: NodeJS.Signals | number) { signals.push(String(signal)); return true; },
  };
  return child;
}

// Answers the supervisor's exit-time beat request like lifecycle.ts startHandoffDrainBeat.
const answeringChildSource = `
  process.on('message', (message) => {
    if (message && message.type === '${GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE}') {
      process.send({ type: '${GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE}', hostPid: process.pid, at: Date.now(), running: 1, probeId: message.probeId });
    }
  });
  process.send({ ready: true });
  setInterval(() => {}, 1000);
`;
// Beat once (so it is a current build), then its event loop hangs for good.
const hungAtExitChildSource = `
  const { spawn } = require('node:child_process');
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  process.send({ type: '${GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE}', hostPid: process.pid, at: Date.now(), running: 1 });
  process.send({ ready: true, grandchild: grandchild.pid }, () => { for (;;) {} });
`;

/**
 * Round-3 regressions (exit-time stall probe, SIGKILL survives exit, identity
 * before SIGKILL, clamped deadline). Each block fails on 2700059df.
 * DRAIN_GUARD_ONLY=<name> runs just that block.
 */
async function exitProbeAndKillIdentityRegressions(only: string | undefined): Promise<void> {
  const want = (name: string) => !only || only === name;
  // Checked right at each block boundary (no wait): a tree kill one block leaks
  // would otherwise be hidden by the next block, or eat its exit budget.
  const assertNoPendingKills = (label: string) => {
    assert.equal(pendingKillEscalationCount(), 0, `${label}: no tree kill is left pending at the block boundary`);
  };

  // ── P3: a huge deadline never throws from toISOString ─────────────────────
  if (want('deadline')) {
    assert.equal(formatDeadline(1e20), '+275760-09-13T00:00:00.000Z', 'clamped to the largest Date');
    assert.doesNotThrow(() => formatDeadline(Number.POSITIVE_INFINITY));
    assert.equal(formatDeadline(Number.NaN), 'an unknown time');
    const t = fakeClockGuard({ graceMs: 1_000, stallMs: 60_000 });
    t.guard.track(999_999_811, { maxDrainMs: 1e300 });
    let retirement: ReturnType<typeof retireDrainingGateways> | null = null;
    assert.doesNotThrow(() => { retirement = retireDrainingGateways(t.guard, { sweepMs: 50, now: t.now, log: (line) => t.logs.push(line) }); }, 'retiring with an out-of-range deadline does not throw');
    (retirement as ReturnType<typeof retireDrainingGateways> | null)?.cancel();
    assert.match(t.logs.find((line) => /Supervisor is retiring/.test(line)) || '', /at most until \+275760-09-13T00:00:00\.000Z/);
    console.log('  huge deadline: clamped, no RangeError');
  }

  // ── Delayed SIGKILL only hits the same process (pid + start time) ──────────
  if (want('pid-reuse')) {
    assert.deepEqual(
      parsePsProcessTable('  101     1 Wed Dec  2 10:00:00 2026\n  202   101 Wed Dec  2 10:00:05 2026\nbad\n'),
      [{ pid: 101, ppid: 1, start: 'Wed Dec 2 10:00:00 2026' }, { pid: 202, ppid: 101, start: 'Wed Dec 2 10:00:05 2026' }],
    );
    assert.deepEqual(descendantsSafeToKill([{ pid: 5, ppid: 0, start: 'a' }], null), { kill: [], reused: [], unverified: [5] }, 'no table: identity unverifiable, nothing killed');
    const root = 999_999_901;
    const reused = 999_999_903;
    const same = 999_999_905;
    const gone = 999_999_907;
    const capture: ProcessTableRow[] = [
      { pid: root, ppid: 1, start: 'Wed Dec 2 10:00:00 2026' },
      { pid: reused, ppid: root, start: 'Wed Dec 2 10:00:01 2026' },
      { pid: same, ppid: root, start: 'Wed Dec 2 10:00:02 2026' },
      { pid: gone, ppid: reused, start: 'Wed Dec 2 10:00:03 2026' },
    ];
    // At SIGKILL time `reused` is a different process (new start time), `gone` exited.
    const later: ProcessTableRow[] = [
      { pid: root, ppid: 1, start: 'Wed Dec 2 10:00:00 2026' },
      { pid: reused, ppid: 1, start: 'Wed Dec 2 10:05:00 2026' },
      { pid: same, ppid: 1, start: 'Wed Dec 2 10:00:02 2026' },
    ];
    let tables = 0;
    const sent: Array<[number, string]> = [];
    const logs: string[] = [];
    const child = fakeChild(root);
    const escalation = killGatewayProcessTree(child, 150, {
      platform: 'linux',
      listProcesses: () => (tables++ === 0 ? capture : later),
      signal: (pid, signal) => sent.push([pid, signal]),
      log: (line) => logs.push(line),
    });
    await sleep(20); // the ps capture is async now
    assert.deepEqual(sent.filter(([, s]) => s === 'SIGTERM').map(([pid]) => pid).sort(), [reused, same, gone].sort(), 'the whole captured tree gets SIGTERM');
    assert.deepEqual(child.signals, ['SIGTERM']);
    await escalation;
    const sigkilled = sent.filter(([, s]) => s === 'SIGKILL').map(([pid]) => pid);
    assert.deepEqual(sigkilled, [same], 'only the pid with the same start time is SIGKILLed; a reused pid is not');
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], 'our own child handle that has not exited is SIGKILLed');
    assert.match(logs.join('\n'), new RegExp(`Not SIGKILLing pid\\(s\\) ${reused} .*different process`));
    // Our own handle already exited: the root is not SIGKILLed by pid either.
    const exited = fakeChild(999_999_909);
    const pending = killGatewayProcessTree(exited, 50, { platform: 'linux', listProcesses: () => [], signal: () => undefined });
    exited.exitCode = 0;
    await pending;
    assert.deepEqual(exited.signals, ['SIGTERM'], 'an exited child handle gets no SIGKILL');
    assertNoPendingKills('pid-reuse');
    console.log('  pid reuse: different start time is not SIGKILLed');
  }

  // ── A pending SIGKILL escalation survives the supervisor's desktop exit ────
  if (want('sigkill-survives-exit')) {
    const child = fakeChild(999_999_913);
    void killGatewayProcessTree(child, 400, { platform: 'linux', listProcesses: () => [], signal: () => undefined });
    assert.equal(pendingKillEscalationCount(), 1, 'the SIGKILL follow-up is tracked');
    const guard = new DrainingGatewayGuard({ kill: () => undefined, log: () => undefined });
    let exitCode: number | null = null;
    let sigkillBeforeExit = false;
    await exitSupervisorForDesktop(guard, {
      exitCode: 43,
      probeMs: 100,
      requestBeat: () => false,
      log: () => undefined,
      exit: (code) => { exitCode = code; sigkillBeforeExit = child.signals.includes('SIGKILL'); },
    });
    assert.equal(exitCode, 43);
    assert.equal(sigkillBeforeExit, true, 'the supervisor exits only after the pending SIGKILL ran');
    assert.equal(pendingKillEscalationCount(), 0);
    // Bounded: a kill that cannot finish in time (a stuck taskkill; a POSIX
    // grace would be shortened to fit the budget) does not hold the exit forever.
    const slow = fakeChild(999_999_917);
    const slowEscalation = killGatewayProcessTree(slow, undefined, { platform: 'win32', taskkill: async () => { await sleep(1_500); return true; } });
    const logs: string[] = [];
    const startedAt = Date.now();
    let boundedExit: number | null = null;
    await exitSupervisorForDesktop(guard, { exitCode: 0, probeMs: 100, requestBeat: () => false, log: (line) => logs.push(line), exit: (code) => { boundedExit = code; }, budgetMs: 300 });
    assert.equal(boundedExit, 0);
    assert.ok(Date.now() - startedAt < 1_200, 'the wait for SIGKILL follow-ups is bounded');
    assert.match(logs.join('\n'), /SIGKILL follow-up\(s\) still pending/);
    await slowEscalation;
    assert.equal(await awaitPendingKillEscalations(100), true);
    assertNoPendingKills('sigkill-survives-exit');
    console.log('  pending SIGKILL: runs before the supervisor exits (bounded)');
  }

  // ── Exit-43 probe: a hung drainer is killed, an answering one is kept ──────
  if (want('exit-probe')) {
    assert.equal(isGatewayHandoffDrainBeatRequest({ type: GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE, at: 1 }), true);
    assert.equal(resolveSupervisorExitProbeMs({}), DEFAULT_SUPERVISOR_EXIT_PROBE_MS);
    assert.equal(DEFAULT_SUPERVISOR_EXIT_PROBE_MS, 15_000, 'production probe window is 15 s');
    assert.equal(resolveSupervisorExitProbeMs({ PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: '2500' } as any), 2_500);
    assert.equal(resolveSupervisorExitProbeMs({ PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: 'junk' } as any), DEFAULT_SUPERVISOR_EXIT_PROBE_MS);
    const logs: string[] = [];
    const children = new Map<number, ReturnType<typeof spawn>>();
    const exited = new Set<number>();
    // Stall limits far away: only the exit probe may kill here.
    const guard = new DrainingGatewayGuard({
      limits: { graceMs: 60 * 60 * 1000, stallMs: 60 * 60 * 1000 },
      log: (line) => logs.push(line),
      kill: (pid) => { const child = children.get(pid); if (child) void killGatewayProcessTree(child); },
    });
    let grandchild = 0;
    const ready = new Set<number>();
    const start = (source: string) => {
      const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
      const pid = child.pid!;
      children.set(pid, child);
      child.on('message', (message: any) => {
        if (isGatewayHandoffDrainBeat(message)) guard.beat(pid, message.probeId);
        if (message?.ready) ready.add(pid);
        if (message?.grandchild) grandchild = Number(message.grandchild);
      });
      child.once('exit', () => { exited.add(pid); guard.untrack(pid); });
      guard.track(pid, { maxDrainMs: 12 * 60 * 60 * 1000 });
      return pid;
    };
    const answering = start(answeringChildSource);
    const hung = start(hungAtExitChildSource);
    let cleanup: Array<[number, boolean]> = [];
    try {
      await waitFor(() => ready.has(answering) && ready.has(hung) && grandchild > 0, 10_000, 'both drainers ready');
      await sleep(200);
      assert.equal(pidAlive(grandchild), true);
      let exitCode: number | null = null;
      const result = await exitSupervisorForDesktop(guard, {
        exitCode: 43,
        probeMs: 2_000,
        log: (line) => logs.push(line),
        requestBeat: (pid, probeId) => {
          const child = children.get(pid);
          if (!child || !child.connected) return false;
          child.send({ type: GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE, at: Date.now(), probeId }, () => undefined);
          return true;
        },
        exit: (code) => { exitCode = code; },
      });
      assert.equal(exitCode, 43, 'the supervisor exits with the relaunch code after the probe');
      assert.deepEqual(result.killed, [hung], 'the drainer that did not answer is killed');
      assert.deepEqual(result.kept, [answering], 'the drainer that answered is kept');
      await waitFor(() => exited.has(hung), 10_000, 'hung drainer is dead');
      await waitFor(() => !pidAlive(grandchild), 10_000, 'its process tree is dead too');
      await sleep(300);
      assert.equal(exited.has(answering), false, 'the answering drainer keeps running');
      assert.equal(pidAlive(answering), true);
      const decisions = logs.filter((line) => /^\[GatewaySupervisor\] Exit probe: /.test(line));
      assert.equal(decisions.length, 2, `one [GatewaySupervisor] line per decision (${decisions.join(' | ')})`);
      assert.match(decisions.find((line) => line.includes(String(hung))) || '', /did not answer within 2s; .*Killing its process tree/);
      assert.match(decisions.find((line) => line.includes(String(answering))) || '', /answered; .*left running/);
      console.log('  exit-43 probe: hung drainer killed, answering drainer kept');
    } finally {
      // Awaited: on POSIX a tree kill stays pending through its SIGTERM grace,
      // and a leftover one would count against the next block's exit budget.
      cleanup = await Promise.all(Array.from(children)
        .filter(([pid]) => !exited.has(pid))
        .map(([pid, child]) => killGatewayProcessTreeAndWait(child, 5_000)
          .catch(() => false)
          .then((ok): [number, boolean] => [pid, ok])));
      try { if (grandchild && pidAlive(grandchild)) process.kill(grandchild, 'SIGKILL'); } catch {}
    }
    // Checked after the finally so a failure above is never masked by these.
    assert.deepEqual(cleanup.filter(([, ok]) => !ok).map(([pid]) => pid), [], 'every bounded cleanup kill finished in time (returned true)');
    assertNoPendingKills('exit-probe');
  }

  // ── Only a beat echoing the request's probe id answers the exit probe ──────
  if (want('stale-beat')) {
    const killed: number[] = [];
    const logs: string[] = [];
    const guard = new DrainingGatewayGuard({ limits: { graceMs: 60 * 60 * 1000, stallMs: 60 * 60 * 1000 }, kill: (pid) => killed.push(pid), log: (line) => logs.push(line) });
    const hung = 999_999_921;
    const answering = 999_999_923;
    guard.track(hung);
    guard.track(answering);
    guard.beat(hung);
    guard.beat(answering);
    const requests: string[] = [];
    const result = await probeDrainingGatewaysBeforeExit(guard, {
      probeMs: 600,
      pollMs: 20,
      log: (line) => logs.push(line),
      requestBeat: (pid, probeId) => {
        requests.push(String(probeId));
        // A periodic beat and one answering an earlier probe, both queued before
        // this request, are delivered after it: neither is an answer.
        setTimeout(() => { guard.beat(pid); guard.beat(pid, 'an-earlier-probe'); }, 30);
        if (pid === answering) setTimeout(() => guard.beat(pid, probeId), 60);
        return true;
      },
    });
    assert.deepEqual(result.killed, [hung], 'a stale beat delivered after the request does not keep a hung drainer alive');
    assert.deepEqual(killed, [hung], 'the hung drainer still gets killed');
    assert.deepEqual(result.kept, [answering], 'the drainer echoing the probe id is kept');
    assert.equal(new Set(requests).size, 2, 'every request carries its own probe id');
    assertNoPendingKills('stale-beat');
    console.log('  stale beat: only a beat echoing the probe id answers');
  }

  // ── One shared exit budget, async tree kills in parallel ───────────────────
  if (want('exit-budget')) {
    assertNoPendingKills('before exit-budget');
    const pids = [999_999_931, 999_999_933, 999_999_935];
    const stuck = pids[2];
    const started = new Map<number, number>();
    const ended = new Map<number, number>();
    const logs: string[] = [];
    const guard: DrainingGatewayGuard = new DrainingGatewayGuard({
      limits: { graceMs: 60 * 60 * 1000, stallMs: 60 * 60 * 1000 },
      log: (line) => logs.push(line),
      kill: (pid) => {
        void killGatewayProcessTree(fakeChild(pid), undefined, {
          platform: 'win32',
          // A slow taskkill for two drainers, one that outlives the budget.
          taskkill: async (target) => {
            started.set(target, Date.now());
            await sleep(target === stuck ? 2_000 : 400);
            ended.set(target, Date.now());
            return true;
          },
        }).then(() => guard.untrack(pid));
      },
    });
    for (const pid of pids) guard.track(pid);
    const startedAt = Date.now();
    let exitedAt = 0;
    const result = await exitSupervisorForDesktop(guard, {
      exitCode: 43,
      probeMs: 300,
      budgetMs: 1_500,
      pollMs: 20,
      requestBeat: () => true,
      log: (line) => logs.push(line),
      exit: () => { exitedAt = Date.now(); },
    });
    const totalMs = exitedAt - startedAt;
    assert.equal(started.size, 3, 'all three tree kills ran through the async taskkill');
    assert.ok(Math.max(...started.values()) - Math.min(...started.values()) < 100, 'the three tree kills run in parallel, not one after another');
    assert.ok(exitedAt > 0 && totalMs < 1_500 + 250, `total exit time ${totalMs}ms stays under the 1.5 s budget with 3 hung drainers`);
    assert.deepEqual([...result.killed].sort(), [...pids].sort());
    assert.ok(ended.has(pids[0]) && ended.has(pids[1]), 'the quick kills finished before the exit');
    assert.deepEqual(result.left, [stuck], 'the drainer whose kill outlived the budget is reported');
    assert.match(logs.join('\n'), new RegExp(`budget \\(1\\.5s\\) ran out .*exiting anyway\\. Draining gateway\\(s\\) left: ${stuck}\\.`));
    await waitFor(() => pendingKillEscalationCount() === 0, 5_000, 'the stuck kill settles');
    assertNoPendingKills('exit-budget');
    console.log(`  exit budget: 3 hung drainers, exited after ${totalMs}ms (budget 1500ms), left drainer logged`);
  }

  // ── Quit (0) uses the short probe window; relaunch (43) the long one ───────
  if (want('quit-window')) {
    const env = { PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: '60000' } as NodeJS.ProcessEnv;
    for (const [code, probe, total] of [[0, 8_000, 10_000], [43, 15_000, 25_000]]) {
      const pid = 999_999_941;
      const guard = new DrainingGatewayGuard({ kill: () => undefined, log: () => undefined });
      guard.track(pid);
      const logs: string[] = [];
      const result = await exitSupervisorForDesktop(guard, {
        exitCode: code,
        env,
        pollMs: 20,
        requestBeat: (target, probeId) => { setTimeout(() => guard.beat(target, probeId), 10); return true; },
        log: (line) => logs.push(line),
        exit: () => undefined,
      });
      assert.equal(result.probeMs, probe, `exit ${code}: probe window ${probe} ms`);
      assert.equal(result.budgetMs, total, `exit ${code}: cleanup budget ${total} ms`);
      assert.deepEqual(result.kept, [pid]);
      assert.match(logs[0] || '', new RegExp(`for ${probe / 1000}s within a ${total / 1000}s cleanup budget`));
    }
    assert.deepEqual(resolveSupervisorExitBudget(0, {}), { probeMs: 8_000, totalMs: 10_000 }, 'quit: 8 s probe inside 10 s');
    assert.equal(resolveSupervisorExitBudget(0, { PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: '2500' } as any).probeMs, 2_500, 'quit: a shorter env window wins');
    assert.deepEqual(resolveSupervisorExitBudget(43, {}), { probeMs: 15_000, totalMs: 25_000 }, 'relaunch: 15 s probe inside 25 s');
    assert.deepEqual(resolveSupervisorExitBudget(43, env), { probeMs: 15_000, totalMs: 25_000 }, 'relaunch caps the env window at 15 s');
    // Astra r4 P2: the env override (and its 100 ms minimum) is a quit-only knob.
    for (const raw of ['2500', '5']) {
      assert.equal(resolveSupervisorExitBudget(43, { PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: raw } as any).probeMs, 15_000, `relaunch keeps its 15 s window with PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS=${raw}`);
    }
    assert.equal(resolveSupervisorExitBudget(0, { PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS: '5' } as any).probeMs, 100, 'quit: the env minimum still applies');
    console.log('  quit window: exit 0 probes 8 s within 10 s, exit 43 15 s within 25 s');
  }

  // ── POSIX quit: a SIGTERM-deaf hung drainer is SIGKILLed inside the budget ─
  // Astra r4 P2: the fixed 2.5 s SIGTERM grace outlived what was left of the
  // quit budget after the probe (8 s of 10 s), so the SIGKILL never ran.
  if (want('quit-sigkill-in-budget')) {
    assertNoPendingKills('before quit-sigkill-in-budget');
    const deaf = (pid: number) => {
      const child = fakeChild(pid);
      const at = new Map<string, number>();
      child.kill = (signal?: NodeJS.Signals | number) => { child.signals.push(String(signal)); at.set(String(signal), Date.now()); return true; };
      return { child, at };
    };
    const hung = deaf(999_999_951);
    // Killed by a sweep just before the exit started; still in its SIGTERM grace.
    const earlier = deaf(999_999_953);
    void killGatewayProcessTree(earlier.child, undefined, { platform: 'linux', listProcesses: () => [], signal: () => undefined });
    // Astra r5 P3: the exit must start only once that kill is really IN its
    // grace (its ps read done, SIGTERM sent, grace timer armed). SIGTERM and the
    // timer are set in the same synchronous step, so a recorded SIGTERM means
    // the timer is armed; only the hastener's wake can then cut it short.
    await waitFor(() => earlier.at.has('SIGTERM'), 2_000, 'the earlier kill sent SIGTERM and armed its grace timer');
    await sleep(20);
    assert.deepEqual(earlier.child.signals, ['SIGTERM'], 'the earlier kill is in its SIGTERM grace when the exit starts');
    const guard = new DrainingGatewayGuard({
      limits: { graceMs: 60 * 60 * 1000, stallMs: 60 * 60 * 1000 },
      log: () => undefined,
      kill: (pid, killOptions) => {
        void killGatewayProcessTree(hung.child, undefined, { platform: 'linux', listProcesses: () => [], signal: () => undefined, deadlineAt: killOptions?.deadlineAt });
      },
    });
    guard.track(hung.child.pid!);
    const budgetMs = 1_600;
    const startedAt = Date.now();
    let atExit: string[] = [];
    let earlierAtExit: string[] = [];
    const result = await exitSupervisorForDesktop(guard, {
      exitCode: 0,
      probeMs: 1_000, // the probe eats most of the budget, like 8 s of 10 s
      budgetMs,
      pollMs: 20,
      requestBeat: () => true,
      log: () => undefined,
      exit: () => { atExit = [...hung.child.signals]; earlierAtExit = [...earlier.child.signals]; },
    });
    assert.deepEqual(result.killed, [hung.child.pid]);
    assert.deepEqual(atExit, ['SIGTERM', 'SIGKILL'], 'the SIGTERM-deaf hung drainer got SIGKILL before the supervisor exited');
    assert.ok((hung.at.get('SIGKILL') || Infinity) <= startedAt + budgetMs, 'its SIGKILL landed inside the quit budget');
    assert.deepEqual(earlierAtExit, ['SIGTERM', 'SIGKILL'], 'a kill already in its SIGTERM grace was hastened to SIGKILL inside the budget too');
    assert.deepEqual(result.left, [], 'nothing was left pending at the budget boundary');
    assertNoPendingKills('quit-sigkill-in-budget');
    console.log('  quit budget: SIGTERM-deaf drainer SIGKILLed inside the budget');
  }

  // ── Astra r5 P2: a slow first ps never delays the gateway's own signals ────
  // The tree-capture ps could use the whole budget, so the gateway got SIGKILL
  // only at (or after) the deadline (1,601 ms vs a 1,600 ms budget).
  if (want('slow-first-read')) {
    assertNoPendingKills('before slow-first-read');
    const timed = (pid: number) => {
      const child = fakeChild(pid);
      const at = new Map<string, number>();
      child.kill = (signal?: NodeJS.Signals | number) => { child.signals.push(String(signal)); at.set(String(signal), Date.now()); return true; };
      return { child, at };
    };
    // (a) ps answers only after the deadline. The table is resolved by hand once
    // the kill is over, so the test proves the late table itself is ignored.
    const root = 999_999_971;
    const late = 999_999_973;
    const slow = timed(root);
    const sent: Array<[number, string]> = [];
    const logs: string[] = [];
    const startedAt = Date.now();
    const deadlineAt = startedAt + 800;
    const lateTable: ProcessTableRow[] = [{ pid: root, ppid: 1, start: 'a' }, { pid: late, ppid: root, start: 'b' }];
    let resolveLate!: (rows: ProcessTableRow[]) => void;
    const lateRead = new Promise<ProcessTableRow[]>((r) => { resolveLate = r; });
    await killGatewayProcessTree(slow.child, undefined, {
      platform: 'linux',
      deadlineAt,
      listProcesses: () => lateRead,
      signal: (pid, signal) => sent.push([pid, signal]),
      log: (line) => logs.push(line),
    });
    assert.deepEqual(slow.child.signals, ['SIGTERM', 'SIGKILL'], 'the gateway handle gets SIGTERM and SIGKILL although ps never answered');
    assert.ok((slow.at.get('SIGKILL') ?? Infinity) < deadlineAt, `its SIGKILL lands inside the deadline (at +${(slow.at.get('SIGKILL') ?? 0) - startedAt}ms of 800ms)`);
    assert.ok((slow.at.get('SIGTERM') ?? Infinity) <= deadlineAt - KILL_DEADLINE_MARGIN_MS + 100, 'the first read is cut off KILL_DEADLINE_MARGIN_MS before the deadline');
    resolveLate(lateTable);
    await sleep(20);
    assert.deepEqual(sent, [], 'a table that arrives late is ignored (nothing from it is signalled)');
    assert.deepEqual(slow.child.signals, ['SIGTERM', 'SIGKILL'], 'the late table adds no signal to the gateway handle');
    assert.match(logs.join('\n'), new RegExp(`gateway ${root}'s tree \\(ps did not answer before the kill deadline\\); killing only the gateway itself through its own handle`));
    // (a2) Astra #1087 r1 P2: the ps answer settles just AFTER its cutoff but
    // before the overdue wait timer runs. A fake clock, scoped to this block and
    // restored in finally, makes that ordering exact: the fake reader advances the
    // clock past the cutoff synchronously, then answers. No busy-wait, no sleep.
    // The late rows must not be used, and the reader must really have run.
    const realNow = Date.now;
    const FAKE_START = 2_000_000_000_000;
    let fakeNow = FAKE_START;
    Date.now = () => fakeNow;
    try {
      const edge = timed(999_999_977);
      const edgeChild = 999_999_979;
      const edgeSent: Array<[number, string]> = [];
      const edgeLogs: string[] = [];
      const edgeDeadline = fakeNow + KILL_DEADLINE_MARGIN_MS + 150;
      const edgeCutoff = edgeDeadline - KILL_DEADLINE_MARGIN_MS;
      let edgeReads = 0;
      await killGatewayProcessTree(edge.child, undefined, {
        platform: 'linux',
        deadlineAt: edgeDeadline,
        listProcesses: () => {
          edgeReads += 1;
          fakeNow = edgeCutoff + 1; // the answer settles after the cutoff
          return [{ pid: edge.child.pid!, ppid: 1, start: 'a' }, { pid: edgeChild, ppid: edge.child.pid!, start: 'b' }];
        },
        signal: (pid, signal) => edgeSent.push([pid, signal]),
        log: (line) => edgeLogs.push(line),
      });
      assert.ok(edgeReads >= 1, 'the fake process reader was invoked (the late-result path was reached)');
      assert.deepEqual(edgeSent, [], 'a table that settles after the cutoff is not used, even before the wait timer fires');
      assert.deepEqual(edge.child.signals, ['SIGTERM', 'SIGKILL'], 'the gateway handle is still signalled');
      assert.match(edgeLogs.join('\n'), /ps did not answer before the kill deadline/);
      assert.equal(edgeReads, 1, 'the late rows caused no second table read');
    } finally {
      Date.now = realNow;
    }
    assert.equal(Date.now, realNow, 'the real clock is restored after (a2)');

    // (b) No deadline when the kill starts; the supervisor begins exiting while
    // the first ps is still running: the read is cut short too.
    const hastened = timed(999_999_975);
    const kill = killGatewayProcessTree(hastened.child, undefined, { platform: 'linux', listProcesses: () => sleep(3_000).then(() => []), signal: () => undefined, log: () => undefined });
    await sleep(50);
    const exitAt = Date.now() + 700;
    hastenPendingKillEscalations(exitAt);
    await kill;
    assert.deepEqual(hastened.child.signals, ['SIGTERM', 'SIGKILL']);
    assert.ok((hastened.at.get('SIGKILL') ?? Infinity) < exitAt, 'a deadline set while the first ps runs still gets the gateway SIGKILLed inside it');
    assertNoPendingKills('slow-first-read');
    console.log('  slow first ps: gateway handle signalled inside the deadline, late table ignored');
  }

  // ── Startup failure: retry and port cleanup wait for the tree kill ─────────
  // Astra r4 P2: the startup-failure path fired the async tree kill and went
  // straight to the retry and port cleanup.
  if (want('startup-failure-kill')) {
    const deafChild = fakeChild(999_999_961);
    const startedAt = Date.now();
    const inTime = await killGatewayProcessTreeAndWait(deafChild, 1_000, { platform: 'linux', listProcesses: () => [], signal: () => undefined });
    assert.equal(inTime, true, 'the bounded wait covers the SIGTERM grace and the SIGKILL');
    assert.deepEqual(deafChild.signals, ['SIGTERM', 'SIGKILL'], 'a SIGTERM-deaf child is SIGKILLed before the wait returns');
    assert.ok(Date.now() - startedAt < 1_500, 'the wait is bounded');
    assertNoPendingKills('startup-failure-kill (kill)');
    const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    assert.match(
      source,
      /await killGatewayProcessTreeAndWait\(child, [A-Z_]+[^;]*\);\s*\n\s*await clearUnhealthyGatewayPort\(child\.pid/,
      'the startup-failure path awaits the bounded tree kill before the port cleanup and retry',
    );
    console.log('  startup failure: bounded tree kill awaited before retry');
  }

  // ── Desktop exit happens at the budget boundary, with no extra delay ──────
  if (want('exit-boundary')) {
    const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    const call = source.slice(source.indexOf('void exitSupervisorForDesktop(drainGuard'));
    const exitLine = (call.match(/\n\s*exit: \(code\) =>[^\n]*/) || [''])[0];
    assert.match(exitLine, /process\.exit\(code\)/, 'the desktop exit callback exits the process');
    assert.doesNotMatch(exitLine, /setTimeout/, 'no delay is added outside the exit budget');
    console.log('  exit boundary: no delay outside the budget');
  }

  // ── An unknown DRAIN_GUARD_ONLY value is rejected, not silently "ok" ───────
  if (want('only-selector')) {
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]], {
      env: { ...process.env, DRAIN_GUARD_ONLY: 'no-such-block' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.on('data', (chunk) => { output += chunk; });
    const code = await new Promise<number | null>((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
    assert.notEqual(code, 0, `an unknown DRAIN_GUARD_ONLY exits non-zero (${output.trim()})`);
    assert.match(output, /unknown DRAIN_GUARD_ONLY="no-such-block"; expected one of: deadline, /);
    assert.doesNotMatch(output, /regression \(no-such-block\): ok/);
    console.log('  DRAIN_GUARD_ONLY: unknown value rejected');
  }
}

const DRAIN_GUARD_BLOCKS = ['deadline', 'pid-reuse', 'sigkill-survives-exit', 'exit-probe', 'stale-beat', 'exit-budget', 'quit-window', 'quit-sigkill-in-budget', 'slow-first-read', 'startup-failure-kill', 'exit-boundary', 'only-selector'];

async function main(): Promise<void> {
  const only = process.env.DRAIN_GUARD_ONLY || undefined;
  if (only !== undefined && !DRAIN_GUARD_BLOCKS.includes(only)) {
    finished = true;
    console.error(`draining gateway guard regression: unknown DRAIN_GUARD_ONLY=${JSON.stringify(only)}; expected one of: ${DRAIN_GUARD_BLOCKS.join(', ')}.`);
    process.exit(2);
  }
  await exitProbeAndKillIdentityRegressions(only);
  if (only) {
    finished = true;
    console.log(`draining gateway guard regression (${only}): ok`);
    return;
  }

  // ── Limits ──────────────────────────────────────────────────────────────────
  assert.deepEqual(resolveDrainingGatewayLimits({}), { graceMs: DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS, stallMs: DEFAULT_DRAINING_GATEWAY_STALL_MS });
  assert.equal(DEFAULT_DRAINING_GATEWAY_STALL_MS, 10 * 60 * 1000, 'production stall limit is 10 min');
  assert.equal(DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS, 30 * 60 * 1000, 'production kill is 30 min past the host cap');
  assert.deepEqual(resolveDrainingGatewayLimits({ PROMETHEUS_SUPERVISOR_DRAIN_STALL_MS: '5', PROMETHEUS_SUPERVISOR_DRAIN_KILL_GRACE_MS: '7' } as any), { graceMs: 7, stallMs: 1_000 }, 'the stall limit is clamped to >= 1s');
  assert.deepEqual(resolveDrainingGatewayLimits({ PROMETHEUS_SUPERVISOR_DRAIN_STALL_MS: 'junk' } as any).stallMs, DEFAULT_DRAINING_GATEWAY_STALL_MS);
  assert.equal(isGatewayHandoffDrainBeat({ type: GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE, hostPid: 5, at: 1, running: 0 }), true);
  assert.equal(isGatewayHandoffDrainBeat({ type: GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE, hostPid: 0 }), false);

  // ── A child that never reports (older build) is held until its cap + grace ─
  {
    const t = fakeClockGuard({ graceMs: 500, stallMs: 2_000 });
    t.guard.track(11, { maxDrainMs: 1_000 });
    assert.equal(t.guard.deadlineFor(11), t.now() + 1_500);
    assert.deepEqual(t.advance(1_400), [], 'never killed before its cap + grace, even without beats');
    const kills = t.advance(200);
    assert.deepEqual(kills.map((k) => [k.pid, k.reason]), [[11, 'drain_cap']]);
    assert.deepEqual(t.killed, [11]);
    assert.match(t.logs.at(-1) || '', /Draining gateway 11 .*past its drain cap.*Killing its process tree/);
    assert.deepEqual(t.advance(1_000), [], 'no repeated kill while the exit is pending');
    assert.deepEqual(t.advance(30_000).map((k) => k.pid), [11], 'still tracked 30s later: killed again');
    t.guard.untrack(11);
    assert.deepEqual(t.advance(60_000), [], 'an exited child is never killed');
  }

  // ── A child that beats keeps draining; one whose beats stop is hung ─────────
  {
    const t = fakeClockGuard({ graceMs: 0, stallMs: 2_000 });
    t.guard.track(21, { maxDrainMs: 12 * 60 * 60 * 1000 });
    t.guard.track(22, { maxDrainMs: 12 * 60 * 60 * 1000 });
    t.guard.beat(21);
    t.guard.beat(22);
    for (let i = 0; i < 20; i += 1) {
      const kills = t.advance(1_000);
      assert.ok(!kills.some((k) => k.pid === 21), 'a beating child is never killed before its cap');
      if (i < 3) assert.deepEqual(kills, [], 'nothing is killed while both still beat');
      t.guard.beat(21);
      if (i < 3) t.guard.beat(22);
    }
    assert.deepEqual(t.killed, [22], 'only the child whose beats stopped is killed');
    assert.match(t.logs.find((line) => /22/.test(line)) || '', /no drain progress .*event loop is hung/);
    t.guard.beat(9999);
    assert.equal(t.guard.has(9999), false, 'a beat from an untracked pid does nothing');
  }

  // ── Machine sleep: the supervisor was suspended too; nobody is killed ──────
  {
    const t = fakeClockGuard({ graceMs: 0, stallMs: 2_000 });
    t.guard.track(31, { maxDrainMs: 12 * 60 * 60 * 1000 });
    t.guard.beat(31);
    t.advance(400);
    assert.deepEqual(t.jump(60 * 60 * 1000), [], 'a one-hour sweep gap restarts the stall clock');
    assert.match(t.logs.at(-1) || '', /Supervisor was not running/);
    assert.deepEqual(t.advance(2_000).map((k) => k.reason), ['stalled'], 'still silent after waking: killed');
  }

  // ── POSIX tree kill: the descendant tree is captured from ps before signalling ─
  {
    const rows = parsePsPidPpid('    1     0\n  100     1\n  200   100\n  201   100\n  300   200\n  301   300\n  999     1\n garbage line\n\n  400   400\n');
    assert.deepEqual(rows.find((row) => row[0] === 300), [300, 200]);
    assert.equal(rows.some((row) => Number.isNaN(row[0])), false, 'malformed lines are skipped');
    assert.deepEqual(collectDescendantPids(100, rows), [200, 201, 300, 301], 'grandchildren and deeper are included, root and unrelated pids are not');
    assert.deepEqual(collectDescendantPids(301, rows), [], 'a leaf has no descendants');
    assert.deepEqual(collectDescendantPids(400, rows), [], 'a self-parented row cannot loop');
    const cyclic: Array<[number, number]> = [[2, 1], [3, 2], [1, 3]];
    assert.deepEqual(collectDescendantPids(1, cyclic), [2, 3], 'a cyclic table terminates');
    const wide: Array<[number, number]> = Array.from({ length: 10_000 }, (_, i) => [i + 2, 1] as [number, number]);
    assert.equal(collectDescendantPids(1, wide, 50).length, 50, 'the walk is bounded');
  }

  // ── Long timeouts never overflow Node's 32-bit timer ───────────────────────
  {
    let fired = 0;
    const overflowing = setLongTimeout(() => { fired += 1; }, MAX_TIMER_DELAY_MS + 15 * 60 * 1000);
    const plain = setLongTimeout(() => { fired += 10; }, 5);
    await sleep(150);
    assert.equal(fired, 10, 'a delay above 2^31-1 ms does not fire after 1 ms; a short one fires');
    overflowing.cancel();
    plain.cancel();
    let fakeNow = 0;
    let rearmed = 0;
    const chunked = setLongTimeout(() => { rearmed += 1; }, 100_000, { now: () => fakeNow, maxStepMs: 20 });
    await sleep(120);
    assert.equal(rearmed, 0, 're-armed in bounded steps until the absolute deadline');
    fakeNow = 100_000;
    await waitFor(() => rearmed === 1, 2_000, 'fires once the absolute deadline is reached');
    chunked.cancel();
    let cancelled = 0;
    setLongTimeout(() => { cancelled += 1; }, 30).cancel();
    await sleep(80);
    assert.equal(cancelled, 0, 'cancel stops it');
  }

  // ── Supervisor retirement: draining children stay guarded until they exit ──
  {
    const t = fakeClockGuard({ graceMs: 1_000, stallMs: 4_000 }, (pid, guard) => guard.untrack(pid));
    t.guard.track(41, { maxDrainMs: 12 * 60 * 60 * 1000 });
    t.guard.track(42, { maxDrainMs: 12 * 60 * 60 * 1000 });
    t.guard.beat(41);
    t.guard.beat(42);
    t.tick(4_100);
    t.guard.beat(41);
    // 42 beat once and has been silent for >= stallMs: killed the moment the supervisor retires.
    const retirement = retireDrainingGateways(t.guard, { sweepMs: 50, settleMs: 0, now: t.now, log: (line) => t.logs.push(line) });
    assert.deepEqual(t.killed, [42], 'an already stalled child is killed when the supervisor retires');
    assert.match(t.logs.find((line) => /Supervisor is retiring/.test(line)) || '', /2 draining gateway\(s\) \(41, 42\)/);
    for (let i = 0; i < 10; i += 1) {
      await sleep(40);
      t.tick(250);
      t.guard.beat(41);
    }
    assert.equal(await settledWithin(retirement.done, 0), 'pending', 'the retiring supervisor stays alive while a beating child drains');
    assert.deepEqual(t.killed, [42], 'a child still making progress is not killed during retirement');
    // 41's event loop hangs after the supervisor began retiring: still swept and killed.
    for (let i = 0; i < 40 && t.guard.has(41); i += 1) {
      await sleep(40);
      t.tick(250);
    }
    assert.deepEqual(t.killed, [42, 41], 'a child that hangs during retirement is still killed');
    assert.equal(await settledWithin(retirement.done, 1_000), 'drained');
  }
  {
    // A child that will not die: the retiring supervisor gives up at its deadline.
    const t = fakeClockGuard({ graceMs: 1_000, stallMs: 60_000 });
    t.guard.track(51, { maxDrainMs: 2_000 });
    const retirement = retireDrainingGateways(t.guard, { sweepMs: 50, settleMs: 0, now: t.now });
    await sleep(120);
    assert.equal(await settledWithin(retirement.done, 0), 'pending', 'held until its deadline');
    t.tick(3_000);
    assert.equal(await settledWithin(retirement.done, 1_000), 'deadline');
    assert.deepEqual(t.killed, [51], 'killed at the deadline before the supervisor exits');
  }
  {
    const t = fakeClockGuard({ graceMs: 0, stallMs: 2_000 });
    assert.equal(await settledWithin(retireDrainingGateways(t.guard, { sweepMs: 50 }).done, 500), 'drained', 'nothing tracked: retires at once');
    t.guard.track(61, { maxDrainMs: 60_000 });
    const retirement = retireDrainingGateways(t.guard, { sweepMs: 50, now: t.now });
    retirement.cancel();
    assert.equal(await settledWithin(retirement.done, 500), 'cancelled', 'stop() during retirement cancels it');
  }

  // ── Real hung children: killed with their process tree ─────────────────────
  const hungChildSource = (beats: number) => `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    let sent = 0;
    const beat = setInterval(() => {
      if (sent >= ${beats}) {
        clearInterval(beat);
        process.send({ ready: true, grandchild: grandchild.pid }, () => { for (;;) {} });
        return;
      }
      sent += 1;
      process.send({ type: '${GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE}', hostPid: process.pid, at: Date.now(), running: 1 });
    }, 100);
    // A SIGTERM handler never runs on a hung loop; the guard must not rely on it.
    process.on('SIGTERM', () => {});
  `;
  async function runHungChild(label: string, beats: number, track: { maxDrainMs: number }, limits: { graceMs: number; stallMs: number }, expected: 'stalled' | 'drain_cap', retire = false) {
    const child = spawn(process.execPath, ['-e', hungChildSource(beats)], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
    const kills: string[] = [];
    let grandchild = 0;
    const guard = new DrainingGatewayGuard({
      limits,
      log: (line) => kills.push(line),
      kill: () => killGatewayProcessTree(child),
    });
    child.on('message', (message: any) => {
      if (isGatewayHandoffDrainBeat(message) && child.pid) guard.beat(child.pid);
      if (message?.ready) grandchild = Number(message.grandchild);
    });
    let exited = false;
    child.once('exit', () => { exited = true; if (child.pid) guard.untrack(child.pid); });
    guard.track(child.pid!, track);
    const startedAt = Date.now();
    // retire: the supervisor stops its own sweep timer and retires right away,
    // while the child is still beating; the retirement must keep guarding it.
    const timer = retire ? null : setInterval(() => guard.sweep(), 250);
    const retirement = retire ? retireDrainingGateways(guard, { sweepMs: 250, settleMs: 0 }) : null;
    try {
      await waitFor(() => grandchild > 0, 10_000, `${label}: child reports its grandchild then hangs`);
      assert.equal(pidAlive(grandchild), true);
      await waitFor(() => exited, 20_000, `${label}: hung child is killed`);
      if (retirement) assert.equal(await settledWithin(retirement.done, 5_000), 'drained', `${label}: retirement ends once the child is gone`);
      const tookMs = Date.now() - startedAt;
      assert.ok(kills.some((line) => (expected === 'stalled' ? /no drain progress/ : /past its drain cap/).test(line)), `${label}: logged the ${expected} kill (${kills.join(' | ')})`);
      await waitFor(() => !pidAlive(grandchild), 10_000, `${label}: its process tree is killed too`);
      console.log(`  ${label}: killed after ${tookMs}ms`);
    } finally {
      if (timer) clearInterval(timer);
      retirement?.cancel();
      try { if (!exited) child.kill('SIGKILL'); } catch {}
      try { if (grandchild && pidAlive(grandchild)) process.kill(grandchild, 'SIGKILL'); } catch {}
    }
  }
  await runHungChild('beats then hangs', 3, { maxDrainMs: 60 * 60 * 1000 }, { graceMs: 0, stallMs: 1_500 }, 'stalled');
  await runHungChild('never beats, past its cap', 0, { maxDrainMs: 1 }, { graceMs: 2_000, stallMs: 60_000 }, 'drain_cap');
  await runHungChild('hangs after its supervisor began retiring', 3, { maxDrainMs: 60 * 60 * 1000 }, { graceMs: 0, stallMs: 1_500 }, 'stalled', true);

  finished = true;
  console.log('draining gateway guard regression: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
