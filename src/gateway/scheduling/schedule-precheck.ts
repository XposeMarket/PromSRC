/**
 * Run gates: deterministic checks that decide, before any model call, whether a scheduled job or a heartbeat
 * tick has work. Shared by cron-scheduler (schedules) and heartbeat-runner (heartbeats).
 *   go      -> the model runs; the gate output is passed to it as untrusted data.
 *   skipped -> no model call at all (the whole point: an idle tick costs nothing).
 *   failed  -> a crash, timeout, policy denial or bad config. Visible error, never a model call, never a silent skip.
 *
 * Kinds:
 *   command (default; stored objects without `kind`): a read-only command under the normal command policy.
 *   files: no shell, same on every OS. Workspace files matching a glob, optionally filtered by JSON fields or text.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface CommandPrecheck {
  kind?: 'command';
  command: string;
  cwd?: string;
  timeoutMs?: number;
  skipWhen: 'exit_nonzero' | 'stdout_match';
  pattern?: string;
}
export type FilesPrecheckJsonMatch = Record<string, string | number | boolean | null>;
export interface FilesPrecheck {
  kind: 'files';
  glob: string;
  when: 'any_match' | 'changed_since_last_run';
  match?: { json?: FilesPrecheckJsonMatch; text?: string };
  timeoutMs?: number;
}
export type SchedulePrecheck = CommandPrecheck | FilesPrecheck;

export const schedulePrecheckSchema = {
  type: ['object', 'null'],
  description: 'Optional run gate checked before any model call; null removes it. A skipped tick costs no model call. A crash, timeout, policy denial or bad config fails visibly and never runs the model. '
    + 'kind "files" (no shell, works on every OS): {"kind":"files","glob":"inbox/*.json","when":"any_match","match":{"json":{"status":"open"}}} runs only while a matching file exists; '
    + 'when "changed_since_last_run" runs only when a matching file appeared or changed since the last run. '
    + 'kind "command" (the default): {"command":"node check.js","skipWhen":"stdout_match","pattern":"^SKIP"} runs a read-only command; exit_nonzero treats a normal nonzero exit as skip.',
  properties: {
    kind: { type: 'string', enum: ['command', 'files'], description: 'Gate kind. Default command.' },
    command: { type: 'string', description: 'command: read-only deterministic poll command, subject to normal command policy.' },
    cwd: { type: 'string', description: 'command: optional working directory; defaults to the workspace.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 60000, description: 'Bounded gate timeout, default 10000ms.' },
    skipWhen: { type: 'string', enum: ['exit_nonzero', 'stdout_match'], description: 'command: what counts as "no work".' },
    pattern: { type: 'string', description: 'command with stdout_match: simple regex, max 256 chars; groups, alternation, backreferences and braces are not supported.' },
    glob: { type: 'string', description: 'files: workspace-relative glob. * matches inside one folder, ** across folders, ? one character; case-insensitive on every OS. Example "pr-steward/escalations/*.json".' },
    when: { type: 'string', enum: ['any_match', 'changed_since_last_run'], description: 'files: any_match (default) runs while a matching file exists; changed_since_last_run runs when one appeared or changed.' },
    match: {
      type: 'object',
      description: 'files: optional filter. {"json":{"status":"open"}} keeps JSON files whose fields (dot paths) equal these values; {"text":"TODO"} keeps files that contain the text.',
      properties: {
        json: { type: 'object', description: 'Field path -> required value (string, number, boolean or null). Up to 10 fields.' },
        text: { type: 'string', description: 'Text the file must contain (case-sensitive).' },
      },
    },
  },
};

export function isFilesPrecheck(gate: SchedulePrecheck | null | undefined): gate is FilesPrecheck {
  return !!gate && (gate as FilesPrecheck).kind === 'files';
}

/** A run gate the caller configured wrongly (an input error, HTTP 400), as opposed to a runtime fault. */
export class RunGateConfigError extends Error {}
const bad = (message: string) => new RunGateConfigError(message);

