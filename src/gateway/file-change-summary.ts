import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import { snapshotPayload } from '../workspace-history-pack';
import path from 'path';
import { lockFreeGitReadOptions } from '../runtime/git-read';

export type TurnFileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type TurnFileChange = {
  path: string;
  displayPath: string;
  status: TurnFileChangeStatus;
  insertions: number;
  deletions: number;
  oldPath?: string;
  diffPreview?: string;
  binary?: boolean;
  // git-commit: the change was committed during the turn; baselineId is the
  // revision the turn started from (parent of its first commit to the file).
  baselineKind?: 'git-head' | 'turn-snapshot' | 'git-index' | 'git-commit' | 'none';
  baselineId?: string;
};

export type CollectTurnFileChangesOptions = {
  /** When the turn started (ms). Lets files committed during the turn keep their diff. */
  sinceMs?: number;
};

export type TurnFileChanges = {
  summary: {
    fileCount: number;
    insertions: number;
    deletions: number;
  };
  files: TurnFileChange[];
  generatedAt: number;
};

const FILE_MUTATION_TOOL_NAMES = new Set([
  'create_file',
  'write_file',
  'append_file',
  'replace_lines',
  'insert_after',
  'delete_lines',
  'find_replace',
  'rename_file',
  'delete_file',
  'copy_file',
  'move_file',
  'copy_directory',
  'move_directory',
  'apply_patch',
  // workspace_edit action:"patchset" runs under this name.
  'apply_workspace_patchset',
  'write_source',
  'find_replace_source',
  'replace_lines_source',
  'insert_after_source',
  'delete_lines_source',
  'delete_source',
  'write_webui_source',
  'find_replace_webui_source',
  'replace_lines_webui_source',
  'insert_after_webui_source',
  'delete_lines_webui_source',
  'delete_webui_source',
  'write_prom_file',
  'find_replace_prom',
  'replace_lines_prom',
  'insert_after_prom',
  'delete_lines_prom',
  'delete_prom_file',
  'skill_manifest_write',
  'skill_update_metadata',
  'skill_resource_write',
  'skill_resource_delete',
  'prom_apply_dev_changes',
]);

// Unified workspace_edit wrapper: only these actions change files.
const WORKSPACE_EDIT_MUTATING_ACTIONS = new Set([
  'create', 'write', 'append', 'find_replace', 'replace_lines', 'insert_after', 'delete_lines',
  'delete_file', 'move', 'copy', 'move_directory', 'copy_directory', 'patchset', 'apply_patch',
]);

function isWorkspaceEditMutation(toolName: string, args: any): boolean {
  if (toolName !== 'workspace_edit') return false;
  const action = String(args?.action || '').trim().toLowerCase();
  if (!action || !WORKSPACE_EDIT_MUTATING_ACTIONS.has(action)) return false;
  if (args?.dry_run === true || args?.check === true) return false;
  return true;
}

function isTurnFileMutationTool(toolName: string, args?: any): boolean {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (name === 'workspace_edit') return args === undefined ? true : isWorkspaceEditMutation(name, args);
  if (FILE_MUTATION_TOOL_NAMES.has(name)) return true;
  if (/^(write|delete|find_replace|replace_lines|insert_after)_/.test(name) && /(source|webui|prom|file)$/.test(name)) return true;
  return false;
}

