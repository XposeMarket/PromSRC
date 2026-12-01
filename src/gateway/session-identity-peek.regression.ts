import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The sidebar's branch badges read four fields per chat. They must come from memory for
// loaded chats and from the file for cold ones, without pulling cold transcripts into the
// session cache (that retained ~290 MB after one desktop reconnect, 2026-11-28).
async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-peek-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  try {
    const s = { ...(await import('./session')), ...(await import('./session-identity-peek')) };
    const coldId = 'peek_cold_chat';
    const cold = s.getSession(coldId);
    cold.workspace = path.join(root, 'repo-a');
    cold.canvasProjectRoot = path.join(root, 'canvas-a');
    cold.canvasProjectLabel = 'Canvas A';
    cold.history.push({ role: 'user', content: 'y'.repeat(2 * 1024 * 1024), timestamp: Date.now() });
    s.flushSession(coldId);
    assert.equal(s.evictSessionFromCache(coldId), true, 'cold chat evicted');
    const loadedBefore = s.getSessionCacheStatus().loaded;

    const first = s.peekSessionWorkspaceIdentity(coldId);
    assert.ok(first, 'cold chat identity');
    assert.equal(first!.workspace, path.join(root, 'repo-a'));
    assert.equal(first!.canvasProjectRoot, path.join(root, 'canvas-a'));
    assert.equal(first!.canvasProjectLabel, 'Canvas A');
    assert.equal(s.getSessionCacheStatus().loaded, loadedBefore, 'peek must not load the transcript into the cache');
    assert.equal(s.peekSessionWorkspaceIdentity(coldId), first, 'unchanged file answers from the memo');

    // A changed file is re-read.
    const file = path.join(s.getSessionStorageDirectory(), `${coldId}.json`);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    data.workspace = path.join(root, 'repo-b-longer-name');
    fs.writeFileSync(file, JSON.stringify(data));
    assert.equal(s.peekSessionWorkspaceIdentity(coldId)!.workspace, path.join(root, 'repo-b-longer-name'), 'file change is picked up');
    assert.equal(s.getSessionCacheStatus().loaded, loadedBefore, 'still not cached');

    // A loaded chat answers from memory, unsaved edits included.
    const hot = s.getSession('peek_hot_chat');
    hot.canvasProjectLabel = 'Unsaved label';
    assert.equal(s.peekSessionWorkspaceIdentity('peek_hot_chat')!.canvasProjectLabel, 'Unsaved label');
    assert.ok(s.peekSessionWorkspaceIdentity('peek_hot_chat')!.workspace, 'default workspace filled in');

    // Default-workspace chats may have edited a separate linked worktree. Only the
    // latest assistant editing turn contributes hints; two roots are ambiguous.
    const a = path.join(root, 'lane-a'), b = path.join(root, 'lane-b');
    for (const dir of [a, b]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ../repo/.git/worktrees/lane'); }
    const edit = (...dirs: string[]) => ({ role: 'assistant' as const, content: '', timestamp: Date.now(), fileChanges: { files: dirs.map(dir => ({ path: path.join(dir, 'changed.ts') })) } });
    hot.history.push(edit(b), edit(root, a));
    const inferred = () => s.singleEditedRepo(s.peekSessionWorkspaceIdentity(hot.id)!.changedDirs, root);
    assert.equal(inferred(), a);
    s.flushSession(hot.id);
    assert.equal(s.evictSessionFromCache(hot.id), true);
    assert.equal(inferred(), a, 'same evidence in a cold chat');
    s.getSession(hot.id).history.push(edit(a, b));
    assert.equal(inferred(), null, 'do not invent a branch for a multi-repo turn');
    assert.equal(s.singleEditedRepo([a], a), null, 'do not label chats with the ambient default repo');

    // Unsafe and missing ids, and deleted chats.
    assert.equal(s.peekSessionWorkspaceIdentity('../escape'), null);
    assert.equal(s.peekSessionWorkspaceIdentity('peek_missing_chat'), null);
    fs.rmSync(file);
    assert.equal(s.peekSessionWorkspaceIdentity(coldId), null, 'deleted chat drops out');
    console.log('session identity peek regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