function normalizeTimeout(value: unknown): number {
  if (value === undefined || value === null) return 10000;
  if (!Number.isInteger(value) || (value as number) < 100 || (value as number) > 60000) throw bad('precheck.timeoutMs must be 100..60000');
  return value as number;
}

const JSON_MATCH_KEY = /^[A-Za-z0-9_$.-]{1,100}$/;
const FORBIDDEN_JSON_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeFilesPrecheck(v: any): FilesPrecheck {
  const glob: string = typeof v.glob === 'string' ? v.glob.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
  if (!glob || glob.length > 512 || /[\0\r\n]/.test(glob)) throw bad('precheck.glob must be a nonempty workspace-relative glob (max 512 characters)');
  if (glob.startsWith('/') || /^[a-zA-Z]:/.test(glob) || glob.split('/').some((seg) => seg === '..')) {
    throw bad('precheck.glob must stay inside the workspace (no absolute paths and no "..")');
  }
  const literalFolders = globBase(glob).prefix.length;
  if (literalFolders > FILES_MAX_DEPTH) throw bad(`precheck.glob has ${literalFolders} literal folders; the limit is ${FILES_MAX_DEPTH}, use a shorter path`);
  const when = v.when === undefined || v.when === null || v.when === '' ? 'any_match' : v.when;
  if (when !== 'any_match' && when !== 'changed_since_last_run') throw bad('precheck.when must be "any_match" or "changed_since_last_run"');
  const out: FilesPrecheck = { kind: 'files', glob, when, timeoutMs: normalizeTimeout(v.timeoutMs) };
  if (v.match !== undefined && v.match !== null) {
    if (typeof v.match !== 'object' || Array.isArray(v.match)) throw bad('precheck.match must be an object like {"json":{"status":"open"}} or {"text":"TODO"}');
    const match: NonNullable<FilesPrecheck['match']> = {};
    if (v.match.json !== undefined && v.match.json !== null) {
      const j = v.match.json;
      if (typeof j !== 'object' || Array.isArray(j)) throw bad('precheck.match.json must be an object of field -> value');
      const keys = Object.keys(j);
      if (!keys.length || keys.length > 10) throw bad('precheck.match.json needs 1 to 10 fields');
      const json: FilesPrecheckJsonMatch = {};
      for (const key of keys) {
        if (!JSON_MATCH_KEY.test(key)) throw bad(`precheck.match.json field "${key}" must be a dot path of letters, digits, _ $ . -`);
        if (key.split('.').some((seg) => FORBIDDEN_JSON_SEGMENTS.has(seg))) throw bad(`precheck.match.json field "${key}" may not use __proto__, constructor or prototype`);
        const val = j[key];
        const ok = val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val)) || (typeof val === 'string' && val.length <= 200);
        if (!ok) throw bad(`precheck.match.json value for "${key}" must be a string (max 200), number, boolean or null`);
        json[key] = val;
      }
      if (Object.keys(json).length !== keys.length) throw bad('precheck.match.json needs 1 to 10 fields');
      match.json = json;
    }
    if (v.match.text !== undefined && v.match.text !== null) {
      if (typeof v.match.text !== 'string' || !v.match.text || v.match.text.length > 512) throw bad('precheck.match.text must be 1..512 characters');
      match.text = v.match.text;
    }
    if (!match.json && match.text === undefined) throw bad('precheck.match needs "json" or "text" (or leave match out)');
    out.match = match;
  }
  return out;
}

