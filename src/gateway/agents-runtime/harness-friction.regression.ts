/**
 * Regression for tool friction found by the 7-harness benchmark (2026-11-30):
 * strict-schema models send every optional field, and Prometheus turned those
 * placeholders into hard errors or wrong behavior. Also covers the new
 * screenshot save_path helper.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeWorkspaceWrapperTool, stripBrowserPlaceholderArgs, normalizeBrowserWrapperTool } from './wrapper-normalizers';
import { saveScreenshotToWorkspace } from './handlers/screenshot-save';
import { getFileWebMemoryTools } from '../tools/defs/file-web-memory';

const fields = (name: string) => getFileWebMemoryTools().find(t => t.function.name === name).function.parameters.properties;
assert.match(fields('workspace_edit').patch.description, /--- and \+\+\+ workspace-relative.*absolute.*patchset/);
for (const key of ['program', 'argv']) assert.match(fields('workspace_run')[key].description, /action:run only.*command for start/);

// 1) workspace_run: command plus a differently-quoted program/argv is ONE command.
{
  const out = normalizeWorkspaceWrapperTool('workspace_run', {
    action: 'run',
    command: 'node -e "console.log(1)"',
    program: 'node',
    argv: ['-e', 'console.log(1)'],
    search: { text: '', directory: '', glob: '', regex: false },
    shell: 'powershell',
    timeout_ms: 0,
  });
  assert.ok(out && !out.error, `command + argv must not be rejected: ${out?.error}`);
  assert.equal(out!.args.command, 'node -e "console.log(1)"');
  assert.equal(out!.args.program, undefined);
  assert.equal(out!.args.argv, undefined);
}
// 1b) workspace_run: a command without an action means run; naming a process without one is still refused.
{
  assert.deepEqual(normalizeWorkspaceWrapperTool('workspace_run', { command: 'node -v' }), normalizeWorkspaceWrapperTool('workspace_run', { action: 'run', command: 'node -v' }));
  for (const args of [{ runId: 'run_1' }, { runId: 'run_1', command: 'node -v' }, { process_id: 'run_1', command: 'x' }, { command: ' ' }, {}]) {
    assert.ok(normalizeWorkspaceWrapperTool('workspace_run', args)!.error, `${JSON.stringify(args)} has no clear action`);
  }
  assert.ok(normalizeWorkspaceWrapperTool('workspace_git', { command: 'push' })!.error, 'only workspace_run infers');
}

// 2) workspace_run: a placeholder shell on a literal run is not a conflict.
{
  const out = normalizeWorkspaceWrapperTool('workspace_run', {
    action: 'run', command: '', program: 'node', argv: ['--check', 'a.js'], shell: 'powershell', pty: false, elevated: false,
  });
  if (process.platform === 'win32') {
    assert.ok(out && !out.error, `literal run with filler shell must not be rejected: ${out?.error}`);
    assert.equal(out.args.shell, undefined);
  } else assert.match(String(out?.error), /Windows/i);
}
// 3) workspace_run: an explicit PTY literal request is still refused clearly.
{
  const out = normalizeWorkspaceWrapperTool('workspace_run', { action: 'run', program: 'node', argv: ['-v'], pty: true });
  assert.ok(out?.error || out?.args?.pty, 'pty literal stays an explicit request');
}
// 4) browser wrappers: placeholders are "not set"; fake key chords never ride on a click.
{
  const args: Record<string, any> = { ref: 9, keys: ['x'], sequence: [{ key: 'x', keys: ['x'], hold_ms: 0, wait_ms: 0 }], element_name: '', selector: '', profile_directory: '', text: '' };
  stripBrowserPlaceholderArgs(args, 'click');
  assert.deepEqual(args, { ref: 9, text: '' });
  const keyArgs: Record<string, any> = { keys: ['Control', 'a'] };
  stripBrowserPlaceholderArgs(keyArgs, 'key');
  assert.deepEqual(keyArgs.keys, ['Control', 'a'], 'real keys survive on key actions');
  const open = normalizeBrowserWrapperTool('browser_session', { action: 'open', url: 'http://127.0.0.1:1', target: 'inhouse', profile_directory: '', inhouse_profile: 'main' });
  assert.equal(open?.args?.profile_directory, undefined, 'empty profile_directory no longer forces a relaunch');
}
// 5) screenshot save_path: inside the workspace only, honest extension.
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-shot-'));
  try {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const a = saveScreenshotToWorkspace(root, 'out/proof.png', png, 'image/png');
    assert.ok(a.ok && a.relPath === 'out/proof.png' && fs.existsSync(path.join(root, 'out/proof.png')));
    const b = saveScreenshotToWorkspace(root, 'out/shot.png', png, 'image/jpeg');
    assert.ok(b.ok && b.relPath === 'out/shot.jpg', 'extension matches the real format');
    const c = saveScreenshotToWorkspace(root, 'noext', png, 'image/png');
    assert.ok(c.ok && c.relPath === 'noext.png');
    assert.equal(saveScreenshotToWorkspace(root, '../escape.png', png).ok, false, 'no writes outside the workspace');
    assert.equal(saveScreenshotToWorkspace(root, path.join(os.tmpdir(), 'abs.png'), png).ok, false);
    assert.equal(saveScreenshotToWorkspace(root, '.prometheus/x.png', png).ok, false, 'never into .prometheus');
    assert.equal(saveScreenshotToWorkspace(root, 'empty.png', Buffer.alloc(0)).ok, false);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-shot-out-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
      assert.equal(saveScreenshotToWorkspace(root, 'escape/proof.png', png).ok, false, 'a junction cannot redirect the write');
      assert.equal(saveScreenshotToWorkspace(root, 'escape/deeper/proof.png', png).ok, false);
      assert.equal(fs.readdirSync(outside).length, 0, 'nothing written outside');
      fs.unlinkSync(path.join(root, 'escape'));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
console.log('harness friction regression passed');
