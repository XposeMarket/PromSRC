import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-git-inspect-'));
  const workspace = path.join(root, 'workspace');
  const checkout = path.join(workspace, 'other repo');
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  fs.mkdirSync(checkout, { recursive: true });
  try {
    for (const [dir, label] of [[workspace, 'outer'], [checkout, 'inner']]) {
      const git = (...args: string[]) => execFileSync('git', [
        '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgSign=false', ...args,
      ], { cwd: dir, stdio: 'pipe' });
      git('init', '-q');
      fs.writeFileSync(path.join(dir, 'target file.txt'), 'original\n');
      git('add', '--', 'target file.txt');
      git('commit', '-qm', label + '-commit');
      fs.writeFileSync(path.join(dir, 'target file.txt'), label + '-edit\n');
    }
    const { executeTool } = await import('../chat/chat-helpers');
    const { normalizeWorkspaceWrapperTool } = await import('./wrapper-normalizers');
    for (const action of ['branch', 'commit', 'push', 'open_pr']) {
      const normalize = (cwd: string) => normalizeWorkspaceWrapperTool('workspace_git', { action, cwd }, workspace);
      assert.match(normalize(checkout)?.error || '', /requested cwd is different/);
      assert.equal(normalize(workspace)?.error, undefined);
      assert.equal(normalize('.')?.error, undefined);
    }
    // Use the executor's CJS module instance: tsx dynamic import creates a separate in-memory queue.
    const { getApprovalQueue } = require('../verification-flow') as typeof import('../verification-flow');
    const approved: string[] = [];
    const inspect = async (action: string, args: Record<string, unknown>) => {
      const queue = getApprovalQueue();
      const timer = setInterval(() => {
        for (const item of queue.listPending()) {
          assert.equal(item.sessionId, 'git-inspect-test');
          assert.equal(item.toolName, 'workspace_git');
          assert.equal(action, 'branch');
          const allow = args.branch === 'fixture-branch' || args.branch === 'from-head';
          if (allow) approved.push(String(args.branch));
          queue.resolve(item.id, allow, 'isolated-test');
        }
      }, 10);
      try { return await executeTool('workspace_git', { action, ...args }, workspace, {}, 'git-inspect-test'); }
      finally { clearInterval(timer); }
    };
    for (const [action, suffix] of [['diff', '-edit'], ['log', '-commit']]) {
      for (const args of [{ cwd: 'other repo', path: 'target file.txt' }, { cwd: checkout },
        { cwd: checkout, path: path.join(checkout, 'target file.txt') }]) {
        const r = await inspect(action, args);
        assert.equal(r.error, false, r.result);
        assert.ok(r.result.includes('inner' + suffix), r.result);
        assert.ok(!r.result.includes('outer' + suffix), r.result);
      }
      const atDefault = await inspect(action, { path: 'target file.txt' });
      assert.ok(atDefault.result.includes('outer' + suffix), atDefault.result);
      const badCwd = await inspect(action, { cwd: 'absent' });
      assert.equal(badCwd.error, true, badCwd.result);
    }
    const { canExecuteToolCallsInParallel } = await import('../../tools/parallel-tool-calls');
    const { resolveToolCapabilityMetadata } = await import('../tool-capabilities');
    for (const op of ['list', 'create', 'switch']) {
      const extra = op === 'list' ? {} : { branch: 'fixture-branch' };
      const args = { action: 'branch', branch_action: op, ...extra };
      const raw = { action: op, ...extra };
      for (const call of [{ name: 'workspace_git', args }, { name: 'git_branch', args: raw }]) {
        assert.equal(canExecuteToolCallsInParallel([call, { name: 'git_status', args: {} }]), op === 'list');
      }
      assert.equal(resolveToolCapabilityMetadata('git_branch', undefined, raw).readOnly, op === 'list');
      const r = await inspect('branch', args);
      assert.equal(r.error, false, r.result);
    }
    const branchName = execFileSync('git', ['branch', '--show-current'], { cwd: workspace, encoding:'utf8' }).trim();
    assert.equal(branchName, 'fixture-branch');
    assert.equal((await inspect('branch', { branch: 'from-head', start_point: 'HEAD' })).error, false);
    assert.equal((await inspect('branch', { branch: 'ambiguous' })).error, true);
    assert.equal((await inspect('branch', { branch_action: 'list', branch: 'from-head' })).error, true);
    assert.deepEqual(approved, ['fixture-branch', 'fixture-branch', 'from-head']);
    assert.equal((await inspect('branch', {branch_action:'create', branch:'refused'})).error, true);
    assert.equal(execFileSync('git',['branch','--list','refused'],{ cwd: workspace, encoding:'utf8' }).trim(), '');
    const showDiff = await executeTool('show_diff', { path: 'target file.txt' }, workspace, {}, 'git-inspect-test');
    assert.equal(showDiff.error, false, showDiff.result);
    assert.ok(showDiff.result.includes('outer-edit'), showDiff.result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

setTimeout(() => { console.error('Workspace Git regression did not complete'); process.exit(1); }, 60000);
main().then(() => { console.log('Workspace Git inspection passed'); process.exit(0); })
  .catch(error => { console.error(error); process.exit(1); });