export function normalizeSchedulePrecheck(value: unknown, kind = 'agent'): SchedulePrecheck | undefined {
  if (value == null) return undefined;
  if (kind !== 'agent') throw bad('precheck is supported only on agent jobs');
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('precheck must be an object or null');
  const raw = value as any;
  const gateKind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'command' : raw.kind;
  if (gateKind === 'files') return normalizeFilesPrecheck(raw);
  if (gateKind !== 'command') throw bad('precheck.kind must be "command" or "files"');
  const v = raw as CommandPrecheck;
  if (typeof v.command !== 'string' || !v.command.trim()) throw bad('precheck.command must be nonempty');
  if (v.command.length > 16000 || /[\r\n]/.test(v.command)) throw bad('precheck.command must be a single bounded command line');
  if (v.cwd !== undefined && (typeof v.cwd !== 'string' || !v.cwd.trim())) throw bad('precheck.cwd must be a nonempty directory');
  if (v.timeoutMs !== undefined && (!Number.isInteger(v.timeoutMs) || v.timeoutMs < 100 || v.timeoutMs > 60000)) throw bad('precheck.timeoutMs must be 100..60000');
  if (v.skipWhen !== 'exit_nonzero' && v.skipWhen !== 'stdout_match') throw bad('Invalid precheck.skipWhen');
  if (v.skipWhen === 'stdout_match') {
    if (typeof v.pattern !== 'string' || !v.pattern || v.pattern.length > 256 || /[()|{}]|\\[1-9]/.test(v.pattern)) throw bad('precheck.pattern must be a simple bounded regex (no groups/alternation/backreferences/braces)');
    try { new RegExp(v.pattern); } catch (err: any) { throw bad(`precheck.pattern is not a valid regex: ${err?.message || err}`); }
  }
  // Stored command gates keep their original shape (no `kind`), so existing jobs serialize exactly as before.
  return { command: v.command.trim(), ...(v.cwd ? { cwd: v.cwd } : {}), timeoutMs: v.timeoutMs ?? 10000, skipWhen: v.skipWhen, ...(v.pattern ? { pattern: v.pattern } : {}) };
}
export interface PrecheckCommandResult { stdout: string; exitCode: number | null; reason: string; error?: string }
export interface PrecheckOutcome { status: 'go' | 'skipped' | 'failed'; stdout: string; error?: string }
/** Pure decision for command gates. */
export async function evaluateSchedulePrecheck(precheck: SchedulePrecheck, execute: () => Promise<PrecheckCommandResult>): Promise<PrecheckOutcome> {
  try {
    if (isFilesPrecheck(precheck)) return { status: 'failed', stdout: '', error: 'evaluateSchedulePrecheck handles command gates; files gates use executeSchedulePrecheck' };
    const config = normalizeSchedulePrecheck(precheck) as CommandPrecheck;
    const result = await execute();
    const stdout = String(result.stdout || '').slice(-4000);
    if (result.reason !== 'exit' || result.exitCode === null) return { status: 'failed', stdout, error: result.error || `Precheck failed: ${result.reason}` };
    if (config.skipWhen === 'exit_nonzero' && result.exitCode !== 0) return { status: 'skipped', stdout };
    if (result.exitCode !== 0) return { status: 'failed', stdout, error: result.error || `Precheck exited ${result.exitCode}` };
    const skip = config.skipWhen === 'stdout_match' && new RegExp(config.pattern!, 'm').test(stdout);
    return { status: skip ? 'skipped' : 'go', stdout };
  } catch (error: any) { return { status: 'failed', stdout: '', error: String(error?.message || error).slice(0, 2000) }; }
}

export interface ExecutePrecheckOptions {
  deadlineAt?: number;
  /** Durable key for gates that remember the last run (files + changed_since_last_run), e.g. "schedule-<id>". */
  stateKey?: string;
  /** Asked right before a files gate saves its state; false (the gate was edited or removed meanwhile) skips the save. */
  isCurrent?: () => boolean;
}

/** Runs a gate. `workspace` is the root for files gates and the default cwd for command gates. */
export async function executeSchedulePrecheck(precheck: SchedulePrecheck, workspace: string, sessionId: string, options: ExecutePrecheckOptions = {}): Promise<PrecheckOutcome> {
  const end = options.deadlineAt;
  if (!Number.isFinite(end) || end! - Date.now() > 0x7fffffff) return runGate(precheck, workspace, sessionId, options);
  const expired: PrecheckOutcome = { status: 'failed', stdout: '', error: 'Scheduled run timed out during precheck' };
  if (Date.now() >= end!) return expired;
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && Date.now() < end!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      new Promise<PrecheckOutcome>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(expired); }, end! - Date.now()); }),
      runGate(precheck, workspace, sessionId, { ...options, isCurrent: () => current() && (options.isCurrent?.() ?? true) }, controller.signal),
    ]);
    if (!current()) { controller.abort(); return expired; }
    return result;
  } finally { clearTimeout(timer); }
}

