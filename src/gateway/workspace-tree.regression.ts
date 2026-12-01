// Regression: the File Canvas tree and the launcher file search stay bounded and
// never hold the event loop (2026-11-30: an unbounded readdirSync walk of a real
// workspace froze the gateway for 24 s and the stall watchdog replaced it).
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildBoundedWorkspaceTree, clearWorkspacePathIndexes, searchWorkspaceFileNames, type WorkspaceTreeNode } from './workspace-tree';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-workspace-tree-'));
const write = (rel: string, text = 'x') => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};

const find = (nodes: WorkspaceTreeNode[], rel: string): WorkspaceTreeNode | undefined => {
  for (const node of nodes) {
    if (node.path === rel) return node;
    if (node.type === 'dir') { const hit = find(node.children, rel); if (hit) return hit; }
  }
  return undefined;
};

async function main() {
  write('USER.md');
  write('notes/USER.md.bak');
  write('docs/superuser.md');
  write('docs/guide/user-notes.txt');
  write('.hidden/USER.md');
  write('node_modules/pkg/USER.md');
  write('logs/USER.md');
  for (let d = 0; d < 40; d += 1) for (let f = 0; f < 60; f += 1) write(`bulk/d${d}/f${f}.txt`);
  write('bulk/d0/deep/a/b/c/leaf.md');

  const wide = await buildBoundedWorkspaceTree(path.join(root, 'bulk/d1'), 'bulk/d1', { maxEntries: 2 });
  assert.equal(wide.entries, 2, 'bound even a single wide directory');
  const seen = [...wide.files.map(n => n.path)];
  let cursor = wide.nextCursor;
  while (cursor) {
    const page = await buildBoundedWorkspaceTree(path.join(root, 'bulk/d1'), 'bulk/d1', { maxEntries: 2, cursor });
    assert.ok(page.entries <= 2);
    seen.push(...page.files.map(n => n.path)); cursor = page.nextCursor;
  }
  assert.equal(seen.length, 60); assert.equal(new Set(seen).size, 60);

  const { galleryTree } = require('../../web-ui/src/features/right-panel/canvas-list-pages.js') as { galleryTree: (root: string, get: (url: string) => Promise<unknown>) => Promise<Array<{ path: string }>> };
  const gallery = await galleryTree('gallery', async (url: string) => {
    const qs = new URL(url, 'http://localhost').searchParams;
    if (qs.get('root') === 'gallery/nested') return { success: true, files: [{ type: 'file', path: 'gallery/nested/a.jpg' }] };
    if (qs.has('cursor')) return { success: true, files: [{ type: 'file', path: 'gallery/b.jpg' }] };
    return { success: true, nextCursor: 'next', files: [{ type: 'dir', path: 'gallery/nested', lazy: true }] };
  });
  assert.deepEqual(gallery.map((x: any) => x.path).sort(), ['gallery/b.jpg', 'gallery/nested/a.jpg']);

  // 1. Small budget: top level complete, deeper folders lazy, node_modules always lazy.
  const small = await buildBoundedWorkspaceTree(root, '', { maxEntries: 60 });
  assert.equal(small.truncated, true, 'budgeted walk reports truncated');
  const top = small.files.map((n) => n.name).sort();
  assert.deepEqual(top, ['USER.md', 'bulk', 'docs', 'logs', 'node_modules', 'notes'], 'top level is complete and dot-folders are hidden');
  const nodeModules = find(small.files, 'node_modules');
  assert.ok(nodeModules?.type === 'dir' && nodeModules.lazy === true && nodeModules.children.length === 0, 'node_modules is lazy');
  const lazyCount = (nodes: WorkspaceTreeNode[]): number => nodes.reduce((sum, n) => sum + (n.type === 'dir' ? (n.lazy ? 1 : 0) + lazyCount(n.children) : 0), 0);
  assert.ok(lazyCount(small.files) > 1, 'folders past the budget come back lazy');
  assert.ok(small.entries < 200, `entry budget respected (${small.entries})`);

  // 2. Opening a lazy folder = listing it as the root; paths stay workspace-relative.
  const sub = await buildBoundedWorkspaceTree(path.join(root, 'bulk', 'd0'), 'bulk/d0');
  assert.ok(find(sub.files, 'bulk/d0/deep/a/b/c/leaf.md'), 'subtree paths keep the root prefix');
  assert.equal(sub.truncated, false);

  // 3. Wall-time budget, and the walk yields to the event loop while it runs.
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 1);
  const full = await buildBoundedWorkspaceTree(root, '', { maxDurationMs: 5000 });
  clearInterval(timer);
  assert.ok(ticks > 0, 'timers fire during the walk (no event-loop hold)');
  assert.ok(find(full.files, 'bulk/d39/f59.txt'), 'an unbudgeted small tree is complete');
  const timed = await buildBoundedWorkspaceTree(root, '', { maxDurationMs: 1 });
  assert.equal(timed.truncated, true, 'time budget truncates');

  // 4. Launcher search: ranked, bounded, skips dot-folders, node_modules and logs.
  const hits = await searchWorkspaceFileNames(root, '', 'user.md', { limit: 5 });
  assert.deepEqual(hits.files.map((h) => h.path), ['USER.md', 'notes/USER.md.bak', 'docs/superuser.md'], JSON.stringify(hits.files));
  const pathHit = await searchWorkspaceFileNames(root, '', 'guide/user');
  assert.deepEqual(pathHit.files.map((h) => h.path), ['docs/guide/user-notes.txt'], 'path fragments match');
  const limited = await searchWorkspaceFileNames(root, '', 'f1', { limit: 3 });
  assert.equal(limited.files.length, 3, 'limit respected');
  const scoped = await searchWorkspaceFileNames(path.join(root, 'docs'), 'docs', 'user');
  assert.deepEqual(scoped.files.map((h) => h.path).sort(), ['docs/guide/user-notes.txt', 'docs/superuser.md'], 'project root scopes the search');
  assert.deepEqual((await searchWorkspaceFileNames(root, '', '   ')).files, [], 'blank query returns nothing');

  // 5. The path index is reused within its TTL (new files appear after a refresh).
  write('fresh-file.md');
  assert.deepEqual((await searchWorkspaceFileNames(root, '', 'fresh-file')).files, [], 'cached index is reused');
  clearWorkspacePathIndexes();
  assert.deepEqual((await searchWorkspaceFileNames(root, '', 'fresh-file')).files.map((h) => h.path), ['fresh-file.md'], 'rebuilt index sees new files');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('workspace-tree regression: PASS');
}

main().catch((error) => {
  fs.rmSync(root, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
