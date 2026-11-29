// The live chat path records end-of-turn file changes with chat.router's async
// collectTurnFileChanges. A PR turn (edit in a worktree, commit, push) recorded
// nothing: committed files diffed empty against HEAD, patchset edits named
// their files only in edits[], and an edited non-git workspace doc with a turn
// snapshot read +0/-0 and was dropped. The Sources panel then showed no edits
// and "Not linked". Run: npx tsx src/gateway/routes/chat-turn-file-changes.regression.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-live-fcs-'));
const repo = path.join(tmp, 'worktree');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(repo);
fs.mkdirSync(path.join(workspace, 'self'), { recursive: true });
const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
const abs = (...parts: string[]) => path.join(repo, ...parts);
const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

git(['init', '-q']);
git(['config', 'user.email', 't@t']);
git(['config', 'user.name', 't']);
fs.writeFileSync(abs('.gitignore'), '.pr/\n');
fs.writeFileSync(abs('broker.ts'), 'import a from "a";\nconst x = 1;\nexport default x;\n');
fs.writeFileSync(abs('dirty.ts'), 'one\n');
git(['add', '.']);
execFileSync('git', ['commit', '-qm', 'base'], { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo } });

// Non-git workspace doc with the before-image the edit tools snapshot.
const doc = path.join(workspace, 'self', '02-runtime.md');
fs.writeFileSync(doc, '# doc\nkeep\nold line\n');
const snapId = 'snap_test_1';
const snapDir = path.join(workspace, '.prometheus', 'history', 'snapshots', snapId);
fs.mkdirSync(snapDir, { recursive: true });
fs.copyFileSync(doc, path.join(snapDir, 'content'));
fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify({ id: snapId, kind: 'file', targetPath: doc, contentPath: path.join(snapDir, 'content'), existed: true, createdAt: Date.now() }));

const turnStartedAt = Date.now();
fs.mkdirSync(abs('.pr'));
fs.writeFileSync(abs('.pr', 'SPEC.md'), '# spec\nline\n');
fs.writeFileSync(abs('options.ts'), 'export const o = { windowsHide: true };\n');
fs.writeFileSync(abs('broker.ts'), 'import a from "a";\nimport { o } from "./options";\nconst x = 1;\nexport default x;\n');
fs.writeFileSync(abs('dirty.ts'), 'one\ntwo\n');
fs.writeFileSync(doc, '# doc\nkeep\nnew line\nanother\n');
git(['add', 'options.ts', 'broker.ts']);
git(['commit', '-qm', 'turn work']);

const toolResults = [
  { name: 'write_file', args: { filename: abs('.pr', 'SPEC.md') }, result: 'ok', error: false },
  { name: 'create_file', args: { filename: abs('options.ts') }, result: 'ok', error: false },
  { name: 'apply_workspace_patchset', args: { edits: [{ filename: abs('broker.ts'), op: 'find_replace' }] }, result: 'ok', error: false },
  { name: 'find_replace', args: { filename: abs('dirty.ts') }, result: 'ok', error: false },
  { name: 'find_replace', args: { filename: 'self/02-runtime.md' }, result: 'ok', error: false, extra: { snapshot: { id: snapId, targetPath: doc, existed: true } } },
];

async function main(): Promise<void> {
const { collectTurnFileChanges } = await import('./chat.router');
const changes = await collectTurnFileChanges(toolResults, workspace, { sinceMs: turnStartedAt });
assert.ok(changes, 'a PR turn that committed its work records file changes');
const byName = new Map(changes.files.map((f: any) => [path.basename(f.path), f]));

assert.equal(byName.get('options.ts')?.status, 'added');
assert.equal(byName.get('options.ts')?.insertions, 1);
assert.equal(byName.get('options.ts')?.baselineKind, 'git-commit');

const broker = byName.get('broker.ts');
assert.ok(broker, 'committed patchset edit is recorded');
assert.equal(broker.status, 'modified');
assert.equal(broker.insertions, 1);
assert.equal(broker.baselineKind, 'git-commit');
assert.match(String(broker.baselineId), /^[0-9a-f]{40}$/);
assert.match(String(broker.diffPreview), /\+import \{ o \} from/);

assert.equal(byName.get('dirty.ts')?.insertions, 1, 'uncommitted edit still diffs against HEAD');
assert.equal(byName.get('dirty.ts')?.baselineKind, 'git-head');

assert.equal(byName.get('SPEC.md')?.status, 'added', 'ignored .pr scratch file counts as added');
assert.equal(byName.get('SPEC.md')?.insertions, 2);

const docChange = byName.get('02-runtime.md');
assert.ok(docChange, 'edited non-git doc with a turn snapshot is recorded, not dropped');
assert.equal(docChange.status, 'modified');
assert.equal(docChange.insertions, 2);
assert.equal(docChange.deletions, 1);
assert.equal(docChange.baselineKind, 'turn-snapshot');
assert.equal(docChange.baselineId, snapId);
assert.equal(changes.files.length, 5);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('chat-turn-file-changes regression: ok');
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
