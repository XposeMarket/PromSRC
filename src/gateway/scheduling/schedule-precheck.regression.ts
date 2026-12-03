import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-precheck-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
async function main() {
  const { CronScheduler } = await import('./cron-scheduler');
  const { loadRunLog } = await import('./schedule-memory');
  const { getConfig } = require('../../config/config');
  (getConfig().getConfig() as any).tools = { permissions: { shell: { approval_mode: 'lite' } } };
  let calls = 0;
  let context = '';
  const scheduler = new CronScheduler({ storePath: path.join(root, 'jobs.json'), broadcast: () => {}, handleChat: async (...args: any[]) => { calls++; context = JSON.stringify(args); return { text: 'OK' } as any; } });
  const create = (precheck?: any) => scheduler.createJob({ name: 'gate regression', prompt: 'Say OK', type: 'recurring', schedule: '* * * * *', precheck } as any);
  const gate = { command: 'node -e "console.log(\'NOOP\')"', skipWhen: 'stdout_match', pattern: '^NOOP$', timeoutMs: 15000 };
  const skip = create(gate);
  await scheduler.runJobNow(skip.id);
  assert.equal(calls, 0, 'noop must not start model');
  assert.equal(loadRunLog(skip.id).runs.at(-1)?.status, 'skipped');
  const go = create({ ...gate, command: 'node -e "console.log(\'WORK_AVAILABLE\')"' });
  await scheduler.runJobNow(go.id);
  assert.equal(calls, 1);
  assert.match(context, /WORK_AVAILABLE/);
  const failed = create({ ...gate, command: 'node -e "process.exit(7)"' });
  await scheduler.runJobNow(failed.id);
  assert.equal(calls, 1);
  assert.equal(loadRunLog(failed.id).runs.at(-1)?.status, 'failed');
  const timeout = create({ ...gate, command: 'node -e "setTimeout(()=>{},10000)"', timeoutMs: 500 });
  await scheduler.runJobNow(timeout.id);
  assert.equal(loadRunLog(timeout.id).runs.at(-1)?.status, 'failed');
  assert.equal(calls, 1);
  // Regression: run_command clamps yield to >= 1s, so a precheck slower than that
  // used to come back [still running] with exitCode null and be recorded as failed.
  const slowNoop = create({ ...gate, command: 'node -e "setTimeout(()=>console.log(\'NOOP\'),2500)"' });
  await scheduler.runJobNow(slowNoop.id);
  assert.equal(loadRunLog(slowNoop.id).runs.at(-1)?.status, 'skipped', 'slow noop precheck must skip, not fail');
  assert.equal(calls, 1, 'slow noop must not start model');
  const slowGo = create({ ...gate, command: 'node -e "setTimeout(()=>console.log(\'WORK_AVAILABLE\'),2500)"' });
  await scheduler.runJobNow(slowGo.id);
  assert.equal(calls, 2, 'slow work precheck must start model');
  assert.match(context, /WORK_AVAILABLE/);
  const plain = create(); await scheduler.runJobNow(plain.id); assert.equal(calls, 3);
  scheduler.updateJob(skip.id, { precheck: null } as any);
  assert.equal(skip.precheck, undefined);
  await scheduler.runJobNow(skip.id); assert.equal(calls, 4);
  assert.throws(() => create({ ...gate, pattern: '[' }));
  assert.throws(() => create({ ...gate, timeoutMs: -1 }));
  const { evaluateSchedulePrecheck } = await import('./schedule-precheck');
  const result = (stdout: string, exitCode = 0, reason = 'exit') => async () => ({ stdout, exitCode, reason });
  assert.equal((await evaluateSchedulePrecheck(gate as any, result('WORK'))).status, 'go');
  assert.equal((await evaluateSchedulePrecheck({ ...gate, skipWhen: 'exit_nonzero' } as any, result('', 2))).status, 'skipped');
  assert.equal((await evaluateSchedulePrecheck({ ...gate, skipWhen: 'exit_nonzero' } as any, result('', 1, 'spawn_error'))).status, 'failed');

  // ── files gates (no shell, every OS) ────────────────────────────────────────
  const { normalizeSchedulePrecheck, executeFilesPrecheck, globToRegExp } = await import('./schedule-precheck');
  // Command gates keep their stored shape byte-for-byte (no `kind` added).
  assert.deepEqual(normalizeSchedulePrecheck(gate), { command: gate.command, timeoutMs: 15000, skipWhen: 'stdout_match', pattern: '^NOOP$' });
  assert.deepEqual(normalizeSchedulePrecheck({ kind: 'files', glob: './inbox\\*.json' }), { kind: 'files', glob: 'inbox/*.json', when: 'any_match', timeoutMs: 10000 });
  for (const bad of [{ kind: 'files', glob: '../x/*.json' }, { kind: 'files', glob: '/etc/*' }, { kind: 'files', glob: 'C:/x/*' }, { kind: 'files', glob: '' },
    { kind: 'files', glob: 'a/*.json', when: 'sometimes' }, { kind: 'files', glob: 'a/*.json', match: {} }, { kind: 'files', glob: 'a/*.json', match: { json: { 'a b': 1 } } },
    { kind: 'files', glob: 'a/*.json', match: { json: { status: { nested: true } } } }, { kind: 'shell', command: 'x' }]) {
    assert.throws(() => normalizeSchedulePrecheck(bad), `${JSON.stringify(bad)} must be rejected`);
  }
  assert.ok(globToRegExp('a/**/*.json').test('a/b/c/d.json') && globToRegExp('a/**/*.json').test('a/d.json'));
  assert.ok(!globToRegExp('a/*.json').test('a/b/d.json') && globToRegExp('a/?.md').test('a/x.md'));

  const ws = process.env.PROMETHEUS_WORKSPACE_DIR!;
  const inbox = path.join(ws, 'inbox');
  fs.mkdirSync(path.join(inbox, 'deep', 'er'), { recursive: true });
  const openGate: any = { kind: 'files', glob: 'inbox/*.json', match: { json: { status: 'open' } } };
  const skipFiles = create(openGate);
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 4, 'files gate with no files must not start the model');
  assert.equal(loadRunLog(skipFiles.id).runs.at(-1)?.status, 'skipped');
  fs.writeFileSync(path.join(inbox, 'a.json'), JSON.stringify({ status: 'done' }));
  fs.writeFileSync(path.join(inbox, 'b.txt'), JSON.stringify({ status: 'open' }));
  fs.writeFileSync(path.join(inbox, 'c.json'), '');
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 4, 'closed records, non-matching names and 0-byte files are not work');
  fs.writeFileSync(path.join(inbox, 'd.json'), '\uFEFF' + JSON.stringify({ status: 'open', pr: 7 }));
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 5, 'an open record (BOM included) starts the model');
  assert.match(context, /inbox\/d\.json/);
  assert.match(context, /untrusted data/);
  const statsJob = scheduler.getJobStatus(skipFiles.id)?.job as any;
  assert.equal(statsJob.gateStats.ticks, 3); assert.equal(statsJob.gateStats.skipped, 2); assert.equal(statsJob.gateStats.go, 1);

  // A broken file wakes the model once per version, never on every tick.
  fs.rmSync(path.join(inbox, 'd.json'));
  fs.writeFileSync(path.join(inbox, 'bad.json'), '{"status": "op');
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 6, 'unreadable file is reported once');
  assert.match(context, /bad\.json \(unreadable/);
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 6, 'the same unreadable file does not wake the model again');
  fs.writeFileSync(path.join(inbox, 'bad.json'), '{"status": "ope');
  await scheduler.runJobNow(skipFiles.id);
  assert.equal(calls, 7, 'a changed unreadable file is reported again');
  fs.rmSync(path.join(inbox, 'bad.json'));

  // changed_since_last_run: first sight counts, then only new or changed files.
  const changed = create({ kind: 'files', glob: 'inbox/**/*.md', when: 'changed_since_last_run' });
  fs.writeFileSync(path.join(inbox, 'deep', 'er', 'note.md'), 'one');
  await scheduler.runJobNow(changed.id);
  assert.equal(calls, 8, 'first run sees the existing file as new');
  await scheduler.runJobNow(changed.id);
  assert.equal(calls, 8, 'nothing changed: no model call');
  fs.writeFileSync(path.join(inbox, 'deep', 'er', 'note.md'), 'one two');
  await scheduler.runJobNow(changed.id);
  assert.equal(calls, 9, 'an edited file starts the model');
  assert.match(context, /deep\/er\/note\.md/);
  scheduler.updateJob(changed.id, { precheck: { kind: 'files', glob: 'inbox/**/*.md', when: 'changed_since_last_run', timeoutMs: 9000 } } as any);
  await scheduler.runJobNow(changed.id);
  assert.equal(calls, 10, 'a changed gate forgets the old snapshot');

  // Files gates are read-only, so preview-only schedules may use them; command gates stay blocked there.
  const preview = create({ kind: 'files', glob: 'inbox/none-*.json' });
  scheduler.updateJob(preview.id, { previewOnly: true } as any);
  await scheduler.runJobNow(preview.id);
  assert.equal(loadRunLog(preview.id).runs.at(-1)?.status, 'skipped');
  const previewCommand = create(gate);
  scheduler.updateJob(previewCommand.id, { previewOnly: true } as any);
  await scheduler.runJobNow(previewCommand.id);
  assert.equal(loadRunLog(previewCommand.id).runs.at(-1)?.status, 'failed');
  assert.equal(calls, 10);

  // Bounded scan: a glob over too many entries fails visibly instead of stalling.
  const wide = path.join(ws, 'wide');
  fs.mkdirSync(wide, { recursive: true });
  for (let i = 0; i < 5010; i++) fs.writeFileSync(path.join(wide, `f${i}.txt`), '');
  const tooWide = await executeFilesPrecheck({ kind: 'files', glob: 'wide/*.json', when: 'any_match' }, ws);
  assert.equal(tooWide.status, 'failed');
  assert.match(String(tooWide.error), /narrow the glob/);

  // Deleting the job forgets its gate memory.
  const stateDir = path.join(getConfig().getConfigDir(), 'run-gates');
  assert.ok(fs.existsSync(path.join(stateDir, `schedule-${changed.id}.json`)));
  scheduler.deleteJob(changed.id);
  assert.ok(!fs.existsSync(path.join(stateDir, `schedule-${changed.id}.json`)));
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