function normalizeDisplayPath(filePath: string, workspacePath: string): string {
  const value = String(filePath || '').trim();
  if (!value) return '';
  try {
    const abs = path.isAbsolute(value) ? path.resolve(value) : path.resolve(workspacePath, value);
    const rel = path.relative(workspacePath, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    return abs.replace(/\\/g, '/');
  } catch {
    return value.replace(/\\/g, '/');
  }
}

function resolveTurnFilePath(rawPath: any, workspacePath: string): string {
  const value = String(rawPath || '').trim();
  if (!value || value === '.' || value === '/dev/null') return '';
  try {
    return path.resolve(path.isAbsolute(value) ? value : path.join(workspacePath, value));
  } catch {
    return '';
  }
}

function expandRawPathCandidates(rawPath: any, toolName: string, args: any): string[] {
  const raw = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!raw) return [];
  const out = new Set<string>([raw]);
  const surfaces = Array.isArray(args?.changed_surfaces)
    ? args.changed_surfaces.map((surface: any) => String(surface || '').trim().toLowerCase())
    : [];
  const isDevApply = toolName === 'prom_apply_dev_changes';
  const isMobileish = surfaces.includes('mobile') || /^src\/mobile\//i.test(raw) || /^mobile\//i.test(raw);
  if (isMobileish && /^src\/mobile\//i.test(raw)) out.add(`web-ui/${raw}`);
  if (isMobileish && /^mobile\//i.test(raw)) out.add(`web-ui/src/${raw}`);
  if (isDevApply && /^src\/(pages|styles|components|mobile|utils|app\.js|ws\.js)/i.test(raw)) out.add(`web-ui/${raw}`);
  return Array.from(out);
}

function extractPatchTargetPaths(patchText: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of String(patchText || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith('diff --git ')) {
      const parts = line.split(/\s+/).slice(2, 4).map((part) => part.replace(/^"|"$/g, ''));
      for (let item of parts) {
        if (item.startsWith('a/') || item.startsWith('b/')) item = item.slice(2);
        if (item && item !== '/dev/null') paths.add(item);
      }
    } else if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      let item = line.slice(4).trim().replace(/^"|"$/g, '').split(/\s+/)[0] || '';
      if (item.startsWith('a/') || item.startsWith('b/')) item = item.slice(2);
      if (item && item !== '/dev/null') paths.add(item);
    } else if (line.startsWith('rename from ')) {
      paths.add(line.slice('rename from '.length).trim());
    } else if (line.startsWith('rename to ')) {
      paths.add(line.slice('rename to '.length).trim());
    }
  }
  return Array.from(paths);
}

function collectCandidatePathsFromArgs(toolName: string, args: any, workspacePath: string): string[] {
  const candidates: any[] = [];
  const safeArgs = args && typeof args === 'object' ? args : {};
  for (const key of [
    'path', 'file', 'filename', 'name', 'target', 'target_path', 'targetPath',
    'old_path', 'oldPath', 'new_path', 'newPath', 'source', 'destination',
    'files', 'allowedFiles', 'affected_files', 'affectedFiles', 'changed_files', 'changedFiles',
  ]) {
    if (safeArgs[key] != null) candidates.push(safeArgs[key]);
  }
  if (toolName.includes('webui_source')) {
    candidates.push(...candidates.map((item) => {
      const s = String(item || '').trim();
      return s && !/^web-ui[\\/]/i.test(s) ? path.join('web-ui', s) : s;
    }));
  } else if (/_source$/.test(toolName) && !toolName.includes('webui')) {
    candidates.push(...candidates.map((item) => {
      const s = String(item || '').trim();
      return s && !/^src[\\/]/i.test(s) ? path.join('src', s) : s;
    }));
  }
  if (Array.isArray(safeArgs.edits)) {
    for (const edit of safeArgs.edits) {
      if (edit && typeof edit === 'object') {
        for (const key of ['path', 'file', 'filename']) if (edit[key] != null) candidates.push(edit[key]);
      }
    }
  }
  if ((toolName === 'apply_patch' || toolName === 'workspace_edit') && typeof safeArgs.patch === 'string') {
    candidates.push(...extractPatchTargetPaths(safeArgs.patch));
  }
  return Array.from(new Set(
    candidates
      .flatMap((item) => Array.isArray(item) ? item : [item])
      .flatMap((item) => expandRawPathCandidates(item, toolName, safeArgs))
      .map((item) => resolveTurnFilePath(item, workspacePath))
      .filter(Boolean),
  ));
}

