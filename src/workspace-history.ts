import fs from 'fs';
import { snapshotPayload } from './workspace-history-pack';
import path from 'path';
import { createHash } from 'crypto';

export type WorkspaceSnapshotKind = 'missing' | 'file' | 'directory' | 'other';

export interface WorkspaceSnapshotRecord {
  id: string;
  createdAt: number;
  operation: string;
  workspacePath: string;
  targetPath: string;
  displayPath: string;
  existed: boolean;
  kind: WorkspaceSnapshotKind;
  sizeBytes: number;
  fileCount?: number;
  sha256?: string;
  capped?: boolean;
  contentPath?: string;
  manifestPath: string;
  /** Top-level directories (relative to targetPath) deliberately left out of a directory snapshot. Restore leaves them untouched. */
  excludedRoots?: string[];
}

export interface WorkspaceSnapshotRef {
  id: string;
  postState?: string;
  operation?: string;
  targetPath?: string;
  displayPath?: string;
  existed?: boolean;
  kind?: WorkspaceSnapshotKind;
}

export interface WorkspaceTurnCheckpoint {
  id: string;
  createdAt: number;
  sessionId: string;
  workspacePath: string;
  summary: any;
  files: any[];
  snapshots: WorkspaceSnapshotRef[];
  restoreSnapshotIds: string[];
  postTurnStates?: Record<string, string>;
  toolCount: number;
  manifestPath: string;
}

const HISTORY_DIR = '.prometheus/history';
const MAX_FILE_BYTES = 250 * 1024 * 1024;
const MAX_DIRECTORY_BYTES = 250 * 1024 * 1024;
const MAX_DIRECTORY_FILES = 5000;
export const SNAPSHOT_EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.prometheus',
  'audit',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.turbo',
  '.vite',
  'out',
  'target',
  'tmp',
  'temp',
  '__pycache__',
]);
const SNAPSHOT_EXCLUDED_FILES = new Set(['tool_audit.log']);

