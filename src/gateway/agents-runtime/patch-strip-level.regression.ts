import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-patch-strip-'));
process.env.PROMETHEUS_DATA_DIR = path.join(root, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
const workspace = process.env.PROMETHEUS_WORKSPACE_DIR;
fs.mkdirSync(path.join(process.env.PROMETHEUS_DATA_DIR, '.prometheus'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

const body = '@@ -1,2 +1,2 @@\n first\n-old\n+new\n';
const deps: any = {
  runCommandCaptured: (command: string, cwd: string) => new Promise((resolve) => {
    exec(command, { cwd, windowsHide: true }, (error: any, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code ?? 1 : 0, timedOut: false }));
  }),
};

// A run that stops before the end must not look like a pass.
process.exitCode = 1;

async function main() {
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  getConfig().getConfig().tools = { permissions: { shell: { approval_mode: 'lite' } } } as any;
  const { executeTool } = require('./subagent-executor') as typeof import('./subagent-executor');
  const { patchStripArgument } = require('./patch-strip-level') as typeof import('./patch-strip-level');
  const seed = (...files: string[]) => {
    fs.rmSync(workspace, { recursive: true, force: true });
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
      fs.writeFileSync(path.join(workspace, file), 'first\nold\n');
    }
  };
  const read = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');
  const run = (patch: string, name = 'apply_patch') => executeTool(name, { patch }, workspace, deps, 'patch-strip-regression');
  const files = async (patch: string) => JSON.parse(String((await run(patch, 'preview_patch')).result)).files;

  for (const [from, to] of [['notes/today/list.md', 'notes/today/list.md'], ['a/notes/today/list.md', 'b/notes/today/list.md']]) {
    for (const eol of ['\n', '\r\n']) {
      seed('notes/today/list.md', 'today/list.md');
      const result = await run(`--- ${from}${eol}+++ ${to}${eol}${body}`);
      assert.equal(result.error, false, String(result.result));
      assert.match(read('notes/today/list.md'), /new/, `${from} edits the named file`);
      assert.match(read('today/list.md'), /old/, 'a file one folder up is not touched');
    }
  }

  // The files checked against the workspace are the ones git edits.
  seed('notes/my file.md');
  const spaced = `--- notes/my file.md\n+++ notes/my file.md\n${body}`;
  assert.deepEqual(await files(spaced), ['notes/my file.md']);
  assert.equal((await run(spaced)).error, false);
  assert.match(read('notes/my file.md'), /new/);

  seed('x/y.md', 'x/z.md', 'z.md');
  const mixed = await run(`--- a/x/y.md\n+++ b/x/y.md\n${body}--- x/z.md\n+++ x/z.md\n${body}`);
  assert.equal(mixed.error, true);
  assert.match(String(mixed.result), /mixes paths/);
  for (const file of ['x/y.md', 'x/z.md', 'z.md']) assert.match(read(file), /old/, 'a mixed patch changes nothing');

  // Custom git prefixes keep working, for changed and added files.
  seed('src/f', 'new/src/f');
  const custom = `diff --git old/src/f new/src/f\n--- old/src/f\n+++ new/src/f\n${body}diff --git old/src/g new/src/g\nnew file mode 100644\n--- /dev/null\n+++ new/src/g\n@@ -0,0 +1 @@\n+hello\n`;
  assert.deepEqual(await files(custom), ['src/f', 'src/g']);
  assert.equal((await run(custom)).error, false);
  assert.match(read('src/f'), /new/);
  assert.match(read('new/src/f'), /old/);

  seed('x/old name.md');
  const rename = 'diff --git a/x/old name.md b/x/new.md\nsimilarity index 100%\nrename from x/old name.md\nrename to x/new.md\n';
  assert.deepEqual((await files(rename)).sort(), ['x/new.md', 'x/old name.md'], 'both sides of a rename are checked');

  seed('keep.md');
  fs.writeFileSync(path.join(root, 'outside.md'), 'first\nold\n');
  assert.equal((await run(`--- ../outside.md\n+++ ../outside.md\n${body}`)).error, true);
  assert.match(fs.readFileSync(path.join(root, 'outside.md'), 'utf8'), /old/);

  assert.equal(patchStripArgument('--- /dev/null\n+++ notes/added.md\n@@ -0,0 +1 @@\n+hello\n'), '-p0');
  assert.equal(patchStripArgument('diff --git x/f x/f\nnew file mode 100644\n--- /dev/null\n+++ x/f\n@@ -0,0 +1 @@\n+hello\n'), '-p0', 'git --no-prefix');
  assert.equal(patchStripArgument('--- a/q.sql\n+++ b/q.sql\n@@ -1 +0,0 @@\n--- old comment\n'), '-p1', 'a removed "-- " line is not a header');
  console.log('patch strip level regression: PASS');
}

main().then(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  process.exit(0);
}, (error) => {
  console.error(error);
  process.exit(1);
});