export function extractTouchedFilesFromToolResult(result: any, workspacePath: string): string[] {
  const toolName = String(result?.name || result?.toolName || '').trim();
  if (!isTurnFileMutationTool(toolName, result?.args ?? {})) return [];
  if (result?.error === true) return [];
  return collectCandidatePathsFromArgs(toolName, result?.args, workspacePath);
}

function isInsideWorkspace(workspacePath: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(workspacePath), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function extractExplicitTerminalChangesFromToolResult(result: any, workspacePath: string): TurnFileChange[] {
  const changes: TurnFileChange[] = [];
  const sources = [result?.extra, result?.data, result]
    .filter((source) => source && typeof source === 'object');
  for (const source of sources) {
    const rawChanges = source.workspaceChanges || source.workspace_changes;
    if (!Array.isArray(rawChanges)) continue;
    // Accept changes inside the scope the tracker actually watched (a repo the
    // command ran in) as well as the turn workspace.
    const trackedScope = String(source.workspacePath || '').trim();
    const inScope = (candidate: string) => isInsideWorkspace(workspacePath, candidate)
      || Boolean(trackedScope && isInsideWorkspace(trackedScope, candidate));
    for (const raw of rawChanges) {
      if (!raw || typeof raw !== 'object') continue;
      const absolute = resolveTurnFilePath(raw.path || raw.absPath || raw.file || raw.displayPath, trackedScope || workspacePath);
      if (!absolute || !inScope(absolute)) continue;
      const status = String(raw.status || 'modified').trim().toLowerCase();
      if (!['added', 'modified', 'deleted', 'renamed'].includes(status)) continue;
      const rawOldPath = String(raw.oldPath || raw.old_path || '').trim();
      const oldPath = rawOldPath ? resolveTurnFilePath(rawOldPath, trackedScope || workspacePath) : '';
      changes.push({
        path: absolute,
        displayPath: String(raw.displayPath || normalizeDisplayPath(absolute, workspacePath)).replace(/\\/g, '/'),
        status: status as TurnFileChangeStatus,
        insertions: Math.max(0, Number(raw.insertions) || 0),
        deletions: Math.max(0, Number(raw.deletions) || 0),
        ...(oldPath && inScope(oldPath) ? { oldPath } : {}),
        ...(String(raw.diffPreview || '').trim() ? { diffPreview: String(raw.diffPreview).slice(0, 12_000) } : {}),
        ...(raw.binary === true ? { binary: true } : {}),
        ...(raw.baselineKind ? { baselineKind: raw.baselineKind } : {}),
        ...(String(raw.baselineId || '').trim() ? { baselineId: String(raw.baselineId).trim() } : {}),
      });
    }
  }
  return Array.from(new Map(changes.map((change) => [path.resolve(change.path).toLowerCase(), change])).values());
}

// ── Durable per-turn file touches ────────────────────────────────────────────
// The durable runtime snapshot keeps only a short text trace (no args), so a
// restart-resumed turn could not tell which files it had edited. This compact
// list (tool name + path-only args + workspaceChanges without diff bodies)
// is persisted with the checkpoint and inherited across every restart, so the
// end-of-turn diff can cover the whole turn.
export type TurnFileTouch = { name: string; args?: Record<string, any>; extra?: { workspaceChanges?: any[] } };
const TURN_FILE_TOUCH_ARG_KEYS = [
  'action', 'path', 'file', 'filename', 'name', 'target', 'target_path', 'targetPath',
  'old_path', 'oldPath', 'new_path', 'newPath', 'source', 'destination',
  'files', 'allowedFiles', 'affected_files', 'affectedFiles', 'changed_files', 'changedFiles', 'changed_surfaces',
];
const MAX_TURN_FILE_TOUCHES = 300;

function compactTouchArgs(args: any): Record<string, any> | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const out: Record<string, any> = {};
  for (const key of TURN_FILE_TOUCH_ARG_KEYS) {
    const value = args[key];
    if (value == null) continue;
    out[key] = Array.isArray(value) ? value.slice(0, 50).map((v) => String(v).slice(0, 400)) : (typeof value === 'object' ? undefined : String(value).slice(0, 400));
    if (out[key] === undefined) delete out[key];
  }
  if (Array.isArray(args.edits)) {
    out.edits = args.edits.slice(0, 50)
      .filter((edit: any) => edit && typeof edit === 'object')
      .map((edit: any) => ({ path: String(edit.path || edit.file || edit.filename || '').slice(0, 400) }))
      .filter((edit: any) => edit.path);
  }
  if (typeof args.patch === 'string') {
    const targets = extractPatchTargetPaths(args.patch).slice(0, 50);
    if (targets.length) out.edits = [...(out.edits || []), ...targets.map((p) => ({ path: p }))];
  }
  return Object.keys(out).length ? out : undefined;
}