function safeIdPart(value: string, fallback = 'item'): string {
  return String(value || fallback)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || fallback;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(basePath: string, targetPath: string): boolean {
  const base = normalizeForCompare(basePath);
  const target = normalizeForCompare(targetPath);
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function historyRoot(workspacePath: string): string {
  return path.join(path.resolve(workspacePath), HISTORY_DIR);
}

function displayPathFor(workspacePath: string, targetPath: string, explicit?: string): string {
  if (explicit) return String(explicit).replace(/\\/g, '/');
  try {
    const rel = path.relative(path.resolve(workspacePath), path.resolve(targetPath)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  } catch {}
  return path.resolve(targetPath).replace(/\\/g, '/');
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead > 0) hash.update(buf.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * True for paths a directory snapshot never captures: Prometheus history, the
 * generated/dependency directories, excluded file names, and any top-level
 * root the snapshot opted out of. Restore must leave exactly these alone.
 */
function isSnapshotExcludedRel(normalizedRel: string, excludedRoots: string[] = []): boolean {
  if (!normalizedRel) return false;
  if (normalizedRel === HISTORY_DIR || normalizedRel.startsWith(`${HISTORY_DIR}/`)) return true;
  const parts = normalizedRel.split('/');
  if (parts.some((part) => SNAPSHOT_EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) return true;
  if (SNAPSHOT_EXCLUDED_FILES.has(parts[parts.length - 1].toLowerCase())) return true;
  const first = parts[0].toLowerCase();
  return excludedRoots.some((root) => String(root || '').toLowerCase() === first);
}

function walkAndCopyDirectory(srcRoot: string, destRoot: string, excludedRoots: string[] = []): { fileCount: number; sizeBytes: number; capped: boolean } {
  let fileCount = 0;
  let sizeBytes = 0;
  let capped = false;

  const walk = (dir: string): void => {
    if (capped) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    let parentReady = false;
    for (const entry of entries) {
      if (capped) return;
      const src = path.join(dir, entry.name);
      const rel = path.relative(srcRoot, src);
      const normalizedRel = rel.replace(/\\/g, '/');
      if (!rel || isSnapshotExcludedRel(normalizedRel, excludedRoots)) continue;
      const dest = path.join(destRoot, rel);
      if (entry.isDirectory()) {
        walk(src);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(src);
      } catch {
        continue;
      }
      if (fileCount + 1 > MAX_DIRECTORY_FILES || sizeBytes + stat.size > MAX_DIRECTORY_BYTES) {
        capped = true;
        return;
      }
      // Only materialize a directory when its first included file is copied.
      if (!parentReady) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        parentReady = true;
      }
      fs.copyFileSync(src, dest);
      fileCount += 1;
      sizeBytes += stat.size;
    }
  };

  walk(path.resolve(srcRoot));
  return { fileCount, sizeBytes, capped };
}

/**
 * Put a directory back to its snapshot without touching what the snapshot
 * never captured. The old restore removed the whole target first, so undoing a
 * whole-workspace terminal baseline deleted .prometheus (including the snapshot
 * being restored), audit, node_modules and .git.
 */
/**
 * Refuse a restore that reaches its target through a junction/symlink: the
 * target itself or ANY ancestor below the workspace root. Lexical and physical
 * paths must agree, otherwise a write/delete would land somewhere else.
 */
function assertNoLinkedPath(workspacePath: string, targetPath: string): void {
  const root = path.resolve(workspacePath);
  let probe = path.resolve(targetPath);
  // lstat, not existsSync: a dangling link exists as a path component and must
  // be judged (realpath then throws -> refused), not skipped.
  while (!lstatOrNull(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const fold = (value: string) => {
    const normalized = value.replace(/\\/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const lexical = fold(path.relative(root, probe));
  const physical = fold(path.relative(fs.realpathSync.native(root), fs.realpathSync.native(probe)));
  if (lexical !== physical) throw new Error(`refusing to restore through a linked folder: ${targetPath}`);
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

function restoreDirectorySnapshot(contentPath: string, targetPath: string, excludedRoots: string[] = []): void {
  // Never restore through a link/junction: writes or deletes would land
  // outside the snapshot's scope. Preflight everything before touching disk.
  const targetStat = lstatOrNull(targetPath);
  if (targetStat?.isSymbolicLink()) throw new Error(`refusing to restore through a link: ${targetPath}`);
  const assertRemovable = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      const rel = path.relative(targetPath, child).split(path.sep).join('/');
      if (entry.isSymbolicLink() || isSnapshotExcludedRel(rel, excludedRoots)) {
        throw new Error(`cannot replace directory containing retained content: ${child}`);
      }
      if (entry.isDirectory()) assertRemovable(child);
    }
  };
  const preflight = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const src = path.join(dir, entry.name);
      const dest = path.join(targetPath, path.relative(contentPath, src));
      const destStat = lstatOrNull(dest);
      if (destStat?.isSymbolicLink()) throw new Error(`refusing to restore through a link: ${dest}`);
      if (entry.isSymbolicLink()) throw new Error('unexpected link in snapshot content');
      if (entry.isFile() && destStat?.isDirectory()) assertRemovable(dest);
      if (entry.isDirectory()) preflight(src);
    }
  };
  preflight(contentPath);
  // The target directory itself was replaced by a regular file: remove only that file.
  if (targetStat && !targetStat.isDirectory()) fs.rmSync(targetPath, { force: true });
  fs.mkdirSync(targetPath, { recursive: true });
  const relOf = (abs: string) => path.relative(targetPath, abs).replace(/\\/g, '/');
  // 1) Remove covered paths that did not exist at snapshot time.
  const prune = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relOf(abs);
      if (!rel || isSnapshotExcludedRel(rel, excludedRoots)) continue;
      // Snapshots never capture links/junctions, so never delete one either.
      if (entry.isSymbolicLink()) continue;
      const inSnapshot = path.join(contentPath, rel);
      let snapshotStat: fs.Stats | null = null;
      try { snapshotStat = fs.statSync(inSnapshot); } catch { snapshotStat = null; }
      if (entry.isDirectory()) {
        prune(abs);
        if (!snapshotStat || !snapshotStat.isDirectory()) {
          try { if (!fs.readdirSync(abs).length) fs.rmdirSync(abs); } catch { /* keep non-empty (excluded content) */ }
        }
        continue;
      }
      if (!snapshotStat || !snapshotStat.isFile()) fs.rmSync(abs, { force: true });
    }
  };
  prune(targetPath);
  // 2) Copy every snapshotted file back.
  const copy = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const src = path.join(dir, entry.name);
      const rel = path.relative(contentPath, src);
      const dest = path.join(targetPath, rel);
      const destStat = lstatOrNull(dest);
      if (destStat?.isSymbolicLink()) throw new Error(`refusing to restore through a link: ${dest}`);
      if (entry.isDirectory()) {
        if (destStat && !destStat.isDirectory()) fs.rmSync(dest, { force: true }); // covered file -> dir
        fs.mkdirSync(dest, { recursive: true });
        copy(src);
        continue;
      }
      if (!entry.isFile()) continue;
      // Covered dir -> file: prune already removed its covered content; a
      // non-empty remainder is excluded content we must not delete.
      if (destStat?.isDirectory()) fs.rmdirSync(dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  };
  copy(contentPath);
}

// Terminal probes often revisit the same dirty paths thousands of times. Publish
// one complete, legacy-readable before-image per path and state. Checkpoints
// carry the individual operations and their observed post-states.
function terminalImage(workspacePath: string, targetPath: string, displayPath: string, root: string): WorkspaceSnapshotRecord | null {
  const stat = lstatOrNull(targetPath);
  if (stat && (!stat.isFile() || stat.size > 512 * 1024)) return null;
  if (!stat) {
    try { fs.lstatSync(targetPath); return null; } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  const bytes = stat ? fs.readFileSync(targetPath) : undefined;
  const sha256 = bytes && createHash('sha256').update(bytes).digest('hex');
  const key = createHash('sha256').update(JSON.stringify([workspacePath, targetPath, displayPath, stat?.mode, sha256])).digest('hex');
  const id = `snap_base_${key}`;
  const dir = path.join(root, 'snapshots', id);
  const manifestPath = path.join(dir, 'manifest.json');
  const contentPath = path.join(dir, 'content');
  assertNoLinkedPath(workspacePath, dir);
  const record: WorkspaceSnapshotRecord = {
    id, workspacePath, targetPath, displayPath, operation: 'terminal_baseline', createdAt: Date.now(),
    existed: !!bytes, kind: bytes ? 'file' : 'missing', sizeBytes: bytes?.length ?? 0, manifestPath,
    ...(bytes ? { sha256, contentPath, capped: false } : {}),
  };
  function existing() {
    assertNoLinkedPath(workspacePath, manifestPath);
    const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!Number.isFinite(saved.createdAt) || JSON.stringify(saved) !== JSON.stringify({ ...record, createdAt: saved.createdAt })) return null;
    if (bytes) {
      assertNoLinkedPath(workspacePath, contentPath);
      const payload = fs.lstatSync(contentPath);
      if (!payload.isFile() || payload.nlink !== 1 || payload.size !== bytes.length || !bytes.equals(fs.readFileSync(contentPath))) return null;
    }
    return { ...record, createdAt: saved.createdAt };
  }
  if (fs.existsSync(dir)) {
    // An incomplete image must not disable a fresh, independent capture.
    try { return existing(); } catch { return null; }
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const stage = fs.mkdtempSync(path.join(root, '.pending-'));
  try {
    if (bytes) {
      const payload = path.join(stage, 'content');
      fs.writeFileSync(payload, bytes, { flag: 'wx', mode: stat!.mode });
      if (process.platform !== 'win32') fs.chmodSync(payload, stat!.mode & 0o777);
    }
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(record));
    try { fs.renameSync(stage, dir); }
    catch (error) { if (!fs.existsSync(dir)) throw error; return existing(); }
    return record;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

export function createWorkspaceSnapshot(input: {
  workspacePath: string;
  targetPath: string;
  operation: string;
  displayPath?: string;
  /** Top-level directories under targetPath to leave out (e.g. the workspace's Prometheus-managed skills/). */
  excludeRelativeRoots?: string[];
}): WorkspaceSnapshotRecord | null {
  try {
    const workspacePath = path.resolve(input.workspacePath);
    const targetPath = path.resolve(input.targetPath);
    const root = historyRoot(workspacePath);
    if (isPathInside(root, targetPath)) return null;

    const displayPath = displayPathFor(workspacePath, targetPath, input.displayPath);
    if (input.operation === 'terminal_baseline' && isPathInside(workspacePath, targetPath)) {
      assertNoLinkedPath(workspacePath, path.join(root, 'snapshots'));
      const image = terminalImage(workspacePath, targetPath, displayPath, root);
      if (image) return image;
    }
    const id = `snap_${stamp()}_${safeIdPart(input.operation || 'op')}_${createHash('sha1').update(`${targetPath}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 10)}`;
    const snapshotDir = path.join(root, 'snapshots', id);
    const contentPath = path.join(snapshotDir, 'content');
    fs.mkdirSync(snapshotDir, { recursive: true });

    const exists = fs.existsSync(targetPath);
    const base: WorkspaceSnapshotRecord = {
      id,
      createdAt: Date.now(),
      operation: String(input.operation || 'mutation'),
      workspacePath,
      targetPath,
      displayPath,
      existed: exists,
      kind: 'missing',
      sizeBytes: 0,
      manifestPath: path.join(snapshotDir, 'manifest.json'),
    };

    if (!exists) {
      fs.writeFileSync(base.manifestPath, JSON.stringify(base, null, 2), 'utf-8');
      return base;
    }

    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
      const next: WorkspaceSnapshotRecord = {
        ...base,
        kind: 'file',
        sizeBytes: stat.size,
        sha256: stat.size <= MAX_FILE_BYTES ? sha256File(targetPath) : undefined,
        capped: stat.size > MAX_FILE_BYTES,
        contentPath,
      };
      if (!next.capped) fs.copyFileSync(targetPath, contentPath);
      fs.writeFileSync(next.manifestPath, JSON.stringify(next, null, 2), 'utf-8');
      return next;
    }

    if (stat.isDirectory()) {
      const excludedRoots = (input.excludeRelativeRoots || []).map((value) => String(value || '').trim()).filter(Boolean);
      const result = walkAndCopyDirectory(targetPath, contentPath, excludedRoots);
      // An empty directory still restores to an empty directory.
      fs.mkdirSync(contentPath, { recursive: true });
      const next: WorkspaceSnapshotRecord = {
        ...base,
        kind: 'directory',
        fileCount: result.fileCount,
        sizeBytes: result.sizeBytes,
        capped: result.capped,
        contentPath,
        ...(excludedRoots.length ? { excludedRoots } : {}),
      };
      fs.writeFileSync(next.manifestPath, JSON.stringify(next, null, 2), 'utf-8');
      return next;
    }

    const next: WorkspaceSnapshotRecord = {
      ...base,
      kind: 'other',
      sizeBytes: stat.size,
      capped: true,
    };
    fs.writeFileSync(next.manifestPath, JSON.stringify(next, null, 2), 'utf-8');
    return next;
  } catch (err: any) {
    console.warn('[workspace-history] snapshot failed:', err?.message || err);
    return null;
  }
}

export function toSnapshotRef(snapshot: WorkspaceSnapshotRecord | null | undefined): WorkspaceSnapshotRef | null {
  if (!snapshot) return null;
  return {
    id: snapshot.id,
    operation: snapshot.operation,
    targetPath: snapshot.targetPath,
    displayPath: snapshot.displayPath,
    existed: snapshot.existed,
    kind: snapshot.kind,
  };
}

export function collectSnapshotRefsFromToolResults(toolResults: any[] | undefined): WorkspaceSnapshotRef[] {
  const refs: WorkspaceSnapshotRef[] = [];
  const legacy = new Map<string, WorkspaceSnapshotRef>();
  for (const result of Array.isArray(toolResults) ? toolResults : []) {
    const images = new Map<string, WorkspaceSnapshotRef>();
    const sources = [result?.extra, result?.data, result].filter((source) => source && typeof source === 'object');
    for (const source of sources) {
      const values = [
        source.snapshot,
        source.workspaceSnapshot,
        source.workspace_snapshot,
        ...(Array.isArray(source.snapshots) ? source.snapshots : []),
        ...(Array.isArray(source.workspaceSnapshots) ? source.workspaceSnapshots : []),
        ...(Array.isArray(source.workspace_snapshots) ? source.workspace_snapshots : []),
      ];
      for (const value of values) {
        if (!value || typeof value !== 'object') continue;
        const id = String(value.id || value.snapshot_id || '').trim();
        if (!id) continue;
        const index = id.startsWith('snap_base_') ? images : legacy;
        const prior = index.get(id);
        if (prior) {
          if (prior.postState !== value.postState) prior.postState = '';
          continue;
        }
        const ref: WorkspaceSnapshotRef = {
          id,
          operation: value.operation ? String(value.operation) : undefined,
          targetPath: value.targetPath ? String(value.targetPath) : undefined,
          displayPath: value.displayPath ? String(value.displayPath) : undefined,
          existed: typeof value.existed === 'boolean' ? value.existed : undefined,
          kind: value.kind, postState: typeof value.postState === 'string' ? value.postState : undefined,
        };
        index.set(id, ref);
        refs.push(ref);
      }
    }
  }
  return refs;
}

/** Fingerprint exactly the tree a turn restore can replace. Fail closed on an unreadable or oversized target. */
function checkpointState(workspacePath: string, snapshotId: string, before = false): string {
  if (!/^snap_[a-zA-Z0-9._-]+$/.test(snapshotId)) throw new Error('Invalid workspace snapshot');
  const manifestPath = findSnapshotManifest(workspacePath, snapshotId);
  if (!manifestPath) throw new Error('Workspace snapshot is missing');
  assertNoLinkedPath(workspacePath, manifestPath);
  const snapshot: WorkspaceSnapshotRecord = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const root = snapshot.targetPath;
  if (snapshot.id !== snapshotId || !isPathInside(workspacePath, root) || isPathInside(historyRoot(workspacePath), root))
    throw new Error('Snapshot is outside the workspace');
  assertNoLinkedPath(workspacePath, root);
  const payload = snapshot.existed && snapshot.contentPath ? snapshotPayload(workspacePath, snapshot) : undefined;
  if (snapshot.capped || (snapshot.existed && (!payload || !fs.existsSync(payload))))
    throw new Error('Snapshot has no complete baseline');
  const hash = createHash('sha256');
  let count = 0;
  let bytes = 0;
  function visit(target: string, relative: string): void {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    const kind = !stat ? 'missing' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
    if (++count > MAX_DIRECTORY_FILES + 1 || kind === 'other')
      throw new Error('Cannot verify every path in this checkpoint');
    hash.update(JSON.stringify([relative, kind]));
    if (stat?.isFile()) {
      bytes += stat.size;
      if (bytes > MAX_DIRECTORY_BYTES) throw new Error('Checkpoint exceeds the verification limit');
      hash.update(sha256File(target));
    } else if (stat?.isDirectory()) {
      for (const name of fs.readdirSync(target).sort()) {
        const child = relative ? relative + '/' + name : name;
        if (snapshot.kind === 'directory' && isSnapshotExcludedRel(child, snapshot.excludedRoots)) continue;
        visit(path.join(target, name), child);
      }
    }
  }
  if (before && !snapshot.existed) hash.update(JSON.stringify(['', 'missing']));
  else {
    const target = before ? payload! : root;
    if (before && target === snapshot.contentPath) {
      if (!isPathInside(path.dirname(manifestPath), target)) throw new Error('Invalid snapshot content');
      assertNoLinkedPath(workspacePath, target);
    }
    visit(target, '');
  }
  return hash.digest('hex');
}

// Seal at the producer, never when a result is forwarded or the turn ends.
export function sealSnapshot(workspace: string, ref: WorkspaceSnapshotRef | null): WorkspaceSnapshotRef | null {
  if (!ref || ref.postState !== undefined) return ref;
  try { return { ...ref, postState: checkpointState(workspace, ref.id) }; }
  catch { return { ...ref, postState: '' }; }
}

export function createWorkspaceTurnCheckpoint(input: {
  workspacePath: string;
  sessionId: string;
  fileChanges: any;
  toolResults?: any[];
}): WorkspaceTurnCheckpoint | null {
  try {
    const snapshots = collectSnapshotRefsFromToolResults(input.toolResults);
    const files = Array.isArray(input.fileChanges?.files) ? input.fileChanges.files : [];
    if (!files.length || !snapshots.length) return null;

    const firstByTarget = new Map<string, WorkspaceSnapshotRef>();
    for (const snapshot of snapshots) {
      const key = String(snapshot.targetPath || snapshot.displayPath || snapshot.id);
      if (!firstByTarget.has(key)) firstByTarget.set(key, snapshot);
    }

    const id = `turn_${stamp()}_${safeIdPart(input.sessionId || 'default')}_${createHash('sha1').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 8)}`;
    const root = historyRoot(input.workspacePath);
    const checkpointDir = path.join(root, 'checkpoints');
    fs.mkdirSync(checkpointDir, { recursive: true });
    const manifestPath = path.join(checkpointDir, `${id}.json`);
    const checkpoint: WorkspaceTurnCheckpoint = {
      id,
      createdAt: Date.now(),
      sessionId: String(input.sessionId || 'default'),
      workspacePath: path.resolve(input.workspacePath),
      summary: input.fileChanges?.summary || {},
      files,
      snapshots,
      restoreSnapshotIds: Array.from(firstByTarget.values()).map((snapshot) => snapshot.id),
      toolCount: Array.isArray(input.toolResults) ? input.toolResults.length : 0,
      manifestPath,
    };
    const expected: Record<string, string> = {};
    let proven = true;
    for (const ref of snapshots) {
      const key = String(ref.targetPath || ref.displayPath || ref.id);
      const first = firstByTarget.get(key)!;
      if (!ref.postState || (first !== ref && expected[first.id] !== checkpointState(input.workspacePath, ref.id, true))) proven = false;
      expected[first.id] = ref.postState || '';
    }
    const targets = [...firstByTarget.values()].map(r => r.targetPath);
    if (targets.some((a, i) => !a || targets.some((b, j) => i !== j && b && isPathInside(a, b)))) proven = false;
    if (proven) checkpoint.postTurnStates = expected;
    fs.writeFileSync(manifestPath, JSON.stringify(checkpoint, null, 2), 'utf-8');
    return checkpoint;
  } catch (err: any) {
    console.warn('[workspace-history] checkpoint failed:', err?.message || err);
    return null;
  }
}

export function attachWorkspaceCheckpoint(fileChanges: any, checkpoint: WorkspaceTurnCheckpoint | null): any {
  if (!fileChanges || !checkpoint) return fileChanges;
  return {
    ...fileChanges,
    checkpoint: {
      id: checkpoint.id,
      createdAt: checkpoint.createdAt,
      snapshotCount: checkpoint.snapshots.length,
      restoreSnapshotIds: checkpoint.restoreSnapshotIds,
      path: path.relative(checkpoint.workspacePath, checkpoint.manifestPath).replace(/\\/g, '/'),
    },
  };
}

function findSnapshotManifest(workspacePath: string, snapshotId: string): string | null {
  const direct = path.join(historyRoot(workspacePath), 'snapshots', snapshotId, 'manifest.json');
  if (fs.existsSync(direct)) return direct;
  return null;
}

function findCheckpointManifest(workspacePath: string, checkpointId: string): string | null {
  const direct = path.join(historyRoot(workspacePath), 'checkpoints', `${checkpointId}.json`);
  if (fs.existsSync(direct)) return direct;
  return null;
}

export function listWorkspaceHistory(workspacePath: string): Array<{ id: string; kind: 'checkpoint' | 'snapshot'; createdAt: number; path: string }> {
  const root = historyRoot(workspacePath);
  const rows: Array<{ id: string; kind: 'checkpoint' | 'snapshot'; createdAt: number; path: string }> = [];
  const checkpointDir = path.join(root, 'checkpoints');
  if (fs.existsSync(checkpointDir)) {
    for (const entry of fs.readdirSync(checkpointDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const manifestPath = path.join(checkpointDir, entry.name);
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        rows.push({ id: String(raw.id || entry.name.replace(/\.json$/, '')), kind: 'checkpoint', createdAt: Number(raw.createdAt || 0), path: manifestPath });
      } catch {}
    }
  }
  const snapshotDir = path.join(root, 'snapshots');
  if (fs.existsSync(snapshotDir)) {
    for (const entry of fs.readdirSync(snapshotDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(snapshotDir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        rows.push({ id: String(raw.id || entry.name), kind: 'snapshot', createdAt: Number(raw.createdAt || 0), path: manifestPath });
      } catch {}
    }
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export function restoreWorkspaceSnapshot(workspacePath: string, snapshotId: string, options: { dryRun?: boolean } = {}): {
  ok: boolean;
  restored: string[];
  deleted: string[];
  error?: string;
  preview?: any;
} {
  try {
    if (!/^[a-zA-Z0-9._-]+$/.test(snapshotId) || snapshotId === '.' || snapshotId === '..') throw new Error('invalid snapshot id');
    const manifestPath = findSnapshotManifest(workspacePath, snapshotId);
    if (!manifestPath) return { ok: false, restored: [], deleted: [], error: `snapshot not found: ${snapshotId}` };
    assertNoLinkedPath(workspacePath, manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as WorkspaceSnapshotRecord;
    const history = historyRoot(workspacePath);
    if (manifest.id !== snapshotId || normalizeForCompare(manifest.workspacePath) !== normalizeForCompare(workspacePath)
      || !manifest.targetPath || !isPathInside(workspacePath, manifest.targetPath) || isPathInside(history, manifest.targetPath)
      || (isPathInside(manifest.targetPath, history) && (!manifest.existed || manifest.kind !== 'directory'))) throw new Error('snapshot does not belong to this workspace or target');
    if (manifest.contentPath) {
      if (normalizeForCompare(manifest.contentPath) !== normalizeForCompare(path.join(path.dirname(manifestPath), 'content'))) throw new Error('invalid snapshot content path');
      assertNoLinkedPath(workspacePath, manifest.contentPath);
    }
    const preview = {
      id: manifest.id,
      operation: manifest.operation,
      targetPath: manifest.targetPath,
      displayPath: manifest.displayPath,
      existed: manifest.existed,
      kind: manifest.kind,
      capped: manifest.capped === true,
    };
    if (options.dryRun) return { ok: true, restored: [], deleted: [], preview };
    if (manifest.capped) return { ok: false, restored: [], deleted: [], error: `snapshot ${snapshotId} is capped and cannot be safely restored automatically` };

    const targetPath = path.resolve(manifest.targetPath);
    if (!manifest.existed) {
      assertNoLinkedPath(workspacePath, path.dirname(targetPath));
      const created = lstatOrNull(targetPath);
      if (created?.isSymbolicLink()) fs.unlinkSync(targetPath); // remove the link, never its target
      else if (created) fs.rmSync(targetPath, { recursive: true, force: true });
      return { ok: true, restored: [], deleted: [targetPath] };
    }
    assertNoLinkedPath(workspacePath, lstatOrNull(targetPath) ? targetPath : path.dirname(targetPath));

    if (manifest.contentPath) manifest.contentPath = snapshotPayload(workspacePath, manifest);
    if (!manifest.contentPath || !fs.existsSync(manifest.contentPath)) {
      return { ok: false, restored: [], deleted: [], error: `snapshot content missing: ${snapshotId}` };
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (manifest.kind === 'directory') {
      restoreDirectorySnapshot(manifest.contentPath, targetPath, Array.isArray(manifest.excludedRoots) ? manifest.excludedRoots : []);
    } else {
      if (lstatOrNull(targetPath)?.isSymbolicLink()) throw new Error(`refusing to restore through a link: ${targetPath}`);
      if (snapshotId.startsWith('snap_base_') && sha256File(manifest.contentPath) !== manifest.sha256) throw new Error('Damaged terminal before-image');
      fs.copyFileSync(manifest.contentPath, targetPath);
    }
    return { ok: true, restored: [targetPath], deleted: [] };
  } catch (err: any) {
    return { ok: false, restored: [], deleted: [], error: err?.message || String(err) };
  }
}

export function restoreWorkspaceCheckpoint(workspacePath: string, checkpointId: string, options: { dryRun?: boolean } = {}): {
  ok: boolean;
  restored: string[];
  deleted: string[];
  error?: string;
  preview?: any;
} {
  try {
    const manifestPath = findCheckpointManifest(workspacePath, checkpointId);
    if (!manifestPath) return { ok: false, restored: [], deleted: [], error: `checkpoint not found: ${checkpointId}` };
    const checkpoint = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as WorkspaceTurnCheckpoint;
    const ids = Array.isArray(checkpoint.restoreSnapshotIds) ? checkpoint.restoreSnapshotIds : [];
    const preview = {
      id: checkpoint.id,
      fileCount: checkpoint.files?.length || 0,
      snapshotCount: ids.length,
      files: (checkpoint.files || []).map((file: any) => file.displayPath || file.path).slice(0, 200),
      truncated: (checkpoint.files?.length || 0) > 200,
    };
    // Check every target before reverting the first one. Legacy turn checkpoints
    // have only before-images and cannot distinguish later edits.
    if (!checkpoint.postTurnStates) throw new Error('This turn has no complete, continuous mutation baseline. Review its changes manually.');
    for (const id of ids) {
      if (checkpointState(workspacePath, id) !== checkpoint.postTurnStates[id]) {
        const ref = checkpoint.snapshots.find(item => item.id === id);
        throw new Error('Undo stopped because this path changed after the turn: ' + (ref?.displayPath || id));
      }
    }
    if (options.dryRun) return { ok: true, restored: [], deleted: [], preview };
    const restored: string[] = [];
    const deleted: string[] = [];
    for (const id of ids.slice().reverse()) {
      const result = restoreWorkspaceSnapshot(workspacePath, id);
      if (!result.ok) return { ok: false, restored, deleted, error: result.error || `restore failed for ${id}` };
      restored.push(...result.restored);
      deleted.push(...result.deleted);
    }
    return { ok: true, restored, deleted };
  } catch (err: any) {
    return { ok: false, restored: [], deleted: [], error: err?.message || String(err) };
  }
}
