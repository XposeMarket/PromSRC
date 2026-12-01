/**
 * Workspace file tree (File Canvas browser) and file-name search (right-panel
 * New tab launcher).
 *
 * Both used to be one synchronous, unbounded readdirSync walk of the whole
 * workspace. On a real install (node_modules, cloned repos, renders, media)
 * that held the gateway event loop for 24 s and the stall watchdog replaced
 * the gateway (2026-11-30, stall profile drift-24s in buildWorkspaceTree).
 * Everything here is async, yields to the event loop, and is bounded by entry
 * count and wall time, so a huge workspace costs a short listing, not a freeze.
 */
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { DEFAULT_FILE_TOOL_EXCLUDES, createSearchMatcher, readSimpleGitignore } from '../tools/file-intelligence';
import { runBoundedWorkspaceSearch } from './workspace-search';

export type WorkspaceTreeFile = { type: 'file'; name: string; path: string };
export type WorkspaceTreeDir = { type: 'dir'; name: string; path: string; children: WorkspaceTreeNode[]; lazy?: boolean };
export type WorkspaceTreeNode = WorkspaceTreeFile | WorkspaceTreeDir;

export type WorkspaceTreeResult = {
  files: WorkspaceTreeNode[];
  /** True when at least one folder came back `lazy` (load it with `?root=<path>`). */
  truncated: boolean;
  nextCursor?: string;
  entries: number;
  elapsedMs: number;
};

/** Per-response budget. The top levels always come back complete (breadth-first). */
export const WORKSPACE_TREE_MAX_ENTRIES = 5000;
export const WORKSPACE_TREE_MAX_DURATION_MS = 1500;
/** Folders that are never expanded up front; the browser opens them on demand. */
const ALWAYS_LAZY_DIRS = new Set(['node_modules']);
/** Large workspace-root folders the launcher search skips (same set as search_files at the root). */
const LARGE_ROOT_DIRS = ['audit', 'repos', 'captures', 'videos', 'oss agents', 'oss-agents'];

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Lists `rootAbs` breadth-first. Paths are `rootRel`-prefixed (workspace-relative).
 * Folders the budget does not reach come back as `{ children: [], lazy: true }`.
 */
const cursors = new Map<string, { root: string; dir: fs.Dir; timer: NodeJS.Timeout }>();
function releaseCursor(key: string) {
  const saved = cursors.get(key);
  if (saved) { cursors.delete(key); clearTimeout(saved.timer); void saved.dir.close().catch(() => {}); }
}
function park(root: string, dir: fs.Dir) {
  if (cursors.size >= 32) releaseCursor(cursors.keys().next().value!);
  const key = randomUUID();
  cursors.set(key, { root, dir, timer: setTimeout(() => releaseCursor(key), 60_000).unref() });
  return key;
}
export async function buildBoundedWorkspaceTree(
  rootAbs: string,
  rootRel = '',
  options: { maxEntries?: number; maxDurationMs?: number; cursor?: string } = {},
): Promise<WorkspaceTreeResult> {
  const startedAt = Date.now();
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? WORKSPACE_TREE_MAX_ENTRIES));
  const maxDurationMs = Math.max(1, Math.floor(options.maxDurationMs ?? WORKSPACE_TREE_MAX_DURATION_MS));
  const files: WorkspaceTreeNode[] = [];
  type Pending = { abs: string; rel: string; out: WorkspaceTreeNode[]; node?: WorkspaceTreeDir };
  let frontier: Pending[] = [{ abs: rootAbs, rel: rootRel, out: files }];
  let entries = 0;
  let reads = 0;
  let truncated = false;
  let nextCursor: string | undefined;
  let resumed: fs.Dir | undefined;
  if (options.cursor) {
    const held = cursors.get(options.cursor);
    if (!held || held.root !== rootAbs) throw new Error('Listing expired. Refresh the folder.');
    cursors.delete(options.cursor); clearTimeout(held.timer); resumed = held.dir;
  }
  const done = () => ({ files, truncated, entries, nextCursor, elapsedMs: Date.now() - startedAt });

  while (frontier.length) {
    const next: Pending[] = [];
    for (let i = 0; i < frontier.length; i += 1) {
      if (frontier[i].node && (entries >= maxEntries || Date.now() - startedAt >= maxDurationMs)) {
        // Out of budget: this folder and everything still queued load on demand.
        for (const rest of [...frontier.slice(i), ...next]) if (rest.node) rest.node.lazy = true;
        truncated = true;
        return done();
      }
      const item = frontier[i];
      let dir: fs.Dir;
      try { dir = resumed || await fs.promises.opendir(item.abs); resumed = undefined; } catch { continue; }
      let parked = false;
      try { for (let scanned = 0; ; scanned++) {
        if (scanned && (entries >= maxEntries || Date.now() - startedAt >= maxDurationMs)) {
          if (!item.node) { nextCursor = park(rootAbs, dir); parked = true; }
          else { item.node.lazy = true; item.out.length = 0; }
          for (const pending of [...next, ...frontier.slice(i + 1)]) if (pending.node) pending.node.lazy = true;
          truncated = true; return done();
        }
        if (++reads % 64 === 0) await yieldToLoop();
        const entry = await dir.read(); if (!entry) break;
        if (entry.name.startsWith('.')) continue;
        const rel = item.rel ? `${item.rel}/${entry.name}` : entry.name;
        entries += 1;
        if (!entry.isDirectory()) { item.out.push({ type: 'file', name: entry.name, path: rel }); continue; }
        const node: WorkspaceTreeDir = { type: 'dir', name: entry.name, path: rel, children: [] };
        item.out.push(node);
        if (ALWAYS_LAZY_DIRS.has(entry.name)) { node.lazy = true; truncated = true; continue; }
        next.push({ abs: path.join(item.abs, entry.name), rel, out: node.children, node });
      } } finally { if (!parked) await dir.close(); }
    }
    frontier = next;
  }
  return done();
}