export function extractTurnFileTouches(entries: any[] | undefined): TurnFileTouch[] {
  const touches: TurnFileTouch[] = [];
  for (const result of synthesizeToolResultsFromProcessEntries(Array.isArray(entries) ? entries : [])) {
    if (result?.error === true) continue;
    const name = String(result?.name || '').trim();
    const rawChanges = result?.extra?.workspaceChanges || result?.extra?.workspace_changes;
    const workspaceChanges = Array.isArray(rawChanges)
      ? rawChanges.filter((c: any) => c && typeof c === 'object').slice(0, 100).map((c: any) => {
        const { diffPreview, ...rest } = c;
        return rest;
      })
      : [];
    const isMutation = isTurnFileMutationTool(name, result?.args ?? {});
    if (!isMutation && !workspaceChanges.length) continue;
    const args = isMutation ? compactTouchArgs(result?.args) : undefined;
    if (isMutation && !args) continue;
    touches.push({
      name,
      ...(args ? { args } : {}),
      ...(workspaceChanges.length ? { extra: { workspaceChanges } } : {}),
    });
  }
  return touches;
}

export function mergeTurnFileTouches(...lists: Array<TurnFileTouch[] | undefined>): TurnFileTouch[] {
  const seen = new Map<string, TurnFileTouch>();
  for (const list of lists) {
    for (const touch of Array.isArray(list) ? list : []) {
      if (!touch || typeof touch !== 'object' || !touch.name) continue;
      const key = JSON.stringify([touch.name, touch.args || null, touch.extra?.workspaceChanges?.map((c: any) => c?.path) || null]);
      if (!seen.has(key)) seen.set(key, touch);
    }
  }
  return Array.from(seen.values()).slice(-MAX_TURN_FILE_TOUCHES);
}

export function synthesizeToolResultsFromProcessEntries(entries: any[]): any[] {
  const out: any[] = [];
  const callsByStep = new Map<string, any>();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const event = String(extra.event || entry?.event || '').trim();
    const toolName = String(extra.toolName || entry?.toolName || '').trim();
    if (!toolName) continue;
    const stepKey = String(extra.stepNum || `${toolName}:${out.length}`);
    if (event === 'tool_call') {
      callsByStep.set(stepKey, { name: toolName, args: extra.args || {}, result: '', error: false });
      continue;
    }
    if (event === 'tool_result') {
      const prior = callsByStep.get(stepKey) || { name: toolName, args: extra.args || {}, result: '', error: false };
      out.push({
        ...prior,
        name: toolName,
        result: String(entry?.content || ''),
        error: extra.error === true || entry?.type === 'error',
        extra: { ...(prior.extra || {}), ...extra },
      });
      continue;
    }
    if (extra.args && isTurnFileMutationTool(toolName)) {
      out.push({ name: toolName, args: extra.args, result: String(entry?.content || ''), error: entry?.type === 'error', extra });
    }
  }
  return out;
}

