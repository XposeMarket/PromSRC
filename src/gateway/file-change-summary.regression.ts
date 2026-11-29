// A PR turn edits files in a git worktree, commits and pushes before it ends.
// The end-of-turn collector used to read only unstaged working-tree diffs, so
// every committed file came back +0/-0 and was dropped; patchset/append edits
// were not recognised at all, and gitignored scratch files vanished. The thread
// then had no recorded edits and the Sources panel never found its repository.
// Run: npx tsx src/gateway/file-change-summary.regression.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectTurnFileChanges, snapshotLineDelta, touchedPathsFromProcessEntries } from './file-change-summary';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-fcs-'));
const repo = path.join(tmp, 'worktree');
const workspace = path.join(tmp, 'workspace'); // not a git repo, like the Prometheus workspace
fs.mkdirSync(repo);
fs.mkdirSync(path.join(workspace, 'self'), { recursive: true });
const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
const git = (args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd: repo, stdio: 'ignore', env: { ...process.env, ...env } });

git(['init', '-q']);
git(['config', 'user.email', 't@t']);
git(['config', 'user.name', 't']);
fs.writeFileSync(path.join(repo, '.gitignore'), '.pr/\n');
fs.writeFileSync(path.join(repo, 'broker.ts'), 'import a from "a";\nconst x = 1;\nexport default x;\n');
fs.writeFileSync(path.join(repo, 'staged.ts'), 'one\n');
fs.writeFileSync(path.join(repo, 'old.ts'), 'before\n');
git(['add', '.']);
git(['commit', '-qm', 'base'], { GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo });
// A commit from before the turn: touching nothing in it this turn must not surface it.
fs.writeFileSync(path.join(repo, 'old.ts'), 'before\nstill before\n');
git(['commit', '-qam', 'earlier work'], { GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo });

const turnStartedAt = Date.now();
const abs = (...parts: string[]) => path.join(repo, ...parts);

// What the turn did, in the shapes the live tool loop records (inner tool names).
fs.mkdirSync(abs('.pr'));
fs.writeFileSync(abs('.pr', 'SPEC.md'), '# spec\nline\n');
fs.writeFileSync(abs('options.ts'), 'export const o = { windowsHide: true };\n');
fs.writeFileSync(abs('broker.ts'), 'import a from "a";\nimport { o } from "./options";\nconst x = 1;\nexport default x;\n');
fs.appendFileSync(abs('staged.ts'), 'two\n');
fs.writeFileSync(path.join(workspace, 'self', '02-runtime.md'), '# doc\nnew line\n');
git(['add', 'options.ts', 'broker.ts']);
git(['commit', '-qm', 'turn work']);
git(['add', 'staged.ts']); // staged, not committed: working tree == index

const toolResults = [
  { name: 'write_file', args: { filename: abs('.pr', 'SPEC.md') }, result: 'ok', error: false },
  { name: 'create_file', args: { filename: abs('options.ts') }, result: 'ok', error: false },
  { name: 'apply_workspace_patchset', args: { edits: [{ filename: abs('broker.ts'), op: 'find_replace' }] }, result: 'ok', error: false },
  { name: 'append_file', args: { filename: abs('staged.ts') }, result: 'ok', error: false },
  { name: 'find_replace', args: { filename: 'self/02-runtime.md' }, result: 'ok', error: false },
  { name: 'read_file', args: { filename: abs('old.ts') }, result: 'ok', error: false },
];

const changes = collectTurnFileChanges(toolResults, workspace, { sinceMs: turnStartedAt });
assert.ok(changes, 'a PR turn that committed its work must still record file changes');
const byName = new Map(changes.files.map((f) => [path.basename(f.path), f]));

const options = byName.get('options.ts');
assert.ok(options, 'file created and committed this turn is recorded');
assert.equal(options.status, 'added');
assert.equal(options.insertions, 1);
assert.equal(options.baselineKind, 'git-commit');

