/** Standalone: npx tsx src/gateway/scheduling/agent-schedule-queue.regression.ts
 * Uses real configured owners and scheduler entry points, never the gateway or a provider.
 * Only tick is accessed privately: no executeJob/queue/admission implementation is stubbed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { CronJob, CronScheduler as Scheduler } from './cron-scheduler';

const childRoot = process.env.PROMETHEUS_QUEUE_REGRESSION_ROOT;
const root = childRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'prom-agent-schedule-queue-'));
const savedEnv = { data: process.env.PROMETHEUS_DATA_DIR, workspace: process.env.PROMETHEUS_WORKSPACE_DIR };
// Must precede EVERY application import: config/session/runtime modules cache paths.
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, label: string, timeout = 8000): Promise<void> {
  const deadline = performance.now() + timeout;
  while (!test()) {
    assert.ok(performance.now() < deadline, `Timed out: ${label}`);
    await sleep(10);
  }
}
async function bounded<T>(promise: Promise<T>, label: string, timeout = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeout);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function main(): Promise<void> {
  const { CronScheduler } = await import('./cron-scheduler');
  const { getConfig, getAgentById } = await import('../../config/config');
  const { ensureScheduleOwnerAgent } = await import('./schedule-agent');
  const { loadRunLog } = await import('./schedule-memory');
  const { SchedulerAdmission } = await import('./scheduler-admission');
  // Match the scheduler's CommonJS singleton under tsx (dynamic ESM can duplicate it).
  const live: typeof import('../live-runtime-registry') = require('../live-runtime-registry');
  const config = getConfig();
  assert.equal(path.resolve(config.getWorkspacePath()), path.resolve(process.env.PROMETHEUS_WORKSPACE_DIR!));
  // An isolated test user opts into Lite for the one local precheck command.
  (config.getConfig() as any).tools = { permissions: { shell: { approval_mode: 'lite' } } };
  const owners = ['owner-a', 'owner-b'].map(name => ensureScheduleOwnerAgent({
    scheduleId: name, scheduleName: `Queue regression ${name}`, prompt: 'Return fixture result.',
  }).agentId);
  for (const owner of owners) assert.ok(getAgentById(owner), 'owner must be registered in real config');

  type Call = { id: string; release: () => void; signal: any };
  const calls: Call[] = [];
  const schedulers: Scheduler[] = [];
  const submitted: Promise<void>[] = [];
  const errors: unknown[] = [];
  const runtimeIds: string[] = [];
  let cleanup = false;
  let sequence = 0;
  const storePaths = new Map<Scheduler, string>();
  const newScheduler = (storePath = path.join(root, `store-${++sequence}`, 'jobs.json')): Scheduler => {
    const scheduler = new CronScheduler({
      storePath, broadcast: () => {},
      handleChat: async (prompt: string, _session: string, _sse: any, _unused: any, signal: any, callerContext?: string) => {
        // Prior owner history/precheck context may also contain fixture markers.
        // The current caller contract names the schedule unambiguously.
        const id = /^Schedule name: (.+)$/m.exec(callerContext || '')?.[1]
          || /QUEUE_FIXTURE\[([^\]]+)\]/.exec(prompt)?.[1];
        assert.ok(id, 'handleChat received an identifiable fixture prompt');
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        calls.push({ id, release, signal });
        if (!cleanup) await hold;
        return { text: `Fixture completed ${id}` } as any;
      },
    });
    // No start(): all ticks are explicit and no automatic interval races the assertions.
    schedulers.push(scheduler); storePaths.set(scheduler, storePath);
    scheduler.updateConfig({ activeHoursStart: 0, activeHoursEnd: 24 });
    scheduler.stop(); // updateConfig starts an interval internally.
    return scheduler;
  };
  const create = (s: Scheduler, id: string, owner = owners[0], extra: Partial<CronJob> = {}) => s.createJob({
    name: id, prompt: `QUEUE_FIXTURE[${id}] Return fixture result.`,
    type: 'recurring', schedule: '0 0 1 1 *', tz: 'UTC',
    subagent_id: owner, assignmentTarget: 'subagent', ...extra,
  });
  const row = (s: Scheduler, job: CronJob): any => s.getJobs().find(j => j.id === job.id);
  const count = (id: string) => calls.filter(c => c.id === id).length;
  const release = (id: string) => {
    const call = calls.find(c => c.id === id);
    assert.ok(call, `${id} has started`); call.release();
  };
  const submit = (s: Scheduler, job: CronJob) => {
    const promise = s.runJobNow(job.id);
    // Install rejection handling immediately, including when an assertion fails before await.
    submitted.push(promise.catch(error => { errors.push(error); }));
  };
  const tick = (s: Scheduler) => { (s as any).tick(); };
  const started = (id: string) => until(() => count(id) > 0, `${id} starts`);
  const settled = (s: Scheduler, job: CronJob) => until(() => !!row(s, job)?.lastRun && row(s, job)?.status !== 'running', `${job.name} settles`);
  const queued = async (s: Scheduler, job: CronJob) => {
    await until(() => row(s, job)?.status === 'queued', `${job.name} is queued`);
    const projected = row(s, job);
    assert.match(projected.queueReason || '', /^Waiting for .+/, 'public reason explains the blocker');
    assert.ok(Number.isFinite(Date.parse(projected.queuedAt)), 'queuedAt is an ISO-compatible timestamp');
    return projected.queuedAt;
  };
  const untouched = (s: Scheduler, job: CronJob, slot?: string) => {
    assert.equal(count(job.name), 0, 'queued work must not call handleChat');
    assert.equal(loadRunLog(job.id).runs.length, 0, 'queued work must not create a run/precheck history entry');
    const admission = new SchedulerAdmission(storePaths.get(s)!);
    assert.equal(admission.isLeased(job.id), false, 'queueing must not acquire an execution lease');
    if (slot) assert.equal(admission.isConsumed(job.id, slot), false, 'queueing must not consume the due slot');
    assert.equal(live.listLiveRuntimes().some(r => r.scheduleId === job.id), false, 'no live model runtime before start');
  };
  try {
    // FIFO is enqueue order, not creation order or schedule priority.
    {
      const s = newScheduler();
      const blocker = create(s, 'fifo-blocker');
      const third = create(s, 'fifo-third', owners[0], { priority: 0 });
      const second = create(s, 'fifo-second', owners[0], { priority: 99 });
      submit(s, blocker); await started(blocker.name);
      assert.notEqual(row(s, blocker).status, 'queued', 'idle owner starts immediately');
      submit(s, second); const queuedAt = await queued(s, second);
      submit(s, third); await queued(s, third);
      for (let i = 0; i < 3; i++) { submit(s, second); tick(s); }
      await sleep(40);
      assert.equal(row(s, second).queuedAt, queuedAt, 'duplicate requests preserve original enqueue time');
      untouched(s, second); untouched(s, third);
      release(blocker.name); await settled(s, blocker); tick(s);
      await started(second.name); assert.equal(count(third.name), 0, 'FIFO head owns the next turn');
      release(second.name); await settled(s, second); tick(s);
      await started(third.name); release(third.name); await settled(s, third); tick(s);
      await sleep(40);
      assert.deepEqual(calls.filter(c => c.id.startsWith('fifo-')).map(c => c.id), [blocker.name, second.name, third.name]);
      console.log('PASS idle start, same-owner FIFO, queued projection, repeated Run Now/tick coalescing');
    }
    {
      const s = newScheduler(); const a = create(s, 'parallel-a'); const b = create(s, 'parallel-b', owners[1]);
      submit(s, a); await started(a.name); submit(s, b); await started(b.name);
      assert.equal(row(s, a).status, 'running'); assert.equal(row(s, b).status, 'running');
      release(a.name); release(b.name); await settled(s, a); await settled(s, b);
      console.log('PASS different owners execute in parallel');
    }
    // A due, initially non-missed slot becomes missed while its owner is busy.
    // Move only wall-clock Date (not timers/performance) so this is fast and deterministic.
    for (const policy of ['skip', 'run_all'] as const) {
      const NativeDate = Date;
      let now = Math.floor(NativeDate.now() / 60000) * 60000 + 30000;
      const FakeDate = class extends NativeDate {
        constructor(...args: any[]) { super(...(args.length ? args : [now]) as [any]); }
        static now() { return now; }
      };
      globalThis.Date = FakeDate as DateConstructor;
      try {
        const s = newScheduler(); const blocker = create(s, `${policy}-blocker`);
        const slot = new Date(now - 1000).toISOString();
        const job = create(s, `${policy}-due`, owners[0], { schedule: '* * * * *', nextRun: slot, misfire_policy: policy });
        // updateJob is the public persistence path; createJob computes nextRun itself.
        s.updateJob(job.id, { nextRun: slot });
        submit(s, blocker); await started(blocker.name); tick(s); await queued(s, job);
        const stamp = row(s, job).queuedAt;
        untouched(s, job, slot);
        now += 6 * 60000;
        for (let i = 0; i < 4; i++) tick(s);
        await sleep(40); await queued(s, job);
        assert.equal(row(s, job).queuedAt, stamp); untouched(s, job, slot);
        release(blocker.name); await settled(s, blocker); tick(s); await started(job.name);
        release(job.name); await settled(s, job);
        for (let i = 0; i < 3; i++) { tick(s); await sleep(30); }
        assert.equal(count(job.name), 1, `${policy}: pending slot neither disappears nor replays accumulated ticks`);
        const runs = loadRunLog(job.id).runs;
        assert.equal(runs.filter(r => r.status === 'complete').length, 1);
        assert.ok(Date.parse(row(s, job).nextRun) > now, 'drained slot advances beyond the queued wait');
        console.log(`PASS queued tick survives ${policy}, no early slot consumption, no replay after wait`);
      } finally { globalThis.Date = NativeDate; }
    }
    {
      const s = newScheduler(); const blocker = create(s, 'precheck-blocker');
      // Read-only command: command policy correctly forbids shell-based file edits.
      const program = "console.log('QUEUE_PRECHECK_WORK')";
      const job = create(s, 'precheck-queued', owners[0], { precheck: {
        command: `node -e "${program}"`, skipWhen: 'stdout_match', pattern: '^NOOP$', timeoutMs: 5000,
      } });
      submit(s, blocker); await started(blocker.name); submit(s, job); await queued(s, job);
      untouched(s, job); // executeGatedJob creates history BEFORE launching its command.
      release(blocker.name); await settled(s, blocker); tick(s);
      await until(() => count(job.name) > 0 || !!row(s, job).lastRun, 'precheck resolves', 15000);
      assert.equal(count(job.name), 1, `precheck must admit model: ${JSON.stringify(loadRunLog(job.id).runs)}`);
      assert.equal(loadRunLog(job.id).runs.filter(r => r.output?.includes('QUEUE_PRECHECK_WORK')).length, 1, 'precheck runs exactly once on real start');
      release(job.name); await settled(s, job);
      console.log('PASS no precheck/model/run history/lease before admission');
    }
    {
      const s = newScheduler(); const blocker = create(s, 'mutation-blocker');
      const paused = create(s, 'mutation-paused'); const deleted = create(s, 'mutation-deleted');
      const disabled = create(s, 'mutation-cancelled'); const survivor = create(s, 'mutation-survivor');
      const control = create(s, 'mutation-control');
      submit(s, blocker); await started(blocker.name);
      for (const job of [paused, deleted, disabled, survivor, control]) { submit(s, job); await queued(s, job); }
      s.pauseJob(paused.id); s.deleteJob(deleted.id); s.updateJob(disabled.id, { enabled: false });
      assert.equal(row(s, paused).status, 'paused'); assert.equal(row(s, deleted), undefined);
      assert.equal(row(s, disabled).status, 'paused');
      // Ordinary PUT-shaped edit: the router sends undefined for unsupplied fields and null for unchanged pointers.
      const before = row(s, survivor);
      s.updateJob(survivor.id, { prompt: survivor.prompt + ' (edited)', type: 'recurring', schedule: survivor.schedule,
        runAt: null, subagent_id: owners[0], team_id: null, assignmentTarget: 'subagent', deliverToMainChannel: false } as any);
      const stillQueued = row(s, survivor);
      assert.equal(stillQueued.status, 'queued', 'ordinary PUT-shaped edit keeps the pending intent');
      assert.equal(stillQueued.queuedAt, before.queuedAt, 'and keeps its original enqueue time');
      assert.equal(stillQueued.name, survivor.name); assert.equal(stillQueued.schedule, before.schedule);
      assert.equal(stillQueued.tz, 'UTC', 'unsupplied tz is not cleared');
      // Control: a real route change does cancel the pending intent.
      s.updateJob(control.id, { subagent_id: undefined, team_id: undefined, assignmentTarget: 'main' });
      assert.equal(row(s, control).subagent_id, undefined, 'tool reassignment clears the old owner');
      assert.notEqual(row(s, control).status, 'queued', 'a real owner change cancels the pending intent');
      release(blocker.name); await settled(s, blocker); tick(s); await started(survivor.name);
      release(survivor.name); await settled(s, survivor); tick(s); await sleep(40);
      assert.equal(count(survivor.name), 1, 'surviving intent runs exactly once');
      for (const job of [paused, deleted, disabled, control]) { assert.equal(count(job.name), 0); assert.equal(loadRunLog(job.id).runs.length, 0); }
      console.log('PASS queued pause/delete/disable cancellation and progress past removed FIFO entries');
    }
    {
      const s = newScheduler(); const blocker = create(s, 'cancel-running'); const next = create(s, 'cancel-next');
      submit(s, blocker); await started(blocker.name); submit(s, next); await queued(s, next);
      const runtime = live.listLiveRuntimes().find(r => r.scheduleId === blocker.id);
      assert.ok(runtime, 'running schedule has an abortable public runtime');
      assert.equal(live.abortLiveRuntime(runtime.id, 'queue_regression_cancel').ok, true);
      assert.equal(calls.find(c => c.id === blocker.name)!.signal.aborted, true);
      release(blocker.name); await settled(s, blocker); tick(s); await started(next.name);
      release(next.name); await settled(s, next);
      console.log('PASS cancellation of active runtime releases owner for next queued schedule');
    }
    {
      const s = newScheduler(); const blocker = create(s, 'handoff-blocker'); const pending = create(s, 'handoff-pending');
      submit(s, blocker); await started(blocker.name); submit(s, pending); await queued(s, pending);
      s.stop();
      const fresh = newScheduler(storePaths.get(s)!);
      await queued(fresh, pending); untouched(fresh, pending);
      release(blocker.name); await settled(s, blocker); tick(fresh); await started(pending.name);
      release(pending.name); await settled(fresh, pending); tick(fresh); await sleep(40);
      assert.equal(count(pending.name), 1, 'fresh scheduler drains persisted pending work once');
      console.log('PASS pending intent survives a fresh standalone scheduler on the same store');
    }
    {
      const s = newScheduler(); const job = create(s, 'non-cron-pending');
      const signal = { aborted: false };
      const runtimeId = live.registerLiveRuntime({ kind: 'subagent', label: 'Fixture interactive owner',
        agentId: owners[0], sessionId: 'fixture-interactive-owner', abortSignal: signal });
      runtimeIds.push(runtimeId);
      submit(s, job); await queued(s, job); untouched(s, job);
      live.finishLiveRuntime(runtimeId); tick(s); await started(job.name);
      release(job.name); await settled(s, job); tick(s); await sleep(40);
      assert.equal(count(job.name), 1);
      console.log('PASS live non-cron owner registration blocks and finishing it permits tick drain');
    }
    {
      // Owner creation failure: a due job must pause once with a config error, never retry each tick,
      // and never run under main or any other owner.
      const s = newScheduler();
      const failing = create(s, 'owner-config-failure', undefined as any, { subagent_id: undefined });
      const agentsDir = path.join(process.env.PROMETHEUS_WORKSPACE_DIR!, '.prometheus', 'subagents');
      fs.renameSync(agentsDir, agentsDir + '.saved');
      fs.writeFileSync(agentsDir, 'not a directory');
      try {
        const callsBefore = calls.length;
        s.updateJob(failing.id, { nextRun: new Date(Date.now() - 60000).toISOString() } as any);
        tick(s);
        await until(() => row(s, failing).status === 'paused', 'owner failure pauses the schedule');
        for (let i = 0; i < 5; i++) tick(s);
        await sleep(40);
        assert.equal(row(s, failing).nextRun, null, 'no retry is due');
        assert.equal(row(s, failing).pausedReason, 'configuration_error');
        assert.equal(calls.length, callsBefore, 'no run under main or another owner');
        assert.equal(count(failing.name), 0);
      } finally { fs.unlinkSync(agentsDir); fs.renameSync(agentsDir + '.saved', agentsDir); }
      console.log('PASS owner creation failure pauses with configuration error without retry spam or main fallthrough');
    }
    {
      // Windows antivirus or another process can hold a queue file. cancel must not throw, the
      // entry must stay hidden in this process, and removal must complete once unlink works.
      const { AgentScheduleQueue } = await import('./agent-schedule-queue');
      const queue = new AgentScheduleQueue(path.join(root, 'unlink-retry', 'jobs.json'));
      const fileOf = (id: string): string => (queue as any).file(id);
      const realUnlink = fs.unlinkSync;
      const realWarn = console.warn;
      const eperm = (): never => { const e: any = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; };
      const enqueueFixture = (id: string) => {
        assert.equal(queue.enqueue(id, owners[0], 'unlink fixture'), true);
        assert.ok(queue.list().some(r => r.jobId === id), 'fixture is queued');
      };
      let warnings = 0;
      console.warn = () => { warnings++; };
      try {
        // Transient lock: three EPERM attempts, then success on the fourth.
        enqueueFixture('unlink-transient');
        let transientFailures = 3;
        (fs as any).unlinkSync = (file: string) => { if (transientFailures-- > 0) eperm(); return realUnlink(file); };
        assert.doesNotThrow(() => queue.cancel('unlink-transient'));
        assert.equal(queue.list().some(r => r.jobId === 'unlink-transient'), false, 'cancelled row is not listed');
        assert.equal(fs.existsSync(fileOf('unlink-transient')), false, 'transient lock still removes the file');
        assert.equal(transientFailures, -1, 'unlink was retried through the transient failures');
        // Persistent lock: cancel warns and hides the row; later list() calls retry until unlink works.
        enqueueFixture('unlink-stuck');
        (fs as any).unlinkSync = () => eperm();
        assert.doesNotThrow(() => queue.cancel('unlink-stuck'));
        assert.equal(warnings, 1, 'a persistent lock is reported once');
        assert.equal(queue.list().some(r => r.jobId === 'unlink-stuck'), false, 'locked row is hidden, never drained');
        assert.equal(fs.existsSync(fileOf('unlink-stuck')), true, 'file is still locked');
        (fs as any).unlinkSync = realUnlink;
        assert.equal(queue.list().some(r => r.jobId === 'unlink-stuck'), false, 'row stays hidden after removal');
        assert.equal(fs.existsSync(fileOf('unlink-stuck')), false, 'list retry removes the file once unlink works');
        assert.equal((queue as any).pendingRemoval.size, 0, 'pending removal map is drained');
      } finally {
        (fs as any).unlinkSync = realUnlink;
        console.warn = realWarn;
      }
      console.log('PASS locked queue file: cancel never throws, entry hidden, removal retried until unlink succeeds');
    }
    await bounded(Promise.all(submitted), 'all Run Now callers settle');
    assert.deepEqual(errors, [], 'coalesced Run Now requests must not reject');
  } finally {
    // Quiesce every source before deleting state, including failure in any assertion.
    cleanup = true;
    for (const s of schedulers) {
      s.stop();
      for (const job of s.getJobs()) if (job.status === 'queued') s.pauseJob(job.id);
    }
    for (const id of runtimeIds) live.finishLiveRuntime(id);
    for (const call of calls) call.release();
    await bounded(Promise.all(submitted), 'cleanup Run Now callers', 10000);
    await until(() => !schedulers.some(s => (s as any).runningJobIds.size), 'cleanup tick workers', 10000);
  }
}

// Parent owns deletion AFTER the worker exits: Windows SQLite and lazy imported
// services may hold files even after their public close methods have been called.
if (!childRoot) {
  const result = spawnSync(process.execPath, [...process.execArgv, __filename], {
    stdio: 'inherit', env: { ...process.env, PROMETHEUS_QUEUE_REGRESSION_ROOT: root }, timeout: 110000,
  });
  let status = result.status ?? 1;
  if (result.error) console.error(result.error);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch (error) { console.error('Parent fixture cleanup failed:', error); status = 1; }
  process.exit(status);
}
// Absolute watchdog also covers import-time hangs; finally handles ordinary failures.
const watchdog = setTimeout(() => { console.error('agent-schedule-queue regression: watchdog expired'); process.exit(1); }, 90000);
main().then(() => finish(0), error => { console.error(error); finish(1); });
async function finish(code: number): Promise<void> {
  clearTimeout(watchdog);
  // The real precheck runner initializes recall SQLite; Windows cannot unlink an open DB.
  try {
    const { closeRecallIndex } = await import('../memory-index/recall-index');
    closeRecallIndex(process.env.PROMETHEUS_WORKSPACE_DIR!);
    const { closeSqliteMemoryConnections } = await import('../memory-index/index');
    closeSqliteMemoryConnections();
  } catch (error) { console.error('Fixture database cleanup failed:', error); code = 1; }
  if (savedEnv.data === undefined) delete process.env.PROMETHEUS_DATA_DIR; else process.env.PROMETHEUS_DATA_DIR = savedEnv.data;
  if (savedEnv.workspace === undefined) delete process.env.PROMETHEUS_WORKSPACE_DIR; else process.env.PROMETHEUS_WORKSPACE_DIR = savedEnv.workspace;
  if (!code) console.log('agent-schedule-queue regression: PASS');
  process.exit(code);
}
