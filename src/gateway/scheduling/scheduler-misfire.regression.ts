import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { planDueSlots, SchedulerAdmission, validateScheduledExecution } from './scheduler-admission';
import type { CronJob } from './cron-scheduler';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-scheduler-misfire-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

async function main() {
  const now = new Date('2026-10-14T12:05:00.000Z');
  const job = { id: 'fake-clock', type: 'recurring', schedule: '* * * * *', tz: 'UTC', nextRun: '2026-10-14T12:00:00.000Z' } as CronJob;
  const once = planDueSlots(job, now);
  assert.equal(once.slots.length, 1);
  assert.equal(once.slots[0].reason, 'catch_up');
  assert.equal(once.missedCount, 6);
  assert.equal(once.nextRun, '2026-10-14T12:06:00.000Z');
  assert.equal(planDueSlots({ ...job, misfire_policy: 'skip' }, now).slots.length, 0);
  const all = planDueSlots({ ...job, misfire_policy: 'run_all' }, now);
  assert.equal(all.slots.length, 3);
  assert.deepEqual(all.slots.map(s => s.scheduledAt), ['2026-10-14T12:03:00.000Z', '2026-10-14T12:04:00.000Z', '2026-10-14T12:05:00.000Z']);
  assert.equal(planDueSlots({ ...job, nextRun: once.nextRun }, now).slots.length, 0);
  assert.equal(planDueSlots({ ...job, nextRun: now.toISOString() }, now).slots[0].reason, 'scheduled');
  console.log('PASS fake clock: skip/run_once/run_all capped at 3, next slot advancement');

  const store = path.join(root, 'jobs.json');
  const admission = new SchedulerAdmission(store);
  const second = new SchedulerAdmission(store);
  const slot = once.slots[0].scheduledAt;
  const release = admission.acquire(job.id, slot, 1000, +now)!;
  assert.ok(release);
  assert.equal(second.acquire(job.id, 'another-slot', 1000, +now), null, 'overlap blocked across scheduler instances');
  assert.equal(second.acquire(job.id, 'another-slot', 1000, +now + 2000), null, 'expired lease does not overlap a live process');
  release();
  assert.equal(second.acquire(job.id, slot, 1000, +now), null, 'catch-up and normal tick share slot dedupe');
  const next = second.acquire(job.id, once.nextRun!, 1000, +now)!;
  assert.ok(next); next();
  const hash = crypto.createHash('sha256').update('crashed').digest('hex');
  fs.writeFileSync(path.join(`${store}.admission`, `${hash}.lease`), JSON.stringify({ token: 'dead', pid: 99999999, expiresAt: +now + 1000 }));
  assert.equal(second.acquire('crashed', slot, 1000, +now), null);
  const recovered = second.acquire('crashed', slot, 1000, +now + 2000);
  assert.ok(recovered); recovered!();
  console.log('PASS durable overlap lease, catch-up/tick dedupe, crash expiry recovery');

  assert.throws(() => validateScheduledExecution({ kind: 'script', command: '' }));
  assert.throws(() => validateScheduledExecution({ misfire_policy: 'bad' as any }));
  assert.throws(() => validateScheduledExecution({ timeoutMs: -1 }));
  const { getConfig } = await import('../../config/config');
  // Isolated test user explicitly chooses Lite permissions, exercising the real
  // runner without manufacturing an approval token or changing production policy.
  (getConfig().getConfig() as any).tools = { permissions: { shell: { approval_mode: 'lite' } } };
  const { CronScheduler } = await import('./cron-scheduler');
  const { loadRunLog } = await import('./schedule-memory');
  let modelCalls = 0;
  const scheduler = new CronScheduler({ storePath: store, broadcast: () => {}, handleChat: async () => { modelCalls++; throw new Error('script must never call model'); } });
  // Longer than the 30 s after which run_command hands back a command that is still running.
  const long = scheduler.createJob({ name: 'long script', prompt: '', kind: 'script', command: 'node -e "console.log(1);setTimeout(()=>{console.log(2026);process.exit(3)},33000)"', schedule: '0 5 * * *', tz: 'UTC', timeoutMs: 90000 });
  const longRun = scheduler.runJobNow(long.id);
  const script = scheduler.createJob({ name: 'script regression', prompt: '', kind: 'script', command: 'node -e "console.log(1)"', timeoutMs: 15000, type: 'one-shot', runAt: new Date().toISOString() });
  await scheduler.runJobNow(script.id);
  const history = loadRunLog(script.id);
  assert.equal(history.runs.length, 1);
  assert.equal(history.runs[0].status, 'complete', history.runs[0].errorIfAny);
  assert.match(history.runs[0].output || '', /\b1\b/);
  assert.equal(modelCalls, 0);
  console.log('PASS script executes node command through policy-gated runner, records output, no model call');
  const recurring = scheduler.createJob({ name: 'catch-up integration', prompt: '', kind: 'script', command: 'node -e "console.log(1)"', schedule: '* * * * *', tz: 'UTC', misfire_policy: 'run_all', timeoutMs: 15000 });
  recurring.nextRun = job.nextRun;
  await (scheduler as any).executeDueJob(recurring, now);
  const recoveredHistory = loadRunLog(recurring.id);
  assert.equal(recoveredHistory.runs.length, 3);
  assert.ok(recoveredHistory.runs.every(r => r.reason === 'catch_up' && r.missedCount === 6 && r.status === 'complete'));
  await (scheduler as any).executeJob(recurring, all.slots[2], all.nextRun);
  assert.equal(loadRunLog(recurring.id).runs.length, 3, 'repeated normal slot is deduped');
  assert.equal(recurring.nextRun, all.nextRun);
  const skipped = scheduler.createJob({ name: 'skip integration', prompt: '', kind: 'script', command: 'node -e "console.log(1)"', schedule: '* * * * *', tz: 'UTC', misfire_policy: 'skip' });
  skipped.nextRun = job.nextRun;
  await (scheduler as any).executeDueJob(skipped, now);
  assert.equal(loadRunLog(skipped.id).runs[0].status, 'skipped');
  assert.equal(loadRunLog(skipped.id).runs[0].missedCount, 6);
  assert.equal(modelCalls, 0);
  console.log('PASS real scheduler catch-up capped at 3, history metadata, skipped history, repeated tick dedupe');

  // Startup after downtime honors misfire_policy (Dec 17 2026: a run_once daily job lost
  // its 5 AM run because the startup roll skipped every overdue job regardless of policy).
  const missedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
  const startupOnce = scheduler.createJob({ name: 'startup run_once', prompt: '', kind: 'script', command: 'node -e "1"', schedule: '0 5 * * *', tz: 'UTC', misfire_policy: 'run_once' });
  const startupDefault = scheduler.createJob({ name: 'startup default', prompt: '', kind: 'script', command: 'node -e "1"', schedule: '0 5 * * *', tz: 'UTC' });
  const startupAll = scheduler.createJob({ name: 'startup run_all', prompt: '', kind: 'script', command: 'node -e "1"', schedule: '0 5 * * *', tz: 'UTC', misfire_policy: 'run_all' });
  const startupSkip = scheduler.createJob({ name: 'startup skip', prompt: '', kind: 'script', command: 'node -e "1"', schedule: '0 5 * * *', tz: 'UTC', misfire_policy: 'skip' });
  for (const j of [startupOnce, startupDefault, startupAll, startupSkip]) j.nextRun = missedAt;
  delete process.env.PROMETHEUS_CRON_CATCH_UP_ON_STARTUP;
  (scheduler as any).rollOverdueJobsForwardOnStart();
  assert.equal(startupOnce.nextRun, missedAt, 'run_once job stays due after startup so the first tick catches it up');
  assert.equal(startupDefault.nextRun, missedAt, 'default policy (run_once) stays due after startup');
  assert.equal(startupAll.nextRun, missedAt, 'run_all job stays due after startup');
  assert.ok(Date.parse(startupSkip.nextRun!) > Date.now(), 'skip job is rolled forward past now on startup');
  const startupPlan = planDueSlots(startupOnce, new Date());
  assert.equal(startupPlan.slots.length, 1, 'first tick after startup plans exactly one catch-up for run_once');
  assert.equal(startupPlan.slots[0].reason, 'catch_up');
  console.log('PASS startup honors misfire_policy: run_once/default/run_all stay due, skip rolls forward');

  // Three missed runs, and the schedule is deleted or gets other times during the first: the other two are not for it any more.
  const during = async (name: string, change: (id: string) => void): Promise<CronJob> => {
    const late = scheduler.createJob({ name, prompt: '', kind: 'script', command: 'node -e "setTimeout(()=>{},1500)"', schedule: '* * * * *', tz: 'UTC', misfire_policy: 'run_all', timeoutMs: 15000 });
    late.nextRun = job.nextRun;
    const runs = (scheduler as any).executeDueJob(late, now);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(late.status, 'running');
    change(late.id);
    await runs;
    assert.equal(loadRunLog(late.id).runs.length, 1, name);
    return late;
  };
  await during('deleted meanwhile', id => assert.ok(scheduler.deleteJob(id)));
  const edited = await during('edited meanwhile', id => scheduler.updateJob(id, { schedule: '0 0 1 1 *' }));
  assert.ok(Date.parse(edited.nextRun!) > Date.now(), 'the plan from before the edit came back');
  assert.match(edited.nextRun!, /-01-01T00:/);
  console.log('PASS a schedule that is deleted or edited while it runs does not go on with its old plan');

  assert.equal(loadRunLog(long.id).runs[0].status, 'running', 'a script that still runs is not recorded as ended');
  await longRun;
  const [ended] = loadRunLog(long.id).runs;
  assert.equal(ended.status, 'failed', 'a script that fails after 30 s is recorded as failed');
  assert.match(ended.output || '', /2026/, 'the last output is missing');
  assert.equal(long.status, 'scheduled');
  assert.ok(Number(long.lastDuration) >= 33000);
  console.log('PASS a script longer than 30 s is recorded when it ends, with its exit code and last output');
  scheduler.stop();
}
main().then(() => { fs.rmSync(root, { recursive: true, force: true }); console.log('scheduler-misfire regression: PASS'); process.exit(0); }).catch(err => { console.error(err); process.exit(1); });
