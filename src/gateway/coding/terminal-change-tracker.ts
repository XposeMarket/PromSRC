import { gitStatusArgs, parseGitStatus, parseTerminalStatus } from './git-status';
import { batchDiffs, visitHeadBlobs, type DiffInput } from './terminal-git-batch';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { snapshotPayload } from '../../workspace-history-pack';
import { createWorkspaceSnapshot, toSnapshotRef, type WorkspaceSnapshotRef, type WorkspaceSnapshotRecord, SNAPSHOT_EXCLUDED_DIRECTORIES } from '../../workspace-history';
import { lockFreeGitReadOptions } from '../../runtime/git-read';

export type TerminalWorkspaceChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface TerminalWorkspaceChange {
  path: string;
  displayPath: string;
  status: TerminalWorkspaceChangeStatus;
  insertions: number;
  deletions: number;
  oldPath?: string;
  diffPreview?: string;
  binary?: boolean;
  baselineKind?: 'git-head' | 'turn-snapshot' | 'none';
  baselineId?: string;
}

export interface TerminalWorkspaceChangeResult {
  runId?: string;
  workspacePath: string;
  workspaceChanges: TerminalWorkspaceChange[];
  workspaceSnapshots: WorkspaceSnapshotRef[];
  workspaceChangeSource: 'terminal';
  truncated?: boolean;
}

export interface TerminalWorkspaceTrackerInput {
  workspacePath: string;
  cwd?: string;
  command?: string;
  runId?: string;
  sessionId?: string;
  toolCallId?: string;
}

interface FileFingerprint {
  absolutePath: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
  fingerprint: string;
  tracked: boolean;
  baselineKind: 'git-head' | 'turn-snapshot' | 'none';
  baselineId?: string;
  baselineSnapshot?: WorkspaceSnapshotRecord;
}

interface PendingChange {
  path: string;
  displayPath: string;
  status: TerminalWorkspaceChangeStatus;
  before?: FileFingerprint;
  after?: FileFingerprint;
  oldPath?: string;
}

interface FileMapCapture {
  files: Map<string, FileFingerprint>;
  snapshotCandidate?: WorkspaceSnapshotRecord;
  truncated: boolean;
}

const MAX_FILES = 5000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_HASH_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_PREVIEW = 12_000;
const PARTIAL_HASH_BYTES = 64 * 1024;
const MAX_REPORTED_CHANGES = 200;
// mtime/clock slack when deciding whether a file outside a truncated baseline
// was created by the command.
const TRUNCATED_ADD_MTIME_SLACK_MS = 2000;
const EXCLUDED_FILE_NAMES = new Set(['tool_audit.log']);

function compareKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(compareKey(root), compareKey(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeRelative(value: string): string {
  return String(value || '').split(path.sep).join('/').replace(/^\.\//, '');
}

function displayPath(workspacePath: string, absolutePath: string): string {
  const relative = path.relative(workspacePath, absolutePath).split(path.sep).join('/');
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : absolutePath.split(path.sep).join('/');
}

function excludedPath(relativePath: string): boolean {
  return normalizeRelative(relativePath).split('/').some((part) => SNAPSHOT_EXCLUDED_DIRECTORIES.has(part.toLowerCase()));
}

function excludedFilePath(relativePath: string): boolean {
  const normalized = normalizeRelative(relativePath);
  if (excludedPath(normalized)) return true;
  const name = normalized.split('/').pop() || '';
  return EXCLUDED_FILE_NAMES.has(name.toLowerCase());
}

function commandPathHints(command: string | undefined, cwd: string, workspacePath: string): string[] {
  const source = String(command || '');
  if (!source.trim()) return [];
  const candidates = new Set<string>();
  const addCandidate = (rawValue: string): void => {
    let value = String(rawValue || '').trim();
    if (!value || value.startsWith('--') || /^(?:https?|file):\/\//i.test(value)) return;
    value = value
      .replace(/^['"`]+|['"`]+$/g, '')
      .replace(/\\(["'`])/g, '$1')
      .replace(/[;,)}\]]+$/g, '');
    if (!value || value.startsWith('$') || value === '.' || value === '..') return;
    // Only treat values with a path separator, a relative-path prefix, or a
    // file extension as paths. This avoids turning ordinary command text into
    // thousands of false workspace targets.
    if (!/[\\/]/.test(value) && !/^\.?\.?[\\/]/.test(value) && !/\.[a-z0-9]{1,12}$/i.test(value)) return;
    try {
      // Commands can carry paths written for a different shell/OS than the
      // gateway process that is inspecting them (for example PowerShell-style
      // .\\file paths in a cross-platform test or remote command). Normalize
      // separators before resolving the hint so explicit targets are captured
      // ahead of the bounded workspace walk.
      const pathValue = process.platform === 'win32'
        ? value.replace(/\//g, '\\')
        : /^\.{1,2}\\/.test(value) && !fs.existsSync(path.resolve(cwd, value))
          ? value.replace(/\\/g, '/')
          : value;
      const absolute = path.isAbsolute(pathValue) ? path.resolve(pathValue) : path.resolve(cwd, pathValue);
      if (!isInside(workspacePath, absolute)) return;
      const relative = path.relative(workspacePath, absolute);
      if (excludedFilePath(relative)) return;
      candidates.add(compareKey(absolute));
    } catch {}
  };

  const quoted = /(['"`])([\s\S]*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(source)) !== null) addCandidate(match[2]);
  for (const token of source.split(/\s+/)) addCandidate(token);
  return Array.from(candidates);
}

function runGit(root: string, args: string[], options: { maxBuffer?: number; encoding?: BufferEncoding | 'buffer'; completeOnly?: boolean } = {}): string | Buffer {
  const invocation = lockFreeGitReadOptions(args);
  try {
    return execFileSync('git', invocation.args, {
      cwd: root,
      env: invocation.env,
      encoding: options.encoding || 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: options.maxBuffer || 2 * 1024 * 1024,
      timeout: 15_000,
    }) as string | Buffer;
  } catch (error: any) {
    if (options.completeOnly) return '';
    // Git uses exit code 1 for diffs. Callers that need diff output can still
    // use stdout from the failed invocation.
    if (options.encoding === 'buffer' && Buffer.isBuffer(error?.stdout)) return error.stdout;
    if (typeof error?.stdout === 'string') return error.stdout;
    return options.encoding === 'buffer' ? Buffer.alloc(0) : '';
  }
}

function findGitRoot(candidate: string): string | null {
  let cwd = path.resolve(candidate);
  try {
    if (fs.existsSync(cwd) && fs.statSync(cwd).isFile()) cwd = path.dirname(cwd);
  } catch {}
  try {
    const result = String(runGit(cwd, ['rev-parse', '--show-toplevel'], { maxBuffer: 64 * 1024 }) || '').trim();
    if (!result) return null;
    const root = path.resolve(result);
    if (isInside(root, cwd)) return root;
    // Git reports physical paths, but workspace snapshots and undo use the
    // caller's spelling (e.g. /var vs /private/var on macOS). Only substitute
    // an alias verified to point at this exact worktree, never a parent of a
    // symlink into a subdirectory. Do not realpath individual tracked files.
    try {
      const physicalCwd = fs.realpathSync.native(cwd);
      if (isInside(root, physicalCwd)) {
        const suffix = path.relative(root, physicalCwd);
        const alias = suffix ? path.resolve(cwd, ...suffix.split(path.sep).map(() => '..')) : cwd;
        if (compareKey(fs.realpathSync.native(alias)) === compareKey(root)) return alias;
      }
    } catch { /* Keep Git's root if an alias disappeared mid-command. */ }
    return root;
  } catch {
    return null;
  }
}

function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

// Stat-keyed fingerprint cache (the same trick git's index uses). Content hashes
// are only recomputed when size, mtime or ctime changed. Before this, every
// tracked command sha256'd up to 5000 workspace files twice (baseline and
// finalize): ~600 ms of overhead on 98% of run_command calls. The cache lives
// for the process, so repeated commands in the same tree are stat-only.
const FINGERPRINT_CACHE_MAX = 60_000;
const fingerprintCache = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; fingerprint: string }>();

export function __resetTerminalFingerprintCacheForTests(): void {
  fingerprintCache.clear();
}

function fileFingerprint(filePath: string, stat: fs.Stats): string {
  const key = compareKey(filePath);
  const cached = fingerprintCache.get(key);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs) {
    return cached.fingerprint;
  }
  const fingerprint = computeFileFingerprint(filePath, stat);
  // Never cache the stat-only fallback: it carries no content evidence.
  if (!fingerprint.startsWith('stat:')) {
    if (fingerprintCache.size >= FINGERPRINT_CACHE_MAX) fingerprintCache.clear();
    fingerprintCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, fingerprint });
  }
  return fingerprint;
}

function computeFileFingerprint(filePath: string, stat: fs.Stats): string {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      if (stat.size <= MAX_HASH_BYTES) {
        const content = Buffer.alloc(stat.size);
        fs.readSync(fd, content, 0, stat.size, 0);
        return `full:${stat.size}:${hashBuffer(content)}`;
      }
      const head = Buffer.alloc(Math.min(PARTIAL_HASH_BYTES, stat.size));
      const tail = Buffer.alloc(Math.min(PARTIAL_HASH_BYTES, stat.size));
      fs.readSync(fd, head, 0, head.length, 0);
      fs.readSync(fd, tail, 0, tail.length, Math.max(0, stat.size - tail.length));
      return `partial:${stat.size}:${hashBuffer(Buffer.concat([head, tail]))}`;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return `stat:${stat.size}:${Math.round(stat.mtimeMs)}`;
  }
}

function readFileContent(filePath: string): Buffer | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_DIFF_BYTES) return null;
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

const historyExcludeChecked = new Set<string>();

/**
 * Dirty-file baselines are snapshotted into <repo>/.prometheus/history. Now
 * that any repo a command runs in can be tracked, keep that folder out of the
 * repo's `git status` via its local (never committed) info/exclude file.
 */
function ensurePrometheusHistoryExcluded(gitRoot: string): void {
  const key = compareKey(gitRoot);
  if (historyExcludeChecked.has(key)) return;
  historyExcludeChecked.add(key);
  try {
    const rel = String(runGit(gitRoot, ['rev-parse', '--git-path', 'info/exclude'], { maxBuffer: 64 * 1024 }) || '').trim();
    if (!rel) return;
    const excludePath = path.resolve(gitRoot, rel);
    const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (/^\/?\.prometheus\/?\s*$/m.test(current)) return;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}# Prometheus terminal-change snapshots\n/.prometheus/\n`);
  } catch {}
}

function gitChangedSince(gitRoot: string, fromHead: string, toHead: string): string[] {
  if (!fromHead || !toHead || fromHead === toHead) return [];
  // git-index-safe: commit-to-commit diff never reads or refreshes the worktree index.
  const raw = runGit(gitRoot, ['diff', '--name-only', '-z', '--no-renames', fromHead, toHead], { maxBuffer: 8 * 1024 * 1024 });
  return String(raw || '').split('\0').map(normalizeRelative).filter(Boolean);
}

/**
 * The directory a command's changes should be tracked in. A command whose cwd
 * is inside a different Git repo than the configured workspace (PromSRC, a
 * promsrc-pr worktree, any cloned repo) is tracked in that repo; otherwise the
 * workspace stays the scope. Before this, every shell edit/commit in an
 * out-of-workspace repo was invisible to the Source panel.
 */
export function resolveTerminalTrackingScope(workspacePath: string, cwd?: string): string {
  const workspace = path.resolve(String(workspacePath || '').trim() || process.cwd());
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return workspace;
  const cwdPath = path.resolve(path.isAbsolute(rawCwd) ? rawCwd : path.join(workspace, rawCwd));
  try {
    if (!fs.existsSync(cwdPath) || !fs.statSync(cwdPath).isDirectory()) return workspace;
  } catch {
    return workspace;
  }
  const cwdRepo = resolveTerminalGitRoot(cwdPath);
  if (!cwdRepo) return workspace;
  const workspaceRepo = resolveTerminalGitRoot(workspace);
  if (workspaceRepo) {
    if (compareKey(workspaceRepo) === compareKey(cwdRepo)) return workspace;
    try {
      if (compareKey(fs.realpathSync.native(workspaceRepo)) === compareKey(fs.realpathSync.native(cwdRepo))) return workspace;
    } catch { /* Non-identical or no longer present. */ }
  }
  return cwdRepo;
}

// Porcelain v2 includes the commit ID in the same status read. Keep the
// previous two-command path for older Git or an incomplete status response.
function gitWorkspaceState(root: string): { head: string; paths: Set<string> } {
  const maxBuffer = 8 * 1024 * 1024;
  const raw = String(runGit(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'], { maxBuffer, completeOnly: true }));
  const parsed = parseTerminalStatus(raw);
  if (parsed) return parsed;
  const head = String(runGit(root, ['rev-parse', 'HEAD'], { maxBuffer: 64 * 1024 }) || '').trim();
  const status = String(runGit(root, gitStatusArgs, { maxBuffer }));
  return { head, paths: new Set(parseGitStatus(status).rows.map(row => row.path)) };
}

/**
 * Prometheus-managed directories at the workspace root that keep their own
 * history. The bundled skills folder (~2.7k files, ~28 MB on a fresh install)
 * is versioned by the skill tools (skills/.history + skill-change-ledger.jsonl),
 * but the non-Git terminal baseline walked and copied it before EVERY command
 * (3.7 GB of snapshots across one 130-command benchmark). A user folder that is
 * merely named "skills" (no SKILL.md bundles) stays tracked.
 */
export function managedWorkspaceRootDirs(workspacePath: string): string[] {
  const skills = path.join(workspacePath, 'skills');
  try {
    if (!fs.statSync(skills).isDirectory()) return [];
    if (fs.existsSync(path.join(skills, '.history')) || fs.existsSync(path.join(skills, 'skill-change-ledger.jsonl'))) return ['skills'];
    const children = fs.readdirSync(skills, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, 40);
    return children.some((entry) => fs.existsSync(path.join(skills, entry.name, 'SKILL.md'))) ? ['skills'] : [];
  } catch {
    return [];
  }
}

function isUnderRoots(relativePath: string, roots: string[]): boolean {
  if (!roots.length) return false;
  const first = normalizeRelative(relativePath).split('/')[0].toLowerCase();
  return roots.some((root) => root.toLowerCase() === first);
}

/** The whole-workspace baseline snapshot a watcher-verified unchanged capture already points at, if it still exists. */
function reusableRootSnapshot(capture: FileMapCapture, workspacePath: string): WorkspaceSnapshotRecord | null {
  // A burst of history writes can overflow the Windows watcher. The resulting
  // full rescan has fresh fingerprints but no snapshot references. Validate
  // the saved bytes only if a later begin actually reuses this generation.
  const candidate = capture.snapshotCandidate;
  if (candidate && !candidate.capped && !capture.truncated && candidate.fileCount === capture.files.size &&
      candidate.kind === 'directory' && compareKey(candidate.targetPath) === compareKey(workspacePath) &&
      candidate.manifestPath && fs.existsSync(candidate.manifestPath)) {
    if (!candidate.contentPath) return null;
    // Use the same bounded walk on the payload. Reject missing, extra,
    // renamed or unreadable files and never rely on a partial/stat hash.
    const saved = captureDirectoryFiles(candidate.contentPath);
    if (saved.truncated || saved.files.size !== capture.files.size) return null;
    for (const file of capture.files.values()) {
      const copy = saved.files.get(compareKey(path.join(candidate.contentPath, file.relativePath)));
      if (!file.fingerprint.startsWith('full:') || copy?.relativePath !== file.relativePath ||
          copy.fingerprint !== file.fingerprint) return null;
    }
    return candidate;
  }
  let shared: WorkspaceSnapshotRecord | null = null;
  for (const file of capture.files.values()) {
    const snapshot = file.baselineSnapshot;
    if (!snapshot) return null;
    if (snapshot.kind !== 'directory') continue;
    if (shared && shared.id !== snapshot.id) return null;
    shared = snapshot;
  }
  if (!shared || compareKey(shared.targetPath) !== compareKey(workspacePath)) return null;
  if (!shared.manifestPath || !fs.existsSync(shared.manifestPath)) return null;
  return shared;
}

// A transient write can invalidate the watcher between two read-only commands.
// Never trust that generation. Walk the workspace first, reject changed paths
// cheaply, then verify the saved payload against the fresh capture.
function recheckPreviousSnapshot(
  previous: FileMapCapture, current: FileMapCapture, root: string, managedRoots: string[],
): WorkspaceSnapshotRecord | null {
  if (previous.truncated || current.truncated || previous.files.size !== current.files.size) return null;
  const candidate = previous.snapshotCandidate ?? previous.files.values().next().value?.baselineSnapshot;
  if (!candidate || candidate.kind !== 'directory' || candidate.capped ||
      (candidate.excludedRoots ?? []).join('/') !== managedRoots.join('/')) return null;
  for (const [key, file] of current.files) {
    const before = previous.files.get(key);
    if (before?.relativePath !== file.relativePath || before.fingerprint !== file.fingerprint ||
        !file.fingerprint.startsWith('full:') || isUnderRoots(file.relativePath, managedRoots)) return null;
  }
  return reusableRootSnapshot({ ...current, snapshotCandidate: candidate }, root);
}

function captureDirectoryFiles(root: string, relativeRoot = '', priorityPaths: string[] = [], excludeRootDirs: string[] = []): FileMapCapture {
  const files = new Map<string, FileFingerprint>();
  let totalBytes = 0;
  let truncated = false;

  const captureFile = (absolute: string, relative: string): void => {
    if (truncated || files.has(compareKey(absolute)) || excludedFilePath(relative)) return;
    let stat: fs.Stats;
    try { stat = fs.statSync(absolute); } catch { return; }
    if (!stat.isFile()) return;
    if (files.size >= MAX_FILES || totalBytes + stat.size > MAX_TOTAL_BYTES) {
      truncated = true;
      return;
    }
    totalBytes += stat.size;
    files.set(compareKey(absolute), {
      absolutePath: absolute,
      relativePath: relative,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      fingerprint: fileFingerprint(absolute, stat),
      tracked: false,
      baselineKind: 'none',
    });
  };

  const visit = (directory: string, relativeDirectory: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && SNAPSHOT_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
      if (entry.isDirectory() && !relativeDirectory && isUnderRoots(entry.name, excludeRootDirs)) continue;
      const relative = normalizeRelative(path.join(relativeDirectory, entry.name));
      if (excludedFilePath(relative)) continue;
      const absolute = path.join(root, relative);
      if (entry.isDirectory()) {
        visit(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      captureFile(absolute, relative);
    }
  };

  // Capture paths named by the command before the bounded workspace walk.
  // This is what makes a command such as `Set-Content .\scratch\page.html`
  // reliable in a large non-Git workspace.
  for (const priorityPath of priorityPaths) {
    if (truncated) break;
    const absolute = path.resolve(priorityPath);
    if (!isInside(root, absolute) || excludedFilePath(path.relative(root, absolute))) continue;
    let stat: fs.Stats;
    try { stat = fs.statSync(absolute); } catch { continue; }
    if (stat.isDirectory()) visit(absolute, normalizeRelative(path.relative(root, absolute)));
    else captureFile(absolute, normalizeRelative(path.relative(root, absolute)));
  }
  visit(path.resolve(root), normalizeRelative(relativeRoot));
  return { files, truncated };
}

/**
 * Git scopes only fingerprint files Git reports as dirty (plus command-named
 * paths). A clean tracked file is identical to HEAD, so the baseline for any
 * file that turns dirty later is synthesized from HEAD at finalize. This keeps
 * an 8k-file repo such as PromSRC cheap instead of hashing every tracked file
 * (which also hit the 50 MB cap and silently truncated the capture).
 */
function captureGitFiles(scopeRoot: string, gitRoot: string, baselineHead: string, baselineStatus: Set<string>, priorityPaths: string[] = [], candidatePaths: Iterable<string> = baselineStatus): FileMapCapture {
  const files = new Map<string, FileFingerprint>();
  let totalBytes = 0;
  let truncated = false;
  const priorityRelative = priorityPaths
    .map((value) => path.resolve(value))
    .filter((absolute) => isInside(scopeRoot, absolute) && isInside(gitRoot, absolute) && !excludedFilePath(path.relative(scopeRoot, absolute)))
    .map((absolute) => normalizeRelative(path.relative(gitRoot, absolute)))
    .filter(Boolean);
  const relativePaths = Array.from(new Set([...priorityRelative, ...Array.from(candidatePaths, normalizeRelative)]));
  for (const relativeToGit of relativePaths) {
    const absolute = path.resolve(gitRoot, relativeToGit);
    if (!isInside(scopeRoot, absolute) || excludedFilePath(path.relative(scopeRoot, absolute))) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
      if (!stat.isFile()) continue;
    } catch {
      // A deleted tracked file is represented by the pre-command index/HEAD,
      // so it is not present in the physical file map after execution.
      continue;
    }
    if (files.size >= MAX_FILES || totalBytes + stat.size > MAX_TOTAL_BYTES) {
      truncated = true;
      break;
    }
    totalBytes += stat.size;
    const relativeToScope = normalizeRelative(path.relative(scopeRoot, absolute));
    const dirty = baselineStatus.has(normalizeRelative(relativeToGit));
    let snapshot: WorkspaceSnapshotRecord | null = null;
    let baselineKind: FileFingerprint['baselineKind'] = baselineHead && !dirty ? 'git-head' : 'turn-snapshot';
    if ((dirty || !baselineHead) && stat.size <= MAX_DIFF_BYTES) {
      snapshot = createWorkspaceSnapshot({
        workspacePath: scopeRoot,
        targetPath: absolute,
        displayPath: relativeToScope,
        operation: 'terminal_baseline',
      });
      if (!snapshot) baselineKind = 'none';
    }
    files.set(compareKey(absolute), {
      absolutePath: absolute,
      relativePath: relativeToScope,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      fingerprint: fileFingerprint(absolute, stat),
      tracked: true,
      baselineKind,
      ...(snapshot ? { baselineId: snapshot.id, baselineSnapshot: snapshot } : {}),
    });
  }
  // `priorityRelative` also includes command-addressed ignored files. The
  // normal `git ls-files -co --exclude-standard` list includes tracked and non-ignored
  // untracked files. This deliberately avoids a second physical walk: a
  // physical scan would re-introduce ignored files that Git correctly hides.
  return { files, truncated };
}

function readGitHeadContent(gitRoot: string, baselineHead: string, relativeToGit: string): Buffer | null {
  if (!baselineHead || !relativeToGit) return null;
  try {
    const args = ['show', `${baselineHead}:${relativeToGit}`];
    const invocation = lockFreeGitReadOptions(args);
    return execFileSync('git', invocation.args, {
      cwd: gitRoot,
      env: invocation.env,
      encoding: 'buffer',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: MAX_DIFF_BYTES,
      timeout: 15_000,
    }) as Buffer;
  } catch {
    return null;
  }
}

function readSnapshotContent(snapshot: WorkspaceSnapshotRecord | undefined, targetPath?: string): Buffer | null {
  if (!snapshot?.contentPath || snapshot.capped || snapshot.kind !== 'file') return null;
  try { return fs.readFileSync(snapshotPayload(snapshot.workspacePath, snapshot)); } catch { return null; }
}

function readDirectorySnapshotContent(snapshot: WorkspaceSnapshotRecord | undefined, targetPath: string): Buffer | null {
  if (!snapshot?.contentPath || snapshot.capped || snapshot.kind !== 'directory') return null;
  const relative = path.relative(snapshot.targetPath, targetPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try { return fs.readFileSync(path.join(snapshot.contentPath, relative)); } catch { return null; }
}

function makeDiff(display: string, before: Buffer | null, after: Buffer | null): string {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-diff-'));
  const beforePath = path.join(tempRoot, 'before');
  const afterPath = path.join(tempRoot, 'after');
  try {
    fs.writeFileSync(beforePath, before || Buffer.alloc(0));
    fs.writeFileSync(afterPath, after || Buffer.alloc(0));
    const raw = runGit(tempRoot, [
      '-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-ext-diff', '--no-color', '--unified=3',
      '--', beforePath, afterPath,
    ], { maxBuffer: MAX_DIFF_BYTES });
    const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
    const normalized = lines
      .filter((line) => !line.startsWith('diff --git ') && !line.startsWith('index '))
      .map((line) => {
        if (line.startsWith('--- ')) return `--- a/${display}`;
        if (line.startsWith('+++ ')) return `+++ b/${display}`;
        return line;
      });
    return normalized.filter((line, index) => line || index < normalized.length - 1).join('\n').trimEnd() + '\n';
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}

function diffStats(diff: string): { insertions: number; deletions: number; binary: boolean } {
  let insertions = 0;
  let deletions = 0;
  let binary = false;
  for (const line of String(diff || '').split(/\r?\n/)) {
    if (/^Binary files /.test(line)) binary = true;
    else if (line.startsWith('+') && !line.startsWith('+++')) insertions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { insertions, deletions, binary };
}

function isBinary(before: Buffer | null, after: Buffer | null): boolean {
  return [before, after].some((value) => value?.subarray(0, Math.min(value.length, 8192)).includes(0));
}

function uniqueSnapshots(files: FileFingerprint[]): WorkspaceSnapshotRef[] {
  const refs = files
    .map((file) => toSnapshotRef(file.baselineSnapshot))
    .filter((value): value is WorkspaceSnapshotRef => Boolean(value));
  return Array.from(new Map(refs.map((ref) => [ref.id, ref])).values());
}

export interface TerminalTrackerFastPath {
  /** Pre-resolved Git root (null = not a repo); skips the `git rev-parse` spawn. */
  gitRoot?: string | null;
  /** Watcher-verified unchanged physical capture to reuse for a non-Git baseline. */
  baseline?: FileMapCapture;
  /** Invalidated capture. Only a hint for verifying a saved directory, never a baseline. */
  previous?: FileMapCapture;
}

export type TerminalFileMapCapture = FileMapCapture;

/** Same exclusion rule the captures use; the workspace watcher ignores these paths. */
export function isTerminalTrackerExcludedPath(relativePath: string): boolean {
  return excludedFilePath(relativePath);
}

const gitRootCache = new Map<string, { root: string | null; hasDotGit: boolean; at: number }>();
const GIT_ROOT_CACHE_MS = 60_000;

/** findGitRoot with a short cache, invalidated when `<root>/.git` appears or disappears. */
export function resolveTerminalGitRoot(workspacePath: string): string | null {
  const key = compareKey(workspacePath);
  const hasDotGit = fs.existsSync(path.join(workspacePath, '.git'));
  const cached = gitRootCache.get(key);
  if (cached && cached.hasDotGit === hasDotGit && Date.now() - cached.at < GIT_ROOT_CACHE_MS) return cached.root;
  const root = findGitRoot(workspacePath);
  gitRootCache.set(key, { root, hasDotGit, at: Date.now() });
  return root;
}

function cloneCapture(capture: FileMapCapture): FileMapCapture {
  const files = new Map<string, FileFingerprint>();
  for (const [key, file] of capture.files.entries()) {
    files.set(key, {
      absolutePath: file.absolutePath,
      relativePath: file.relativePath,
      size: file.size,
      mtimeMs: file.mtimeMs,
      fingerprint: file.fingerprint,
      tracked: false,
      baselineKind: 'none',
    });
  }
  return { files, truncated: capture.truncated };
}

/**
 * A capped walk captures command-addressed paths first. A cached capture from
 * another command is only reusable if every existing, in-scope hint is a file
 * it already contains; otherwise the fresh walk must prioritize it.
 */
function cachedCaptureCoversHints(capture: FileMapCapture, root: string, hints: string[]): boolean {
  for (const hint of hints) {
    const absolute = path.resolve(hint);
    if (!isInside(root, absolute) || excludedFilePath(path.relative(root, absolute))) continue;
    if (capture.files.has(compareKey(absolute))) continue;
    if (!fs.existsSync(absolute)) continue;
    return false;
  }
  return true;
}

export class TerminalWorkspaceTracker {
  readonly workspacePath: string;
  readonly cwd: string;
  readonly runId?: string;
  readonly command?: string;
  private readonly gitRoot: string | null;
  private readonly baselineHead: string;
  private readonly baselineStatus: Set<string>;
  private readonly commandPathHints: string[];
  /** Workspace-root folders left out of both the before- and after-walk (see managedWorkspaceRootDirs). */
  private managedRoots: string[] = [];
  private readonly missingBaselines = new Map<string, FileFingerprint>();
  private readonly baseline: FileMapCapture;
  private finalized = false;
  private afterCapture: FileMapCapture | null = null;
  private readonly startedAtMs = Date.now();

  /** True when the tracked scope is a Git work tree (baselines come from Git, not the cache). */
  get isGit(): boolean { return Boolean(this.gitRoot); }
  /** Physical file map captured at begin (reusable as a later baseline when nothing changed). */
  get baselineCapture(): FileMapCapture { return this.baseline; }
  /** Physical file map captured by finalize's after-walk, if one ran. */
  get finalCapture(): FileMapCapture | null { return this.afterCapture; }

  constructor(input: TerminalWorkspaceTrackerInput, fast: TerminalTrackerFastPath = {}) {
    this.workspacePath = path.resolve(String(input.workspacePath || process.cwd()));
    const rawCwd = String(input.cwd || '').trim();
    this.cwd = path.resolve(path.isAbsolute(rawCwd) ? rawCwd : path.join(this.workspacePath, rawCwd || '.'));
    this.runId = input.runId;
    this.command = input.command;
    this.commandPathHints = commandPathHints(this.command, this.cwd, this.workspacePath);
    this.gitRoot = fast.gitRoot !== undefined ? fast.gitRoot : findGitRoot(this.workspacePath);
    const state = this.gitRoot ? gitWorkspaceState(this.gitRoot) : null;
    this.baselineHead = state?.head ?? '';
    const baselineStatus = state?.paths ?? new Set<string>();
    this.baselineStatus = baselineStatus;
    if (this.gitRoot) {
      ensurePrometheusHistoryExcluded(this.gitRoot);
      this.baseline = captureGitFiles(this.workspacePath, this.gitRoot, this.baselineHead, baselineStatus, this.commandPathHints);
    } else {
      const managedRoots = this.managedRoots = managedWorkspaceRootDirs(this.workspacePath);
      const reusable = fast.baseline && cachedCaptureCoversHints(fast.baseline, this.workspacePath, this.commandPathHints)
        ? cloneCapture(fast.baseline)
        : null;
      // Nothing changed since the previous baseline (watcher generation is the
      // same), so its whole-workspace snapshot is still an exact before-image.
      // Copying the workspace again for every read-only command (tests, lint,
      // `node --check`) only grew .prometheus/history.
      const priorRoot = reusable && fast.baseline ? reusableRootSnapshot(fast.baseline, this.workspacePath) : null;
      const capture = reusable || captureDirectoryFiles(this.workspacePath, '', this.commandPathHints, managedRoots);
      const capturedBytes = Array.from(capture.files.values()).reduce((sum, file) => sum + file.size, 0);
      const verified = !reusable && fast.previous
        ? recheckPreviousSnapshot(fast.previous, capture, this.workspacePath, managedRoots)
        : null;
      const rootSnapshot = priorRoot || verified || (!capture.truncated && capturedBytes <= MAX_TOTAL_BYTES
        ? createWorkspaceSnapshot({
            workspacePath: this.workspacePath,
            targetPath: this.workspacePath,
            displayPath: '.',
            operation: 'terminal_baseline',
            excludeRelativeRoots: managedRoots,
          })
        : null);
      if (rootSnapshot) {
        const priorFiles = priorRoot ? fast.baseline!.files : null;
        for (const [key, file] of capture.files.entries()) {
          const prior = priorFiles?.get(key);
          if (prior?.baselineSnapshot) {
            file.baselineKind = prior.baselineKind;
            file.baselineId = prior.baselineId;
            file.baselineSnapshot = prior.baselineSnapshot;
            continue;
          }
          if (isUnderRoots(file.relativePath, managedRoots)) {
            // Command-named file inside a managed root: the root snapshot leaves
            // that folder out, so keep this one file's own before-image.
            if (file.size > MAX_TOTAL_BYTES) continue;
            const snapshot = createWorkspaceSnapshot({
              workspacePath: this.workspacePath,
              targetPath: file.absolutePath,
              displayPath: file.relativePath,
              operation: 'terminal_baseline',
            });
            if (snapshot) {
              file.baselineKind = 'turn-snapshot';
              file.baselineId = snapshot.id;
              file.baselineSnapshot = snapshot;
            }
            continue;
          }
          file.baselineKind = 'turn-snapshot';
          file.baselineId = rootSnapshot.id;
          file.baselineSnapshot = rootSnapshot;
        }
      } else {
        // A capped root walk is not safe as one restore/diff source. Keep
        // before-images for command-addressed files only; taking thousands of
        // snapshots for unrelated files both slows the turn and makes the
        // resulting checkpoint noisy.
        for (const file of capture.files.values()) {
          if (!this.commandPathHints.includes(compareKey(file.absolutePath))) continue;
          if (file.size > MAX_DIFF_BYTES) continue;
          const snapshot = createWorkspaceSnapshot({
            workspacePath: this.workspacePath,
            targetPath: file.absolutePath,
            displayPath: file.relativePath,
            operation: 'terminal_baseline',
          });
          if (snapshot) {
            file.baselineKind = 'turn-snapshot';
            file.baselineId = snapshot.id;
            file.baselineSnapshot = snapshot;
          }
        }
      }
      this.baseline = capture;
      if (rootSnapshot) {
        // The root snapshot is not attached to an individual file, so keep it
        // on a synthetic entry solely for result metadata and diff lookup.
        this.baselineSnapshot = rootSnapshot;
      }
    }

    // A command can create a file that did not exist in the baseline. Keep a
    // missing snapshot for each explicit target so Undo can remove it again.
    // A complete root snapshot already contains this information.
    // The root snapshot leaves managed roots out, so hinted paths there still
    // need their own missing-file snapshot.
    if (!this.baselineSnapshot || this.managedRoots.length) {
      for (const hint of this.commandPathHints) {
        if (fs.existsSync(hint) || excludedFilePath(path.relative(this.workspacePath, hint))) continue;
        if (this.baselineSnapshot && !isUnderRoots(path.relative(this.workspacePath, hint), this.managedRoots)) continue;
        const snapshot = createWorkspaceSnapshot({
          workspacePath: this.workspacePath,
          targetPath: hint,
          displayPath: displayPath(this.workspacePath, hint),
          operation: 'terminal_baseline',
        });
        if (!snapshot) continue;
        this.missingBaselines.set(compareKey(hint), {
          absolutePath: hint,
          relativePath: displayPath(this.workspacePath, hint),
          size: 0,
          mtimeMs: 0,
          fingerprint: `missing:${compareKey(hint)}`,
          tracked: Boolean(this.gitRoot),
          baselineKind: 'turn-snapshot',
          baselineId: snapshot.id,
          baselineSnapshot: snapshot,
        });
      }
    }
  }

  private baselineSnapshot?: WorkspaceSnapshotRecord;

  /**
   * A file that was clean at begin was not fingerprinted. If it shows up as
   * dirty (or changed by a commit) afterwards, its true baseline is the HEAD
   * blob at begin, so add that entry with a content fingerprint compatible
   * with fileFingerprint() (keeps rename pairing and no-op detection exact).
   */
  private synthesizeHeadBaselines(candidates: Set<string>, cache: Map<string, Buffer>): void {
    const root = this.gitRoot;
    if (!root || !this.baselineHead) return;
    const needed: string[] = [];
    for (const relativeToGit of candidates) {
      const absolute = path.resolve(root, relativeToGit);
      const key = compareKey(absolute);
      if (this.baseline.files.has(key) || this.missingBaselines.has(key)) continue;
      if (!isInside(this.workspacePath, absolute) || excludedFilePath(path.relative(this.workspacePath, absolute))) continue;
      needed.push(normalizeRelative(relativeToGit));
    }
    let remaining = MAX_HASH_BYTES;
    visitHeadBlobs(root, this.baselineHead, needed, MAX_DIFF_BYTES, file => readGitHeadContent(root, this.baselineHead, file), (file, content) => {
      const absolute = path.resolve(root, file);
      const key = compareKey(absolute);
      if (content.length <= remaining) {
        cache.set(key, Buffer.from(content));
        remaining -= content.length;
      }
      this.baseline.files.set(key, {
        absolutePath: absolute,
        relativePath: normalizeRelative(path.relative(this.workspacePath, absolute)),
        size: content.length,
        mtimeMs: 0,
        fingerprint: content.length <= MAX_HASH_BYTES
          ? `full:${content.length}:${hashBuffer(content)}`
          : `head:${content.length}:${hashBuffer(content)}`,
        tracked: true,
        baselineKind: 'git-head',
      });
    });
  }

  /**
   * `unchanged: true` is only valid when a workspace watcher proved (behind a
   * barrier) that no non-excluded file under the scope changed since begin.
   */
  finalize(options: { unchanged?: boolean } = {}): TerminalWorkspaceChangeResult {
    // The watcher already confirmed the same capture. Comparing it with
    // itself cannot produce changes or undo references.
    if (this.finalized || options.unchanged) {
      const truncated = !this.finalized && this.baseline.truncated;
      this.finalized = true;
      return {
        ...(this.runId ? { runId: this.runId } : {}),
        workspacePath: this.workspacePath,
        workspaceChanges: [],
        workspaceSnapshots: [],
        workspaceChangeSource: 'terminal',
        ...(truncated ? { truncated: true } : {}),
      };
    }
    this.finalized = true;
    const headContents = new Map<string, Buffer>();
    let after: FileMapCapture;
    if (this.gitRoot) {
      const { paths: afterStatus, head: headNow } = gitWorkspaceState(this.gitRoot);
      const candidates = new Set<string>([
        ...this.baselineStatus,
        ...afterStatus,
        ...gitChangedSince(this.gitRoot, this.baselineHead, headNow),
      ]);
      after = captureGitFiles(this.workspacePath, this.gitRoot, this.baselineHead, new Set<string>(), this.commandPathHints, candidates);
      this.synthesizeHeadBaselines(candidates, headContents);
    } else {
      // Files under managed roots that the baseline captured explicitly (a
      // hinted skill file, possibly from a reused earlier baseline) must be
      // re-captured too, or the comparison reports them as deleted.
      const managedKnown = this.managedRoots.length
        ? Array.from(this.baseline.files.values()).filter((file) => isUnderRoots(file.relativePath, this.managedRoots)).map((file) => file.absolutePath)
        : [];
      after = captureDirectoryFiles(this.workspacePath, '', [...this.commandPathHints, ...managedKnown], this.managedRoots);
    }
    this.afterCapture = after;
    // Pair and order everything, but never spawn Git to preview discarded rows.
    const changes = new Map<string, PendingChange>();
    const add = (before: FileFingerprint | undefined, after: FileFingerprint | undefined, status: TerminalWorkspaceChangeStatus, oldPath?: string) => {
      const file = after || before!;
      const current = file.absolutePath;
      changes.set(compareKey(current), { before, after, path: current, displayPath: displayPath(this.workspacePath, current), status, oldPath });
    };
    const beforeByFingerprint = new Map<string, FileFingerprint[]>();
    const afterByFingerprint = new Map<string, FileFingerprint[]>();
    for (const file of this.baseline.files.values()) {
      const list = beforeByFingerprint.get(file.fingerprint) || [];
      list.push(file);
      beforeByFingerprint.set(file.fingerprint, list);
    }
    for (const file of after.files.values()) {
      const list = afterByFingerprint.get(file.fingerprint) || [];
      list.push(file);
      afterByFingerprint.set(file.fingerprint, list);
    }

    const removed = new Map<string, FileFingerprint>();
    const added = new Map<string, FileFingerprint>();
    // A capped walk (MAX_FILES / MAX_TOTAL_BYTES) only sees a prefix of a large
    // workspace, and that prefix shifts when unrelated files appear or vanish
    // earlier in walk order. Membership in one capture but not the other is
    // then not evidence of a change: a file that fell out of the after-walk
    // must really be gone to count as deleted, and a file that was outside a
    // truncated baseline must have been written during the command (or be a
    // command target) to count as added. Without this, truncated workspaces
    // reported thousands of phantom deletes/adds (e.g. old Brain
    // activity-package parts) for commands that never touched them.
    const hintKeys = new Set(this.commandPathHints.map((hint) => compareKey(hint)));
    for (const [key, file] of this.baseline.files.entries()) {
      if (after.files.has(key)) continue;
      if (after.truncated && fs.existsSync(file.absolutePath)) continue;
      removed.set(key, file);
    }
    for (const [key, file] of after.files.entries()) {
      if (this.baseline.files.has(key)) continue;
      if (this.baseline.truncated
        && !hintKeys.has(key)
        && !this.missingBaselines.has(key)
        && file.mtimeMs < this.startedAtMs - TRUNCATED_ADD_MTIME_SLACK_MS) continue;
      added.set(key, file);
    }
    const pairedRemoved = new Set<string>();
    const pairedAdded = new Set<string>();
    for (const [fingerprint, oldFiles] of beforeByFingerprint.entries()) {
      const newFiles = afterByFingerprint.get(fingerprint) || [];
      const oldOnly = oldFiles.filter((file) => removed.has(compareKey(file.absolutePath)));
      const newOnly = newFiles.filter((file) => added.has(compareKey(file.absolutePath)));
      const count = Math.min(oldOnly.length, newOnly.length);
      for (let index = 0; index < count; index += 1) {
        const beforeFile = oldOnly[index];
        const afterFile = newOnly[index];
        pairedRemoved.add(compareKey(beforeFile.absolutePath));
        pairedAdded.add(compareKey(afterFile.absolutePath));
        add(beforeFile, afterFile, 'renamed', beforeFile.absolutePath);
      }
    }

    for (const [key, beforeFile] of this.baseline.files.entries()) {
      const afterFile = after.files.get(key);
      if (!afterFile || beforeFile.fingerprint === afterFile.fingerprint || pairedRemoved.has(key)) continue;
      add(beforeFile, afterFile, 'modified');
    }
    for (const [key, file] of added.entries()) {
      if (pairedAdded.has(key)) continue;
      add(this.missingBaselines.get(key), file, 'added');
    }
    for (const [key, file] of removed.entries()) {
      if (pairedRemoved.has(key)) continue;
      add(file, undefined, 'deleted');
    }

    // After a fresh walk, keep only a candidate for a complete,
    // unchanged directory without separately snapshotted managed files.
    if (this.baselineSnapshot && !changes.size && !this.baseline.truncated &&
        !after.truncated && this.baseline.files.size === after.files.size &&
        Array.from(this.baseline.files.values()).every(file => file.baselineSnapshot === this.baselineSnapshot &&
          after.files.get(compareKey(file.absolutePath))?.relativePath === file.relativePath)) {
      after.snapshotCandidate = this.baselineSnapshot;
    }

    const snapshots = [
      ...(this.baselineSnapshot ? [toSnapshotRef(this.baselineSnapshot)] : []),
      ...uniqueSnapshots(Array.from(this.baseline.files.values())),
      ...uniqueSnapshots(Array.from(this.missingBaselines.values())),
    ].filter((value): value is WorkspaceSnapshotRef => Boolean(value));
    const dedupedSnapshots = Array.from(new Map(snapshots.map((ref) => [ref.id, ref])).values());
    const dedupedChanges = Array.from(changes.values()).sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    const reportedChanges = this.previewChanges(dedupedChanges.slice(0, MAX_REPORTED_CHANGES), headContents);
    const touched = new Set(reportedChanges.flatMap(c => [c.path, ...(c.oldPath ? [c.oldPath] : [])]).map(compareKey));
    // Never re-read a terminal result to decide what the command produced. Its after-scan
    // observed individual files, not a full directory restore scope or a partial hash.
    const undoRefs = dedupedSnapshots.flatMap(ref => {
      if (!touched.size || !ref.targetPath) return [];
      if (ref.kind === 'directory') return [{ ...ref, postState: '' }];
      const key = compareKey(ref.targetPath);
      if (!touched.has(key)) return [];
      const file = after.files.get(key);
      const digest = file?.fingerprint.match(/^full:\d+:([a-f0-9]{64})$/)?.[1];
      const observed = file ? digest && JSON.stringify(['', 'file']) + digest : JSON.stringify(['', 'missing']);
      const postState = observed && !after.truncated && !this.baseline.truncated ? createHash('sha256').update(observed).digest('hex') : '';
      return [{ ...ref, postState }];
    });
    return {
      ...(this.runId ? { runId: this.runId } : {}),
      workspacePath: this.workspacePath,
      workspaceChanges: reportedChanges,
      workspaceSnapshots: undoRefs,
      workspaceChangeSource: 'terminal',
      ...(this.baseline.truncated || after.truncated || dedupedChanges.length > reportedChanges.length ? { truncated: true } : {}),
    };
  }

  private previewChanges(rows: PendingChange[], cache: Map<string, Buffer>): TerminalWorkspaceChange[] {
    const result: TerminalWorkspaceChange[] = [];
    const root = this.gitRoot;
    for (let start = 0; start < rows.length;) {
      let bytes = 0, end = start;
      while (end < rows.length && bytes < 3 * 1024 * 1024) {
        const { before, after } = rows[end++];
        bytes += (before?.size || 0) + (after?.size || 0);
      }
      const group = rows.slice(start, end);
      start = end;
      const uncached = new Map<string, Buffer>();
      if (root) {
        const paths = group.flatMap(({ before }) => before?.baselineKind === 'git-head' && !cache.has(compareKey(before.absolutePath))
          ? [normalizeRelative(path.relative(root, before.absolutePath))] : []);
        visitHeadBlobs(root, this.baselineHead, paths, MAX_DIFF_BYTES, file => readGitHeadContent(root, this.baselineHead, file),
          (file, data) => uncached.set(compareKey(path.resolve(root, file)), data));
      }
      const pairs: DiffInput[] = [];
      const indices = group.map(({ before, after, displayPath: display }) => {
        const a = !before ? null : before.baselineSnapshot?.kind === 'directory'
          ? readDirectorySnapshotContent(before.baselineSnapshot, before.absolutePath)
          : before.baselineSnapshot ? readSnapshotContent(before.baselineSnapshot, before.absolutePath)
          : root && before.baselineKind === 'git-head' ? cache.get(compareKey(before.absolutePath)) || uncached.get(compareKey(before.absolutePath)) || null
          : readFileContent(before.absolutePath);
        const b = after ? readFileContent(after.absolutePath) : null;
        if (isBinary(a, b)) return -1;
        if ((a || Buffer.alloc(0)).equals(b || Buffer.alloc(0))) return -2;
        return pairs.push({ display, before: a, after: b }) - 1;
      });
      const diffs = batchDiffs(pairs, MAX_DIFF_BYTES);
      group.forEach(({ before, status, path, displayPath, oldPath }, i) => {
        const index = indices[i], pair = pairs[index];
        const diff = index === -1 ? '' : index === -2 ? '\n' : diffs.get(index) ?? makeDiff(displayPath, pair.before, pair.after);
        const stats = diffStats(diff);
        result.push({ path, displayPath, status, insertions: stats.insertions, deletions: stats.deletions,
          ...(oldPath && status === 'renamed' ? { oldPath } : {}),
          ...(diff ? { diffPreview: diff.slice(0, MAX_DIFF_PREVIEW) } : {}),
          ...(index === -1 || stats.binary ? { binary: true } : {}),
          baselineKind: before?.baselineKind || 'none', ...(before?.baselineId ? { baselineId: before.baselineId } : {}),
        });
      });
    }
    return result;
  }
}

export function createTerminalWorkspaceTracker(input: TerminalWorkspaceTrackerInput, fast: TerminalTrackerFastPath = {}): TerminalWorkspaceTracker | null {
  try {
    const workspacePath = path.resolve(String(input.workspacePath || '').trim() || process.cwd());
    if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) return null;
    return new TerminalWorkspaceTracker({ ...input, workspacePath }, fast);
  } catch (error: any) {
    console.warn('[terminal-change-tracker] baseline capture skipped:', error?.message || error);
    return null;
  }
}