async function runGate(precheck: SchedulePrecheck, workspace: string, sessionId: string, options: ExecutePrecheckOptions, signal?: AbortSignal): Promise<PrecheckOutcome> {
  if (isFilesPrecheck(precheck)) return executeFilesPrecheck(precheck, workspace, options.stateKey, options.isCurrent);
  const command = precheck as CommandPrecheck;
  return evaluateSchedulePrecheck(command, async () => {
    const { executeTool } = await import('../chat/chat-helpers');
    const timeoutMs = Math.min(command.timeoutMs ?? 10000, Math.max(1, (options.deadlineAt ?? Infinity) - Date.now()));
    // run_command clamps yield to >= 1s and may return [still running] for slower
    // commands; the supervisor owns the real timeout, so always wait for the exit.
    const result = await executeTool('run_command', { command: command.command, cwd: command.cwd || workspace, timeoutMs, yield_time_ms: Math.min(timeoutMs, 30000) }, workspace, signal ? { abortSignal: { get aborted() { return signal.aborted || Date.now() >= options.deadlineAt!; }, signal } } : {}, sessionId);
    // Structured supervisor evidence: never match echoed command, stderr or tool prose.
    const runId = (result as any).extra?.runId;
    if (!runId) return { stdout: '', exitCode: null, reason: 'policy_or_execution_error', error: String(result.result || 'No process receipt') };
    const { getProcessSupervisor } = await import('../process/supervisor');
    const supervisor = getProcessSupervisor();
    let guard: NodeJS.Timeout | undefined;
    const cancel = () => { supervisor.cancel(runId, 'overall_timeout'); };
    if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
    const exit = await Promise.race([
      supervisor.wait(runId),
      new Promise<null>(resolve => { guard = setTimeout(() => resolve(null), timeoutMs + 5000); }),
    ]).finally(() => { clearTimeout(guard); signal?.removeEventListener('abort', cancel); });
    if (!exit) {
      supervisor.cancel(runId, 'overall_timeout');
      return { stdout: supervisor.log(runId).stdout, exitCode: null, reason: 'timeout', error: `Precheck did not exit within ${timeoutMs}ms` };
    }
    const record = supervisor.get(runId);
    const stdout = supervisor.log(runId).stdout || exit.stdout || '';
    return { stdout, exitCode: exit.exitCode ?? record?.exitCode ?? null, reason: exit.reason || record?.terminationReason || 'unknown', error: result.error ? String(result.result) : undefined };
  });
}

// ─── files gates ──────────────────────────────────────────────────────────────

const FILES_SCAN_ENTRY_LIMIT = 5000;
const FILES_MAX_DEPTH = 12;
const FILES_READ_LIMIT_BYTES = 2 * 1024 * 1024;
const FILES_OUTPUT_LINES = 50;
const SKIP_DIRS = new Set(['node_modules', '.git']);

interface FilesGateState {
  /** path -> fingerprint of every matching file at the last go (changed_since_last_run). */
  files?: Record<string, string>;
  /** path -> fingerprint of unreadable files already reported once, so a broken file cannot wake the model forever. */
  unreadable?: Record<string, string>;
}

