// Per-job reasoning for scheduled jobs (PR #1063): a level is validated against the job's own
// model, stored only with it, dropped when the model changes to one that does not offer it,
// and handed to handleChat as reasoningOptions at run time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-schedule-reasoning-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

async function main() {
  const { checkScheduleReasoning, scheduleReasoningFits, scheduleReasoningLevels, scheduleReasoningOptions } = await import('./schedule-reasoning');

  // 1. Levels come from the model; nothing without one.
  assert.throws(() => checkScheduleReasoning('persistent', 'openai_codex/gpt-6.3-astra'), /supports these reasoning levels/);
  assert.deepEqual(scheduleReasoningLevels('xai/grok-4.6'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(scheduleReasoningLevels(''), []);
  assert.deepEqual(scheduleReasoningLevels('grok-4.6'), [], 'a bare model name is not a route');

  // 2. Validation: '' clears, a level needs a model, and it must be one that model offers.
  assert.equal(checkScheduleReasoning('xhigh', 'xai/grok-4.6'), 'xhigh');
  assert.equal(checkScheduleReasoning('Extra High', 'xai/grok-4.6'), 'xhigh');
  assert.equal(checkScheduleReasoning('', ''), '');
  assert.equal(checkScheduleReasoning(undefined, 'xai/grok-4.6'), '');
  assert.throws(() => checkScheduleReasoning('high', ''), (err: any) => err.status === 400 && /Pick a model/.test(err.message));
  assert.throws(() => checkScheduleReasoning('max', 'xai/grok-4.6'), (err: any) => err.status === 400 && /low, medium, high, xhigh/.test(err.message));
  assert.ok(scheduleReasoningFits('', 'xai/grok-4.6'));
  assert.ok(!scheduleReasoningFits('xhigh', 'xai/grok-4.5'));
  // Only levels that actually reach the provider (Astra round 4): Grok slugs the xAI adapter never sends an
  // effort for offer none, and 'none' is not pinnable (the chat path sends it as no effort at all).
  assert.deepEqual(scheduleReasoningLevels('xai/grok-4.20-0309-non-reasoning'), []);
  assert.deepEqual(scheduleReasoningLevels('xai/grok-composer-2.5-fast'), []);
  assert.deepEqual(scheduleReasoningLevels('xai/grok-4.3-latest'), ['low', 'medium', 'high']);
  assert.ok(!scheduleReasoningLevels('openai_codex/gpt-6.1-terra').includes('none' as any));
  assert.throws(() => checkScheduleReasoning('high', 'xai/grok-4.20-0309-non-reasoning'), /no adjustable reasoning/);
  assert.throws(() => checkScheduleReasoning('none', 'openai_codex/gpt-6.1-terra'), (err: any) => err.status === 400);

  // 3. Run-time options: only with the job's own model, and never for a level the model no longer offers.
  assert.deepEqual(scheduleReasoningOptions('xai/grok-4.6', 'xhigh'), { enabled: true, level: 'xhigh' });
  assert.equal(scheduleReasoningOptions(undefined, 'xhigh'), undefined);
  assert.equal(scheduleReasoningOptions('xai/grok-4.6', ''), undefined);
  assert.equal(scheduleReasoningOptions('xai/grok-4.6', 'max'), undefined);

  // 4. The scheduler stores it with the model and passes it to the run.
  const { CronScheduler } = await import('./cron-scheduler');
  const calls: any[][] = [];
  const scheduler = new CronScheduler({
    storePath: path.join(root, 'jobs.json'),
    broadcast: () => {},
    handleChat: async (...args: any[]) => { calls.push(args); return { type: 'final', text: 'OK' } as any; },
  });
  const stored = (id: string) => scheduler.getJobs().find((job) => job.id === id)!;
  const base = { prompt: 'Say OK', type: 'recurring' as const, schedule: '0 9 * * *' };

  const grok = scheduler.createJob({ ...base, name: 'grok', model: 'xai/grok-4.6', reasoningEffort: 'xhigh' });
  assert.equal(stored(grok.id).reasoningEffort, 'xhigh');
  await scheduler.runJobNow(grok.id);
  assert.equal(calls.at(-1)?.[6], 'xai/grok-4.6', 'model override reaches handleChat');
  assert.deepEqual(calls.at(-1)?.[10], { enabled: true, level: 'xhigh' }, 'reasoning reaches handleChat');

  // The task keeps the job's model, so the task list names it and a resumed run uses it.
  const { describeTaskRoute } = await import('../tasks/task-route');
  const taskDir = path.join(root, '.prometheus', 'tasks');
  const taskOf = (jobId: string) => fs.readdirSync(taskDir).filter((name) => /^[0-9a-f].*\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(path.join(taskDir, name), 'utf8'))).find((task) => task.scheduleId === jobId);
  assert.deepEqual(describeTaskRoute(taskOf(grok.id)), { provider: 'xai', model: 'grok-4.6', reasoning_effort: 'xhigh', model_source: 'scheduled_job' });

  const plain = scheduler.createJob({ ...base, name: 'plain' });
  await scheduler.runJobNow(plain.id);
  assert.equal(taskOf(plain.id).executorProvider, undefined, 'no job model -> the normal route');
  assert.equal(calls.at(-1)?.[10], undefined, 'no model -> the normal reasoning');

  assert.throws(() => scheduler.createJob({ ...base, name: 'bad', model: 'xai/grok-4.6', reasoningEffort: 'max' }), /supports these reasoning levels/);
  assert.throws(() => scheduler.createJob({ ...base, name: 'orphan', reasoningEffort: 'high' }), /Pick a model/);

  // 5. Edits: a model change keeps a level that still fits and drops one that does not;
  //    a new level is checked against the resulting model; clearing the model clears it.
  scheduler.updateJob(grok.id, { model: 'anthropic/claude-opus-5-5' });
  assert.equal(stored(grok.id).reasoningEffort, 'xhigh', 'Opus 5.5 offers xhigh, so it stays');
  scheduler.updateJob(grok.id, { model: 'xai/grok-4.5' });
  assert.equal(stored(grok.id).reasoningEffort, undefined, 'Grok 4.5 has no xhigh, so it is dropped');
  scheduler.updateJob(grok.id, { reasoningEffort: 'high' });
  assert.equal(stored(grok.id).reasoningEffort, 'high');
  assert.throws(() => scheduler.updateJob(grok.id, { reasoningEffort: 'xhigh' }), /supports these reasoning levels/);
  assert.equal(stored(grok.id).reasoningEffort, 'high', 'a refused edit changes nothing');
  scheduler.updateJob(grok.id, { model: 'xai/grok-4.6', reasoningEffort: 'xhigh' });
  assert.equal(stored(grok.id).reasoningEffort, 'xhigh', 'model + level together are checked together');
  scheduler.updateJob(grok.id, { name: 'renamed' });
  assert.equal(stored(grok.id).reasoningEffort, 'xhigh', 'unrelated edits keep it');
  scheduler.updateJob(grok.id, { model: undefined });
  assert.ok(!('model' in stored(grok.id)) && !('reasoningEffort' in stored(grok.id)), 'clearing the model clears the level');
  await scheduler.runJobNow(grok.id);
  assert.equal(calls.at(-1)?.[10], undefined);

  // 6. Context reference ids survive a reload verbatim (' a' and 'a' used to merge on load).
  const refsJob = scheduler.createJob({ ...base, name: 'refs', context_refs: [
    { id: 'a', title: 'First', content: 'one' }, { id: ' a', title: 'Second', content: 'two' }, { id: '  ', title: 'Third', content: 'three' },
  ] } as any);
  const reloaded = new CronScheduler({ storePath: path.join(root, 'jobs.json'), broadcast: () => {}, handleChat: async () => ({ type: 'final', text: 'OK' }) as any });
  const ids = (reloaded.getJobs().find((job) => job.id === refsJob.id)!.context_refs || []).map((ref) => ref.id);
  assert.deepEqual(ids.slice(0, 2), ['a', ' a'], 'ids kept verbatim across a reload');
  assert.match(ids[2], /^ref_/, 'a blank id gets a generated one');

  // 7. A malformed schedule object never replaces a schedule through the tools (shared parser).
  const { normalizeScheduleSpec } = await import('./schedule-pattern');
  assert.throws(() => normalizeScheduleSpec({ kind: 'recurring', patern: '0 20 * * 5' }, 'UTC'), /no time or pattern/);
  assert.throws(() => normalizeScheduleSpec({ kind: 'recurring' }, 'UTC'), /no time or pattern/);
  assert.equal((normalizeScheduleSpec({ repeat: 'weekdays', time: '08:30' }, 'UTC') as any).cron, '30 8 * * 1-5');
  const { scheduleJobPatchTool } = await import('./schedule-admin-tools');
  const friday = scheduler.createJob({ ...base, name: 'friday', schedule: '0 20 * * 5' });
  const patched = scheduleJobPatchTool(scheduler as any, { job_id: friday.id, action: 'apply', confirm: true, schedule: { kind: 'recurring', patern: '0 9 * * *' } });
  assert.equal(patched.success, false, 'typo schedule patch refused');
  assert.equal(stored(friday.id).schedule, '0 20 * * 5', 'schedule untouched');
}

main().then(() => {
  console.log('schedule reasoning regressions passed');
  process.exit(0);
}, (err) => {
  console.error(err);
  process.exit(1);
});
