import { restoreWorkspaceSnapshot } from '../../workspace-history';
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createTerminalWorkspaceTracker, resolveTerminalTrackingScope, type TerminalWorkspaceChangeResult } from './terminal-change-tracker';
import { collectTurnFileChangesFromProcessEntries } from '../file-change-summary';
import { ProcessSupervisor } from '../process/supervisor';
import { ProcessRunStore } from '../process/store';
import { shouldTrackTerminalWorkspaceChanges } from '../terminal-service';
import { gitStatusArgs, parseGitStatus, parseTerminalStatus } from './git-status';
import { terminalTrackerPool } from '../process/terminal-workspace-worker-client';
import { batchDiffs, visitHeadBlobs } from './terminal-git-batch';

function git(cwd: string, args: string[]): string {
  return String(execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }) || '');
}

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function changed(result: TerminalWorkspaceChangeResult, relative: string) {
  return result.workspaceChanges.find((file) => file.displayPath === relative);
}

// A command whose cwd is a repo outside the (non-Git) Prometheus workspace must
// be tracked in that repo, and a clean file that is edited and then committed
// in the same command must still be reported (it is clean in `git status` at
// finalize, so only the HEAD diff can find it).
function runOutOfWorkspaceRepoCase(): void {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-scope-'));
  try {
    const workspace = path.join(base, 'workspace');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    write(workspace, 'note.md', 'workspace file\n');
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'prometheus-tests@example.invalid']);
    git(repo, ['config', 'user.name', 'Prometheus Tests']);
    write(repo, 'src/a.ts', 'export const a = 1;\n');
    write(repo, 'src/b.ts', 'export const b = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'baseline']);

    const scope = resolveTerminalTrackingScope(workspace, repo);
    assert.equal(path.resolve(scope).toLowerCase(), path.resolve(repo).toLowerCase(), 'cwd repo outside the workspace becomes the tracking scope');
    assert.equal(resolveTerminalTrackingScope(workspace, workspace), path.resolve(workspace), 'cwd in the workspace keeps the workspace scope');
    assert.equal(resolveTerminalTrackingScope(workspace, path.join(repo, 'src')).toLowerCase(), path.resolve(repo).toLowerCase(), 'a subdirectory cwd resolves to its repo root');

    const tracker = createTerminalWorkspaceTracker({ workspacePath: scope, cwd: repo, command: 'edit and commit' });
    assert.ok(tracker, 'repo tracker should initialize');
    write(repo, 'src/a.ts', 'export const a = 2;\n');
    write(repo, 'src/new.ts', 'export const n = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'agent change']);
    write(repo, 'src/b.ts', 'export const b = 2;\n');
    const result = tracker!.finalize();
    assert.equal(changed(result, 'src/a.ts')?.status, 'modified', 'committed edit to a clean file is reported');
    assert.ok(String(changed(result, 'src/a.ts')?.diffPreview || '').includes('+export const a = 2;'), 'committed edit diffs against the begin HEAD');
    assert.equal(changed(result, 'src/new.ts')?.status, 'added', 'committed new file is reported as added');
    assert.equal(changed(result, 'src/b.ts')?.status, 'modified', 'uncommitted edit to a clean file is reported');
    assert.equal(result.workspaceChanges.length, 3, 'untouched files are not reported');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function runAliasedWorkspaceCase(): void {
  if (process.platform === 'win32') return; // Creating symbolic links requires special privileges on Windows.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-root-alias-'));
  try {
    const repo = path.join(base, 'repo');
    const alias = path.join(base, 'alias');
    write(repo, 'src/file.txt', 'before\n');
    write(repo, 'outside.txt', 'unchanged\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'base']);
    fs.symlinkSync(repo, alias, 'dir');
    const sub = path.join(alias, 'src');
    assert.equal(resolveTerminalTrackingScope(sub, repo), sub, 'same physical worktree must not widen a nested workspace');
    const tracker = createTerminalWorkspaceTracker({ workspacePath: sub, cwd: sub, command: 'node edit.js' });
    write(repo, 'src/file.txt', 'after\n');
    write(repo, 'outside.txt', 'not in scope\n');
    const result = tracker!.finalize();
    assert.deepEqual(result.workspaceChanges.map(row => row.displayPath), ['file.txt']);
    assert.equal(changed(result, 'file.txt')?.status, 'modified');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

function runGitWorkspaceCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-tracker-git-'));
  try {
    git(root, ['init', '-q']);
    git(root, ['config', 'user.email', 'prometheus-tests@example.invalid']);
    git(root, ['config', 'user.name', 'Prometheus Tests']);
    write(root, 'tracked.txt', 'one\n');
    write(root, 'preexisting.txt', 'before\n');
    write(root, 'rename-before.txt', 'rename me\n');
    write(root, 'revert.txt', 'keep\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'baseline']);

    write(root, 'preexisting.txt', 'before\noperator change\n');
    write(root, 'independent.txt', 'already dirty\n');
    const tracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'test command' });
    assert.ok(tracker, 'Git tracker should initialize');

    write(root, 'tracked.txt', 'one\ntwo\n');
    write(root, 'created.txt', 'created by the failed command\n');
    fs.rmSync(path.join(root, 'preexisting.txt'));
    fs.renameSync(path.join(root, 'rename-before.txt'), path.join(root, 'rename-after.txt'));
    write(root, 'revert.txt', 'temporary\n');
    write(root, 'revert.txt', 'keep\n');
    write(root, 'node_modules/ignored.txt', 'ignored dependency output\n');
    const result = tracker!.finalize();

    assert.equal(changed(result, 'tracked.txt')?.status, 'modified');
    assert.equal(changed(result, 'created.txt')?.status, 'added');
    assert.equal(changed(result, 'preexisting.txt')?.status, 'deleted');
    assert.equal(changed(result, 'rename-after.txt')?.status, 'renamed');
    assert.equal(changed(result, 'rename-after.txt')?.oldPath, path.join(root, 'rename-before.txt'));
    assert.equal(changed(result, 'revert.txt'), undefined, 'edit-then-revert should be invisible');
    assert.equal(changed(result, 'preexisting.txt')?.baselineKind, 'turn-snapshot');
    assert.equal(result.workspaceChanges.some((file) => file.displayPath.includes('node_modules')), false, 'ignored directories stay excluded');
    assert.ok(result.workspaceSnapshots.length >= 1, 'dirty-file baseline snapshot should be retained');
    assert.ok(!result.workspaceSnapshots.some(ref => ref.targetPath === path.join(root, 'independent.txt')), 'an unchanged dirty sibling must not be in the undo set');
    write(root, 'independent.txt', 'later independent save\n');
    assert.ok((changed(result, 'tracked.txt')?.diffPreview || '').includes('+two'));

    const recovered = collectTurnFileChangesFromProcessEntries([{
      type: 'result',
      content: 'run_command completed',
      extra: {
        event: 'tool_result',
        toolName: 'run_command',
        workspaceChanges: result.workspaceChanges,
      },
    }], root);
    assert.ok(recovered?.files.some((file) => file.displayPath === 'created.txt'), 'checkpoint recovery should preserve terminal changes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runNonGitWorkspaceCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-tracker-nogit-'));
  try {
    write(root, 'existing.txt', 'old\n');
    write(root, 'untouched.txt', 'same\n');
    const tracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'failed command' });
    assert.ok(tracker, 'non-Git tracker should initialize');
    write(root, 'existing.txt', 'new\n');
    write(root, 'created.txt', 'new file\n');
    fs.rmSync(path.join(root, 'untouched.txt'));
    const result = tracker!.finalize();
    assert.equal(changed(result, 'existing.txt')?.status, 'modified');
    assert.equal(changed(result, 'created.txt')?.status, 'added');
    assert.equal(changed(result, 'untouched.txt')?.status, 'deleted');
    assert.ok(result.workspaceSnapshots.some((snapshot) => snapshot.kind === 'directory'), 'non-Git baseline should use a bounded directory snapshot');
    assert.equal(changed(result, 'existing.txt')?.baselineKind, 'turn-snapshot');
    assert.ok((changed(result, 'existing.txt')?.diffPreview || '').includes('+new'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 2026-10-02 fingerprint cache: unchanged files must hit the stat-keyed cache,
// and a same-size rewrite must still be detected even when the mtime is forced
// back to the original value (ctime still moves, and is part of the key).
function runFingerprintCacheCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-tracker-cache-'));
  try {
    write(root, 'same-size.txt', 'aaaa\n');
    write(root, 'stable.txt', 'stable\n');
    for (let i = 0; i < 400; i += 1) write(root, `bulk/file-${i}.txt`, `bulk ${i}\n`.repeat(50));
    const warm = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'warm cache' });
    assert.equal(warm!.finalize().workspaceChanges.length, 0, 'warm run sees no changes');

    const started = Date.now();
    const tracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'same size rewrite' });
    const target = path.join(root, 'same-size.txt');
    const before = fs.statSync(target);
    fs.writeFileSync(target, 'bbbb\n');
    fs.utimesSync(target, before.atime, before.mtime);
    const result = tracker!.finalize();
    const elapsed = Date.now() - started;
    assert.equal(changed(result, 'same-size.txt')?.status, 'modified', 'same-size rewrite with restored mtime is still detected');
    assert.equal(changed(result, 'stable.txt'), undefined, 'untouched file is not reported');
    assert.equal(result.workspaceChanges.length, 1, 'only the rewritten file changed');
    assert.ok(elapsed < 2000, `cached baseline+finalize over 402 files should be fast, took ${elapsed} ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A watcher change between commands must not make stale file data authoritative.
function runInvalidatedSnapshotCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-invalidated-'));
  try {
    write(root, 'project/job.js', 'old');
    write(root, 'sibling.txt', 'outside');
    const input = { workspacePath: root, cwd: path.join(root, 'project'), command: 'node job.js' };
    const first = createTerminalWorkspaceTracker(input, { gitRoot: null })!;
    first.finalize();
    const previous = first.finalCapture!;
    const snapshot = previous.snapshotCandidate!;
    const begin = () => createTerminalWorkspaceTracker(input, { gitRoot: null, previous })!;
    const id = (tracker: typeof first) => Array.from(tracker.baselineCapture.files.values())[0].baselineId;
    write(root, 'temporary.txt', 'transient');
    fs.unlinkSync(path.join(root, 'temporary.txt'));
    const second = begin();
    assert.equal(id(second), snapshot.id);
    // An unchanged finalize caches the original baseline instead of an after-walk.
    const unchanged = createTerminalWorkspaceTracker(input, { gitRoot: null, previous: first.baselineCapture })!;
    assert.equal(id(unchanged), snapshot.id);
    const empty = {
      workspacePath: unchanged.workspacePath, workspaceChanges: [], workspaceSnapshots: [], workspaceChangeSource: 'terminal',
    };
    assert.deepEqual(unchanged.finalize({ unchanged: true }), empty);
    assert.equal(unchanged.finalCapture, null);
    const capped = createTerminalWorkspaceTracker({ ...input, runId: 'capped' }, { gitRoot: null })!;
    capped.baselineCapture.truncated = true;
    assert.deepEqual(capped.finalize({ unchanged: true }), { ...empty, runId: 'capped', truncated: true });
    assert.deepEqual(capped.finalize(), { ...empty, runId: 'capped' });
    write(root, 'sibling.txt', 'changed');
    fs.unlinkSync(path.join(root, 'project/job.js'));
    assert.deepEqual(unchanged.finalize(), empty);
    const changes = second.finalize();
    assert.equal(changed(changes, 'sibling.txt')?.status, 'modified');
    assert.equal(changed(changes, 'project/job.js')?.status, 'deleted');
    assert.notEqual(id(begin()), snapshot.id);
    assert.ok(restoreWorkspaceSnapshot(root, snapshot.id).ok);
    assert.equal(fs.readFileSync(path.join(root, 'project/job.js'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(root, 'sibling.txt'), 'utf8'), 'outside');
    write(root, 'sibling.txt', 'changed');
    assert.notEqual(id(begin()), snapshot.id);
    write(root, 'sibling.txt', 'outside');
    write(root, 'skills/a/SKILL.md', 'managed');
    assert.notEqual(id(begin()), snapshot.id);
    fs.unlinkSync(path.join(root, 'skills/a/SKILL.md'));
    fs.renameSync(path.join(root, 'sibling.txt'), path.join(root, 'different.txt'));
    assert.notEqual(id(begin()), snapshot.id);
    fs.renameSync(path.join(root, 'different.txt'), path.join(root, 'sibling.txt'));
    previous.truncated = true;
    assert.notEqual(id(begin()), snapshot.id);
    previous.truncated = false;
    assert.equal(id(begin()), snapshot.id);
    fs.writeFileSync(path.join(snapshot.contentPath!, 'sibling.txt'), 'damaged');
    assert.notEqual(id(begin()), snapshot.id);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function runRescannedSnapshotCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-rescan-'));
  try {
    write(root, 'project/job.js', 'old');
    write(root, 'sibling.txt', 'outside');
    const input = { workspacePath: root, cwd: path.join(root, 'project'), command: 'node job.js' };
    const first = createTerminalWorkspaceTracker(input, { gitRoot: null })!;
    assert.equal(first.finalize().workspaceChanges.length, 0);
    const after = first.finalCapture!;
    const snapshot = after.snapshotCandidate!;
    assert.ok(snapshot);
    const next = () => createTerminalWorkspaceTracker(input, { gitRoot: null, baseline: after })!;
    const id = (tracker: typeof first) => Array.from(tracker.baselineCapture.files.values())[0].baselineId;
    const second = next();
    assert.equal(id(second), snapshot.id);
    write(root, 'sibling.txt', 'changed');
    write(root, 'project/added.txt', 'new');
    const result = second.finalize();
    assert.equal(changed(result, 'sibling.txt')?.status, 'modified');
    assert.equal(changed(result, 'project/added.txt')?.status, 'added');
    assert.equal(second.finalCapture?.snapshotCandidate, undefined);
    assert.ok(restoreWorkspaceSnapshot(root, snapshot.id).ok);
    assert.equal(fs.readFileSync(path.join(root, 'sibling.txt'), 'utf8'), 'outside');
    assert.ok(!fs.existsSync(path.join(root, 'project/added.txt')));

    after.truncated = true;
    assert.notEqual(id(next()), snapshot.id);
    after.truncated = false;
    const saved = path.join(snapshot.contentPath!, 'sibling.txt');
    const extra = path.join(snapshot.contentPath!, 'extra.txt');
    fs.writeFileSync(extra, 'unexpected');
    assert.notEqual(id(next()), snapshot.id);
    fs.unlinkSync(extra);
    fs.writeFileSync(saved, 'damaged');
    assert.notEqual(id(next()), snapshot.id);
    fs.unlinkSync(saved);
    assert.notEqual(id(next()), snapshot.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runBoundedCommandHintCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-tracker-bounded-'));
  try {
    for (let index = 0; index < 5010; index += 1) {
      write(root, `aa-noise/${String(index).padStart(5, '0')}.txt`, 'noise\n');
    }
    write(root, 'zz-target/index.html', '<p>before</p>\n');
    write(root, 'audit/internal.json', '{"internal":true}\n');
    const tracker = createTerminalWorkspaceTracker({
      workspacePath: root,
      cwd: root,
      command: "Set-Content -LiteralPath '.\\zz-target\\index.html'; Set-Content -LiteralPath '.\\zz-target\\created.txt'",
    });
    assert.ok(tracker, 'bounded workspace tracker should initialize');
    write(root, 'zz-target/index.html', '<p>after</p>\n');
    write(root, 'zz-target/created.txt', 'created\n');
    const result = tracker!.finalize();
    assert.equal(changed(result, 'zz-target/index.html')?.status, 'modified', 'explicit command target should survive the bounded scan');
    assert.equal(changed(result, 'zz-target/created.txt')?.status, 'added', 'explicitly created command target should be reported');
    assert.ok(changed(result, 'zz-target/created.txt')?.baselineId, 'created command target should have an undo baseline');
    assert.equal(result.workspaceChanges.some((file) => file.displayPath.startsWith('audit/')), false, 'Prometheus audit files stay out of coding changes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A truncated (capped) non-Git walk must not turn "fell out of the capped
// prefix" into deleted/added. New files early in walk order push existing
// files out of the after-walk; deleting early files pulls old, untouched
// files into it.
function runTruncatedWalkPhantomCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-tracker-phantom-'));
  try {
    for (let index = 0; index < 5010; index += 1) {
      write(root, `mm-noise/${String(index).padStart(5, '0')}.txt`, 'noise\n');
    }
    const old = new Date(Date.now() - 3_600_000);
    for (const name of fs.readdirSync(path.join(root, 'mm-noise'))) {
      fs.utimesSync(path.join(root, 'mm-noise', name), old, old);
    }

    // 1) New files sort first -> the after-walk hits the cap earlier.
    const pushOut = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node build.js' });
    assert.ok(pushOut, 'truncated tracker should initialize');
    for (let index = 0; index < 25; index += 1) write(root, `aa-new/${index}.txt`, 'fresh\n');
    const pushResult = pushOut!.finalize();
    const phantomDeletes = pushResult.workspaceChanges.filter((file) => file.status === 'deleted');
    assert.equal(phantomDeletes.length, 0, `files still on disk must not be reported deleted (got ${phantomDeletes.slice(0, 3).map((f) => f.displayPath).join(', ')})`);
    assert.ok(pushResult.workspaceChanges.some((file) => file.status === 'added' && file.displayPath.startsWith('aa-new/')), 'genuinely new files are still reported');

    // 2) Early files removed -> the after-walk reaches old files the baseline never saw.
    const pullIn = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node clean.js' });
    assert.ok(pullIn, 'second truncated tracker should initialize');
    fs.rmSync(path.join(root, 'aa-new'), { recursive: true, force: true });
    const pullResult = pullIn!.finalize();
    const phantomAdds = pullResult.workspaceChanges.filter((file) => file.status === 'added');
    assert.equal(phantomAdds.length, 0, `old untouched files must not be reported added (got ${phantomAdds.slice(0, 3).map((f) => f.displayPath).join(', ')})`);
    const realDeletes = pullResult.workspaceChanges.filter((file) => file.status === 'deleted');
    assert.ok(realDeletes.length > 0 && realDeletes.every((file) => file.displayPath.startsWith('aa-new/')), 'real deletions are still reported, and only those');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function nodeCommand(code: string): string {
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  if (process.platform === 'win32') {
    const executable = process.execPath.replace(/'/g, "''");
    return `& '${executable}' -e "eval(Buffer.from('${encoded}','base64').toString())"`;
  }
  const executable = process.execPath.replace(/"/g, '\\"');
  return `"${executable}" -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

async function waitForPath(targetPath: string, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(targetPath)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for test process to create ${path.basename(targetPath)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function runProcessSupervisorCase(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-supervisor-'));
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-supervisor-store-'));
  try {
    const supervisor = new ProcessSupervisor(new ProcessRunStore(storeRoot));
    let spawnResolved = false;
    const foregroundPromise = supervisor.spawn({
      command: nodeCommand("require('fs').writeFileSync('foreground.txt','foreground')"),
      cwd: root,
      mode: 'foreground',
      workspacePath: root,
      trackWorkspaceChanges: true,
    }).then((run) => { spawnResolved = true; return run; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(spawnResolved, false, 'workspace baseline must yield the gateway event loop before the shell starts');
    const foreground = await foregroundPromise;
    const foregroundExit = await foreground.wait();
    assert.equal(foregroundExit.exitCode, 0, JSON.stringify(foregroundExit));
    assert.equal(foregroundExit.workspaceChanges?.[0]?.displayPath, 'foreground.txt');

    const background = await supervisor.spawn({
      command: nodeCommand("require('fs').writeFileSync('background.txt','background')"),
      cwd: root,
      mode: 'background',
      workspacePath: root,
      trackWorkspaceChanges: true,
    });
    const backgroundExit = await background.wait();
    assert.equal(backgroundExit.exitCode, 0, JSON.stringify(backgroundExit));
    assert.equal(backgroundExit.workspaceChanges?.[0]?.displayPath, 'background.txt');
    assert.equal(supervisor.get(background.runId)?.workspaceChanges?.[0]?.displayPath, 'background.txt');

    let timerTicks = 0;
    let worstTimerGapMs = 0;
    let lastTimerAt = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      worstTimerGapMs = Math.max(worstTimerGapMs, now - lastTimerAt);
      lastTimerAt = now;
      timerTicks += 1;
    }, 20);
    const noisy = await supervisor.spawn({
      command: nodeCommand("for (let i=0;i<1024;i++) process.stdout.write('x'.repeat(4096)); process.stdout.write('TAIL')"),
      cwd: root,
      mode: 'foreground',
      trackWorkspaceChanges: false,
    });
    const noisyExit = await noisy.wait();
    clearInterval(timer);
    assert.equal(noisyExit.exitCode, 0, JSON.stringify(noisyExit));
    assert.equal(noisyExit.stdoutTruncated, true, 'captured output should remain bounded');
    assert.ok(noisyExit.stdout.endsWith('TAIL'), 'the captured tail must contain the latest output');
    assert.ok(timerTicks > 0 && worstTimerGapMs < 1500,
      `gateway timers should keep running during noisy terminal output (ticks=${timerTicks}, gap=${worstTimerGapMs}ms)`);
    console.log(`[terminal-change-tracker] noisy output: ${timerTicks} gateway timer ticks, ${worstTimerGapMs}ms worst gap`);

    const failed = await supervisor.spawn({
      command: nodeCommand("require('fs').writeFileSync('failed-after-edit.txt','partial'); process.exit(7)"),
      cwd: root,
      mode: 'foreground',
      workspacePath: root,
      trackWorkspaceChanges: true,
    });
    const failedExit = await failed.wait();
    assert.notEqual(failedExit.exitCode, 0, 'failed command should remain failed through the shell supervisor');
    assert.equal(failedExit.workspaceChanges?.[0]?.displayPath, 'failed-after-edit.txt', 'failed commands must still report edits');

    const timed = await supervisor.spawn({
      command: nodeCommand("require('fs').writeFileSync('timed-out.txt','timed'); setTimeout(() => {}, 5000)"),
      cwd: root,
      mode: 'foreground',
      workspacePath: root,
      trackWorkspaceChanges: true,
      timeoutMs: 1000,
    });
    const timedExit = await timed.wait();
    assert.equal(timedExit.timedOut, true, 'overall timeout should still finalize the tracker');
    assert.equal(timedExit.workspaceChanges?.[0]?.displayPath, 'timed-out.txt');

    const cancelled = await supervisor.spawn({
      command: nodeCommand("require('fs').writeFileSync('cancelled.txt','cancelled'); setTimeout(() => {}, 5000)"),
      cwd: root,
      mode: 'background',
      workspacePath: root,
      trackWorkspaceChanges: true,
    });
    await waitForPath(path.join(root, 'cancelled.txt'));
    cancelled.cancel('manual_cancel');
    const cancelledExit = await cancelled.wait();
    assert.equal(cancelledExit.reason, 'manual_cancel');
    assert.equal(cancelledExit.workspaceChanges?.[0]?.displayPath, 'cancelled.txt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(storeRoot, { recursive: true, force: true });
  }
}

function runBatchRecordBoundaries(): void {
  const header = 'diff --git a/before/1 b/after/1';
  for (const separator of ['\r', '\u2028', '\u2029']) {
    const line = `embedded${separator}${header}`;
    const preview = batchDiffs([
      { display: 'first', before: Buffer.from('old\n'), after: Buffer.from(`${line}\ntail\n`) },
      { display: 'unchanged', before: null, after: null },
      { display: 'last', before: Buffer.from('x\ny\n'), after: Buffer.from('z\n') },
    ], 4096);
    assert.deepEqual([...preview], [
      [0, `--- a/first\n+++ b/first\n@@ -1 +1,2 @@\n-old\n+${line}\n+tail\n`],
      [2, '--- a/last\n+++ b/last\n@@ -1,2 +1 @@\n-x\n-y\n+z\n'],
    ], 'all added and removed lines must stay in their own record');
  }
}

function runBurstCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-burst-'));
  const trace = path.join(os.tmpdir(), `${path.basename(root)}-git.jsonl`);
  const prior = process.env.GIT_TRACE2_EVENT;
  try {
    git(root, ['init', '-q']);
    git(root, ['config', 'user.email', 'tests@example.invalid']);
    git(root, ['config', 'user.name', 'Tests']);
    git(root, ['config', 'core.autocrlf', 'false']);
    write(root, 'a space $&.txt', 'one\n');
    write(root, 'b.bin', 'before\0binary');
    write(root, 'c.txt', 'gone\n');
    write(root, 'd.txt', 'old\n');
    write(root, 'e.txt', '');
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'base']);
    const blobs = new Map<string, Buffer>();
    visitHeadBlobs(root, 'HEAD', ['a space $&.txt', 'missing', 'b.bin', 'e.txt'], 512,
      () => { throw new Error('unexpected single-path fallback'); }, (name, buf) => blobs.set(name, buf));
    assert.deepEqual([...blobs.keys()], ['a space $&.txt', 'b.bin', 'e.txt']);
    assert.equal(blobs.get('b.bin')?.toString(), 'before\0binary');
    assert.equal(blobs.get('e.txt')?.length, 0);
    const tracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node review.js' })!;
    write(root, 'a space $&.txt', 'two\n');
    write(root, 'b.bin', 'after\0binary');
    fs.unlinkSync(path.join(root, 'c.txt'));
    write(root, 'd.txt', 'diff --git a/before/1 b/after/1\nnew');
    write(root, 'e.txt', 'was empty\n');
    for (let i = 0; i < 250; i++) write(root, `review/f-${String(i).padStart(3, '0')}`, `added ${i}\n`);
    process.env.GIT_TRACE2_EVENT = trace.replace(/\\/g, '/');
    const result = tracker.finalize();
    assert.equal(result.workspaceChanges.length, 200);
    assert.equal(result.truncated, true);
    assert.equal(changed(result, 'a space $&.txt')?.diffPreview, '--- a/a space $&.txt\n+++ b/a space $&.txt\n@@ -1 +1 @@\n-one\n+two\n');
    assert.equal(changed(result, 'b.bin')?.binary, true);
    assert.equal(changed(result, 'c.txt')?.deletions, 1);
    assert.match(changed(result, 'd.txt')?.diffPreview || '', /\+diff --git a\/before\/1 b\/after\/1\n\+new\n\\ No newline/);
    assert.equal(changed(result, 'e.txt')?.status, 'modified');
    assert.equal(result.workspaceChanges[199].displayPath, 'review/f-194');
    assert.match(result.workspaceChanges[199].diffPreview || '', /\+added 194/);
    const starts = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start' && !event.sid.includes('/'));
    assert.ok(starts.length >= 4 && starts.length <= 7, `unexpected Git process count: ${starts.length}`);
    console.log(`[terminal-change-tracker] 255 changes, ${starts.length} Git launches, 200 sorted previews`);
  } finally {
    if (prior === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = prior;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(trace, { force: true });
  }
}

async function runOverlappingTrackers(): Promise<void> {
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const owners = new Map<string, number>();
  const busy = new Set<number>();
  const released = new Set<number>();
  const begin = terminalTrackerPool(index => ({
    ref() { released.delete(index); }, unref() { released.add(index); }, async shutdown() {},
    async run<T>(kind: string, raw: unknown): Promise<T> {
      assert.ok(!busy.has(index));
      busy.add(index);
      const { runId } = raw as { runId: string };
      try {
        if (kind === 'begin') {
          if (runId === 'inactive') return { active: false } as T;
          owners.set(runId, index);
          return { active: true } as T;
        }
        assert.equal(owners.get(runId), index, 'must finalize at the worker holding the baseline');
        if (runId === 'slow') { await held; throw new Error('timeout'); }
        owners.delete(runId);
        return { runId } as T;
      } finally { busy.delete(index); }
    },
  }));
  const input = (runId: string) => ({ runId, workspacePath: process.cwd() });
  const [first, second, third] = await Promise.all(['slow', 'user', 'agent'].map(id => begin(input(id))));
  assert.equal(new Set(owners.values()).size, 3);
  const pending = assert.rejects(first!.finalize(), /timeout/);
  try {
    const quick = Promise.all([second!.finalize(), third!.finalize(), begin(input('inactive'))]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual([...busy], [0], 'other runs finish before the held worker');
    assert.equal(owners.size, 1);
    assert.equal((await quick)[0]?.runId, 'user');
    assert.equal(await second!.finalize(), null);
    assert.equal((await quick)[2], null, 'fourth command uses first free worker, not the blocked one');
  } finally { resume(); await pending; }
  assert.equal(released.size, 3);
  const next = await begin(input('next'));
  assert.equal((await next!.finalize())?.runId, 'next', 'rejection must not poison the next run');
}

async function runFifoWaiters(): Promise<void> {
  const started: string[] = [];
  const finish = new Map<number, () => void>();
  const begin = terminalTrackerPool(index => ({
    ref() {}, unref() {}, async shutdown() {},
    async run<T>(_kind: string, payload: unknown) {
      started.push((payload as { runId: string }).runId);
      await new Promise<void>(resolve => finish.set(index, resolve));
      return { active: false } as T;
    },
  }));
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const cancel = new AbortController();
  const ids = ['held0', 'held1', 'held2', 'first', 'cancelled', 'second', 'third'];
  const jobs = ids.map(runId => begin({ runId, workspacePath: process.cwd() }, runId === 'cancelled' ? cancel.signal : undefined));
  cancel.abort();
  assert.equal(await jobs[4], null);
  await tick();
  const expected = ids.slice(0, 3);
  assert.deepEqual(started, expected);
  for (const id of ['first', 'second', 'third']) {
    finish.get(0)!();
    await tick();
    expected.push(id);
    assert.deepEqual(started, expected, 'one free lane admits only the oldest remaining waiter');
  }
  finish.forEach(resolve => resolve());
  await Promise.all(jobs);
}

function runGitStatusCase(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-status-'));
  const status = () => {
    const current = parseTerminalStatus(git(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']));
    assert.ok(current);
    assert.deepEqual(current.paths, new Set(parseGitStatus(git(root, gitStatusArgs)).rows.map(row => row.path)));
    return current.head;
  };
  try {
    git(root, ['init', '-q']);
    assert.equal(status(), '');
    write(root, 'old name', 'moved');
    write(root, 'tracked', 'before');
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
    const head = git(root, ['rev-parse', 'HEAD']).trim();
    git(root, ['checkout', '-q', '--detach', head]);
    git(root, ['mv', 'old name', 'new name']);
    write(root, 'tracked', 'after');
    write(root, 'folder/  spaces.txt', 'untracked');
    assert.equal(status(), head);
    const header = '# branch.oid ' + head + '\0';
    assert.deepEqual(parseTerminalStatus(header + 'u UU N... 100644 100644 100644 100644 a b c a conflict\0')?.paths,
      new Set(['a conflict']));
    assert.equal(parseTerminalStatus(header + '2 R. N... 1 1 1 a b R100 dest\0'), null);
    assert.equal(parseTerminalStatus(header + '? truncated'), null);
    assert.equal(parseTerminalStatus(header + 'x unknown\0'), null);
    assert.equal(parseTerminalStatus('? missing head\0'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  runGitStatusCase();
  assert.equal(shouldTrackTerminalWorkspaceChanges("$f='games\\figure-8-drift\\index.html'; $raw=Get-Content $f -Raw; $script=[regex]::Match($raw,'x').Value; Write-Output $script"), false, 'known read-only PowerShell inspection must not snapshot the workspace');
  assert.equal(shouldTrackTerminalWorkspaceChanges("$f='games;archive\\index.html'; $raw=Get-Content $f -Raw; Write-Output $raw"), false, 'quoted semicolons must not turn a known read-only PowerShell sequence into a workspace snapshot');
  assert.equal(shouldTrackTerminalWorkspaceChanges('git status --short\nInvoke-Expression $nextCommand; Write-Output done'), true, 'mixed newline and semicolon commands must retain workspace tracking');
  assert.equal(shouldTrackTerminalWorkspaceChanges("Set-Content -LiteralPath '.\\game.html' -Value 'changed'"), true, 'PowerShell writes must retain change tracking');
  assert.equal(shouldTrackTerminalWorkspaceChanges('git status --short'), false, 'read-only Git commands must not snapshot the workspace');
  assert.equal(shouldTrackTerminalWorkspaceChanges('git status --short && printf changed | dd of=tracked.txt'), true, 'a read-only prefix must not suppress tracking for a later compound mutation');
  assert.equal(shouldTrackTerminalWorkspaceChanges('Get-Content README.md; Invoke-Expression $nextCommand'), true, 'an unclassified PowerShell clause after a read-only prefix must stay tracked');
  assert.equal(shouldTrackTerminalWorkspaceChanges('$raw=Get-Content README.md | Invoke-Expression; Write-Output $raw'), true, 'a read-prefixed PowerShell pipeline must not bypass workspace tracking');
  assert.equal(shouldTrackTerminalWorkspaceChanges('git status --short\nInvoke-Expression $nextCommand'), true, 'a read-only first line must not suppress tracking for a later newline-separated command');
  assert.equal(shouldTrackTerminalWorkspaceChanges('npm run build'), true, 'unknown or potentially mutating commands stay tracked');
  // Read-only pipelines (producer | pure filters) skip the snapshot.
  for (const readOnly of [
    'rg -n "foo" src | Select -First 20',
    'rg -n "node|npx|Remove-Item" src -g "*.ts" | Select-Object -First 30',
    'git status --short | Select -First 5',
    'Get-Content src\\a.ts | Select -First 5',
    '$x=1; "a $x" | Select -First 1',
    'git log --oneline -1; git -C C:\\repo status --short 2>$null',
    'rg foo src 2>$null | Select -First 3',
    'Get-ChildItem src -Recurse | ? { $_.Length -gt 1000 } | Sort-Object Length | Select -Last 3',
    'git status --short && git log --oneline -3',
    '$j = Get-Content a.json -Raw | ConvertFrom-Json; $j | ConvertTo-Json -Depth 3',
  ]) {
    assert.equal(shouldTrackTerminalWorkspaceChanges(readOnly), false, `read-only pipeline must skip tracking: ${readOnly}`);
  }
  for (const mutating of [
    'Get-Content a.txt | Out-File b.txt',
    'rg foo | Set-Content x.txt',
    'Get-ChildItem *.log | Remove-Item',
    '"Remove-Item a" | iex',
    'Get-Content a | % { & $_ }',
    'Get-Content a | ForEach-Object { $_ }',
    '"$(Remove-Item a)" | Select -First 1',
    '"$(cmd /c del a)" | Select -First 1',
    'git diff --output=patch.txt',
    'rg --pre ./x.sh foo | Select -First 1',
    'Get-Content a > b',
    '"x" | Tee-Object out.txt',
    'Get-Content a | & foo.exe',
    'git status --short | Select -First 5; npm run build',
    'rg foo | Select -First 1; cmd /c "echo x > y"',
    'Get-ChildItem | ? { [IO.File]::Delete($_.FullName) }',
    'Get-ChildItem | ? { $_.Delete() }',
    '$x=1; . .\\evil.ps1',
  ]) {
    assert.equal(shouldTrackTerminalWorkspaceChanges(mutating), true, `possibly-mutating command must stay tracked: ${mutating}`);
  }

  runBatchRecordBoundaries();
  await runFifoWaiters();
  await runOverlappingTrackers();
  runAliasedWorkspaceCase();
  runBurstCase();
  runGitWorkspaceCase();
  runOutOfWorkspaceRepoCase();
  runNonGitWorkspaceCase();
  runRescannedSnapshotCase();
  runInvalidatedSnapshotCase();
  runFingerprintCacheCase();
  runBoundedCommandHintCase();
  runTruncatedWalkPhantomCase();
  await runProcessSupervisorCase();
  console.log('[terminal-change-tracker] Git, read-only classification, dirty-baseline, failed-edit, revert, rename, ignored, non-Git, bounded command hints, and process lifecycle cases passed');
}

// An unresolved Promise alone does not keep Node alive. Never report a green
// run if the broker deadlocks and all referenced handles have gone away.
process.exitCode = 1;
void main().then(() => { process.exitCode = 0; }, error => { console.error(error); });