function gateStateDir(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getConfig } = require('../../config/config');
    return path.join(getConfig().getConfigDir(), 'run-gates');
  } catch {
    return path.join(process.cwd(), '.prometheus', 'run-gates');
  }
}
function gateStatePath(key: string): string {
  return path.join(gateStateDir(), `${key.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 160)}.json`);
}
/** Missing (or vanished mid-scan) is benign; anything else (EACCES, EPERM, EIO, ...) is a real fault. */
function isMissing(err: any): boolean {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}
/** Fingerprint maps never inherit from Object.prototype, so a file named __proto__ is an ordinary key. */
function fpMap(from?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (from) for (const k of Object.keys(from)) out[k] = from[k];
  return out;
}
function readGateState(key: string): FilesGateState {
  const file = gateStatePath(key);
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (err: any) {
    if (err?.code === 'ENOENT') return {}; // first use
    throw new Error(`could not read run gate state: ${err?.message || err}`);
  }
  const isMap = (m: unknown) => m === undefined || (!!m && typeof m === 'object' && !Array.isArray(m));
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && isMap(parsed.files) && isMap(parsed.unreadable)) return parsed;
  } catch { /* corrupt: reset below */ }
  // Corrupt state counts as first use once: it is removed, so the warning does not repeat every tick.
  console.warn(`[RunGate] gate state for "${key}" was corrupt; treating this run as the first`);
  try { fs.rmSync(file, { force: true }); } catch (err: any) { throw new Error(`could not reset corrupt run gate state: ${err?.message || err}`); }
  return {};
}
/** Atomic write; throws on failure so the caller never runs the model on state it could not save. */
function writeGateState(key: string, state: FilesGateState): void {
  const file = gateStatePath(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf-8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}
/** Removes the remembered state of a gate (job deleted, gate removed). */
export function clearRunGateState(key: string): void {
  try { fs.rmSync(gateStatePath(key), { force: true }); } catch { /* best effort */ }
}

/** Iterative wildcard match (no backtracking blowup, O(p*s)): star items span any run, other items match one via `eq`. */
function wildMatch<T>(p: ArrayLike<T>, s: ArrayLike<T>, isStar: (t: T) => boolean, eq: (pat: T, item: T) => boolean): boolean {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < s.length) {
    if (pi < p.length && isStar(p[pi])) { star = pi++; mark = si; }
    else if (pi < p.length && eq(p[pi], s[si])) { pi++; si++; }
    else if (star !== -1) { pi = star + 1; si = ++mark; }
    else return false;
  }
  while (pi < p.length && isStar(p[pi])) pi++;
  return pi === p.length;
}
const nameMatch = (pat: string, name: string) => wildMatch(pat.replace(/\*+/g, '*'), name, (c) => c === '*', (a, b) => a === '?' || a === b);

/** Case-insensitive on every OS. A whole `**` segment spans folders; `*` and `?` stay inside one name. */
export function globMatch(glob: string, relPath: string): boolean {
  return wildMatch(glob.toLowerCase().split('/'), relPath.toLowerCase().split('/'), (seg) => seg === '**', nameMatch);
}

/** Literal folders before the first wildcard segment, and how deep the glob can reach below them (capped). */
function globBase(glob: string): { prefix: string[]; depth: number } {
  const segs = glob.split('/');
  const firstWild = segs.findIndex((s) => /[*?]/.test(s));
  if (firstWild === -1) return { prefix: segs.slice(0, -1), depth: 1 };
  const rest = segs.slice(firstWild);
  return { prefix: segs.slice(0, firstWild), depth: rest.includes('**') ? FILES_MAX_DEPTH : Math.min(rest.length, FILES_MAX_DEPTH) };
}