const broker = byName.get('broker.ts');
assert.ok(broker, 'patchset edit (apply_workspace_patchset) that was committed is recorded');
assert.equal(broker.status, 'modified');
assert.equal(broker.insertions, 1);
assert.equal(broker.deletions, 0);
assert.equal(broker.baselineKind, 'git-commit');
assert.match(String(broker.baselineId), /^[0-9a-f]{40}$/, 'baseline is the revision the turn started from');
assert.match(String(broker.diffPreview), /\+import \{ o \} from "\.\/options";/);

const staged = byName.get('staged.ts');
assert.ok(staged, 'append_file edit that is staged but not committed is recorded');
assert.equal(staged.insertions, 1);
assert.equal(staged.baselineKind, 'git-index');

const spec = byName.get('SPEC.md');
assert.ok(spec, 'gitignored scratch file the turn wrote is recorded');
assert.equal(spec.status, 'added');
assert.equal(spec.insertions, 2);

const doc = byName.get('02-runtime.md');
assert.ok(doc, 'non-git workspace doc is still recorded');
assert.equal(doc.displayPath, 'self/02-runtime.md');

assert.ok(!byName.has('old.ts'), 'a read-only tool on a file committed before the turn records nothing');
assert.equal(changes.files.length, 5);

// Without a turn start, committed files cannot be diffed (old behaviour stays safe, no false rows).
const withoutStart = collectTurnFileChanges(toolResults, workspace);
assert.ok(!withoutStart?.files.some((f) => path.basename(f.path) === 'options.ts'), 'no sinceMs: committed file is not guessed');

// Older turns saved before this fix: their process entries still name the files.
const processEntries = [
  { extra: { event: 'tool_call', toolName: 'workspace_edit', stepNum: 1, args: { action: 'create', path: abs('options.ts') } } },
  { content: 'ok', extra: { event: 'tool_result', toolName: 'workspace_edit', stepNum: 1 } },
  { extra: { event: 'tool_call', toolName: 'workspace_edit', stepNum: 2, args: { action: 'patchset', edits: [{ path: abs('broker.ts') }] } } },
  { content: 'ok', extra: { event: 'tool_result', toolName: 'workspace_edit', stepNum: 2 } },
  { extra: { event: 'tool_call', toolName: 'workspace_read', stepNum: 3, args: { action: 'read', path: abs('old.ts') } } },
  { content: 'ok', extra: { event: 'tool_result', toolName: 'workspace_read', stepNum: 3 } },
];
const touched = touchedPathsFromProcessEntries(processEntries, workspace).map((p) => path.basename(p)).sort();
assert.deepEqual(touched, ['broker.ts', 'options.ts']);

// Snapshot line delta for non-git edits: order-sensitive, byte-change aware, size-checked.
const snapWs = path.join(tmp, 'snapws');
const snapFile = path.join(snapWs, 'doc.md');
let snapN = 0;
const delta = (before: string, after: string) => {
  const id = `snap_${++snapN}`;
  const dir = path.join(snapWs, '.prometheus', 'history', 'snapshots', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'content'), before);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id, kind: 'file', targetPath: snapFile, contentPath: path.join(dir, 'content') }));
  fs.writeFileSync(snapFile, after);
  return snapshotLineDelta(snapWs, snapFile, id);
};
assert.deepEqual(delta('alpha\nbeta\n', 'beta\nalpha\n'), { insertions: 1, deletions: 1, changed: true }, 'reordering lines is a real change');
assert.deepEqual(delta('a\nb\n', 'a\nb'), { insertions: 0, deletions: 0, changed: true }, 'final-newline-only edit is flagged changed');
assert.deepEqual(delta('a\nkeep\nold\n', 'a\nkeep\nnew\nmore\n'), { insertions: 2, deletions: 1, changed: true });
assert.deepEqual(delta('same\n', 'same\n'), { insertions: 0, deletions: 0, changed: false });
assert.equal(delta('small\n', 'x'.repeat(1_100_000)), null, 'oversized current file is rejected before reading');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('file-change-summary regression: ok');
