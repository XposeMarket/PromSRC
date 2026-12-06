import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitRemoteOperation, gitCheckoutBranch } from './workspace-session';

async function test() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-remote-'));
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  try {
    git(root, 'init', '--bare', bare);
    git(root, 'init', '-b', 'main', work);
    git(work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
    git(work, 'remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\ntouch busy\nsleep 1\n', { mode: 0o755 });
    let servicedDuringPush = false;
    const timer = setInterval(() => { if (fs.existsSync(path.join(bare, 'busy'))) servicedDuringPush = true; }, 25);
    try { await gitRemoteOperation('push', work, 'origin'); } finally { clearInterval(timer); }
    assert.ok(servicedDuringPush, 'the event loop kept servicing work while the remote delayed');
    git(work, 'branch', 'other');
    const pending = gitRemoteOperation('pull', work, 'origin');
    assert.throws(() => gitCheckoutBranch(work, 'other'), /operation in progress/);
    await pending;
    assert.equal(git(work, 'branch', '--show-current').toString().trim(), 'main');
    gitCheckoutBranch(work, 'other');
    await assert.rejects(gitRemoteOperation('push', work, 'missing-remote'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