function outsideRoot(realRoot: string, real: string): boolean {
  const rel = path.relative(realRoot, real);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

interface FilesScan { scanned: number; aborted: boolean; signal?: AbortSignal }
function scanStep(scan: FilesScan, where: string): void {
  if (scan.aborted || scan.signal?.aborted) throw new Error('files gate timed out');
  if (++scan.scanned > FILES_SCAN_ENTRY_LIMIT) throw new Error(`files gate scanned more than ${FILES_SCAN_ENTRY_LIMIT} entries under "${where}"; narrow the glob`);
}

/**
 * Resolves the glob's literal folders one at a time from the workspace root: case-insensitive (exact case
 * preferred, otherwise the first name in sorted order) and never through a symlink or junction. Always a
 * budgeted, cancellable directory scan (never the OS's own case rules), so every OS resolves the same way.
 * Returns null when a folder does not exist.
 */
async function resolvePrefix(rootAbs: string, prefix: string[], scan: FilesScan): Promise<string | null> {
  let dir = rootAbs;
  for (let i = 0; i < prefix.length; i++) {
    const seg = prefix[i];
    const where = prefix.slice(0, i).join('/') || '.';
    scanStep(scan, where);
    const found: string[] = [];
    let listing: fs.Dir;
    try { listing = await fs.promises.opendir(dir); } catch (err) { if (isMissing(err)) return null; throw err; }
    for await (const entry of listing) { // the iterator closes the Dir on every exit
      scanStep(scan, where);
      if (entry.name.toLowerCase() === seg.toLowerCase()) found.push(entry.name);
    }
    if (!found.length) return null;
    const name = found.includes(seg) ? seg : found.sort()[0];
    const next = path.join(dir, name);
    let stat: fs.Stats;
    try { stat = await fs.promises.lstat(next); } catch (err) { if (isMissing(err)) return null; throw err; }
    if (stat.isSymbolicLink()) throw new Error(`files gate folder "${prefix.slice(0, i + 1).join('/')}" is a symbolic link or junction; run gates never follow links`);
    if (!stat.isDirectory()) return null;
    dir = next;
  }
  return dir;
}

async function listGlobMatches(rootAbs: string, realRoot: string, glob: string, scan: FilesScan): Promise<string[]> {
  const base = globBase(glob);
  const { prefix } = base;
  // The literal folders count toward the depth cap too.
  if (prefix.length > FILES_MAX_DEPTH) throw new Error(`precheck.glob is deeper than ${FILES_MAX_DEPTH} folders; narrow the glob`);
  const depth = Math.min(base.depth, FILES_MAX_DEPTH - prefix.length);
  const baseAbs = await resolvePrefix(rootAbs, prefix, scan);
  if (!baseAbs) return [];
  if (outsideRoot(realRoot, await fs.promises.realpath(baseAbs))) throw new Error('precheck.glob leaves the workspace');
  const where = prefix.join('/') || '.';
  const out: string[] = [];
  const walk = async (dirAbs: string, level: number): Promise<void> => {
    let dir: fs.Dir;
    try { dir = await fs.promises.opendir(dirAbs); } catch (err) { if (isMissing(err)) return; throw err; }
    for await (const entry of dir) { // streamed, so the entry limit bounds the work; the iterator closes the Dir on every exit
      scanStep(scan, where);
      if (entry.isSymbolicLink()) continue; // never follow links out of the workspace
      const abs = path.join(dirAbs, entry.name);
      const relPath = path.relative(rootAbs, abs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (level >= depth || SKIP_DIRS.has(entry.name)) continue;
        // Windows junctions can surface as plain directories in a listing; lstat sees the link.
        let stat: fs.Stats;
        try { stat = await fs.promises.lstat(abs); } catch (err) { if (isMissing(err)) continue; throw err; }
        if (!stat.isSymbolicLink() && stat.isDirectory()) await walk(abs, level + 1);
      } else if (entry.isFile() && globMatch(glob, relPath)) {
        out.push(relPath);
      }
    }
  };
  await walk(baseAbs, 1);
  return out.sort();
}

function readJsonPath(obj: any, dotted: string): unknown {
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

type FileCheck = { path: string; fp: string; state: 'match' | 'no_match' | 'unreadable' | 'too_large' | 'empty'; note?: string };

/** null = the file vanished between listing and reading. */
async function checkFile(rootAbs: string, realRoot: string, rel: string, gate: FilesPrecheck, signal?: AbortSignal): Promise<FileCheck | null> {
  const abs = path.join(rootAbs, rel);
  let stat: fs.Stats;
  try { stat = await fs.promises.lstat(abs); } catch (err) { if (isMissing(err)) return null; throw err; }
  if (!stat.isFile()) return null; // replaced by a link or folder since the listing
  let fp = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  if (stat.size === 0) return { path: rel, fp, state: 'empty' }; // still being written (or a placeholder): not work yet
  if (!gate.match) return { path: rel, fp, state: 'match' };
  if (stat.size > FILES_READ_LIMIT_BYTES) return { path: rel, fp, state: 'too_large' };
  // Only a vanished file is benign; any other read fault (EACCES, EIO, EISDIR, ...) fails the whole gate.
  const vanished = (err: any) => err?.code === 'ENOENT';
  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(abs, 'r'); } catch (err) { if (vanished(err)) return null; throw err; }
  let text: string;
  try {
    // An ancestor folder may have been swapped for a link since the listing: confirm the opened file is the one
    // inside the workspace (real path inside the root, same device and inode) before reading a byte of it, and
    // again after the read, so content from a file swapped mid-read is discarded (FAILED, no fingerprint saved).
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new Error(`files gate path "${rel}" is not a regular file`);
    let realBefore = ''; // the post-read real path must equal the pre-read one (a relink to another hard link keeps dev+ino)
    const sameFile = async (after: boolean): Promise<boolean> => {
      const swapped = `files gate path "${rel}" ${after ? 'was moved, replaced or relinked while it was read' : 'resolves outside the workspace'}; run gates never follow links`;
      let real: string;
      try { real = await fs.promises.realpath(abs); } catch (err) { if (vanished(err) && !after) return false; throw after ? new Error(swapped) : err; }
      if (outsideRoot(realRoot, real) || (after && real !== realBefore)) throw new Error(swapped);
      realBefore = real;
      let atReal: fs.BigIntStats;
      try { atReal = await fs.promises.lstat(real, { bigint: true }); } catch (err) { if (vanished(err) && !after) return false; throw after ? new Error(swapped) : err; }
      if (atReal.dev !== opened.dev || atReal.ino !== opened.ino) throw new Error(swapped);
      return true;
    };
    if (!(await sameFile(false))) return null;
    if (opened.size > BigInt(FILES_READ_LIMIT_BYTES)) return { path: rel, fp, state: 'too_large' };
    // Number (not bigint) mtimeMs keeps the sub-millisecond fraction, so Math.round matches fingerprints saved before.
    const openedNum = await handle.stat();
    fp = `${Math.round(openedNum.mtimeMs)}:${openedNum.size}`;
    try { text = (await handle.readFile({ encoding: 'utf-8', signal })).replace(/^\uFEFF/, ''); } catch (err) { if (vanished(err)) return null; throw err; }
    await sameFile(true);
  } finally {
    await handle.close().catch(() => { /* best effort */ });
  }
  const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
  const fpFull = `${fp}:${hash}`;
  if (gate.match.text !== undefined && !text.includes(gate.match.text)) return { path: rel, fp: fpFull, state: 'no_match' };
  if (gate.match.json) {
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { return { path: rel, fp: fpFull, state: 'unreadable' }; }
    for (const [key, want] of Object.entries(gate.match.json)) {
      if (readJsonPath(parsed, key) !== want) return { path: rel, fp: fpFull, state: 'no_match' };
    }
  }
  return { path: rel, fp: fpFull, state: 'match' };
}

function listLines(items: string[]): string {
  const shown = items.slice(0, FILES_OUTPUT_LINES).map((s) => `- ${s}`);
  if (items.length > FILES_OUTPUT_LINES) shown.push(`- ... and ${items.length - FILES_OUTPUT_LINES} more`);
  return shown.join('\n');
}

/**
 * Evaluates a files gate against `root`. State is committed only on go, so a skipped tick changes nothing.
 * `isCurrent` (optional) is asked right before the state write; false means the caller no longer wants this result.
 */
export async function executeFilesPrecheck(gate: FilesPrecheck, root: string, stateKey?: string, isCurrent?: () => boolean): Promise<PrecheckOutcome> {
  const timeoutMs = gate.timeoutMs ?? 10000;
  let guard: NodeJS.Timeout | undefined;
  const abort = new AbortController();
  const scan: FilesScan = { scanned: 0, aborted: false, signal: abort.signal };
  const evaluation = (async (): Promise<PrecheckOutcome> => {
    const rootAbs = path.resolve(root);
    let realRoot: string | null = null;
    try { realRoot = await fs.promises.realpath(rootAbs); } catch (err) { if (!isMissing(err)) throw err; }
    const paths = realRoot ? await listGlobMatches(rootAbs, realRoot, gate.glob, scan) : [];
    const state = stateKey ? readGateState(stateKey) : {};
    const unreadableSeen = fpMap(state.unreadable);
    const checks: FileCheck[] = [];
    for (const rel of paths) {
      if (scan.aborted) throw new Error('files gate timed out');
      const check = await checkFile(rootAbs, realRoot!, rel, gate, abort.signal);
      if (check) checks.push(check);
    }
    // A file the gate cannot check (broken JSON, unreadable, over 2 MB) wakes the model once per version, then stays
    // quiet until it changes, so one bad file can never make every tick a model call.
    const uncheckable = (c: FileCheck) => c.state === 'unreadable' || c.state === 'too_large';
    const freshUnreadable = checks.filter((c) => uncheckable(c) && unreadableSeen[c.path] !== c.fp);
    const matched = checks.filter((c) => c.state === 'match');
    const label = (c: FileCheck) => c.path + (c.state === 'unreadable' ? ` (unreadable: ${c.note || 'not valid JSON'})` : c.state === 'too_large' ? ' (too large to check)' : '');
    let candidates = [...matched, ...freshUnreadable];
    let header = '';
    if (gate.when === 'changed_since_last_run') {
      const before = fpMap(state.files);
      candidates = candidates.filter((c) => before[c.path] !== c.fp);
      header = `${candidates.length} of ${matched.length + freshUnreadable.length} matching file(s) for ${gate.glob} changed since the last run`;
    } else {
      header = `${candidates.length} matching file(s) for ${gate.glob}`;
    }
    if (!candidates.length) {
      const why = gate.when === 'changed_since_last_run'
        ? `SKIP no file matching ${gate.glob} changed since the last run (${matched.length} match)`
        : `SKIP no matching files for ${gate.glob}`;
      return { status: 'skipped', stdout: why };
    }
    const next: FilesGateState = {};
    for (const c of checks) if (uncheckable(c)) (next.unreadable ||= fpMap())[c.path] = c.fp;
    if (gate.when === 'changed_since_last_run') {
      next.files = fpMap();
      for (const c of [...matched, ...checks.filter(uncheckable)]) next.files[c.path] = c.fp;
    }
    if (scan.aborted) return { status: 'failed', stdout: '', error: 'files gate timed out' }; // the caller already moved on
    if (stateKey && JSON.stringify(next) !== JSON.stringify(state)) {
      if (isCurrent && !isCurrent()) return { status: 'failed', stdout: '', error: 'run gate changed while it was being checked' };
      // Without saved state the same files would wake the model on every tick: fail instead of running.
      try { writeGateState(stateKey, next); } catch (err: any) {
        return { status: 'failed', stdout: '', error: `could not save run gate state: ${String(err?.message || err).slice(0, 1000)}` };
      }
    }
    return { status: 'go', stdout: `GO ${header}:\n${listLines(candidates.map(label))}` };
  })();
  evaluation.catch(() => { /* a late failure after the timeout is already reported by the race */ });
  try {
    return await Promise.race([
      evaluation,
      new Promise<PrecheckOutcome>((resolve) => {
        guard = setTimeout(() => { scan.aborted = true; abort.abort(); resolve({ status: 'failed', stdout: '', error: `files gate did not finish within ${timeoutMs}ms` }); }, timeoutMs);
      }),
    ]);
  } catch (error: any) {
    return { status: 'failed', stdout: '', error: String(error?.message || error).slice(0, 2000) };
  } finally {
    clearTimeout(guard);
  }
}
