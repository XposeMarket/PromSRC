// Regression: apply_patch must not silently rewrite line endings, and a
// replace_all find_replace must report the full changed line range.
//
// Git for Windows ships core.autocrlf=true in its system gitconfig, which made
// `git apply` turn an LF file into CRLF (E2E audit 2026-12-04). The test forces
// autocrlf=true through GIT_CONFIG_* so it reproduces on every platform.
//
// Run: npx tsx src/tools/patch-eol.regression.ts

import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'core.autocrlf';
process.env.GIT_CONFIG_VALUE_0 = 'true';

const hex = (file: string) => fs.readFileSync(file).toString('hex');
const bytes = (text: string) => Buffer.from(text, 'utf8').toString('hex');

const PATCH = [
  'diff --git a/plain.txt b/plain.txt',
  '--- a/plain.txt',
  '+++ b/plain.txt',
  '@@ -1,3 +1,3 @@',
  '-before',
  '+after',
  ' mid',
  ' end',
  'diff --git a/crlf.txt b/crlf.txt',
  '--- a/crlf.txt',
  '+++ b/crlf.txt',
  '@@ -1,3 +1,3 @@',
  '-before',
  '+after',
  ' mid',
  ' end',
  'diff --git a/fresh.txt b/fresh.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/fresh.txt',
  '@@ -0,0 +1,2 @@',
  '+new one',
  '+new two',
  '',
].join('\n');

function seed(workspace: string): void {
  fs.writeFileSync(path.join(workspace, 'plain.txt'), 'before\nmid\nend\n');
  fs.writeFileSync(path.join(workspace, 'crlf.txt'), 'before\r\nmid\r\nend\r\n');
  fs.rmSync(path.join(workspace, 'fresh.txt'), { force: true });
}

function assertApplied(workspace: string, label: string): void {
  assert.equal(hex(path.join(workspace, 'plain.txt')), bytes('after\nmid\nend\n'), `${label}: LF file must stay LF`);
  assert.equal(hex(path.join(workspace, 'crlf.txt')), bytes('after\r\nmid\r\nend\r\n'), `${label}: CRLF file must stay CRLF`);
  assert.equal(hex(path.join(workspace, 'fresh.txt')), bytes('new one\nnew two\n'), `${label}: new file follows the LF patch`);
}

function assertUntouched(workspace: string, label: string): void {
  assert.equal(hex(path.join(workspace, 'plain.txt')), bytes('before\nmid\nend\n'), `${label}: check-only must not touch LF file`);
  assert.equal(hex(path.join(workspace, 'crlf.txt')), bytes('before\r\nmid\r\nend\r\n'), `${label}: check-only must not touch CRLF file`);
  assert.equal(fs.existsSync(path.join(workspace, 'fresh.txt')), false, `${label}: check-only must not create files`);
}

