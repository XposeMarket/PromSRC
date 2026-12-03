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
    glob: { type: 'string', description: 'files: workspace-relative glob. * matches inside one folder, ** across folders, ? one character. Example "pr-steward/escalations/*.json".' },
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

function normalizeTimeout(value: unknown): number {
  if (value === undefined || value === null) return 10000;
  if (!Number.isInteger(value) || (value as number) < 100 || (value as number) > 60000) throw new Error('precheck.timeoutMs must be 100..60000');
  return value as number;
}

const JSON_MATCH_KEY = /^[A-Za-z0-9_$.-]{1,100}$/;

function normalizeFilesPrecheck(v: any): FilesPrecheck {
  const glob: string = typeof v.glob === 'string' ? v.glob.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
  if (!glob || glob.length > 512 || /[\0\r\n]/.test(glob)) throw new Error('precheck.glob must be a nonempty workspace-relative glob (max 512 characters)');
  if (glob.startsWith('/') || /^[a-zA-Z]:/.test(glob) || glob.split('/').some((seg) => seg === '..')) {
    throw new Error('precheck.glob must stay inside the workspace (no absolute paths and no "..")');
  }
  const when = v.when === undefined || v.when === null || v.when === '' ? 'any_match' : v.when;
  if (when !== 'any_match' && when !== 'changed_since_last_run') throw new Error('precheck.when must be "any_match" or "changed_since_last_run"');
  const out: FilesPrecheck = { kind: 'files', glob, when, timeoutMs: normalizeTimeout(v.timeoutMs) };
  if (v.match !== undefined && v.match !== null) {
    if (typeof v.match !== 'object' || Array.isArray(v.match)) throw new Error('precheck.match must be an object like {"json":{"status":"open"}} or {"text":"TODO"}');
    const match: NonNullable<FilesPrecheck['match']> = {};
    if (v.match.json !== undefined && v.match.json !== null) {
      const j = v.match.json;
      if (typeof j !== 'object' || Array.isArray(j)) throw new Error('precheck.match.json must be an object of field -> value');
      const keys = Object.keys(j);
      if (!keys.length || keys.length > 10) throw new Error('precheck.match.json needs 1 to 10 fields');
      const json: FilesPrecheckJsonMatch = {};
      for (const key of keys) {
        if (!JSON_MATCH_KEY.test(key)) throw new Error(`precheck.match.json field "${key}" must be a dot path of letters, digits, _ $ . -`);
        const val = j[key];
        const ok = val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val)) || (typeof val === 'string' && val.length <= 200);
        if (!ok) throw new Error(`precheck.match.json value for "${key}" must be a string (max 200), number, boolean or null`);
        json[key] = val;
      }
      match.json = json;
    }
    if (v.match.text !== undefined && v.match.text !== null) {
      if (typeof v.match.text !== 'string' || !v.match.text || v.match.text.length > 512) throw new Error('precheck.match.text must be 1..512 characters');
      match.text = v.match.text;
    }
    if (!match.json && match.text === undefined) throw new Error('precheck.match needs "json" or "text" (or leave match out)');
    out.match = match;
  }
  return out;
}