export type WorkspaceFileHit = { name: string; path: string };

/**
 * Launcher typing fires one search per pause, so the bounded walk runs once per
 * root and the path list is reused for PATH_INDEX_TTL_MS; later keystrokes filter
 * it in memory. Concurrent first searches share one walk.
 */
const PATH_INDEX_TTL_MS = 30_000;
const PATH_INDEX_MAX_PATHS = 60_000;
const PATH_INDEX_MAX_ROOTS = 4;
type PathIndex = { at: number; paths: string[]; truncated: boolean };
const pathIndexes = new Map<string, PathIndex>();
const pathIndexBuilds = new Map<string, Promise<PathIndex>>();

async function workspacePathIndex(rootAbs: string, rootRel: string, maxDurationMs: number): Promise<PathIndex> {
  const key = `${rootAbs}\u0000${rootRel}`;
  const cached = pathIndexes.get(key);
  if (cached && Date.now() - cached.at < PATH_INDEX_TTL_MS) return cached;
  const inFlight = pathIndexBuilds.get(key);
  if (inFlight) return inFlight;
  const excludes = new Set<string>(DEFAULT_FILE_TOOL_EXCLUDES);
  if (!rootRel) for (const dir of LARGE_ROOT_DIRS) excludes.add(dir);
  const build = runBoundedWorkspaceSearch({
    searchDir: rootAbs,
    displayRoot: rootRel || '.',
    matcher: createSearchMatcher('.', { regex: true }),
    globs: [],
    excludes,
    gitignoreRules: readSimpleGitignore(rootAbs),
    maxResults: PATH_INDEX_MAX_PATHS,
    storeLimit: PATH_INDEX_MAX_PATHS,
    maxFileBytes: 1024,
    maxFiles: PATH_INDEX_MAX_PATHS,
    maxDurationMs,
    maxDepth: 24,
    contextLines: 0,
    before: 0,
    after: 0,
    includeLockfiles: false,
    pathOnly: true,
  }).then((search) => {
    // Same visibility as the tree: nothing inside dot-folders, no dotfiles.
    const index = { at: Date.now(), paths: search.pathMatches.filter((rel) => !/(^|\/)\./.test(rel)), truncated: search.stopReason !== 'completed' };
    pathIndexes.delete(key);
    pathIndexes.set(key, index);
    while (pathIndexes.size > PATH_INDEX_MAX_ROOTS) pathIndexes.delete(pathIndexes.keys().next().value as string);
    return index;
  }).finally(() => { pathIndexBuilds.delete(key); });
  pathIndexBuilds.set(key, build);
  return build;
}

/** Test hook: forget cached path indexes. */
export function clearWorkspacePathIndexes(): void { pathIndexes.clear(); }

/**
 * File-name search under `rootAbs` (workspace-relative paths, `rootRel`-prefixed).
 * Ranked: exact name, name prefix, name contains, then path contains; shorter paths first.
 */
export async function searchWorkspaceFileNames(
  rootAbs: string,
  rootRel: string,
  query: string,
  options: { limit?: number; maxDurationMs?: number } = {},
): Promise<{ files: WorkspaceFileHit[]; truncated: boolean; elapsedMs: number }> {
  const startedAt = Date.now();
  const needle = String(query || '').trim().toLowerCase().slice(0, 200);
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 8)));
  if (!needle) return { files: [], truncated: false, elapsedMs: 0 };
  const index = await workspacePathIndex(rootAbs, rootRel, Math.max(100, Math.floor(options.maxDurationMs ?? WORKSPACE_TREE_MAX_DURATION_MS)));
  const score = (name: string) => (name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3);
  const files = index.paths
    .filter((rel) => rel.toLowerCase().includes(needle))
    .map((rel) => {
      const name = path.posix.basename(rel);
      return { name, path: rel, rank: score(name.toLowerCase()) };
    })
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(({ name, path: rel }) => ({ name, path: rel }));
  return { files, truncated: index.truncated, elapsedMs: Date.now() - startedAt };
}
