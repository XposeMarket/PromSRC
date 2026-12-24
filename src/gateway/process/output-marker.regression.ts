import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-output-marker-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  const { getConfig } = await import('../../config/config');
  getConfig().getConfig().tools = { permissions: { shell: { approval_mode: 'lite' } } } as any;
  const { executeTool } = await import('../chat/chat-helpers');
  const run = (args: Record<string, unknown>) => executeTool('workspace_run', args, workspace, {}, 'output-marker-regression');
  const marker = 'preview healthy:';
  const command = (file: string) => run({ action: 'run', command: 'node ' + file, yield_on_output: marker, timeout_ms: 20000, yield_time_ms: 10000 });
  try {
    fs.writeFileSync(path.join(workspace, 'preview.cjs'), [
      "process.stdout.write('preview ');",
      "setTimeout(() => process.stdout.write('healthy: local'), 100);",
      "const poll = setInterval(() => { if (require('node:fs').existsSync('release')) { clearInterval(poll); process.exitCode = 7; } }, 50);",
    ].join('\n'));
    const started = Date.now();
    const ready = await command('preview.cjs');
    assert.equal(ready.extra?.outputMatched, true, ready.result);
    assert.match(ready.result, /exit pending/);
    console.log('Output matched on running process in %d ms', Date.now() - started);
    fs.writeFileSync(path.join(workspace, 'release'), '');
    const done = await run({ action: 'wait', runId: ready.extra?.runId, timeout_ms: 10000 });
    assert.equal(done.error, true, done.result);
    assert.match(done.result, /exit 7/);

    fs.writeFileSync(path.join(workspace, 'failed.cjs'), "console.error('preview healthy:'); process.exitCode = 3;");
    const failed = await command('failed.cjs');
    assert.equal(failed.error, true, failed.result);
    assert.match(failed.result, /exit 3/);
    assert.ok(!failed.extra?.outputMatched);

    // Shell commands may write workspace files; native edit tools are preferred, not required.
    const wrote = await run({ action: 'run', command: 'echo done > written.txt', timeout_ms: 20000 });
    assert.ok(!wrote.error, wrote.result);
    assert.ok(fs.existsSync(path.join(workspace, 'written.txt')));

    // Writing by relative path stays inside the same boundary as an absolute one.
    const { createWorkspaceHelpers } = await import('../agents-runtime/workspace-helpers');
    const helpers = createWorkspaceHelpers({ name: 'run_command', args: {}, workspacePath: workspace, deps: {}, sessionId: 'output-marker-regression', updateArgs() {} } as any);
    const boundary = (text: string) => helpers.analyzeRunCommandBoundary(text, workspace);
    for (const text of ['echo done > notes.txt', 'npm test > out/log.txt 2>&1', 'cmd /c "echo a: b" > a.txt', 'node -e "fs.writeFileSync(\'x.txt\', \'a\\nb\') // done"', 'git diff main..HEAD > a.diff', 'cat ../readme.md']) {
      assert.equal(boundary(text).requiresExplicitApproval, false, text);
    }
    for (const text of ['echo done > ../outside.txt', 'node -e "fs.writeFileSync(\'../outside.txt\', \'x\')"', 'cd .. && echo done > outside.txt', 'Set-Content -Path ../outside.txt -Value x', 'cp notes.txt ~/outside.txt']) {
      assert.equal(boundary(text).requiresExplicitApproval, true, text);
      assert.ok(!boundary(text).blocked, text);
    }
    fs.mkdirSync(path.join(workspace, 'private'));
    (getConfig().getConfig() as any).tools.permissions.files = { blocked_paths: [path.join(workspace, 'private')] };
    const refused = await run({ action: 'run', command: 'echo done > private/secret.txt', timeout_ms: 20000 });
    assert.equal(refused.error, true);
    assert.match(refused.result, /blocked path/);
    assert.ok(!fs.existsSync(path.join(workspace, 'private', 'secret.txt')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const watchdog = setTimeout(() => { console.error('Timed out before the workspace_run regression completed'); process.exit(1); }, 45000);
main().then(() => { clearTimeout(watchdog); console.log('Workspace readiness and exit status passed'); process.exit(0); }).catch(error => { console.error(error); process.exit(1); });
