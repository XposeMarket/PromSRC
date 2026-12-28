import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { patchStripArgument } from './patch-strip-level';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-patch-strip-'));
const file = path.join(root, 'notes', 'today', 'list.md');
const decoy = path.join(root, 'today', 'list.md');
const body = '@@ -1,2 +1,2 @@\n first\n-old\n+new\n';
const apply = (patch: string) => {
  fs.writeFileSync(path.join(root, 'change.diff'), patch);
  execFileSync('git', ['apply', patchStripArgument(patch), '--whitespace=nowarn', 'change.diff'], { cwd: root, stdio: 'pipe' });
};
const reset = () => {
  for (const target of [file, decoy]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'first\nold\n');
  }
};

try {
  for (const [from, to] of [['notes/today/list.md', 'notes/today/list.md'], ['a/notes/today/list.md', 'b/notes/today/list.md']]) {
    for (const eol of ['\n', '\r\n']) {
      reset();
      apply(`--- ${from}${eol}+++ ${to}${eol}${body}`);
      assert.match(fs.readFileSync(file, 'utf8'), /new/, `${from} edits the named file`);
      assert.match(fs.readFileSync(decoy, 'utf8'), /old/, 'a file one folder up is not touched');
    }
  }
  apply('--- /dev/null\n+++ notes/added.md\n@@ -0,0 +1 @@\n+hello\n');
  assert.equal(fs.existsSync(path.join(root, 'notes', 'added.md')), true, 'a new file keeps its folder');

  assert.equal(patchStripArgument(`--- a/x/y.md\n+++ b/x/y.md\n${body}--- x/z.md\n+++ x/z.md\n${body}`), '-p1', 'mixed patches keep the default');
  assert.equal(patchStripArgument('--- a/q.sql\n+++ b/q.sql\n@@ -1 +0,0 @@\n--- old comment\n'), '-p1', 'a removed "-- " line is not a header');
  assert.equal(patchStripArgument('diff --git a/x b/y\nrename from x\nrename to y\n'), '-p1');
  console.log('patch strip level regression: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
