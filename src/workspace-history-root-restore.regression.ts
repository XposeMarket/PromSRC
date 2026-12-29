/**
 * Regression: a non-Git workspace takes a whole-root "terminal_baseline"
 * snapshot before each terminal command, and that snapshot lands in the turn
 * checkpoint. Restoring a directory snapshot used to rmSync the target first,
 * so undoing such a turn deleted every excluded path (.prometheus history,
 * audit, node_modules, .git) and the snapshot content it was about to copy
 * back. Directory restores must only touch paths the snapshot actually covers.
 * Fresh installs are exposed because their workspace is small enough for the
 * root snapshot (bundled skills ~28 MB were also copied on every command).
 */
import assert from 'node:assert/strict';
import { newInventory, scanInventory } from './runtime/storage-inventory';
import { sealSnapshot } from './workspace-history';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceSnapshot, restoreWorkspaceSnapshot, createWorkspaceTurnCheckpoint, restoreWorkspaceCheckpoint } from './workspace-history';
import { createTerminalWorkspaceTracker } from './gateway/coding/terminal-change-tracker';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-root-restore-'));
const write = (rel: string, body: string) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
};
try {
  const targetPath = path.join(root, 'probe');
  const probe = () => createWorkspaceSnapshot({ workspacePath: root, targetPath, operation: 'terminal_baseline' })!;
  const missing = probe();
  assert.equal(probe().id, missing.id);
  write('probe', 'old');
  const old = probe();
  for (let i = 0; i < 1000; i++) assert.equal(probe().id, old.id);
  assert.equal(fs.readdirSync(path.dirname(path.dirname(old.manifestPath))).length, 2);
  write('probe', 'new');
  const changed = probe();
  assert.notEqual(changed.id, old.id);
  assert.ok(restoreWorkspaceSnapshot(root, old.id).ok);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'old');
  fs.writeFileSync(changed.contentPath!, 'bad');
  assert.equal(restoreWorkspaceSnapshot(root, changed.id).ok, false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'old');
  assert.ok(restoreWorkspaceSnapshot(root, missing.id).ok);
  assert.equal(fs.existsSync(targetPath), false);
  write('project/app.js', 'v1');
  write('project/lib/nested.js', 'nested');
  write('project/z.js', 'sibling');
  write('omitted/node_modules/ignored.js', 'dependency');
  write('notes.md', 'keep me');
  write('.prometheus/keep.json', '{"precious":true}');
  write('audit/log.txt', 'audit');
  write('node_modules/dep/index.js', 'dep');
  write('skills/demo/SKILL.md', '# bundled skill');

  const snap = createWorkspaceSnapshot({ workspacePath: root, targetPath: root, displayPath: '.', operation: 'terminal_baseline' });
  assert.ok(snap && snap.kind === 'directory', 'root snapshot is a directory snapshot');

  assert.ok(!fs.existsSync(path.join(snap.contentPath!, 'omitted')), 'excluded-only subtree stays absent');
  fs.unlinkSync(path.join(root, 'project/lib/nested.js'));
  fs.unlinkSync(path.join(root, 'project/z.js'));

  // The command edits a covered file and adds a new one.
  write('project/app.js', 'v2');
  write('project/new.js', 'created by command');

  const restored = restoreWorkspaceSnapshot(root, snap!.id);
  assert.equal(restored.ok, true, restored.error);
  assert.equal(fs.readFileSync(path.join(root, 'project/app.js'), 'utf8'), 'v1', 'covered file is restored');
  assert.equal(fs.readFileSync(path.join(root, 'project/lib/nested.js'), 'utf8'), 'nested');
  assert.equal(fs.readFileSync(path.join(root, 'project/z.js'), 'utf8'), 'sibling');
  assert.equal(fs.existsSync(path.join(root, 'project/new.js')), false, 'file created after the snapshot is removed');
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), 'keep me');
  assert.equal(fs.readFileSync(path.join(root, '.prometheus/keep.json'), 'utf8'), '{"precious":true}', '.prometheus survives a root restore');
  assert.ok(fs.existsSync(path.join(root, 'audit/log.txt')), 'audit survives a root restore');
  assert.ok(fs.existsSync(path.join(root, 'node_modules/dep/index.js')), 'node_modules survives a root restore');
  assert.ok(fs.existsSync(path.join(root, 'skills/demo/SKILL.md')), 'workspace-root skills survive a root restore');
  assert.ok(fs.existsSync(path.join(root, '.prometheus/history/snapshots', snap!.id, 'manifest.json')), 'snapshot itself survives');

  // A predictable directory/file conflict must refuse before pruning any sibling.
  write('asset', 'old');
  const conflict = createWorkspaceSnapshot({ workspacePath: root, targetPath: root, operation: 'before-edit' })!;
  fs.unlinkSync(path.join(root, 'asset'));
  write('asset/audit/keep', 'preserve');
  write('draft.md', 'not disposable');
  assert.equal(restoreWorkspaceSnapshot(root, conflict.id).ok, false);
  assert.equal(fs.readFileSync(path.join(root, 'draft.md'), 'utf8'), 'not disposable');
  assert.equal(fs.readFileSync(path.join(root, 'asset/audit/keep'), 'utf8'), 'preserve');

  // A snapshotted folder replaced by a junction to an outside folder: restore
  // must refuse instead of writing (or pruning) through the link.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside');
    write('linked/a.txt', 'a');
    const snap2 = createWorkspaceSnapshot({ workspacePath: root, targetPath: root, displayPath: '.', operation: 'terminal_baseline' });
    fs.rmSync(path.join(root, 'linked'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    const viaLink = restoreWorkspaceSnapshot(root, snap2!.id);
    assert.equal(viaLink.ok, false, 'restore refuses to write through a junction');
    assert.deepEqual(fs.readdirSync(outside), ['keep.txt'], 'nothing written or deleted outside the workspace');
    fs.unlinkSync(path.join(root, 'linked'));
    // A linked ANCESTOR of a nested target: workspace/parent/child where parent
    // becomes a junction to an outside folder that also contains child.
    write('parent/child/c.txt', 'c');
    const nestedSnap = createWorkspaceSnapshot({ workspacePath: root, targetPath: path.join(root, 'parent/child'), displayPath: 'parent/child', operation: 'delete_file' });
    fs.mkdirSync(path.join(outside, 'child'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'child', 'victim.txt'), 'outside victim');
    fs.rmSync(path.join(root, 'parent'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(root, 'parent'), 'junction');
    const viaAncestor = restoreWorkspaceSnapshot(root, nestedSnap!.id);
    assert.equal(viaAncestor.ok, false, 'restore refuses a linked ancestor');
    assert.ok(fs.existsSync(path.join(outside, 'child', 'victim.txt')), 'outside file not pruned');
    assert.equal(fs.existsSync(path.join(outside, 'child', 'c.txt')), false, 'nothing copied outside');
    fs.unlinkSync(path.join(root, 'parent'));
    // A snapshotted FILE replaced by a dangling symlink to an outside path:
    // restore must fail without creating the outside file. File symlinks need
    // Developer Mode/admin on Windows; skip that case when the OS refuses.
    write('doc.txt', 'doc');
    const fileSnap = createWorkspaceSnapshot({ workspacePath: root, targetPath: path.join(root, 'doc.txt'), displayPath: 'doc.txt', operation: 'write' });
    fs.rmSync(path.join(root, 'doc.txt'), { force: true });
    let linked = false;
    try { fs.symlinkSync(path.join(outside, 'created-outside.txt'), path.join(root, 'doc.txt'), 'file'); linked = true; } catch (err: any) { if (!/EPERM|EACCES/.test(String(err?.code))) throw err; }
    if (linked) {
      const viaDangling = restoreWorkspaceSnapshot(root, fileSnap!.id);
      assert.equal(viaDangling.ok, false, 'restore refuses a dangling file link');
      assert.equal(fs.existsSync(path.join(outside, 'created-outside.txt')), false, 'no file created outside');
      fs.unlinkSync(path.join(root, 'doc.txt'));
    } else {
      console.log('  (file symlink case skipped: OS refused symlink creation)');
    }
    // Target directory replaced by a regular file restores cleanly.
    write('swap/x.txt', 'x');
    const snap3 = createWorkspaceSnapshot({ workspacePath: root, targetPath: path.join(root, 'swap'), displayPath: 'swap', operation: 'delete_file' });
    fs.rmSync(path.join(root, 'swap'), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, 'swap'), 'now a file');
    const swapped = restoreWorkspaceSnapshot(root, snap3!.id);
    assert.equal(swapped.ok, true, swapped.error);
    assert.equal(fs.readFileSync(path.join(root, 'swap/x.txt'), 'utf8'), 'x');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }

  // Bundled workspace-root skills are Prometheus-managed: the terminal baseline
  // must not copy them on every command.
  const tracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node --check project/app.js' }, { gitRoot: null })!;
  const capturedSkills = Array.from(tracker.baselineCapture.files.values()).some((f) => f.relativePath.startsWith('skills/'));
  assert.equal(capturedSkills, false, 'workspace-root skills/ is not part of the terminal baseline');
  const trackerRoot = Array.from(tracker.baselineCapture.files.values()).map((f) => f.baselineSnapshot).find((s) => s?.kind === 'directory');
  assert.ok(trackerRoot?.contentPath, 'tracker took a whole-workspace baseline');
  assert.equal(fs.existsSync(path.join(trackerRoot!.contentPath!, 'skills')), false, 'the terminal baseline snapshot leaves workspace-root skills/ out');
  assert.deepEqual(trackerRoot!.excludedRoots, ['skills'], 'manifest records the excluded root so restore leaves it alone');

  // A watcher-verified unchanged baseline reuses the previous root snapshot
  // instead of copying the workspace again for a read-only command.
  const before = fs.readdirSync(path.join(root, '.prometheus/history/snapshots')).length;
  const again = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node --test' }, { gitRoot: null, baseline: tracker.baselineCapture })!;
  const after = fs.readdirSync(path.join(root, '.prometheus/history/snapshots')).length;
  assert.equal(after, before, 'unchanged workspace: no new root snapshot');
  const ids = new Set(Array.from(again.baselineCapture.files.values()).map((f) => f.baselineId));
  const firstIds = new Set(Array.from(tracker.baselineCapture.files.values()).map((f) => f.baselineId));
  assert.deepEqual([...ids], [...firstIds], 'reused capture keeps the same before-image');

  // The after-walk uses the same exclusion: no phantom skills/ additions.
  const scanned = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node build.js' }, { gitRoot: null })!;
  write('project/built.js', 'out');
  const finalized = scanned.finalize();
  assert.ok(finalized.workspaceSnapshots.filter(s => s.kind === 'directory').every(s => s.postState === ''), 'a file scan cannot authorize whole-directory undo');
  const changedPaths = finalized.workspaceChanges.map((c) => String(c.displayPath || c.path).replace(/\\/g, '/'));
  assert.ok(changedPaths.some((p) => p.endsWith('project/built.js')), `real change reported: ${JSON.stringify(changedPaths)}`);
  assert.equal(finalized.workspaceChanges.filter((c) => /(^|\/)skills\//.test(c.path.replace(/\\/g, '/'))).length, 0, 'no phantom skills/ additions');

  // Reused baseline that explicitly captured a hinted skill file: a later real
  // scan must not report it as deleted.
  const hinted = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'Get-Content skills/demo/SKILL.md' }, { gitRoot: null })!;
  const hintedHasSkill = Array.from(hinted.baselineCapture.files.values()).some((f) => f.relativePath === 'skills/demo/SKILL.md');
  const reusedTracker = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node build.js' }, { gitRoot: null, baseline: hinted.baselineCapture })!;
  write('project/built2.js', 'out2');
  const reusedResult = reusedTracker.finalize();
  const skillDeletes = reusedResult.workspaceChanges.filter((c) => /skills\/demo\/SKILL\.md$/.test(String(c.displayPath || c.path).replace(/\\/g, '/')));
  assert.equal(skillDeletes.length, 0, `hinted skill file not reported as changed (captured=${hintedHasSkill})`);

  // A nested project folder that happens to be called "skills" is still user content.
  write('project/skills/mine.txt', 'user file');
  const nested = createTerminalWorkspaceTracker({ workspacePath: root, cwd: root, command: 'node -v' }, { gitRoot: null })!;
  assert.ok(Array.from(nested.baselineCapture.files.values()).some((f) => f.relativePath === 'project/skills/mine.txt'), 'nested skills folders are still tracked');
  const files = ['one.txt', 'two.txt'].map(name => ({ path: path.join(root, name) }));
  const results = files.map(file => {
    fs.writeFileSync(file.path, 'before');
    const snapshot = createWorkspaceSnapshot({ workspacePath: root, targetPath: file.path, operation: 'edit' });
    fs.writeFileSync(file.path, 'after');
    return { snapshot: sealSnapshot(root, snapshot) };
  });
  fs.writeFileSync(files[0].path, 'later user edit');
  const checkpoint = createWorkspaceTurnCheckpoint({ workspacePath: root, sessionId: 'test', fileChanges: { files }, toolResults: results })!;
  assert.equal(restoreWorkspaceCheckpoint(root, checkpoint.id, { dryRun: true }).ok, false);
  assert.match(restoreWorkspaceCheckpoint(root, checkpoint.id).error || '', /changed after the turn/);
  assert.deepEqual(files.map(f => fs.readFileSync(f.path, 'utf8')), ['later user edit', 'after']);
  fs.writeFileSync(files[0].path, 'after');
  assert.equal(restoreWorkspaceCheckpoint(root, checkpoint.id).ok, true);
  assert.deepEqual(files.map(f => fs.readFileSync(f.path, 'utf8')), ['before', 'before']);
  const rewrite = (value: string) => {
    const snapshot = createWorkspaceSnapshot({ workspacePath: root, targetPath: files[0].path, operation: 'write' });
    fs.writeFileSync(files[0].path, value);
    return { snapshot: sealSnapshot(root, snapshot) };
  };
  const chain = [rewrite('first'), rewrite('second')];
  const contiguous = createWorkspaceTurnCheckpoint({ workspacePath: root, sessionId: 'chain', fileChanges: { files: [files[0]] }, toolResults: chain })!;
  assert.equal(restoreWorkspaceCheckpoint(root, contiguous.id).ok, true);
  assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'before');
  const interrupted = [rewrite('one')];
  fs.writeFileSync(files[0].path, 'independent save');
  interrupted.push(rewrite('two'));
  const unsafe = createWorkspaceTurnCheckpoint({ workspacePath: root, sessionId: 'gap', fileChanges: { files: [files[0]] }, toolResults: interrupted })!;
  assert.equal(restoreWorkspaceCheckpoint(root, unsafe.id).ok, false);
  assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'two');
  console.log('workspace-history root restore regression passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

async function inventoryRegression() {
  // Inventory deliberately rejects non-canonical roots, including the macOS /var alias.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'storage-scan-'));
  try {
    const roots = { workspace: dir, runtime: path.join(dir, '.prometheus'), browser: path.join(dir, 'profiles') };
    const cache = path.join(roots.browser, 'one/Default/Cache');
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(path.join(roots.runtime, 'history'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'item'), 'abc');
    fs.writeFileSync(path.join(roots.runtime, 'history', 'state'), 'old!');
    fs.writeFileSync(path.join(dir, 'source'), 'x');
    fs.linkSync(path.join(dir, 'source'), path.join(dir, 'copy'));
    const result = newInventory();
    const controller = new AbortController();
    await scanInventory(roots, result, controller.signal);
    assert.equal(result.bytes.workspace, 1);
    assert.equal(result.bytes.history, 4);
    assert.equal(result.bytes.browserCache, 3);
    assert.equal(result.files, 3);
    assert.equal(result.shared, 1);
    controller.abort();
    const stopped = newInventory();
    await scanInventory(roots, stopped, controller.signal);
    assert.equal(stopped.finishedAt, null);
    assert.equal(stopped.files, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
void inventoryRegression().catch(error => { console.error(error); process.exitCode = 1; });
