import assert from 'node:assert/strict';
import { boundedProcessWait, processWaitBudget, MAX_PROCESS_WAIT_MS, MAX_RUN_YIELD_MS, type WaitClock } from './bounded-wait';
import { BLOCKING_WAIT_CAP_MS } from '../chat/main-chat-execution-owner';
import { ROUND_TOOL_WINDOW_CAP_MS } from '../tasks/round-activity-window';
import { getFileWebMemoryTools } from '../tools/defs/file-web-memory';
import { normalizeWorkspaceWrapperTool } from '../agents-runtime/wrapper-normalizers';
import { CompletionObservers } from './completion-observers';

class Clock implements WaitClock {
  time = 0;
  jobs = new Map<object, { fn: () => void; at: number; repeat: number }>();
  now = () => this.time;
  after = (fn: () => void, ms: number) => { const h = {}; this.jobs.set(h, { fn, at: this.time + ms, repeat: 0 }); return h; };
  every = (fn: () => void, ms: number) => { const h = {}; this.jobs.set(h, { fn, at: this.time + ms, repeat: ms }); return h; };
  clear = (h: unknown) => { this.jobs.delete(h as object); };
  async tick(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [h, job] = next; this.time = job.at;
      if (job.repeat) job.at += job.repeat; else this.jobs.delete(h);
      job.fn(); await Promise.resolve(); await Promise.resolve();
    }
    this.time = end;
  }
}
async function main() {
  for (const [raw, expected] of [[undefined, 10000], [NaN, 10000], [Infinity, 10000], [0, 1000], [-1, 1000], [1000, 1000], [300000, 300000], [1800000, 1800000], [9000000, 1800000]]) assert.equal(processWaitBudget(raw), expected);
  assert.equal(processWaitBudget(undefined, 30000), 30000);
  assert.equal(processWaitBudget(NaN, 30000), 30000);
  assert.equal(processWaitBudget(90000, 30000), 90000);
  assert.equal(processWaitBudget(900000, 30000, MAX_RUN_YIELD_MS), 300000);
  assert.equal(MAX_PROCESS_WAIT_MS, BLOCKING_WAIT_CAP_MS, 'the chat watchdog must allow the longest wait');
  assert.ok(ROUND_TOOL_WINDOW_CAP_MS >= MAX_PROCESS_WAIT_MS, 'the task watchdog must allow the longest wait');
  const runSchema = getFileWebMemoryTools().find(tool => tool.function.name === 'workspace_run');
  assert.equal(runSchema.function.parameters.properties.yield_time_ms.maximum, 300000);
  const run = normalizeWorkspaceWrapperTool('workspace_run', { action: 'run', command: 'node test.js', yield_time_ms: 90000, timeout_ms: 180000 });
  assert.equal(run?.name, 'terminal');
  assert.equal(run?.args.yield_time_ms, 90000);
  assert.equal(run?.args.timeoutMs, 180000);
  let complete!: (value: string | null) => void;
  let detached = 0; let progress = 0;
  const clock = new Clock();
  const p = boundedProcessWait<string>({ timeoutMs: 300000, subscribe: (fn) => { complete = fn; return () => { detached++; }; }, onProgress: () => { progress++; } }, clock);
  await clock.tick(31000); assert.equal(detached, 0); assert.equal(progress, 2);
  complete('finalized output'); assert.deepEqual(await p, { kind: 'completed', value: 'finalized output' }); assert.equal(detached, 1); assert.equal(clock.jobs.size, 0);
  for (const native of [false, true]) {
    const c = new Clock(); const controller = new AbortController(); const token = { aborted: false, ...(native ? { signal: controller.signal } : {}) };
    let subscribed = 0;
    const wait = boundedProcessWait({ timeoutMs: 300000, cancellation: token, subscribe: () => { subscribed++; return () => { subscribed--; }; } }, c);
    if (native) controller.abort(); else token.aborted = true;
    await c.tick(100); assert.equal((await wait).kind, 'cancelled'); assert.equal(subscribed, 0); assert.equal(c.jobs.size, 0);
    const pre = await boundedProcessWait({ cancellation: token, subscribe: () => { throw Error('must not subscribe'); } }, c);
    assert.equal(pre.kind, 'cancelled');
  }
  const deadlineClock = new Clock();
  const timed = boundedProcessWait({ timeoutMs: 300000, subscribe: () => () => {}, onProgress: () => { throw Error('transport gone'); } }, deadlineClock);
  await deadlineClock.tick(300000); assert.equal((await timed).kind, 'deadline'); assert.equal(deadlineClock.jobs.size, 0);
  for (const failure of ['null', 'throw', 'reject']) {
    const c = new Clock();
    const wait = boundedProcessWait({ subscribe: (done, fail) => { if (failure === 'throw') throw Error('failure'); if (failure === 'reject') fail(Error('failure')); else done(null); return () => {}; } }, c);
    if (failure === 'null') assert.equal((await wait).kind, 'unavailable'); else await assert.rejects(wait, /failure/);
    assert.equal(c.jobs.size, 0);
  }
  // Repeated deadlines detach callbacks while only one run-lifetime promise is observed.
  const observers = new CompletionObservers<string>(); const key = {}; let resolve!: (v: string) => void;
  let waitCalls = 0; let staleCalls = 0;
  const completion = new Promise<string>((r) => { resolve = r; });
  for (let i = 0; i < 100; i++) { const off = observers.subscribe(key, () => { waitCalls++; return completion; }, () => { staleCalls++; }, () => {}); off(); }
  await Promise.resolve(); assert.equal(waitCalls, 1);
  const entry = (observers as any).entries.get(key); assert.equal(entry.observers.size, 0);
  let final = '';
  observers.subscribe(key, () => completion, (v) => { final = v; }, () => {});
  resolve('done'); await completion; await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(final, 'done'); assert.equal(staleCalls, 0); assert.equal(entry.observers.size, 0);
  // Cancel wins if completion arrives after the mutable token flips.
  const c = new Clock(); const token = { aborted: false };
  const race = boundedProcessWait({ cancellation: token, subscribe: (done) => { token.aborted = true; done('late'); return () => {}; } }, c);
  assert.equal((await race).kind, 'cancelled'); assert.equal(c.jobs.size, 0);
  // Completion delivered before overdue timers still cannot exceed the deadline.
  const overdueClock = new Clock(); let overdueComplete!: (v: string) => void;
  const overdue = boundedProcessWait({ timeoutMs: 1000, subscribe: (done) => { overdueComplete = done; return () => {}; } }, overdueClock);
  overdueClock.time = 1001; overdueComplete('late completion');
  assert.equal((await overdue).kind, 'deadline'); assert.equal(overdueClock.jobs.size, 0);
  // Parallel observers of the same completion detach independently.
  const sharedClock = new Clock(); let sharedDone!: (v: string) => void;
  const sharedPromise = new Promise<string>((resolve) => { sharedDone = resolve; });
  const sharedKey = {}; const shared = new CompletionObservers<string>();
  const subscribe = (done: (v: string | null) => void, fail: (e: unknown) => void) => shared.subscribe(sharedKey, () => sharedPromise, done, fail);
  const short = boundedProcessWait({ timeoutMs: 1000, subscribe }, sharedClock);
  const long = boundedProcessWait({ timeoutMs: 300000, subscribe }, sharedClock);
  await sharedClock.tick(1000); assert.equal((await short).kind, 'deadline');
  assert.equal((shared as any).entries.get(sharedKey).observers.size, 1);
  sharedDone('final metadata'); assert.deepEqual(await long, { kind: 'completed', value: 'final metadata' }); assert.equal(sharedClock.jobs.size, 0);
  // Progress invoked after an event-loop delay must not renew or emit beyond deadline.
  const lateClock = new Clock(); let lateProgress = 0;
  const late = boundedProcessWait({ timeoutMs: 300000, subscribe: () => () => {}, onProgress: () => { lateProgress++; } }, lateClock);
  const heartbeat = [...lateClock.jobs.values()].find((j) => j.repeat === 15000)!;
  lateClock.time = 300001; heartbeat.fn();
  assert.equal((await late).kind, 'deadline'); assert.equal(lateProgress, 0); assert.equal(lateClock.jobs.size, 0);
  // A message that is already waiting still gives a foreground command its grace period.
  const graceClock = new Clock(); let listening = 0;
  const graced = boundedProcessWait({ timeoutMs: 60000, subscribe: () => () => {}, interrupt: { afterMs: 5000, subscribe: (stop) => { listening++; stop(); return () => { listening--; }; } } }, graceClock);
  await graceClock.tick(4999); assert.equal(listening, 0);
  await graceClock.tick(1); assert.equal((await graced).kind, 'interrupted'); assert.equal(listening, 0); assert.equal(graceClock.jobs.size, 0);
  console.log('PASS bounds, >30s early completion, native/flag/pre-abort, fixed deadline, transport failure, rejection, observer retention and races');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