async function main(): Promise<void> {
  const {
    detectEolStyle,
    enforceEolStyle,
    applyLineEndingTolerantFindReplace,
    tolerantReplaceChangedLines,
  } = await import('../gateway/dev-source-patchset');

  // Pure helpers.
  assert.equal(detectEolStyle('a\nb\n'), 'lf');
  assert.equal(detectEolStyle('a\r\nb\r\n'), 'crlf');
  assert.equal(detectEolStyle('a\r\nb\n'), 'mixed');
  assert.equal(detectEolStyle('a\rb'), 'mixed');
  assert.equal(detectEolStyle('single'), 'none');
  assert.equal(enforceEolStyle('a\r\nb\r\n', 'lf'), 'a\nb\n');
  assert.equal(enforceEolStyle('a\nb\r\n', 'crlf'), 'a\r\nb\r\n');
  assert.equal(enforceEolStyle('a\r\nb\n', 'mixed'), 'a\r\nb\n');

  const both = applyLineEndingTolerantFindReplace('foo x\nfoo y\nz\n', 'foo', 'bar', true)!;
  assert.equal(both.updated, 'bar x\nbar y\nz\n');
  assert.deepEqual(tolerantReplaceChangedLines(both, 'bar'), { startLine: 1, endLine: 2 });
  const grow = applyLineEndingTolerantFindReplace('a\nfoo\nb\nfoo\n', 'foo', 'x\ny', true)!;
  assert.equal(grow.updated, 'a\nx\ny\nb\nx\ny\n');
  assert.deepEqual(tolerantReplaceChangedLines(grow, 'x\ny'), { startLine: 2, endLine: 6 });
  const first = applyLineEndingTolerantFindReplace('foo\nfoo\n', 'foo', 'bar', false)!;
  assert.deepEqual(tolerantReplaceChangedLines(first, 'bar'), { startLine: 1, endLine: 1 });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-patch-eol-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  try {
    // Direct tool path (src/tools/files.ts executeApplyPatch).
    const { executeApplyPatch } = await import('./files.js');
    seed(workspace);
    const checked = await executeApplyPatch({ patch: PATCH, check: true });
    assert.equal(checked.success, true, checked.error);
    assertUntouched(workspace, 'files.ts check');
    const applied = await executeApplyPatch({ patch: PATCH });
    assert.equal(applied.success, true, applied.error);
    assertApplied(workspace, 'files.ts apply');

    // Agent/main-chat handler path (workspace_edit action:apply_patch ->
    // handlers/workspace.ts). The approval gate in executeTool parks apply_patch
    // on a human answer, so drive the handler the way subagent-executor does
    // after approval, with a real shell runner for `git apply`.
    const { createWorkspaceHelpers } = await import('../gateway/agents-runtime/workspace-helpers');
    const { handleWorkspaceTool } = await import('../gateway/agents-runtime/handlers/workspace');
    const { normalizeWorkspaceWrapperTool } = await import('../gateway/agents-runtime/wrapper-normalizers');
    const executeTool = async (name: string, args: any, workspacePath: string, deps: any, sessionId: string) => {
      const helpers = createWorkspaceHelpers({ name, args, workspacePath, deps, sessionId, allowWorkspaceSourceCopy: false, __dirname: path.join(process.cwd(), 'src', 'gateway', 'agents-runtime'), updateArgs: (value) => { args = value; } });
      return handleWorkspaceTool({ ...helpers, name, args, workspacePath, deps, sessionId, __dirname: path.join(process.cwd(), 'src', 'gateway', 'agents-runtime'), approvedCommandApprovalId: '' } as any);
    };
    const deps = {
      broadcastWS() {},
      broadcastTeamEvent() {},
      sendSSE() {},
      runCommandCaptured: (command: string, cwd: string) => new Promise((resolve) => {
        exec(command, { cwd, windowsHide: true, env: process.env }, (err, stdout, stderr) => {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, timedOut: false });
        });
      }),
    } as any;
    const run = async (args: Record<string, unknown>) => {
      const normalized = normalizeWorkspaceWrapperTool('workspace_edit', args, workspace);
      assert.ok(normalized && !normalized.error, normalized?.error);
      return executeTool(normalized!.name, normalized!.args, workspace, deps, 'patch-eol-test');
    };
    seed(workspace);
    const preview = await run({ action: 'apply_patch', patch: PATCH, check: true });
    assert.equal(preview.error, false, preview.result);
    assertUntouched(workspace, 'handler check');
    const handled = await run({ action: 'apply_patch', patch: PATCH });
    assert.equal(handled.error, false, handled.result);
    assertApplied(workspace, 'handler apply');

    // find_replace replace_all across two lines reports both lines.
    fs.writeFileSync(path.join(workspace, 'two.txt'), 'foo one\nfoo two\nend\n');
    const replaced = await run({ action: 'find_replace', path: 'two.txt', find: 'foo', replace: 'bar', replace_all: true });
    assert.equal(replaced.error, false, replaced.result);
    assert.match(String(replaced.result), /Changed lines: two\.txt:1-2 /);
    assert.equal(fs.readFileSync(path.join(workspace, 'two.txt'), 'utf8'), 'bar one\nbar two\nend\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  passed = true;
  console.log('apply_patch EOL preservation + replace_all changed-lines regression passed');
}

// A tool call parked on an approval/promise that never settles would let Node
// exit 0 without running the assertions. Treat that as a failure.
let passed = false;
process.on('exit', (code) => {
  if (code === 0 && !passed) {
    console.error('patch-eol regression exited before completing its assertions');
    process.exitCode = 1;
  }
});

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