function runGitText(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): string {
  const invocation = lockFreeGitReadOptions(args);
  return execFileSync('git', invocation.args, {
    cwd,
    env: invocation.env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer,
  } as any).toString();
}

function findGitRootForPath(filePath: string, workspacePath: string): string | null {
  const cwd = fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()
    ? filePath
    : (fs.existsSync(filePath) ? path.dirname(filePath) : workspacePath);
  try {
    return path.resolve(runGitText(cwd, ['rev-parse', '--show-toplevel']).trim());
  } catch {
    try {
      return path.resolve(runGitText(workspacePath, ['rev-parse', '--show-toplevel']).trim());
    } catch {
      return null;
    }
  }
}

function countTextFileLines(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 1_000_000) return 0;
    const content = fs.readFileSync(filePath, 'utf8');
    if (content.includes('\0')) return 0;
    if (!content.length) return 0;
    // A trailing newline ends the last line; it does not start another one.
    const lines = content.split(/\r?\n/).length;
    return /\r?\n$/.test(content) ? lines - 1 : lines;
  } catch {
    return 0;
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// The revision a turn started from for one file: the parent of the oldest
// commit to that file made since the turn began. Empty when the turn made no
// commit to it. A PR turn edits, commits and pushes, so by the end the working
// tree is clean and only this baseline still shows what the turn changed.
function turnBaseRevision(gitRoot: string, relPath: string, sinceMs?: number): string {
  if (!(Number(sinceMs) > 0)) return '';
  try {
    const since = Math.floor(Number(sinceMs) / 1000) - 5;
    const hashes = runGitText(gitRoot, ['log', `--since=@${since}`, '--format=%H', '--', relPath]).trim().split(/\r?\n/).filter(Boolean);
    const oldest = hashes[hashes.length - 1];
    if (!oldest) return '';
    try {
      return runGitText(gitRoot, ['rev-parse', '--verify', '--quiet', `${oldest}^`]).trim() || EMPTY_TREE;
    } catch {
      return EMPTY_TREE; // the turn made the repository's first commit
    }
  } catch {
    return '';
  }
}

function parseNumstat(output: string): { insertions: number; deletions: number; binary: boolean } {
  const parts = (output.trim().split(/\r?\n/).filter(Boolean)[0] || '').split(/\s+/);
  if (parts[0] === '-' || parts[1] === '-') return { insertions: 0, deletions: 0, binary: true };
  return { insertions: Math.max(0, Number(parts[0]) || 0), deletions: Math.max(0, Number(parts[1]) || 0), binary: false };
}

function runGitTextAsync(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const invocation = lockFreeGitReadOptions(args);
    execFile('git', invocation.args, {
      cwd, env: invocation.env, encoding: 'utf8', windowsHide: true, maxBuffer, timeout: 15_000,
    }, (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))));
  });
}

async function turnBaseRevisionAsync(gitRoot: string, relPath: string, sinceMs?: number): Promise<string> {
  if (!(Number(sinceMs) > 0)) return '';
  try {
    const since = Math.floor(Number(sinceMs) / 1000) - 5;
    const hashes = (await runGitTextAsync(gitRoot, ['log', `--since=@${since}`, '--format=%H', '--', relPath])).trim().split(/\r?\n/).filter(Boolean);
    const oldest = hashes[hashes.length - 1];
    if (!oldest) return '';
    try {
      return (await runGitTextAsync(gitRoot, ['rev-parse', '--verify', '--quiet', `${oldest}^`])).trim() || EMPTY_TREE;
    } catch {
      return EMPTY_TREE;
    }
  } catch {
    return '';
  }
}

export type TurnCommitChange = Pick<TurnFileChange, 'status' | 'insertions' | 'deletions' | 'diffPreview' | 'binary' | 'baselineKind' | 'baselineId'>;

