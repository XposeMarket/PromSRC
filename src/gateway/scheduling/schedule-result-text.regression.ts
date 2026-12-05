import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-sched-result-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

// Regression (weekly brief job, 2026-11-29): a scheduled job whose final reply IS
// the deliverable had that reply swapped for "Scheduled job completed. Verified
// expected output: ..." because it ran past 1,200 characters and its expected
// output file passed. The user received the stub instead of the brief.
async function main() {
  const { CronScheduler, summarizeVerifiedScheduledResult } = await import('./cron-scheduler');
  const { runWithManagerSingleFlight } = await import('../teams/team-manager-runner');
  let release!: () => void;
  const incumbent = runWithManagerSingleFlight('fixture-team', 'conversation', '', () => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve();
  const transitions: string[] = [];
  const jobs = ['first', 'second'].map(name => runWithManagerSingleFlight('fixture-team', 'conversation', name, async () => name, undefined,
    { waiting: () => transitions.push('wait:' + name), acquired: () => transitions.push('run:' + name) }));
  assert.deepEqual(transitions, ['wait:first', 'wait:second']);
  release(); await incumbent;
  assert.deepEqual(await Promise.all(jobs), [{ queued: false, value: 'first' }, { queued: false, value: 'second' }]);
  assert.deepEqual(transitions.slice(2), ['run:first', 'run:second']);
  const workspace = process.env.PROMETHEUS_WORKSPACE_DIR!;
  const brief = `**Weekly brief**\n\n**Do this week:** Nothing.\n\n${'A holding line with a dated price and dividend note. '.repeat(30)}`;
  assert.ok(brief.length > 1200 && brief.length < 3000, 'fixture must exceed the old 1,200-char cutoff and fit lastResult');

  let reply = brief;
  const notifications: string[] = [];
  const scheduler = new CronScheduler({
    storePath: path.join(root, 'jobs.json'),
    broadcast: (msg: any) => { if (msg?.type === 'session_notification') notifications.push(String(msg.text)); },
    handleChat: async () => {
      fs.mkdirSync(path.join(workspace, 'reports'), { recursive: true });
      fs.writeFileSync(path.join(workspace, 'reports', 'LATEST.md'), brief);
      return { text: reply } as any;
    },
  });
  const create = (extra: Record<string, unknown> = {}) => scheduler.createJob({
    name: 'weekly brief regression',
    prompt: 'Write the brief and save it to reports/LATEST.md',
    type: 'recurring',
    schedule: '0 17 * * 0',
    expectedOutputs: [{ path: 'reports/LATEST.md', requiredText: 'Do this week' }],
    ...extra,
  } as any);
  const current = (id: string) => scheduler.getJobs().find((j) => j.id === id)!;

  // 1. Long deliverable + verified output: the reply reaches the job record and the chat untouched.
  const longJob = create();
  await scheduler.runJobNow(longJob.id);
  assert.equal(current(longJob.id).lastResult, brief, 'long reply must not be replaced by the verification stub');
  assert.equal(notifications.at(-1), brief, 'chat notification must carry the real reply');
  assert.equal(current(longJob.id).consecutiveErrors, 0);

  // 2. Bare acknowledgement + verified output: still summarized with the verified path.
  reply = 'Done.';
  const ackJob = create();
  await scheduler.runJobNow(ackJob.id);
  assert.equal(current(ackJob.id).lastResult, 'Scheduled job completed. Verified expected output: reports/LATEST.md');

  // 3. Long reply that fails the result contract stays an error (the old rule relabeled it "completed").
  reply = brief;
  const contractJob = create({ expectedResult: { requiredText: 'TOKEN_THAT_NEVER_APPEARS' } });
  await scheduler.runJobNow(contractJob.id);
  assert.match(String(current(contractJob.id).lastResult), /^ERROR: Scheduled result contract failed\./);
  assert.equal(current(contractJob.id).consecutiveErrors, 1, 'contract failure must count as an error run');

  const { loadScheduleMemory, loadRunLog } = await import('./schedule-memory');
  const { loadTask } = await import('../tasks/task-store');
  for (const [job, success] of [[longJob, true], [contractJob, false]] as const) {
    const summary = loadScheduleMemory(job.id)!.runSummaries.at(-1)!;
    assert.equal(summary.success, success);
    assert.equal(summary.status, success ? 'complete' : 'failed');
    const run = loadRunLog(job.id).runs.at(-1)!;
    assert.equal(run.status, summary.status);
    assert.equal(loadTask(run.taskId)?.status, summary.status);
  }
  assert.match(notifications.at(-1) || '', /Scheduled result contract failed/);

  // 4. Helper edge cases: failed verification never rewrites, plural paths read correctly.
  assert.equal(summarizeVerifiedScheduledResult('Done.', { allPassed: false, paths: [] }), 'Done.');
  assert.equal(summarizeVerifiedScheduledResult('  task complete  ', { allPassed: true, paths: ['a.md', 'b.md'] }), 'Scheduled job completed. Verified expected outputs: a.md, b.md');
  assert.equal(summarizeVerifiedScheduledResult('Done. Wrote the report.', { allPassed: true, paths: ['a.md'] }), 'Done. Wrote the report.');
  console.log('schedule result text regression passed');
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
