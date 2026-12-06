import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { getCodingWorkspaceContextAsync, getCodingWorkspaceDiff } from './workspace-context';
import { invalidateGitReadCache } from './git-read-cache';
import { readContextRepository, getCodingWorkspaceSession, gitCreateBranch, gitListBranches, gitStage, gitUnstage, getGitFileHistory } from './workspace-session';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-coding-context-regression-'));
const gitRoot = path.join(root, 'git');
const plainRoot = path.join(root, 'plain');
const runGit = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });

async function main() {
try {
  fs.mkdirSync(gitRoot, { recursive: true });
  runGit(gitRoot, ['init', '-q']);
  runGit(gitRoot, ['config', 'user.email', 'test@example.com']);
  runGit(gitRoot, ['config', 'user.name', 'Prometheus Regression']);
  const changedPath = path.join(gitRoot, 'example.ts');
  fs.writeFileSync(changedPath, 'const value = 1;\n');
  runGit(gitRoot, ['add', 'example.ts']);
  runGit(gitRoot, ['commit', '-qm', 'initial']);
  fs.writeFileSync(changedPath, 'const value = 2;\n');

  // Invalidate during cold, overlapping requests as another thread doing Git writes would.
  // A cache-prime followed by a synchronous projection used to block every chat here.
  const cp = require('node:child_process');
  const exec = cp.execFile;
  let failures = 0;
  cp.execFile = function(command: string, args: string[], options: unknown, cb: Function) {
    if (command === 'git' && args.includes('status') && failures++ === 0) {
      queueMicrotask(() => cb(new Error('status read interrupted'), '?? unfinished-path', ''));
      return;
    }
    return exec.call(this, command, args, options, cb);
  };
  try {
    const failed = await readContextRepository(gitRoot);
    assert.equal(failed.repository.statusText, 'Git status unavailable');
    assert.deepEqual(failed.repository.dirtyFiles, []);
    assert.ok((await readContextRepository(gitRoot)).repository.dirtyFiles.includes('example.ts'));
    assert.equal(failures, 2);
  } finally { cp.execFile = exec; invalidateGitReadCache(gitRoot); }
  const original = cp.execFileSync;
  let syncGitCalls = 0;
  cp.execFileSync = function(command: string, ...args: any[]) {
    if (command === 'git') syncGitCalls++;
    return original.call(this, command, ...args);
  };
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; invalidateGitReadCache(gitRoot); }, 5);
  const contexts = await Promise.all(Array.from({ length: 4 }, () => getCodingWorkspaceContextAsync({ root: gitRoot, scope: 'project' })))
    .finally(() => { clearInterval(ticker); cp.execFileSync = original; });
  assert.ok(ticks > 0);
  assert.equal(syncGitCalls, 0);
  for (const context of contexts) assert.ok(context.files.some(f => f.displayPath === 'example.ts' && f.unstaged));
  console.log(`four overlapping context reads: ${ticks} heartbeat ticks, ${syncGitCalls} synchronous Git calls`);
  const gitContext = contexts[0];
  assert.equal(gitContext.repositories[0]?.vcs?.kind, 'git');
  assert.ok(gitContext.files.some((file) => file.displayPath === 'example.ts' && file.unstaged));
  const gitDiff = getCodingWorkspaceDiff({ root: gitRoot, file: changedPath });
  assert.ok(gitDiff.diff.includes('-const value = 1;'));
  assert.ok(gitDiff.diff.includes('+const value = 2;'));
  assert.equal(getGitFileHistory(gitRoot, 'example.ts')[0]?.message, 'initial');
  gitStage(gitRoot, ['example.ts']);
  assert.equal((await getCodingWorkspaceContextAsync({ root: gitRoot, scope: 'project' })).files[0]?.staged, true);
  gitUnstage(gitRoot, ['example.ts']);
  gitCreateBranch(gitRoot, 'feature/regression');
  assert.ok(gitListBranches(gitRoot).some((branch) => branch.name === 'feature/regression' && branch.current));
  assert.throws(() => gitStage(gitRoot, ['../outside.txt']), /outside/);

  const unicodePath = 'caf\u00e9 notes.md';
  runGit(gitRoot, ['mv', 'example.ts', unicodePath]);
  fs.writeFileSync(path.join(gitRoot, 'release notes.md'), 'notes');
  invalidateGitReadCache();
  const dirty = getCodingWorkspaceSession(gitRoot).dirtyFiles;
  assert.ok(dirty.includes(unicodePath) && dirty.includes('release notes.md'));
  assert.ok(dirty.every(file => fs.existsSync(path.join(gitRoot, file))));
  assert.ok((await getCodingWorkspaceContextAsync({ root: gitRoot, scope: 'project' })).files.some(
    file => file.path === path.join(gitRoot, unicodePath) && file.status === 'renamed'));
  assert.ok(getCodingWorkspaceDiff({ root: gitRoot, file: unicodePath }).diff.includes('value = 2'));

  if (process.platform !== 'win32') {
    const names = ['note', 'note ', 'a\\b', 'a/b'];
    fs.mkdirSync(path.join(gitRoot, 'a'));
    for (const name of names) fs.writeFileSync(path.join(gitRoot, name), 'base\n');
    runGit(gitRoot, ['add', '--', ...names]);
    runGit(gitRoot, ['commit', '-qm', 'path collision fixture']);
    names.forEach((name, i) => fs.writeFileSync(path.join(gitRoot, name), `content-${i}\n`));
    invalidateGitReadCache();
    const paths = (await getCodingWorkspaceContextAsync({ root: gitRoot, scope: 'project' })).files.map(file => file.displayPath);
    names.forEach((name, i) => {
      assert.ok(paths.includes(name), name);
      assert.ok(getCodingWorkspaceDiff({ root: gitRoot, file: name }).diff.includes(`+content-${i}`), name);
    });
  }

  {
    const express = (await import('express')).default;
    const { router } = await import('../routes/coding.router');
    const app = express(); app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject));
    try {
      const { port } = server.address() as import('net').AddressInfo;
      for (const file of process.platform === 'win32' ? [unicodePath] : ['note', 'note ']) {
        const query = new URLSearchParams({ root: gitRoot, file });
        const response = await fetch(`http://127.0.0.1:${port}/api/coding/diff?${query}`);
        assert.equal(response.status, 200);
        const diff = (await response.json() as { diff: string }).diff;
        assert.ok(diff.includes(file === 'note' ? '+content-0' : file === 'note ' ? '+content-1' : 'value = 2'), file);
        const history = await fetch(`http://127.0.0.1:${port}/api/coding/history?${query}`);
        assert.equal((await history.json() as { file: string }).file, file);
      }
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  const snapshotDir = path.join(plainRoot, '.prometheus', 'history', 'snapshots', 'snap_test');
  fs.mkdirSync(snapshotDir, { recursive: true });
  const targetPath = path.join(plainRoot, 'note.md');
  const beforePath = path.join(snapshotDir, 'before');
  fs.writeFileSync(beforePath, 'before\n');
  fs.writeFileSync(targetPath, 'after\n');
  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify({
    id: 'snap_test', kind: 'file', targetPath, existed: true, contentPath: beforePath, createdAt: Date.now(),
  }));
  const snapshotDiff = getCodingWorkspaceDiff({ root: plainRoot, file: targetPath });
  assert.equal(snapshotDiff.baselineKind, 'session-snapshot');
  assert.ok(snapshotDiff.diff.includes('-before'));
  assert.ok(snapshotDiff.diff.includes('+after'));

  const observedPath = path.join(plainRoot, 'observed.txt');
  fs.writeFileSync(observedPath, 'observed\n');
  const observedDiff = getCodingWorkspaceDiff({ root: plainRoot, file: observedPath });
  assert.equal(observedDiff.baselineKind, 'none');
  assert.equal(observedDiff.insertions, 0);
  assert.equal(observedDiff.deletions, 0);

  const unbound = await getCodingWorkspaceContextAsync({ sessionId: 'unbound-thread-regression', scope: 'thread' });
  assert.equal(unbound.roots.length, 0);
  assert.equal(unbound.repositories.length, 0);
  console.log('workspace-context regression: Git/non-Git diffs, scope isolation, history, branch, staging, and path safety passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
