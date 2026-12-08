import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  const expired = create({ ...gate, command: 'node -e "setTimeout(()=>console.log(123),900)"' });
  expired.timeoutMs = 150;
  await scheduler.runJobNow(expired.id);
  assert.match(expired.lastResult || '', /timed out during precheck/);
  const terminal = JSON.stringify(loadRunLog(expired.id));
  const saved = JSON.stringify(expired);
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(calls, 1, 'late precheck must never dispatch');
  assert.equal(JSON.stringify(loadRunLog(expired.id)), terminal, 'no late receipt writes');
  assert.equal(JSON.stringify(expired), saved, 'no late job writes');
  // Use only finite-lived fixture processes inside this test's private workspace.
  const tempWs = process.env.PROMETHEUS_WORKSPACE_DIR!;
  fs.writeFileSync(path.join(tempWs, 'tree.cjs'), `const fs=require('node:fs'); const child=require('node:child_process').spawn(process.execPath,['child.cjs'],{stdio:'ignore'}); fs.writeFileSync('parent.pid',String(process.pid)); setTimeout(()=>{},7000);`);
  fs.writeFileSync(path.join(tempWs, 'child.cjs'), `require('node:fs').writeFileSync('child.pid',String(process.pid)); setTimeout(()=>{},7000);`);
  const tree = create({ ...gate, command: 'node tree.cjs' }); tree.timeoutMs = 2500;
  await scheduler.runJobNow(tree.id);
  assert.match(tree.lastResult || '', /timed out during precheck/);
  await new Promise(resolve => setTimeout(resolve, 900));
  for (const name of ['parent', 'child']) {
    const pid = Number(fs.readFileSync(path.join(tempWs, `${name}.pid`), 'utf8'));
    assert.throws(() => process.kill(pid, 0), (err: any) => err.code === 'ESRCH', `${name} should be gone before natural exit`);
  }
  const { getApprovalQueue } = require('../verification-flow.js') as typeof import('../verification-flow');
  assert.ok(path.resolve(getConfig().getConfigDir()).startsWith(root + path.sep), 'use isolated approval store');
  const queue = getApprovalQueue();
  const shell = (getConfig().getConfig() as any).tools.permissions.shell;
  fs.writeFileSync(path.join(tempWs, 'marker.cjs'), `require('node:fs').writeFileSync('launched','yes')`);
  shell.approval_mode = 'default';
  try {
    const late = create({ ...gate, command: 'node marker.cjs' }); late.timeoutMs = 1500;
    const previous = new Set(queue.listPending().map(x => x.id));
    await scheduler.runJobNow(late.id);
    assert.match(late.lastResult || '', /timed out during precheck/);
    const pending = queue.listPending().filter(x => !previous.has(x.id));
    assert.equal(pending.length, 1, 'fixture must actually encounter approval');
    const receipt = JSON.stringify(loadRunLog(late.id));
    queue.resolve(pending[0].id, true, 'isolated-regression');
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(fs.existsSync(path.join(tempWs, 'launched')), false);
    assert.equal(JSON.stringify(loadRunLog(late.id)), receipt);
    assert.equal(calls, 1);
  } finally { shell.approval_mode = 'lite'; }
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
  const { normalizeSchedulePrecheck, executeFilesPrecheck, globMatch, RunGateConfigError } = await import('./schedule-precheck');
  // Command gates keep their stored shape byte-for-byte (no `kind` added).
  assert.deepEqual(normalizeSchedulePrecheck(gate), { command: gate.command, timeoutMs: 15000, skipWhen: 'stdout_match', pattern: '^NOOP$' });
  assert.deepEqual(normalizeSchedulePrecheck({ kind: 'files', glob: './inbox\\*.json' }), { kind: 'files', glob: 'inbox/*.json', when: 'any_match', timeoutMs: 10000 });
  for (const bad of [{ kind: 'files', glob: '../x/*.json' }, { kind: 'files', glob: '/etc/*' }, { kind: 'files', glob: 'C:/x/*' }, { kind: 'files', glob: '' },
    { kind: 'files', glob: 'a/*.json', when: 'sometimes' }, { kind: 'files', glob: 'a/*.json', match: {} }, { kind: 'files', glob: 'a/*.json', match: { json: { 'a b': 1 } } },
    { kind: 'files', glob: 'a/*.json', match: { json: { status: { nested: true } } } }, { kind: 'shell', command: 'x' }]) {
    assert.throws(() => normalizeSchedulePrecheck(bad), `${JSON.stringify(bad)} must be rejected`);
  }
  assert.ok(globMatch('a/**/*.json', 'a/b/c/d.json') && globMatch('a/**/*.json', 'a/d.json'));
  assert.ok(!globMatch('a/*.json', 'a/b/d.json') && globMatch('a/?.md', 'a/x.md'));
  assert.ok(globMatch('A/*.JSON', 'a/x.json') && globMatch('a/**', 'a/b/c') && !globMatch('a/?.md', 'a/xy.md'));
  // A pathological glob is matched in linear-ish time (no regex backtracking stall).
  const t0 = Date.now();
  assert.equal(globMatch('a/' + '*x'.repeat(40) + '*y', 'a/' + 'x'.repeat(250)), false);
  assert.ok(Date.now() - t0 < 200, `pathological glob took ${Date.now() - t0}ms`);
  // Prototype keys cannot sneak an empty (match-everything) JSON filter through.
  for (const key of ['__proto__', 'a.constructor', 'prototype']) {
    assert.throws(() => normalizeSchedulePrecheck({ kind: 'files', glob: 'a/*.json', match: { json: JSON.parse(`{"${key}":1}`) } }), /__proto__, constructor or prototype/);
  }
  // A bad regex is a config error (HTTP 400), not a native SyntaxError.
  assert.throws(() => normalizeSchedulePrecheck({ ...gate, pattern: '[' }), (err: any) => err instanceof RunGateConfigError && /not a valid regex/.test(err.message));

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

  // An unfiltered gate ignores 0-byte placeholders.
  fs.mkdirSync(path.join(ws, 'empties'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'empties', 'placeholder.txt'), '');
  assert.equal((await executeFilesPrecheck({ kind: 'files', glob: 'empties/*.txt', when: 'any_match' }, ws)).status, 'skipped');

  // One case policy on every OS: folders and extensions match case-insensitively.
  fs.mkdirSync(path.join(ws, 'MixedCase', 'Sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'MixedCase', 'Sub', 'Report.JSON'), '{"status":"open"}');
  for (const glob of ['mixedcase/sub/*.json', 'MIXEDCASE/SUB/report.json', 'MixedCase/*/*.Json', 'mixedCASE/**/*.JSON']) {
    const caseOutcome = await executeFilesPrecheck({ kind: 'files', glob, when: 'any_match', match: { json: { status: 'open' } } }, ws);
    assert.equal(caseOutcome.status, 'go', `${glob} must match on every OS`);
  }

  // Links in the glob's literal folders are refused, never followed out of the workspace.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.json'), '{"status":"open"}');
  fs.mkdirSync(path.join(ws, 'real'), { recursive: true });
  const linkCases: Array<[string, string]> = [[path.join(ws, 'linkdir'), 'linkdir/*.json'], [path.join(ws, 'real', 'nested'), 'real/nested/*.json']];
  for (const [link, glob] of linkCases) {
    try { fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch (err: any) {
      if (err?.code === 'EPERM') { console.log(`[note] cannot create links here (${err.code}); skipping the link check for ${glob}`); continue; }
      throw err;
    }
    const linked = await executeFilesPrecheck({ kind: 'files', glob, when: 'any_match' }, ws);
    assert.equal(linked.status, 'failed', `${glob} through a link must fail`);
    assert.match(String(linked.error), /symbolic link or junction/);
    if (glob.startsWith('linkdir')) assert.equal((await executeFilesPrecheck({ kind: 'files', glob: 'LINKDIR/*.json', when: 'any_match' }, ws)).status, 'failed', 'other-case spelling of a link is refused too');
  }
  // Below the literal folders, links are skipped.
  assert.equal((await executeFilesPrecheck({ kind: 'files', glob: 'real/**/*.json', when: 'any_match' }, ws)).status, 'skipped');

  // Unusable gate state never turns into a model call on every tick.
  const stateDir = path.join(getConfig().getConfigDir(), 'run-gates');
  const blocked = create({ kind: 'files', glob: 'inbox/**/*.md', when: 'changed_since_last_run' });
  fs.mkdirSync(path.join(stateDir, `schedule-${blocked.id}.json`), { recursive: true }); // a folder where the state file goes
  const callsBeforeBlocked = calls;
  await scheduler.runJobNow(blocked.id);
  await scheduler.runJobNow(blocked.id);
  assert.equal(calls, callsBeforeBlocked, 'unusable gate state must not start the model');
  assert.equal(loadRunLog(blocked.id).runs.at(-1)?.status, 'failed');
  assert.match(String(loadRunLog(blocked.id).runs.at(-1)?.summary), /run gate state/);
  // Corrupt state counts as first use once, then is valid again.
  fs.writeFileSync(path.join(stateDir, 'corrupt-test.json'), '{not json');
  const corruptGate: any = { kind: 'files', glob: 'inbox/**/*.md', when: 'changed_since_last_run' };
  assert.equal((await executeFilesPrecheck(corruptGate, ws, 'corrupt-test')).status, 'go');
  assert.equal((await executeFilesPrecheck(corruptGate, ws, 'corrupt-test')).status, 'skipped');

  // A rejected edit keeps the gate memory; only a saved gate change clears it.
  assert.throws(() => scheduler.updateJob(changed.id, { precheck: { kind: 'files', glob: 'inbox/**/*.txt' }, tz: 'Not/A_Zone' } as any));
  // Deleting the job forgets its gate memory.
  assert.ok(fs.existsSync(path.join(stateDir, `schedule-${changed.id}.json`)), 'a rejected edit keeps the gate memory');
  scheduler.deleteJob(changed.id);
  assert.ok(!fs.existsSync(path.join(stateDir, `schedule-${changed.id}.json`)));

  // Round-2 fixes. fs.promises.open/readFile are patched per check to inject faults (the gate calls them at runtime).
  const realOpen = fs.promises.open;
  const realReadFile = fs.promises.readFile;
  const onRead = (hook: (file: string) => void) => {
    (fs.promises as any).open = async (file: any, ...rest: any[]) => { hook(String(file)); return (realOpen as any)(file, ...rest); };
    (fs.promises as any).readFile = async (file: any, ...rest: any[]) => { hook(String(file)); return (realReadFile as any)(file, ...rest); };
  };
  const unpatch = () => { (fs.promises as any).open = realOpen; (fs.promises as any).readFile = realReadFile; };

  // 1. A read fault other than "missing" (EACCES, EIO, ...) fails the gate every time and saves no fingerprints.
  fs.mkdirSync(path.join(ws, 'locked'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'locked', 'a.json'), '{"status":"open"}');
  const lockedGate: any = { kind: 'files', glob: 'locked/*.json', when: 'changed_since_last_run', match: { json: { status: 'open' } } };
  onRead((file) => { if (file.includes(`${path.sep}locked${path.sep}`)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
  try {
    const firstLocked = await executeFilesPrecheck(lockedGate, ws, 'locked-test');
    const secondLocked = await executeFilesPrecheck(lockedGate, ws, 'locked-test');
    assert.deepEqual([firstLocked.status, secondLocked.status], ['failed', 'failed'], 'a non-missing read error is FAILED, never go-then-skip');
    assert.match(String(firstLocked.error), /EACCES/);
    assert.ok(!fs.existsSync(path.join(stateDir, 'locked-test.json')), 'a failed read commits no fingerprints');
  } finally { unpatch(); }

  // 2. An ancestor folder swapped for a link after the listing: the opened file is checked before it is read.
  const swapOutside = path.join(root, 'outside-swap');
  fs.mkdirSync(swapOutside, { recursive: true });
  fs.writeFileSync(path.join(swapOutside, 'x.json'), '{"status":"open"}');
  fs.mkdirSync(path.join(ws, 'swap', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'swap', 'sub', 'x.json'), '{"status":"done"}');
  let swapped = 'no' as 'no' | 'yes' | 'eperm';
  onRead((file) => {
    if (swapped !== 'no' || !file.includes(`${path.sep}swap${path.sep}`)) return;
    fs.renameSync(path.join(ws, 'swap', 'sub'), path.join(ws, 'swap', 'sub-moved'));
    try { fs.symlinkSync(swapOutside, path.join(ws, 'swap', 'sub'), process.platform === 'win32' ? 'junction' : 'dir'); swapped = 'yes'; } catch (err: any) {
      if (err?.code !== 'EPERM') throw err;
      fs.renameSync(path.join(ws, 'swap', 'sub-moved'), path.join(ws, 'swap', 'sub')); swapped = 'eperm';
    }
  });
  try {
    const swapOutcome = await executeFilesPrecheck({ kind: 'files', glob: 'swap/sub/*.json', when: 'any_match', match: { json: { status: 'open' } } }, ws);
    if (swapped === 'eperm') console.log('[note] cannot create links here (EPERM); skipping the ancestor swap check');
    else {
      assert.equal(swapped, 'yes');
      assert.equal(swapOutcome.status, 'failed', 'a file reached through a swapped ancestor is refused, never read');
      assert.match(String(swapOutcome.error), /outside the workspace/);
    }
  } finally { unpatch(); }

  // 3. The glob's literal folders count toward the depth cap (each lookup is also budgeted and cancellable).
  const deepGlob = `${Array.from({ length: 13 }, () => 'd').join('/')}/*.json`;
  const deepOutcome = await executeFilesPrecheck({ kind: 'files', glob: deepGlob, when: 'any_match' }, ws);
  assert.equal(deepOutcome.status, 'failed', 'a glob deeper than the cap fails visibly');
  assert.match(String(deepOutcome.error), /deeper than 12 folders/);

  // 4. Mixed-case folders resolve by the same directory scan on every OS: results carry the real names.
  const realCase = await executeFilesPrecheck({ kind: 'files', glob: 'mixedcase/sub/*.json', when: 'any_match' }, ws);
  assert.equal(realCase.status, 'go');
  assert.match(realCase.stdout, /MixedCase\/Sub\/Report\.JSON/, 'folders resolve to their on-disk names, not the OS lookup of the glob spelling');

  // 7. A file named __proto__ is an ordinary fingerprint key: unchanged, it does not wake the model again.
  fs.writeFileSync(path.join(ws, '__proto__'), 'x');
  const protoGate: any = { kind: 'files', glob: '__proto__', when: 'changed_since_last_run' };
  assert.equal((await executeFilesPrecheck(protoGate, ws, 'proto-test')).status, 'go');
  assert.equal((await executeFilesPrecheck(protoGate, ws, 'proto-test')).status, 'skipped', '__proto__ is stable across ticks');

  // Round-3 fixes. The fault/swap is injected on the file handle the gate opened (handle.readFile), not at open.
  const onHandle = (wrap: (h: any) => void) => { (fs.promises as any).open = async (...a: any[]) => { const h = await (realOpen as any)(...a); wrap(h); return h; }; };
  const openJson: any = { json: { status: 'open' } };
  // 8. ENOENT from handle.readFile (removed after open) is a missing file, not FAILED.
  fs.mkdirSync(path.join(ws, 'gone'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'gone', 'a.json'), '{"status":"open"}');
  onHandle((h) => { h.readFile = async () => { throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' }); }; });
  try {
    assert.equal((await executeFilesPrecheck({ kind: 'files', glob: 'gone/*.json', when: 'any_match', match: openJson }, ws)).status, 'skipped', 'ENOENT after open counts as missing');
  } finally { unpatch(); }
  // 9. A fingerprint saved by the earlier code (Math.round of the fractional mtimeMs) still matches: no spurious go.
  fs.mkdirSync(path.join(ws, 'oldfp'), { recursive: true });
  const oldFile = path.join(ws, 'oldfp', 'a.json');
  fs.writeFileSync(oldFile, '{"status":"open"}');
  fs.utimesSync(oldFile, 1700000000.7777, 1700000000.7777); // fraction above .5: floor and round differ
  const oldStat = fs.statSync(oldFile);
  if (oldStat.mtimeMs % 1 < 0.5) console.log('[note] this filesystem drops sub-millisecond mtimes; the old-fingerprint check is trivially true');
  const oldHash = crypto.createHash('sha1').update(fs.readFileSync(oldFile, 'utf-8')).digest('hex').slice(0, 12);
  fs.writeFileSync(path.join(stateDir, 'oldfp-test.json'), JSON.stringify({ files: { 'oldfp/a.json': `${Math.round(oldStat.mtimeMs)}:${oldStat.size}:${oldHash}` } }));
  assert.equal((await executeFilesPrecheck({ kind: 'files', glob: 'oldfp/*.json', when: 'changed_since_last_run', match: openJson }, ws, 'oldfp-test')).status, 'skipped', 'an old-format fingerprint of an unchanged file is not a change');
  // 10. Globs deeper than 12 literal folders are rejected when the gate is saved; 11 and 12 are accepted and run.
  const dGlob = (n: number) => `${Array.from({ length: n }, () => 'd').join('/')}/*.json`;
  for (const n of [11, 12]) assert.equal((await executeFilesPrecheck(normalizeSchedulePrecheck({ kind: 'files', glob: dGlob(n) }) as any, ws)).status, 'skipped', `${n} literal folders are accepted`);
  assert.throws(() => normalizeSchedulePrecheck({ kind: 'files', glob: dGlob(13) }), (err: any) => err instanceof RunGateConfigError && /13 literal folders; the limit is 12/.test(err.message));
  // 11. The file swapped between open and the post-read check: content discarded, FAILED, no fingerprint commit.
  fs.mkdirSync(path.join(ws, 'midread'), { recursive: true });
  const midFile = path.join(ws, 'midread', 'x.json');
  fs.writeFileSync(midFile, '{"status":"open"}');
  onHandle((h) => { const read = h.readFile.bind(h); h.readFile = async (...a: any[]) => { const out = await read(...a); fs.renameSync(midFile, `${midFile}.moved`); fs.writeFileSync(midFile, '{"status":"open"}'); return out; }; });
  try {
    const midOutcome = await executeFilesPrecheck({ kind: 'files', glob: 'midread/*.json', when: 'changed_since_last_run', match: openJson }, ws, 'midread-test');
    assert.ok(midOutcome.status === 'failed' && /moved, replaced or relinked/.test(String(midOutcome.error)) && !fs.existsSync(path.join(stateDir, 'midread-test.json')), `a file swapped mid-read fails closed: ${JSON.stringify(midOutcome)}`);
  } finally { unpatch(); }
  // 12. The path relinked mid-read to another in-workspace hard link of the same file (same dev+ino): no fingerprint.
  // Windows cannot move a folder holding an open file, so the relink is injected at the post-read realpath.
  fs.mkdirSync(path.join(ws, 'relink', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'relink', 'other'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'relink', 'sub', 'x.json'), '{"status":"open"}');
  fs.linkSync(path.join(ws, 'relink', 'sub', 'x.json'), path.join(ws, 'relink', 'other', 'x.json'));
  const realRealpath = fs.promises.realpath;
  let relinkCalls = 0;
  (fs.promises as any).realpath = async (p: any, ...rest: any[]) => {
    const real = await (realRealpath as any)(p, ...rest);
    if (!String(p).includes(`relink${path.sep}sub${path.sep}x.json`) || ++relinkCalls < 2) return real;
    return path.join(path.dirname(path.dirname(real)), 'other', 'x.json'); // the post-read check sees the other link
  };
  try {
    const relinkOutcome = await executeFilesPrecheck({ kind: 'files', glob: 'relink/sub/*.json', when: 'changed_since_last_run', match: openJson }, ws, 'relink-test');
    assert.ok(relinkCalls === 2 && relinkOutcome.status === 'failed' && !fs.existsSync(path.join(stateDir, 'relink-test.json')), `a path relinked mid-read to another hard link saves no fingerprint: ${JSON.stringify(relinkOutcome)}`);
  } finally { (fs.promises as any).realpath = realRealpath; }

  // 6. Web UI editor: switching the filter JSON <-> text drops the other mode's predicate.
  (globalThis as any).CSS ||= { escape: (s: string) => s };
  const { pathToFileURL } = await import('node:url');
  const editorUrl = pathToFileURL(path.join(__dirname, '..', '..', '..', 'web-ui', 'src', 'components', 'run-gate-editor.js')).href;
  const { readRunGateFields } = await import(editorUrl);
  const fakeEditor = (original: any, values: Record<string, string>) => {
    const els = Object.entries(values).map(([name, value]) => ({ id: `g-${name}`, tagName: 'INPUT', value, defaultValue: '' }));
    const container = { getAttribute: () => JSON.stringify(original), querySelectorAll: () => els };
    return { querySelector: (sel: string) => (sel.startsWith('[data-run-gate') ? container : els.find((e) => `#${e.id}` === sel) || null) };
  };
  const both = { kind: 'files', glob: 'a/*.json', when: 'any_match', match: { json: { status: 'open' }, text: 'OLD' } };
  const toText = readRunGateFields(fakeEditor(both, { mode: 'files', glob: 'a/*.json', when: 'any_match', filter: 'text', text: 'TODO' }), 'g');
  assert.deepEqual(toText.gate.match, { text: 'TODO' }, 'JSON -> text drops the JSON predicate');
  const textOnly = { kind: 'files', glob: 'a/*.json', when: 'any_match', match: { text: 'TODO' } };
  const toJson = readRunGateFields(fakeEditor(textOnly, { mode: 'files', glob: 'a/*.json', when: 'any_match', filter: 'json', 'json-key': 'status', 'json-value': 'open' }), 'g');
  assert.deepEqual(toJson.gate.match, { json: { status: 'open' } }, 'text -> JSON drops the text predicate');
  const staysJson = readRunGateFields(fakeEditor(both, { mode: 'files', glob: 'a/*.json', when: 'any_match', filter: 'json', 'json-key': 'status', 'json-value': 'closed' }), 'g');
  assert.deepEqual(staysJson.gate.match, { json: { status: 'closed' }, text: 'OLD' }, 'without a switch a hidden text predicate is kept');
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
