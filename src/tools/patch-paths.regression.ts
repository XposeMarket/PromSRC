import { patchPathOptions } from './patch-paths.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function checkGatewayTracking(root: string, patch: string) {
  const { handleWorkspaceTool } = await import('../gateway/agents-runtime/handlers/workspace.js');
  for (const mode of ['preview', 'check', 'invalid', 'apply']) {
    const calls: string[] = [];
    const result = await handleWorkspaceTool({
      name: mode === 'preview' ? 'preview_patch' : 'apply_patch',
      args: { patch, check: mode === 'check' },
      workspacePath: root,
      validatePatchTargetPaths: () => ['project/rate.js'],
      quoteArg: JSON.stringify,
      resolveAllowedWorkspacePath: () => ({ absPath: path.join(root, 'project/rate.js') }),
      snapshotPreMutation: () => calls.push('snapshot'),
      withWorkspaceSnapshots: (value: unknown) => value,
      deps: {
        async runCommandCaptured(command: string, _cwd: string, _timeout: number, options?: { trackWorkspaceChanges?: boolean }) {
          const check = command.includes(' --check ');
          calls.push(check ? 'check' : 'apply');
          assert.equal(options?.trackWorkspaceChanges, check ? false : undefined);
          return { code: mode === 'invalid' ? 1 : 0, stdout: '', stderr: '' };
        },
      },
    } as unknown as Parameters<typeof handleWorkspaceTool>[0]);
    assert.equal(result.error, mode === 'invalid', String(result.result));
    if (mode === 'invalid') assert.match(String(result.result), /Patch check failed/);
    assert.deepEqual(calls, mode === 'apply' ? ['check', 'snapshot', 'apply'] : ['check']);
  }
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prom-patch-paths-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const { executeApplyPatch } = await import('./files.js');
  try {
    const file = (name: string) => path.join(root, name);
    await fs.mkdir(file('project'));
    for (const name of ['rate.js', 'project/rate.js', 'project/test.js']) {
      await fs.writeFile(file(name), 'old\n');
    }
    const diff = (name: string) => `--- ${name}\n+++ ${name}\n@@ -1 +1 @@\n-old\n+new\n`;
    const patch = diff('project/rate.js');
    const read = (name: string) => fs.readFile(file(name), 'utf8').then(text => text.replace(/\r\n/g, '\n'));
    await checkGatewayTracking(root, patch);
    const preview = await executeApplyPatch({ patch, check: true });
    assert.equal(preview.success, true, preview.error);
    assert.equal(await read('project/rate.js'), 'old\n');
    const result = await executeApplyPatch({ patch });
    assert.equal(result.success, true, result.error);
    assert.equal(await read('rate.js'), 'old\n', 'must leave matching root file alone');
    assert.equal(await read('project/rate.js'), 'new\n');
    assert.equal((await executeApplyPatch({ patch })).success, false, 'stale diff must fail');
    const second = diff('project/test.js');
    assert.equal((await executeApplyPatch({ patch: second + patch, check: true })).success, false);
    const multi = second + patch.replace('-old', '-new').replace('+new', '+final');
    const combined = await executeApplyPatch({ patch: multi });
    assert.equal(combined.success, true, combined.error);
    assert.equal(await read('project/test.js'), 'new\n');
    assert.equal(await read('project/rate.js'), 'final\n');
    assert.deepEqual(patchPathOptions(patch + '--- text\n+++ text\n'), ['-p0']);
    assert.deepEqual(patchPathOptions(patch.replace(/\n/g, '\r\n'), true), ['-p0', '--recount']);
    assert.deepEqual(patchPathOptions(multi, true), ['-p0']);
    assert.deepEqual(patchPathOptions(diff('a/file')), []);
    assert.deepEqual(patchPathOptions(diff('b/file')), []);
    assert.deepEqual(patchPathOptions('diff --git a/x b/x\n' + patch, true), ['--recount']);
    const git = '--- a/project/test.js\n+++ b/project/test.js\n@@ -1 +1 @@\n-new\n+git\n';
    assert.equal((await executeApplyPatch({ patch: git })).success, true);
    assert.equal(await read('project/test.js'), 'git\n');
    assert.equal((await executeApplyPatch({ patch: diff('../outside'), check: true })).success, false);
    console.log('PASS workspace patch paths, preview, collisions, stale context and Git prefixes');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
