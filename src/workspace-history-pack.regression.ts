import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkspaceSnapshot, restoreWorkspaceSnapshot, sealSnapshot } from './workspace-history';
import { snapshotPayload, stageHistory } from './workspace-history-pack';
import { snapshotLineDelta } from './gateway/file-change-summary';

async function run() {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-history-'));
  try {
    const targetPath = path.join(workspacePath, 'a.txt');
    const capture = () => createWorkspaceSnapshot({ workspacePath, targetPath, operation: 'terminal_baseline' })!;
    capture();
    fs.writeFileSync(targetPath, 'old\n');
    const a = capture(), b = capture();
    assert.notEqual(a.id, b.id);
    assert((await stageHistory(workspacePath, 'stage', AbortSignal.abort())).stopped);
    assert.deepEqual(await stageHistory(workspacePath, 'stage'), { copied: 1, reused: 1, protected: 1, failed: 0, stopped: false });
    assert.equal((await stageHistory(workspacePath, 'stage')).reused, 2);
    assert.equal(fs.readFileSync(a.contentPath!, 'utf8'), 'old\n');
    fs.unlinkSync(a.contentPath!); // simulate cutover in the fixture only
    fs.writeFileSync(targetPath, 'new\n');
    const packed = snapshotPayload(workspacePath, a);
    assert(snapshotLineDelta(workspacePath, targetPath, a.id)?.changed);
    assert(sealSnapshot(workspacePath, { id: a.id })?.postState);
    assert(restoreWorkspaceSnapshot(workspacePath, a.id).ok);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'old\n');
    assert.equal((await stageHistory(workspacePath, 'rehydrate')).copied, 1);
    assert.equal(fs.readFileSync(a.contentPath!, 'utf8'), 'old\n');
    fs.unlinkSync(a.contentPath!);
    fs.writeFileSync(a.contentPath!, 'o');
    assert(!restoreWorkspaceSnapshot(workspacePath, a.id).ok);
    assert.equal(sealSnapshot(workspacePath, { id: a.id })?.postState, '');
    assert.equal((await stageHistory(workspacePath, 'rehydrate')).failed, 1);
    fs.unlinkSync(a.contentPath!);
    fs.writeFileSync(packed, 'o');
    assert.equal((await stageHistory(workspacePath, 'stage')).failed, 2);
    assert(!restoreWorkspaceSnapshot(workspacePath, a.id).ok);
    assert.equal(sealSnapshot(workspacePath, { id: a.id })?.postState, '');
    fs.writeFileSync(packed, 'bad\n');
    fs.writeFileSync(targetPath, 'keep');
    assert(!restoreWorkspaceSnapshot(workspacePath, a.id).ok);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'keep');
    assert.equal((await stageHistory(workspacePath, 'rehydrate')).failed, 1);
    assert(restoreWorkspaceSnapshot(workspacePath, b.id).ok);
    assert.throws(() => snapshotPayload(workspacePath, { ...a, sha256: '../other' }));
    fs.unlinkSync(packed);
    fs.linkSync(b.contentPath!, packed);
    assert.throws(() => snapshotPayload(workspacePath, a));
    console.log('PASS legacy, dedup, abort, resume, delta, seal, restore, rollback, corruption and link rejection');
  } finally { fs.rmSync(workspacePath, { recursive: true, force: true }); }
}
void run();