export function normalizeSchedulePrecheck(value: unknown, kind = 'agent'): SchedulePrecheck | undefined {
  if (value == null) return undefined;
  if (kind !== 'agent') throw new Error('precheck is supported only on agent jobs');
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('precheck must be an object or null');
  const raw = value as any;
  const gateKind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'command' : raw.kind;
  if (gateKind === 'files') return normalizeFilesPrecheck(raw);
  if (gateKind !== 'command') throw new Error('precheck.kind must be "command" or "files"');
  const v = raw as CommandPrecheck;
  if (typeof v.command !== 'string' || !v.command.trim()) throw new Error('precheck.command must be nonempty');
  if (v.command.length > 16000 || /[\r\n]/.test(v.command)) throw new Error('precheck.command must be a single bounded command line');
  if (v.cwd !== undefined && (typeof v.cwd !== 'string' || !v.cwd.trim())) throw new Error('precheck.cwd must be a nonempty directory');
  if (v.timeoutMs !== undefined && (!Number.isInteger(v.timeoutMs) || v.timeoutMs < 100 || v.timeoutMs > 60000)) throw new Error('precheck.timeoutMs must be 100..60000');
  if (v.skipWhen !== 'exit_nonzero' && v.skipWhen !== 'stdout_match') throw new Error('Invalid precheck.skipWhen');
  if (v.skipWhen === 'stdout_match') {
    if (typeof v.pattern !== 'string' || !v.pattern || v.pattern.length > 256 || /[()|{}]|\\[1-9]/.test(v.pattern)) throw new Error('precheck.pattern must be a simple bounded regex (no groups/alternation/backreferences/braces)');
    new RegExp(v.pattern);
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
  /** Durable key for gates that remember the last run (files + changed_since_last_run), e.g. "schedule-<id>". */
  stateKey?: string;
}

/** Runs a gate. `workspace` is the root for files gates and the default cwd for command gates. */
export async function executeSchedulePrecheck(precheck: SchedulePrecheck, workspace: string, sessionId: string, options: ExecutePrecheckOptions = {}): Promise<PrecheckOutcome> {
  if (isFilesPrecheck(precheck)) return executeFilesPrecheck(precheck, workspace, options.stateKey);
  const command = precheck as CommandPrecheck;
  return evaluateSchedulePrecheck(command, async () => {
    const { executeTool } = await import('../chat/chat-helpers');
    const timeoutMs = command.timeoutMs ?? 10000;
    // run_command clamps yield to >= 1s and may return [still running] for slower
    // commands; the supervisor owns the real timeout, so always wait for the exit.
    const result = await executeTool('run_command', { command: command.command, cwd: command.cwd || workspace, timeoutMs, yield_time_ms: Math.min(timeoutMs, 30000) }, workspace, {}, sessionId);
    // Structured supervisor evidence: never match echoed command, stderr or tool prose.
    const runId = (result as any).extra?.runId;
    if (!runId) return { stdout: '', exitCode: null, reason: 'policy_or_execution_error', error: String(result.result || 'No process receipt') };
    const { getProcessSupervisor } = await import('../process/supervisor');
    const supervisor = getProcessSupervisor();
    let guard: NodeJS.Timeout | undefined;
    const exit = await Promise.race([
      supervisor.wait(runId),
      new Promise<null>(resolve => { guard = setTimeout(() => resolve(null), timeoutMs + 5000); }),
    ]).finally(() => clearTimeout(guard));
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
function readGateState(key?: string): FilesGateState {
  if (!key) return {};
  try { return JSON.parse(fs.readFileSync(gateStatePath(key), 'utf-8')) || {}; } catch { return {}; }
}
function writeGateState(key: string | undefined, state: FilesGateState): void {
  if (!key) return;
  try {
    const file = gateStatePath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf-8');
    fs.renameSync(tmp, file);
  } catch (err: any) {
    console.warn('[RunGate] could not save gate state:', err?.message || err);
  }
}
/** Removes the remembered state of a gate (job deleted, gate removed). */
export function clearRunGateState(key: string): void {
  try { fs.rmSync(gateStatePath(key), { force: true }); } catch { /* best effort */ }
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

/** Static folder before the first wildcard segment, and how deep the glob can reach below it. */
function globBase(glob: string): { base: string; depth: number } {
  const segs = glob.split('/');
  const firstWild = segs.findIndex((s) => /[*?]/.test(s));
  if (firstWild === -1) return { base: segs.slice(0, -1).join('/'), depth: 1 };
  const rest = segs.slice(firstWild);
  return { base: segs.slice(0, firstWild).join('/'), depth: rest.some((s) => s.includes('**')) ? FILES_MAX_DEPTH : rest.length };
}

async function listGlobMatches(root: string, glob: string): Promise<string[]> {
  const rootAbs = path.resolve(root);
  const { base, depth } = globBase(glob);
  const baseAbs = path.resolve(rootAbs, base || '.');
  const rel = path.relative(rootAbs, baseAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('precheck.glob leaves the workspace');
  const re = globToRegExp(glob);
  const out: string[] = [];
  let scanned = 0;
  const walk = async (dirAbs: string, level: number): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++scanned > FILES_SCAN_ENTRY_LIMIT) throw new Error(`files gate scanned more than ${FILES_SCAN_ENTRY_LIMIT} entries under "${base || '.'}"; narrow the glob`);
      if (entry.isSymbolicLink()) continue; // never follow links out of the workspace
      const abs = path.join(dirAbs, entry.name);
      const relPath = path.relative(rootAbs, abs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (level < depth && !SKIP_DIRS.has(entry.name)) await walk(abs, level + 1);
      } else if (entry.isFile() && re.test(relPath)) {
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

type FileCheck = { path: string; fp: string; state: 'match' | 'no_match' | 'unreadable' | 'too_large' | 'empty' };

async function checkFile(rootAbs: string, rel: string, gate: FilesPrecheck): Promise<FileCheck> {
  const abs = path.join(rootAbs, rel);
  const stat = await fs.promises.stat(abs);
  const fp = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  if (!gate.match) return { path: rel, fp, state: 'match' };
  if (stat.size === 0) return { path: rel, fp, state: 'empty' }; // still being written: not work yet
  if (stat.size > FILES_READ_LIMIT_BYTES) return { path: rel, fp, state: 'too_large' };
  const text = (await fs.promises.readFile(abs, 'utf-8')).replace(/^\uFEFF/, '');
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

/** Evaluates a files gate against `root`. State is committed only on go, so a skipped tick changes nothing. */
export async function executeFilesPrecheck(gate: FilesPrecheck, root: string, stateKey?: string): Promise<PrecheckOutcome> {
  const timeoutMs = gate.timeoutMs ?? 10000;
  let guard: NodeJS.Timeout | undefined;
  let timedOut = false;
  const evaluation = (async (): Promise<PrecheckOutcome> => {
    const rootAbs = path.resolve(root);
    const paths = await listGlobMatches(rootAbs, gate.glob);
    const state = readGateState(stateKey);
    const unreadableSeen = state.unreadable || {};
    const checks: FileCheck[] = [];
    for (const rel of paths) {
      try { checks.push(await checkFile(rootAbs, rel, gate)); } catch { /* vanished between list and read */ }
    }
    // A file the gate cannot check (broken JSON, over 2 MB) wakes the model once per version, then stays quiet
    // until it changes, so one bad file can never make every tick a model call.
    const uncheckable = (c: FileCheck) => c.state === 'unreadable' || c.state === 'too_large';
    const freshUnreadable = checks.filter((c) => uncheckable(c) && unreadableSeen[c.path] !== c.fp);
    const matched = checks.filter((c) => c.state === 'match');
    const label = (c: FileCheck) => c.path + (c.state === 'unreadable' ? ' (unreadable: not valid JSON)' : c.state === 'too_large' ? ' (too large to check)' : '');
    let candidates = [...matched, ...freshUnreadable];
    let header = '';
    if (gate.when === 'changed_since_last_run') {
      const before = state.files || {};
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
    const nextUnreadable: Record<string, string> = {};
    for (const c of checks) if (uncheckable(c)) nextUnreadable[c.path] = c.fp;
    const next: FilesGateState = { unreadable: nextUnreadable };
    if (gate.when === 'changed_since_last_run') {
      next.files = {};
      for (const c of [...matched, ...checks.filter(uncheckable)]) next.files[c.path] = c.fp;
    }
    if (timedOut) return { status: 'failed', stdout: '', error: 'files gate timed out' }; // the caller already moved on
    writeGateState(stateKey, next);
    return { status: 'go', stdout: `GO ${header}:\n${listLines(candidates.map(label))}` };
  })();
  try {
    return await Promise.race([
      evaluation,
      new Promise<PrecheckOutcome>((resolve) => {
        guard = setTimeout(() => { timedOut = true; resolve({ status: 'failed', stdout: '', error: `files gate did not finish within ${timeoutMs}ms` }); }, timeoutMs);
      }),
    ]);
  } catch (error: any) {
    return { status: 'failed', stdout: '', error: String(error?.message || error).slice(0, 2000) };
  } finally {
    clearTimeout(guard);
  }
}