/**
 * Non-blocking measurement of a file the turn committed (the live chat path).
 * Returns null when the turn made no commit to the file; callers then fall back
 * to their working-tree/index diff.
 */
export async function measureTurnCommitChangeAsync(gitRoot: string, relPath: string, absPath: string, sinceMs?: number): Promise<TurnCommitChange | null> {
  const base = await turnBaseRevisionAsync(gitRoot, relPath, sinceMs);
  if (!base) return null;
  let stats = { insertions: 0, deletions: 0, binary: false };
  let diffPreview = '';
  try { stats = parseNumstat(await runGitTextAsync(gitRoot, ['diff-index', '--numstat', base, '--', relPath])); } catch {}
  try { diffPreview = (await runGitTextAsync(gitRoot, ['diff-index', '-p', '--unified=2', base, '--', relPath], 512 * 1024)).slice(0, 12000); } catch {}
  let existedAtBase = false;
  if (base !== EMPTY_TREE) {
    try { await runGitTextAsync(gitRoot, ['cat-file', '-e', `${base}:${relPath}`]); existedAtBase = true; } catch {}
  }
  const exists = fs.existsSync(absPath);
  const status: TurnFileChangeStatus = !exists ? 'deleted' : existedAtBase ? 'modified' : 'added';
  if (status === 'added' && !stats.insertions && !stats.binary) stats.insertions = countTextFileLines(absPath);
  return {
    status,
    insertions: stats.insertions,
    deletions: stats.deletions,
    ...(stats.binary ? { binary: true } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    baselineKind: 'git-commit',
    ...(base !== EMPTY_TREE ? { baselineId: base } : {}),
  };
}

/**
 * Line delta between a non-git file and its turn snapshot (taken before the
 * edit). Order-sensitive (shared head/tail trimmed, LCS of the middle), no
 * process spawn, size-checked before reading. `changed` is true whenever the
 * bytes differ, even when no line count moved (e.g. final newline only).
 */
const SNAPSHOT_DELTA_MAX_BYTES = 1_000_000;
const SNAPSHOT_DELTA_MAX_LCS_CELLS = 2_000_000;

// Lines in `b` that also appear in `a` in the same order (LCS length), with a
// rolling row so memory stays O(|b|). Callers bound |a|*|b|.
function commonSubsequenceLength(a: string[], b: string[]): number {
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

function multisetCommonLength(a: string[], b: string[]): number {
  const counts = new Map<string, number>();
  for (const line of a) counts.set(line, (counts.get(line) || 0) + 1);
  let common = 0;
  for (const line of b) {
    const left = counts.get(line) || 0;
    if (left > 0) { counts.set(line, left - 1); common += 1; }
  }
  return common;
}

export function snapshotLineDelta(workspacePath: string, absPath: string, snapshotId: string): { insertions: number; deletions: number; changed: boolean } | null {
  try {
    const manifestPath = path.join(workspacePath, '.prometheus', 'history', 'snapshots', String(snapshotId || ''), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest?.kind !== 'file' || manifest.capped || !manifest.contentPath) return null;
    if (path.resolve(String(manifest.targetPath || '')).toLowerCase() !== path.resolve(absPath).toLowerCase()) return null;
    manifest.contentPath = snapshotPayload(workspacePath, manifest);
    // Size check before reading: a file that grew large must not be read on the live path.
    if (fs.statSync(manifest.contentPath).size > SNAPSHOT_DELTA_MAX_BYTES || fs.statSync(absPath).size > SNAPSHOT_DELTA_MAX_BYTES) return null;
    const before = fs.readFileSync(manifest.contentPath, 'utf8');
    const after = fs.readFileSync(absPath, 'utf8');
    if (before.includes('\0') || after.includes('\0')) return null;
    const changed = before !== after;
    const lines = (text: string) => (text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []);
    const a = lines(before);
    const b = lines(after);
    // Order-sensitive: trim the shared head/tail, then LCS the changed middle.
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
    const midA = a.slice(head, a.length - tail);
    const midB = b.slice(head, b.length - tail);
    const common = midA.length * midB.length <= SNAPSHOT_DELTA_MAX_LCS_CELLS
      ? commonSubsequenceLength(midA, midB)
      : multisetCommonLength(midA, midB); // very large rewrites: approximate
    return { insertions: midB.length - common, deletions: midA.length - common, changed };
  } catch {
    return null;
  }
}

export async function inferGitStatusAsync(root: string, relPath: string): Promise<TurnFileChangeStatus> {
  try {
    const status = (await runGitTextAsync(root, ['status', '--porcelain', '--ignored', '--', relPath])).trim();
    if (/^R/.test(status)) return 'renamed';
    if (/^\?\?/.test(status) || /^!!/.test(status) || /^A/.test(status)) return 'added';
    if (/^D|^.D/.test(status)) return 'deleted';
  } catch {}
  return 'modified';
}

export { countTextFileLines };

function inferGitStatus(root: string, relPath: string, absPath: string): TurnFileChangeStatus {
  try {
    const status = runGitText(root, ['status', '--porcelain', '--ignored', '--', relPath]).trim();
    if (/^R/.test(status)) return 'renamed';
    // Ignored files (e.g. .pr/ scratch) have no git baseline: count them like new files.
    if (/^\?\?/.test(status) || /^!!/.test(status) || /^A/.test(status)) return 'added';
    if (/^D|^.D/.test(status)) return 'deleted';
  } catch {}
  return 'modified';
}

export function collectTurnFileChanges(toolResults: any[] | undefined, workspacePath: string, options: CollectTurnFileChangesOptions = {}): TurnFileChanges | undefined {
  const explicit = Array.from(new Map(
    (Array.isArray(toolResults) ? toolResults : [])
      .flatMap((result) => extractExplicitTerminalChangesFromToolResult(result, workspacePath))
      .map((change) => [path.resolve(change.path).toLowerCase(), change] as const),
  ).values());
  const touched = Array.from(new Set(
    (Array.isArray(toolResults) ? toolResults : [])
      .flatMap((result) => extractTouchedFilesFromToolResult(result, workspacePath)),
  )).filter((filePath) => !explicit.some((change) => path.resolve(change.path).toLowerCase() === path.resolve(filePath).toLowerCase()));
  if (!touched.length && !explicit.length) return undefined;

  const changes: TurnFileChange[] = [];
  for (const absPath of touched.slice(0, 80)) {
    const gitRoot = findGitRootForPath(absPath, workspacePath);
    let insertions = 0;
    let deletions = 0;
    let status: TurnFileChangeStatus = fs.existsSync(absPath) ? 'modified' : 'deleted';
    let diffPreview = '';
    let binary = false;
    let baselineKind: TurnFileChange['baselineKind'];
    let baselineId = '';

    if (gitRoot) {
      const relPath = path.relative(gitRoot, absPath).replace(/\\/g, '/');
      const base = turnBaseRevision(gitRoot, relPath, options.sinceMs);
      if (base) {
        // Committed during this turn: base tree vs working tree covers the
        // commits plus anything staged or unstaged on top of them.
        // Plumbing (diff-index) never writes .git/index; porcelain diff does.
        try { ({ insertions, deletions, binary } = parseNumstat(runGitText(gitRoot, ['diff-index', '--numstat', base, '--', relPath]))); } catch {}
        try { diffPreview = runGitText(gitRoot, ['diff-index', '-p', '--unified=2', base, '--', relPath], 512 * 1024).slice(0, 12000); } catch {}
        let existedAtBase = false;
        if (base !== EMPTY_TREE) {
          try { runGitText(gitRoot, ['cat-file', '-e', `${base}:${relPath}`]); existedAtBase = true; } catch {}
        }
        status = !fs.existsSync(absPath) ? 'deleted' : existedAtBase ? 'modified' : 'added';
        baselineKind = 'git-commit';
        baselineId = base === EMPTY_TREE ? '' : base;
      } else {
        status = inferGitStatus(gitRoot, relPath, absPath);
        try { ({ insertions, deletions, binary } = parseNumstat(runGitText(gitRoot, ['diff-files', '--numstat', '--', relPath]))); } catch {}
        try {
          diffPreview = runGitText(gitRoot, ['diff-files', '-p', '--unified=2', '--', relPath], 512 * 1024).slice(0, 12000);
        } catch {}
        if (!insertions && !deletions && !binary && !diffPreview && status !== 'added') {
          // Staged but not committed: the working tree matches the index.
          try { ({ insertions, deletions, binary } = parseNumstat(runGitText(gitRoot, ['diff-index', '--cached', '--numstat', 'HEAD', '--', relPath]))); } catch {}
          try { diffPreview = runGitText(gitRoot, ['diff-index', '--cached', '-p', '--unified=2', 'HEAD', '--', relPath], 512 * 1024).slice(0, 12000); } catch {}
          if (insertions || deletions || binary || diffPreview) baselineKind = 'git-index';
        }
      }
      if (status === 'added' && insertions === 0 && deletions === 0 && fs.existsSync(absPath)) {
        insertions = countTextFileLines(absPath);
      }
    } else if (fs.existsSync(absPath)) {
      insertions = countTextFileLines(absPath);
      status = 'added';
    }

    if (!fs.existsSync(absPath) && status !== 'deleted') continue;
    if (status === 'deleted' && insertions === 0 && deletions === 0 && !binary && !diffPreview) continue;
    if (insertions === 0 && deletions === 0 && !binary && status === 'modified' && !diffPreview) continue;
    changes.push({
      path: absPath,
      displayPath: normalizeDisplayPath(absPath, workspacePath),
      status,
      insertions,
      deletions,
      diffPreview: diffPreview || undefined,
      binary: binary || undefined,
      ...(baselineKind ? { baselineKind } : {}),
      ...(baselineId ? { baselineId } : {}),
    });
  }

  const allChanges = Array.from(new Map(
    [...explicit, ...changes]
      .map((change) => [path.resolve(change.path).toLowerCase(), change] as const),
  ).values());
  if (!allChanges.length) return undefined;
  const insertions = allChanges.reduce((sum, file) => sum + Math.max(0, Number(file.insertions) || 0), 0);
  const deletions = allChanges.reduce((sum, file) => sum + Math.max(0, Number(file.deletions) || 0), 0);
  return {
    summary: {
      fileCount: allChanges.length,
      insertions,
      deletions,
    },
    files: allChanges.sort((a, b) => a.displayPath.localeCompare(b.displayPath)),
    generatedAt: Date.now(),
  };
}

export function collectTurnFileChangesFromProcessEntries(entries: any[] | undefined, workspacePath: string, options: CollectTurnFileChangesOptions = {}): TurnFileChanges | undefined {
  const toolResults = synthesizeToolResultsFromProcessEntries(Array.isArray(entries) ? entries : []);
  return collectTurnFileChanges(toolResults, workspacePath, options);
}

/**
 * Absolute paths a finished turn's file tools touched, from its saved process
 * entries. No git work: used only to discover which repository an older turn
 * (recorded before its commits were diffable) worked in.
 */
export function touchedPathsFromProcessEntries(entries: any[] | undefined, workspacePath: string): string[] {
  const out = new Set<string>();
  for (const result of synthesizeToolResultsFromProcessEntries(Array.isArray(entries) ? entries : [])) {
    for (const filePath of extractTouchedFilesFromToolResult(result, workspacePath)) out.add(filePath);
    if (out.size >= 200) break;
  }
  return Array.from(out);
}
