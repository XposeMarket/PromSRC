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
import {
  DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS,
  DEFAULT_DRAINING_GATEWAY_STALL_MS,
  DrainingGatewayGuard,
  killGatewayProcessTree,
  resolveDrainingGatewayLimits,
} from './draining-gateway-guard';
import { GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE, isGatewayHandoffDrainBeat } from '../gateway/runtime/gateway-handoff-protocol';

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

function fakeClockGuard(limits: { graceMs: number; stallMs: number }) {
  let now = 1_000_000;
  const killed: number[] = [];
  const logs: string[] = [];
  const guard = new DrainingGatewayGuard({ now: () => now, kill: (pid) => killed.push(pid), log: (line) => logs.push(line), limits });
  /** Advance in small steps, sweeping each step like the supervisor timer does. */
  const advance = (ms: number, step = 200) => {
    const kills = [] as ReturnType<DrainingGatewayGuard['sweep']>;
    for (let left = ms; left > 0; left -= step) {
      now += Math.min(step, left);
      kills.push(...guard.sweep());
    }
    return kills;
  };
  return { guard, killed, logs, advance, jump: (ms: number) => { now += ms; return guard.sweep(); }, now: () => now };
}

async function main(): Promise<void> {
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
  async function runHungChild(label: string, beats: number, track: { maxDrainMs: number }, limits: { graceMs: number; stallMs: number }, expected: 'stalled' | 'drain_cap') {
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
    const timer = setInterval(() => guard.sweep(), 250);
    try {
      await waitFor(() => grandchild > 0, 10_000, `${label}: child reports its grandchild then hangs`);
      assert.equal(pidAlive(grandchild), true);
      await waitFor(() => exited, 20_000, `${label}: hung child is killed`);
      const tookMs = Date.now() - startedAt;
      assert.ok(kills.some((line) => (expected === 'stalled' ? /no drain progress/ : /past its drain cap/).test(line)), `${label}: logged the ${expected} kill (${kills.join(' | ')})`);
      await waitFor(() => !pidAlive(grandchild), 10_000, `${label}: its process tree is killed too`);
      console.log(`  ${label}: killed after ${tookMs}ms`);
    } finally {
      clearInterval(timer);
      try { if (!exited) child.kill('SIGKILL'); } catch {}
      try { if (grandchild && pidAlive(grandchild)) process.kill(grandchild, 'SIGKILL'); } catch {}
    }
  }
  await runHungChild('beats then hangs', 3, { maxDrainMs: 60 * 60 * 1000 }, { graceMs: 0, stallMs: 1_500 }, 'stalled');
  await runHungChild('never beats, past its cap', 0, { maxDrainMs: 1 }, { graceMs: 2_000, stallMs: 60_000 }, 'drain_cap');

  finished = true;
  console.log('draining gateway guard regression: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
