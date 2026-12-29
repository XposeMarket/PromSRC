import crypto from 'crypto';
import { CommandTiming } from './command-timing';
import { literalNativeArgv, observedWindowsBatch, ARGV_SUFFIX } from './literal-command';
import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { execSync } from 'child_process';
import * as pty from 'node-pty';
import { getConfig } from '../../config/config';
import { broadcastWS } from '../comms/broadcaster';
import { ProcessRunStore } from './store';
import { currentGeneration, generationAlive, isOwnerGeneration, type OwnerGeneration } from './owner-generation';
import { classifyCommandTermination } from './command-outcome';
import type { TerminalWorkspaceChangeResult } from '../coding/terminal-change-tracker';
import { createManagedTerminalWorkspaceTracker, type ManagedTerminalWorkspaceTracker } from './terminal-workspace-worker-client';
import { enqueueAsyncAppend } from '../../runtime/async-file-queue';
import { ProcessOutputBatcher } from './output-batcher';
import { CompletionObservers } from './completion-observers';
import { withNpmShimsOnPath } from './npm-shims';
import { findWindowsBash } from './windows-bash';
import { lockFreeGitReadOptions } from '../../runtime/git-read';
import { abandonWarmPowerShell, claimWarmPowerShell, prewarmPowerShell, sendWarmScript } from './warm-powershell';
import type {
  ManagedProcessRun,
  ProcessLogResult,
  ProcessRunExit,
  ProcessRunRecord,
  ProcessShell,
  ProcessSpawnInput,
  ProcessTerminationReason,
} from './types';

const MAX_PREVIEW_CHARS = 4000;
/** How long output must stay quiet after a foreground command exits before the run settles without `close`. */
const EXIT_QUIET_MS = 2_000;
const configuredCaptureChars = Number(process.env.PROMETHEUS_PROCESS_CAPTURE_MAX_CHARS);
const MAX_CAPTURE_CHARS = Number.isFinite(configuredCaptureChars)
  ? Math.max(64 * 1024, Math.min(16 * 1024 * 1024, Math.floor(configuredCaptureChars)))
  : 2 * 1024 * 1024;

function nowIso(): string {
  return new Date().toISOString();
}

function trimPreview(text: string): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text;
  return text.slice(-MAX_PREVIEW_CHARS);
}

class BoundedOutputCapture {
  private chunks: string[] = [];
  private chars = 0;
  truncated = false;

  append(text: string): void {
    if (text.length >= MAX_CAPTURE_CHARS) {
      this.chunks = [text.slice(-MAX_CAPTURE_CHARS)];
      this.chars = this.chunks[0].length;
      this.truncated = true;
      return;
    }
    this.chunks.push(text);
    this.chars += text.length;
    while (this.chars > MAX_CAPTURE_CHARS) {
      const excess = this.chars - MAX_CAPTURE_CHARS;
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.chunks.shift();
        this.chars -= first.length;
      } else {
        this.chunks[0] = first.slice(excess);
        this.chars -= excess;
      }
      this.truncated = true;
    }
  }

  value(): string {
    return this.chunks.join('');
  }
}

function normalizeShell(input?: ProcessShell): ProcessShell {
  const shell = String(input || 'auto').toLowerCase();
  if (shell === 'powershell' || shell === 'cmd' || shell === 'bash') return shell;
  return 'auto';
}

function isPowerShellNative(command: string): boolean {
  return /^\s*(?:get|set|new|remove|copy|move|rename|test|resolve|select|where|foreach|measure|convertto|convertfrom|invoke|start|stop)-[a-z]/i.test(command)
    || /^\s*\$[A-Za-z_][\w:.-]*\s*=/.test(command);
}

function resolveShell(input: ProcessShell | undefined, command: string): Exclude<ProcessShell, 'auto'> {
  const shell = normalizeShell(input);
  if (shell !== 'auto') return shell;
  if (process.platform === 'win32') return isPowerShellNative(command) ? 'powershell' : 'powershell';
  return 'bash';
}

/**
 * Environment for agent commands. On Windows the gateway's PATH is frozen at
 * boot, so a tool installed afterwards (winget install ripgrep) stayed "not
 * recognized" until a full app restart. Re-read the persisted Machine + User
 * PATH (cached briefly) and append any entries the process PATH is missing.
 */
let cachedCommandPath: { at: number; value: string } | null = null;
function readPersistedWindowsPath(): string {
  const now = Date.now();
  if (cachedCommandPath && now - cachedCommandPath.at < 60_000) return cachedCommandPath.value;
  let value = '';
  try {
    const query = (hive: string) => {
      try {
        const out = execSync(`reg query "${hive}" /v Path`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true });
        const match = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
        return match ? match[1].trim().replace(/%([^%]+)%/g, (_m, key) => process.env[key] || `%${key}%`) : '';
      } catch { return ''; }
    };
    value = [query('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'), query('HKCU\\Environment')]
      .filter(Boolean).join(';');
  } catch { value = ''; }
  cachedCommandPath = { at: now, value };
  return value;
}

export function resolveCommandEnv(): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return process.env;
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'Path';
  const current = String(process.env[pathKey] || '');
  const seen = new Set(current.split(';').map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  const extra = readPersistedWindowsPath().split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry && !seen.has(entry.toLowerCase()) && (seen.add(entry.toLowerCase()), true));
  const merged = [current, ...extra].filter(Boolean).join(';');
  // Absolute-path npx/npm shims first, so `"npx.cmd"` spawned by name works
  // from any cwd (stock shims resolve npm via %~dp0, which breaks there).
  const withShims = withNpmShimsOnPath(merged);
  if (withShims === current) return process.env;
  return { ...process.env, [pathKey]: withShims };
}

// ---------------------------------------------------------------------------
// Direct-exec fast path (Windows, shell:"auto" only).
// Every run_command used to start powershell.exe (~250-300 ms) even for a
// plain `git status --short` or `node script.mjs`. For a small allowlist of
// real executables with plainly-tokenized arguments, the shell adds nothing:
// PowerShell does not glob or expand anything in such argv for native
// commands. Anything with a variable, quote escape, operator, redirection,
// pipeline, subexpression, comment, array comma, or splat stays on PowerShell.
// Set PROMETHEUS_DISABLE_DIRECT_EXEC=1 to turn this off.
const DIRECT_EXEC_ALLOWLIST = new Set(['git', 'node', 'rg']);
const directExeCache = new Map<string, { at: number; path: string | null }>();

/** Only complete literal argv tokens; never interpret a shell script piecemeal. */
export function parseDirectExecCommand(command: string): string[] | null {
  const text = command.trim();
  if (!text || /[\r\n\x00\u2018-\u201e]/.test(text) || /^["']/.test(text)) return null;
  // Unlike split-on-spaces this preserves whitespace inside quoted tokens.
  // Embedded double quotes and empty arguments differ on Windows PowerShell 5.1.
  const word = /(?:'(?:[^'"]|'')+'|"[^"$`]+"|[A-Za-z0-9_.:\/\\=+%*?-]+)(?=[ \t]|$)/y;
  const argv: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    word.lastIndex = offset;
    const token = word.exec(text)?.[0];
    if (!token || token === '--%') return null;
    argv.push(token[0] === "'" ? token.slice(1, -1).replace(/''/g, "'") : token[0] === '"' ? token.slice(1, -1) : token);
    offset = word.lastIndex;
    while (text[offset] === ' ' || text[offset] === '\t') offset++;
  }
  const exe = argv[0].toLowerCase().replace(/\.exe$/, '');
  if (!DIRECT_EXEC_ALLOWLIST.has(exe)) return null;
  argv[0] = exe;
  return argv;
}

function resolveExecutableOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const now = Date.now();
  const cached = directExeCache.get(name);
  if (cached && now - cached.at < 60_000) return cached.path;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'Path';
  let found: string | null = null;
  for (const dir of String(env[pathKey] || '').split(';')) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    const candidate = path.join(trimmed, `${name}.exe`);
    try { if (fs.statSync(candidate).isFile()) { found = candidate; break; } } catch { /* next */ }
  }
  directExeCache.set(name, { at: now, path: found });
  return found;
}

function getDirectInvocation(command: string, requestedShell: ProcessShell | undefined, env: NodeJS.ProcessEnv): { requestedShell: ProcessShell; shellKind: Exclude<ProcessShell, 'auto'>; shell: string; args: string[]; direct: true } | null {
  if (process.platform !== 'win32') return null;
  if (process.env.PROMETHEUS_DISABLE_DIRECT_EXEC === '1') return null;
  if (normalizeShell(requestedShell) !== 'auto') return null;
  const argv = parseDirectExecCommand(command);
  if (!argv) return null;
  const exePath = resolveExecutableOnPath(argv[0], env);
  if (!exePath) return null;
  return { requestedShell: 'auto', shellKind: 'powershell', shell: exePath, args: argv.slice(1), direct: true };
}

function getShellInvocation(command: string, requestedShell?: ProcessShell, timing?: CommandTiming): { requestedShell: ProcessShell; shellKind: Exclude<ProcessShell, 'auto'>; shell: string; args: string[] } {
  const shellKind = resolveShell(requestedShell, command);
  if (process.platform === 'win32') {
    if (shellKind === 'cmd') {
      return { requestedShell: normalizeShell(requestedShell), shellKind, shell: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] };
    }
    if (shellKind === 'bash') {
      const bash = findWindowsBash(resolveCommandEnv());
      if (!bash) throw new Error('Bash is not installed on this computer. Use shell "powershell" or "cmd", or install Git for Windows.');
      return { requestedShell: normalizeShell(requestedShell), shellKind, shell: bash, args: ['-lc', command] };
    }
    return {
      requestedShell: normalizeShell(requestedShell),
      shellKind,
      shell: process.env.PROMETHEUS_POWERSHELL_PATH || 'powershell.exe',
      // Windows PowerShell 5.1 decodes native output with the OEM codepage, so
      // UTF-8 from git/node (box-drawing, em dashes) came back as "�"?" mojibake.
      // Exit code: PS 5.1 -Command exits 1 whenever the last statement set
      // $? = $false, and `native 2>&1` turns ANY stderr line (git "Switched to
      // branch", npm warnings) into a NativeCommandError. Successful runs came
      // back "exit 1" and failures could hide. Treat a stderr-only
      // NativeCommandError as success unless the native exit code was nonzero.
      // Early pipeline stop: `rg ... | Select -First 5` / `git log | Select -First 1`
      // makes Select-Object stop upstream, PowerShell kills the native process and
      // sets $LASTEXITCODE = -1 (reported as 4294967295) with an empty $Error even
      // though the output is complete. Treat -1 with no recorded error as success.
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildWindowsPowerShellWrapper(command, timing)],
    };
  }
  if (shellKind === 'powershell') {
    return { requestedShell: normalizeShell(requestedShell), shellKind, shell: process.env.PROMETHEUS_POWERSHELL_PATH || 'pwsh', args: ['-NoProfile', '-Command', command] };
  }
  if (shellKind === 'cmd') {
    return { requestedShell: normalizeShell(requestedShell), shellKind: 'bash', shell: process.env.SHELL || '/bin/bash', args: ['-lc', command] };
  }
  return { requestedShell: normalizeShell(requestedShell), shellKind: 'bash', shell: process.env.SHELL || '/bin/bash', args: ['-lc', command] };
}

/**
 * Windows PowerShell 5.1 -Command wrapper: UTF-8 output plus truthful exit codes.
 * Exported for regression tests.
 */
export function buildWindowsPowerShellWrapper(command: string, timing?: CommandTiming): string {
  const start = timing ? timing.marker('start') + '\n' : '';
  const end = timing ? timing.marker('end') + '; ' : '';
  return `try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $PSDefaultParameterValues['Get-Content:Encoding'] = 'UTF8'; $PSDefaultParameterValues['Select-String:Encoding'] = 'UTF8' } catch {}\n$Error.Clear()\n${start}${observedWindowsBatch(command, end) ?? command}\n$__pmOk = $?; ${end}$__pmNative = ($Error.Count -gt 0 -and "$($Error[0].FullyQualifiedErrorId)" -like 'NativeCommandError*'); if (-not $__pmOk) { if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -eq -1 -and $Error.Count -eq 0) { exit 0 }; if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if ($__pmNative) { exit 0 }; exit 1 }; exit 0`;
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', timeout: 5000 });
      return;
    } catch {
      // Fall through to normal kill.
    }
  } else {
    // POSIX runs start in their own process group (see spawn), so signal the
    // whole group: killing only the shell leaves the command it launched running.
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Not a group leader (or already gone): fall through to the direct kill.
    }
  }
  try { child.kill('SIGKILL'); } catch {}
}

function buildSummary(exitCode: number | null, stderr: string, stdout: string): string {
  const source = exitCode === 0 ? stdout : (stderr || stdout);
  return String(source || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-4)
    .join('\n')
    .slice(0, 1000);
}

export class ProcessSupervisor {
  private readonly store: ProcessRunStore;
  private readonly active = new Map<string, ManagedProcessRun>();
  private lastPersistenceWarningAt = 0;
  private readonly initialization: Promise<void>;
  private readonly initializedAt = Date.now();
  private readonly generation: OwnerGeneration;
  private readonly discoveryMs: number;
  private readonly ownersDir: string;

  constructor(store: ProcessRunStore, options: { generation?: OwnerGeneration; discoveryMs?: number } = {}) {
    this.store = store;
    this.generation = options.generation ?? currentGeneration();
    this.discoveryMs = Math.max(20, options.discoveryMs ?? 2000);
    this.ownersDir = path.join(store.rootDir, 'owners');
    this.initialization = store.prime().then(() => this.markStaleRunsExited()).catch((error) => {
      this.warnPersistenceFailure('loading process history', error);
    });
  }

  ready(): Promise<void> {
    return this.initialization;
  }

  private warnPersistenceFailure(operation: string, error: unknown): void {
    const now = Date.now();
    if (now - this.lastPersistenceWarningAt < 10_000) return;
    this.lastPersistenceWarningAt = now;
    console.warn(`[ProcessSupervisor] ${operation} failed; continuing without terminating the gateway:`, (error as any)?.message || error);
  }

  private appendOutput(runId: string, kind: 'stdout' | 'stderr', text: string): void {
    try {
      const streamPath = kind === 'stdout' ? this.store.stdoutPath(runId) : this.store.stderrPath(runId);
      enqueueAsyncAppend(streamPath, text);
      enqueueAsyncAppend(this.store.combinedPath(runId), text);
    } catch (error) {
      this.warnPersistenceFailure(`persisting ${kind} for ${runId}`, error);
    }
  }

  /*
   * Runs owned by another gateway generation (a draining predecessor) that
   * this supervisor can see but never controls. Their records are re-read
   * from disk on every get/list/wait and on a bounded timer, so an exit on
   * disk shows up here. Once the owner generation is gone, an unfinished run
   * is retired like any abandoned run.
   */
  private readonly carried = new Map<string, OwnerGeneration>();
  // Other generations' ownership journals (owners/<generation>.jsonl): a
  // header line with the generation, then one runId per started command. A
  // replacement reads them incrementally to see commands started mid-drain.
  private readonly journals = new Map<string, { offset: number; owner?: OwnerGeneration }>();
  private journalStarted = false;
  private lastDiscovery = 0;
  private discoveryTimer: NodeJS.Timeout | null = null;

  /** True when the run belongs to another (draining) gateway: status and logs only, no control. */
  isCarried(runId: string): boolean {
    this.get(runId);
    return this.carried.has(runId);
  }

  private noteOwnership(runId: string): void {
    try {
      fs.mkdirSync(this.ownersDir, { recursive: true });
      const file = path.join(this.ownersDir, `${this.generation.id}.jsonl`);
      if (!this.journalStarted) { fs.appendFileSync(file, `${JSON.stringify(this.generation)}\n`); this.journalStarted = true; }
      fs.appendFileSync(file, `${runId}\n`);
    } catch (error) {
      // The record still carries ownerGeneration; a replacement's startup sweep finds it.
      this.warnPersistenceFailure('recording command ownership', error);
    }
  }

  private carry(record: ProcessRunRecord | null): void {
    if (!record || !UNFINISHED_STATES.has(record.state) || this.active.has(record.runId)) return;
    const owner = record.ownerGeneration;
    if (!isOwnerGeneration(owner) || owner.id === this.generation.id) return;
    if (!this.carried.has(record.runId)) this.carried.set(record.runId, owner);
  }

  /** Read new lines of other generations' journals (bounded per pass). */
  private discover(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastDiscovery < Math.min(250, this.discoveryMs)) return;
    this.lastDiscovery = now;
    let names: string[];
    try { names = fs.readdirSync(this.ownersDir); } catch { return; }
    for (const name of names) {
      const match = /^([0-9a-f-]{36})\.jsonl$/.exec(name);
      if (!match || match[1] === this.generation.id) continue;
      const file = path.join(this.ownersDir, name);
      const state = this.journals.get(match[1]) ?? { offset: 0 };
      this.journals.set(match[1], state);
      let text = '';
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(256 * 1024);
          const count = fs.readSync(fd, buf, 0, buf.length, state.offset);
          text = buf.toString('utf8', 0, count);
        } finally { fs.closeSync(fd); }
      } catch { continue; }
      const complete = text.lastIndexOf('\n');
      if (complete < 0) continue;
      state.offset += Buffer.byteLength(text.slice(0, complete + 1));
      for (const line of text.slice(0, complete).split('\n')) {
        if (!line) continue;
        if (!state.owner) {
          try { const header = JSON.parse(line); if (isOwnerGeneration(header) && header.id === match[1]) state.owner = header; } catch { /* malformed journal */ }
          continue;
        }
        if (!/^run_[a-f0-9]{16}$/.test(line)) continue;
        const record = this.store.refreshOwnedRecord(line);
        if (record) this.carry(record);
        else if (!this.carried.has(line)) this.carried.set(line, state.owner); // record not written yet
      }
    }
    this.pruneJournals();
  }

  /** A finished generation's journal goes once none of its runs is carried. */
  private pruneJournals(): void {
    for (const [id, state] of this.journals) {
      if (!state.owner || generationAlive(state.owner) !== false) continue;
      if ([...this.carried.values()].some(owner => owner.id === id)) continue;
      try { fs.rmSync(path.join(this.ownersDir, `${id}.jsonl`), { force: true }); this.journals.delete(id); } catch { /* retried next pass */ }
    }
  }

  private refreshCarried(runId: string): void {
    const owner = this.carried.get(runId);
    if (!owner) return;
    const record = this.store.refreshOwnedRecord(runId);
    if (record && !UNFINISHED_STATES.has(record.state)) { this.carried.delete(runId); return; }
    if (generationAlive(record?.ownerGeneration ?? owner) !== false) return;
    // Re-read after observing the owner gone: it may have finished just before.
    const last = this.store.refreshOwnedRecord(runId);
    if (!last) { this.carried.delete(runId); return; } // owner died before the record existed
    if (!UNFINISHED_STATES.has(last.state)) { this.carried.delete(runId); return; }
    if (last.ownerGeneration?.id !== (record?.ownerGeneration ?? owner).id) return;
    try {
      this.store.writeRecord({ ...last, state: 'exited', completedAt: nowIso(), updatedAt: nowIso(), terminationReason: last.terminationReason || 'gateway_exit' });
      this.carried.delete(runId);
    } catch (error) { this.warnPersistenceFailure('retiring a command whose gateway exited', error); }
  }

  private refreshAllCarried(): void {
    this.discover();
    for (const id of [...this.carried.keys()]) this.refreshCarried(id);
  }

  /** Bounded background refresh while another generation's runs are visible. */
  private ensureDiscoveryTimer(): void {
    const watching = () => this.carried.size > 0 || [...this.journals.values()].some(s => !!s.owner && generationAlive(s.owner) !== false);
    if (this.discoveryTimer || !watching()) return;
    this.discoveryTimer = setInterval(() => {
      try { this.discover(true); for (const id of [...this.carried.keys()]) this.refreshCarried(id); this.pruneJournals(); }
      catch (error) { this.warnPersistenceFailure('refreshing commands of a draining gateway', error); }
      if (!watching()) { clearInterval(this.discoveryTimer!); this.discoveryTimer = null; }
    }, this.discoveryMs);
    this.discoveryTimer.unref?.();
  }

  list(limit = 100): ProcessRunRecord[] {
    this.refreshAllCarried();
    const persisted = this.store.listRecords(limit);
    const activeIds = new Set(this.active.keys());
    const activeRecords = Array.from(this.active.values()).map((run) => run.record);
    const merged = [
      ...activeRecords,
      ...persisted.filter((record) => !activeIds.has(record.runId)),
    ];
    return merged
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, Math.max(1, Math.min(500, limit)));
  }

  /**
   * One chat's runs, newest first. Unlike list(500)+filter, this sees the
   * chat's runs even when 500 newer runs from other chats exist.
   */
  listForSession(sessionId: string, limit = 100): ProcessRunRecord[] {
    this.refreshAllCarried();
    const sid = String(sessionId || '').trim();
    if (!sid) return [];
    const matches = (record: ProcessRunRecord) => String(record.sessionId || '').trim() === sid
      || String((record as any).codingSessionId || '').trim() === sid;
    const activeIds = new Set(this.active.keys());
    const activeRecords = Array.from(this.active.values()).map((run) => run.record).filter(matches);
    return [
      ...activeRecords,
      ...this.store.listRecordsForSession(sid, limit).filter((record) => !activeIds.has(record.runId)),
    ]
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, Math.max(1, Math.min(500, limit)));
  }

  get(runId: string): ProcessRunRecord | null {
    const active = this.active.get(runId)?.record;
    if (active) return active;
    if (!this.carried.has(runId)) {
      this.discover();
      if (!this.carried.has(runId)) this.carry(this.store.loadRecord(runId));
    }
    if (this.carried.has(runId)) { this.refreshCarried(runId); this.ensureDiscoveryTimer(); }
    return this.store.loadRecord(runId);
  }

  logPage(runId: string, offset = 0, limit = 64000): string {
    const page = this.store.readCombinedPage(runId, offset, limit);
    return page.text + (page.next == null ? '' : `\n[More process output: workspace_run(action:"log", runId:"${runId}", offset_bytes:${page.next}); ${page.total} bytes total]`);
  }

  log(runId: string, maxChars = 200_000): ProcessLogResult {
    const stdout = this.store.readLogFile(this.store.stdoutPath(runId), maxChars);
    const stderr = this.store.readLogFile(this.store.stderrPath(runId), maxChars);
    const chronological = this.store.readLogFile(this.store.combinedPath(runId), maxChars);
    const combined = chronological.text || [stdout.text, stderr.text].filter(Boolean).join('\n');
    return {
      runId,
      stdout: stdout.text,
      stderr: stderr.text,
      combined,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      truncated: chronological.truncated || stdout.truncated || stderr.truncated,
    };
  }

  async spawn(input: ProcessSpawnInput): Promise<ManagedProcessRun> {
    const command = String(input.command || '').trim();
    if (!command) throw new Error('command is required');
    const cwd = path.resolve(String(input.cwd || getConfig().getWorkspacePath() || process.cwd()));
    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const timing = new CommandTiming(runId);
    const startedAt = nowIso();
    // Shell/terminal commands can invoke git status or other reads indirectly
    // (including npm scripts); disabling optional index refresh is harmless for
    // writes and prevents killed child reads from leaving index.lock behind.
    const commandEnv = lockFreeGitReadOptions([], resolveCommandEnv()).env;
    const literal = command.endsWith(ARGV_SUFFIX);
    const directInvocation = literal ? (() => {
      const argv = literalNativeArgv(command.slice(0, -ARGV_SUFFIX.length));
      if (!argv || process.platform !== 'win32' || normalizeShell(input.shell) !== 'auto' || input.pty || process.env.PROMETHEUS_DISABLE_DIRECT_EXEC === '1') throw new Error('Literal argv requires Windows captured auto-shell execution.');
      const shell = resolveExecutableOnPath(argv[0].toLowerCase().replace(/\.exe$/, ''), commandEnv);
      if (!shell) throw new Error(`Executable not found: ${argv[0]}`);
      return {requestedShell:'auto' as const, shellKind:'powershell' as const, shell, args:argv.slice(1), direct:true as const};
    })() : input.pty === true ? null : getDirectInvocation(command, input.shell, commandEnv);
    const invocation = input.interactive && input.pty === true
      ? { requestedShell: 'auto' as const, shellKind: input.interactive.kind, shell: input.interactive.shell, args: [...input.interactive.args] }
      : directInvocation || getShellInvocation(command, input.shell, input.pty ? undefined : timing);
    const record: ProcessRunRecord = {
      runId,
      ownerGeneration: { ...this.generation },
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      taskId: input.taskId,
      codingSessionId: input.codingSessionId,
      approvalId: input.approvalId,
      rerunOf: input.rerunOf,
      command,
      cwd,
      mode: input.mode || 'foreground',
      shell: invocation.shellKind,
      shellCommand: directInvocation
        ? `${[invocation.shell, ...invocation.args].join(' ')} [direct exec, no shell]`
        : [invocation.shell, ...invocation.args].join(' '),
      pty: input.pty === true,
      title: input.title,
      state: 'starting',
      startedAt,
      updatedAt: startedAt,
      stdinOpen: input.pty === true || (input.stdinMode === 'pipe' && input.input == null),
      ...(input.owner === 'user' ? { owner: 'user' as const } : {}),
      ...(input.interactive && input.pty === true ? { interactive: true } : {}),
      ...(input.pty === true ? { cols: input.cols || 120, rows: input.rows || 30 } : {}),
      stdoutBytes: 0,
      stderrBytes: 0,
      outputPreview: '',
      outputSeq: 0,
    };
    this.noteOwnership(runId);
    this.persistAndBroadcast(record, 'process_run_started');
    const workspaceTracker: ManagedTerminalWorkspaceTracker | null = input.trackWorkspaceChanges
      ? await createManagedTerminalWorkspaceTracker({
          workspacePath: input.workspacePath || getConfig().getWorkspacePath() || cwd,
          cwd,
          command,
          runId,
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
        })
      : null;
    if (workspaceTracker) record.workspacePath = workspaceTracker.workspacePath;
    if (input.cancellation?.aborted || input.cancellation?.signal?.aborted) {
      // Stop arrived while the baseline was pending: never start the child.
      if (workspaceTracker) await workspaceTracker.finalize().catch(() => null);
      Object.assign(record, {
        state: 'exited', completedAt: nowIso(), updatedAt: nowIso(), durationMs: Date.now() - Date.parse(startedAt),
        exitCode: null, exitSignal: null, terminationReason: 'manual_cancel', stdinOpen: false,
        failureSummary: 'Command cancelled before launch',
      } satisfies Partial<ProcessRunRecord>);
      this.persistAndBroadcast(record, 'process_run_exited');
      throw new Error('Command cancelled before launch');
    }

    if (input.pty === true) {
      return this.spawnPty(input, record, invocation, workspaceTracker);
    }

    // Warm path: a pre-started powershell.exe is already waiting for a job, so
    // the ~400 ms startup is off the critical path. Same wrapper and same empty
    // stdin as a cold start, fresh process per command. Only for runs that don't
    // need stdin themselves.
    const wantsStdin = input.stdinMode === 'pipe' || input.input != null;
    const windowsPS = !directInvocation && invocation.shellKind === 'powershell' && process.platform === 'win32';
    timing.launching();
    let warmChild = windowsPS && !wantsStdin
      ? claimWarmPowerShell(invocation.shell, commandEnv, cwd)
      : null;
    if (warmChild) {
      try {
        sendWarmScript(warmChild, cwd, invocation.args[invocation.args.length - 1]);
        record.shellCommand = `${invocation.shell} [warm] ${command}`;
      } catch {
        // The per-command script file could not be written: run cold instead.
        abandonWarmPowerShell(warmChild);
        warmChild = null;
      }
    }
    const child = (warmChild || spawn(invocation.shell, invocation.args, {
      cwd,
      env: commandEnv,
      windowsHide: true,
      // POSIX: lead a new process group so cancel/timeout can stop the whole tree.
      detached: process.platform !== 'win32',
      stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })) as ChildProcessWithoutNullStreams;

    const stdoutCapture = new BoundedOutputCapture();
    const stderrCapture = new BoundedOutputCapture();
    let settled = false;
    let forcedReason: ProcessTerminationReason | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let noOutputTimer: NodeJS.Timeout | null = null;
    let forcedCloseTimer: NodeJS.Timeout | null = null;
    const captureOutput = input.captureOutput !== false;
    const outputBatch = new ProcessOutputBatcher((stream, chunk, sequence) => {
      this.persistAndBroadcast(record, 'process_run_output', { stream, chunk, sequence });
      try { input.onOutput?.({ runId, stream, chunk, sequence }); } catch {}
    });

    const updateRecord = (patch: Partial<ProcessRunRecord>, eventType = 'process_run_update', extra: Record<string, unknown> = {}) => {
      Object.assign(record, patch, { updatedAt: nowIso() });
      this.persistAndBroadcast(record, eventType, extra);
    };

    const touchOutput = () => {
      const ts = nowIso();
      record.lastOutputAt = ts;
      record.updatedAt = ts;
      if (input.noOutputTimeoutMs && input.noOutputTimeoutMs > 0 && !settled) {
        if (noOutputTimer) clearTimeout(noOutputTimer);
        noOutputTimer = setTimeout(() => {
          forcedReason = 'no_output_timeout';
          managed.cancel('no_output_timeout');
        }, input.noOutputTimeoutMs);
        if (typeof (noOutputTimer as any).unref === 'function') (noOutputTimer as any).unref();
      }
    };

    const onChunk = (kind: 'stdout' | 'stderr', text: string) => {
      if (!text) return;
      timing.output();
      if (captureOutput) {
        (kind === 'stdout' ? stdoutCapture : stderrCapture).append(text);
      }
      if (kind === 'stdout') {
        record.stdoutBytes += Buffer.byteLength(text);
      } else {
        record.stderrBytes += Buffer.byteLength(text);
      }
      this.appendOutput(runId, kind, text);
      record.outputPreview = trimPreview(`${record.outputPreview}${text}`);
      record.outputSeq = Number(record.outputSeq || 0) + 1;
      touchOutput();
      outputBatch.push(kind, text, record.outputSeq);
      if (kind === 'stdout') input.onStdoutChunk?.(text);
    };

    let lastChunkAt = 0;
    // After the run settles, a surviving child's output is read and dropped, so its pipe never breaks.
    // Quiet time counts from when a chunk is handled, so a slow consumer is not mistaken for silence.
    child.stdout.setEncoding('utf8').on('data', (text) => { if (!settled) onChunk('stdout', text); lastChunkAt = Date.now(); });
    child.stderr.setEncoding('utf8').on('data', (text) => { if (!settled) onChunk('stderr', windowsPS ? timing.filterStderr(text) : text); lastChunkAt = Date.now(); });
    child.once('exit', (code, signal) => {
      timing.exited();
      if (record.mode === 'foreground') settleAfterExit(code, signal);
      else if (!settled && !forcedReason) {
        const launcherExit = { code, signal, durationMs: Date.now() - Date.parse(startedAt) };
        // Give normal pipe closure priority. Continuous descendant output must not extend this deadline.
        setTimeout(() => {
          if (settled || forcedReason) return;
          updateRecord({ launcherExit });
          for (const notify of this.launcherObservers.get(runId) ?? []) notify(launcherExit);
        }, 500).unref();
      }
    });
    child.on('error', (err) => {
      stderrCapture.append(String(err?.message || err));
      forcedReason = 'spawn_error';
    });

    updateRecord({ pid: child.pid, state: 'running' });

    if (input.input != null && child.stdin) child.stdin.end(input.input);

    if (input.timeoutMs && input.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        forcedReason = 'overall_timeout';
        managed.cancel('overall_timeout');
      }, input.timeoutMs);
      if (typeof (timeoutTimer as any).unref === 'function') (timeoutTimer as any).unref();
    }

    const finalizeWorkspace = async (exit: ProcessRunExit): Promise<TerminalWorkspaceChangeResult | null> => {
      if (!workspaceTracker) return null;
      try {
        const result = await workspaceTracker.finalize();
        if (!result) return null;
        if (result.workspaceChanges.length) {
          Object.assign(exit, {
            workspacePath: result.workspacePath,
            workspaceChanges: result.workspaceChanges,
            workspaceSnapshots: result.workspaceSnapshots,
            workspaceChangeSource: result.workspaceChangeSource,
            ...(result.truncated ? { workspaceChangesTruncated: true } : {}),
          });
        }
        return result;
      } catch (error: any) {
        console.warn(`[ProcessSupervisor] workspace tracking failed for ${runId}:`, error?.message || error);
        return null;
      }
    };

    let resolveWait: (exit: ProcessRunExit) => void = () => {};
    const waitPromise = new Promise<ProcessRunExit>((resolve) => { resolveWait = resolve; });
    const finishRun = async (code: number | null, signal: NodeJS.Signals | null, forced = false) => {
        if (settled) return;
        settled = true;
        if (!forced) timing.closed();
        onChunk('stderr', timing.flush());
        outputBatch.flush();
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (noOutputTimer) clearTimeout(noOutputTimer);
        if (forcedCloseTimer) clearTimeout(forcedCloseTimer);
        const stdout = stdoutCapture.value();
        const stderr = stderrCapture.value();
        const reason: ProcessTerminationReason = forcedReason || (signal ? 'signal' : 'exit');
        const exit: ProcessRunExit = {
          runId,
          reason,
          exitCode: code,
          exitSignal: signal,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          ...(stdoutCapture.truncated ? { stdoutTruncated: true } : {}),
          ...(stderrCapture.truncated ? { stderrTruncated: true } : {}),
          timedOut: reason === 'overall_timeout' || reason === 'no_output_timeout',
          noOutputTimedOut: reason === 'no_output_timeout',
        };
        if (workspaceTracker) updateRecord({ state: 'exiting' });
        const workspaceResult = await finalizeWorkspace(exit);
        const outcome = classifyCommandTermination({ code, timedOut: exit.timedOut, reason, signal }, command);
        updateRecord({
          state: 'exited',
          completedAt: nowIso(),
          durationMs: Date.now() - Date.parse(startedAt),
          exitCode: code,
          exitSignal: signal,
          terminationReason: reason,
          timedOut: exit.timedOut,
          noOutputTimedOut: exit.noOutputTimedOut,
          stdinOpen: false,
          waitingForInputHint: false,
          ...(stdoutCapture.truncated ? { stdoutTruncated: true } : {}),
          ...(stderrCapture.truncated ? { stderrTruncated: true } : {}),
          completionSummary: outcome.ok ? buildSummary(code, stderr, stdout) : undefined,
          failureSummary: outcome.ok ? undefined : (buildSummary(code, stderr, stdout) || outcome.label),
          ...(workspaceResult?.workspaceChanges.length ? {
            workspacePath: workspaceResult.workspacePath,
            workspaceChanges: workspaceResult.workspaceChanges,
            workspaceSnapshots: workspaceResult.workspaceSnapshots,
            workspaceChangeSource: workspaceResult.workspaceChangeSource,
            ...(workspaceResult.truncated ? { workspaceChangesTruncated: true } : {}),
          } : {}),
        }, 'process_run_exited');
        if (workspaceResult?.workspaceChanges.length) {
          this.persistAndBroadcast(record, 'workspace_changes', {
            runId,
            sessionId: record.sessionId,
            toolCallId: record.toolCallId,
            workspacePath: workspaceResult.workspacePath,
            workspaceChanges: workspaceResult.workspaceChanges,
            workspaceSnapshots: workspaceResult.workspaceSnapshots,
            workspaceChangeSource: workspaceResult.workspaceChangeSource,
            ...(workspaceResult.truncated ? { workspaceChangesTruncated: true } : {}),
          });
        }
        this.active.delete(runId);
        const phases = timing.report(directInvocation ? 'direct' : warmChild ? 'warm-ps' : windowsPS ? 'cold-ps' : 'shell', forced);
        resolveWait(exit);
        if (phases.totalMs! >= 500 || process.env.PROMETHEUS_COMMAND_TIMING === '1') {
          console.info('[command-timing] ' + JSON.stringify(phases));
        }
    };
    child.on('close', (code, signal) => { void finishRun(code, signal); });
    // A foreground command is over when its process exits. A server it left running
    // can hold the output pipes open, so `close` may never come: settle once output
    // has been quiet for a moment instead of reporting a timeout. Supervised
    // background runs keep following the pipes, because there the child is the point.
    const settleAfterExit = (code: number | null, signal: NodeJS.Signals | null, waitMs = EXIT_QUIET_MS): void => {
      const quiet = setTimeout(() => {
        // Timers run before pending pipe reads: let a busy event loop drain first.
        setImmediate(() => {
          if (settled) return;
          const remaining = lastChunkAt + EXIT_QUIET_MS - Date.now();
          if (remaining > 0) return settleAfterExit(code, signal, remaining);
          (child.stdout as any).unref?.();
          (child.stderr as any).unref?.();
          void finishRun(code, signal, true);
        });
      }, waitMs);
      quiet.unref();
    };

    const managed: ManagedProcessRun = {
      runId,
      pid: child.pid,
      record,
      wait: async () => waitPromise,
      cancel: (reason = 'manual_cancel') => {
        if (settled) return;
        forcedReason = reason;
        updateRecord({ state: 'exiting', terminationReason: reason });
        killProcessTree(child);
        // A detached child can keep stdout/stderr pipe handles open after the
        // shell is killed. Node then never emits `close`, so a 30-second tool
        // timeout can hold the chat turn until its 10-minute watchdog fires.
        // Settle the captured run after a short drain window in that case.
        if (!forcedCloseTimer) {
          forcedCloseTimer = setTimeout(() => {
            try { child.stdout.destroy(); } catch {}
            try { child.stderr.destroy(); } catch {}
            void finishRun(child.exitCode, child.signalCode, true);
          }, 3_000);
        }
      },
      write: (data: string) => {
        if (!child.stdin?.writable) return false;
        child.stdin.write(String(data));
        return true;
      },
      closeStdin: () => {
        if (!child.stdin?.writable) return false;
        child.stdin.end();
        updateRecord({ stdinOpen: false, waitingForInputHint: false });
        return true;
      },
    };

    this.active.set(runId, managed);
    return managed;
  }

  private async spawnPty(
    input: ProcessSpawnInput,
    record: ProcessRunRecord,
    invocation: ReturnType<typeof getShellInvocation>,
    workspaceTracker: ManagedTerminalWorkspaceTracker | null,
  ): Promise<ManagedProcessRun> {
    const runId = record.runId;
    const cwd = record.cwd;
    const stdoutCapture = new BoundedOutputCapture();
    let settled = false;
    let forcedReason: ProcessTerminationReason | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let noOutputTimer: NodeJS.Timeout | null = null;
    const captureOutput = input.captureOutput !== false;
    const outputBatch = new ProcessOutputBatcher((stream, chunk, sequence) => {
      this.persistAndBroadcast(record, 'process_run_output', { stream, chunk, sequence });
      try { input.onOutput?.({ runId, stream, chunk, sequence }); } catch {}
    });

    const updateRecord = (patch: Partial<ProcessRunRecord>, eventType = 'process_run_update', extra: Record<string, unknown> = {}) => {
      Object.assign(record, patch, { updatedAt: nowIso() });
      this.persistAndBroadcast(record, eventType, extra);
    };

    const touchOutput = () => {
      const ts = nowIso();
      record.lastOutputAt = ts;
      record.updatedAt = ts;
      if (input.noOutputTimeoutMs && input.noOutputTimeoutMs > 0 && !settled) {
        if (noOutputTimer) clearTimeout(noOutputTimer);
        noOutputTimer = setTimeout(() => {
          forcedReason = 'no_output_timeout';
          managed.cancel('no_output_timeout');
        }, input.noOutputTimeoutMs);
        if (typeof (noOutputTimer as any).unref === 'function') (noOutputTimer as any).unref();
      }
    };

    const ptyProcess = pty.spawn(invocation.shell, invocation.args, {
      name: 'xterm-color',
      cols: record.cols || 120,
      rows: record.rows || 30,
      cwd,
      env: resolveCommandEnv() as any,
    });

    const onChunk = (chunk: string) => {
      const text = String(chunk);
      if (captureOutput) {
        stdoutCapture.append(text);
      }
      record.stdoutBytes += Buffer.byteLength(text);
      this.appendOutput(runId, 'stdout', text);
      record.outputPreview = trimPreview(`${record.outputPreview}${text}`);
      record.outputSeq = Number(record.outputSeq || 0) + 1;
      record.waitingForInputHint = /(?:press any key|password|passphrase|enter .*:|continue\?|y\/n|\[y\/n\]|waiting for input)/i.test(record.outputPreview);
      touchOutput();
      outputBatch.push('stdout', text, record.outputSeq);
      input.onStdoutChunk?.(text);
    };

    ptyProcess.onData(onChunk);
    updateRecord({ pid: ptyProcess.pid, state: 'running' });

    if (input.input) ptyProcess.write(input.input);

    if (input.timeoutMs && input.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        forcedReason = 'overall_timeout';
        managed.cancel('overall_timeout');
      }, input.timeoutMs);
      if (typeof (timeoutTimer as any).unref === 'function') (timeoutTimer as any).unref();
    }

    const finalizeWorkspace = async (exit: ProcessRunExit): Promise<TerminalWorkspaceChangeResult | null> => {
      if (!workspaceTracker) return null;
      try {
        const result = await workspaceTracker.finalize();
        if (!result) return null;
        if (result.workspaceChanges.length) {
          Object.assign(exit, {
            workspacePath: result.workspacePath,
            workspaceChanges: result.workspaceChanges,
            workspaceSnapshots: result.workspaceSnapshots,
            workspaceChangeSource: result.workspaceChangeSource,
            ...(result.truncated ? { workspaceChangesTruncated: true } : {}),
          });
        }
        return result;
      } catch (error: any) {
        console.warn(`[ProcessSupervisor] workspace tracking failed for ${record.runId}:`, error?.message || error);
        return null;
      }
    };

    const waitPromise = new Promise<ProcessRunExit>((resolve) => {
      ptyProcess.onExit(({ exitCode, signal }) => { void (async () => {
        if (settled) return;
        settled = true;
        outputBatch.flush();
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (noOutputTimer) clearTimeout(noOutputTimer);
        const stdout = stdoutCapture.value();
        const stderr = '';
        const reason: ProcessTerminationReason = forcedReason || (signal ? 'signal' : 'exit');
        const exit: ProcessRunExit = {
          runId,
          reason,
          exitCode,
          exitSignal: signal || null,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          ...(stdoutCapture.truncated ? { stdoutTruncated: true } : {}),
          timedOut: reason === 'overall_timeout' || reason === 'no_output_timeout',
          noOutputTimedOut: reason === 'no_output_timeout',
        };
        if (workspaceTracker) updateRecord({ state: 'exiting' });
        const workspaceResult = await finalizeWorkspace(exit);
        const outcome = classifyCommandTermination({ code: exitCode, timedOut: exit.timedOut, reason, signal: signal || null });
        updateRecord({
          state: 'exited',
          completedAt: nowIso(),
          durationMs: Date.now() - Date.parse(record.startedAt),
          exitCode,
          exitSignal: signal || null,
          terminationReason: reason,
          timedOut: exit.timedOut,
          noOutputTimedOut: exit.noOutputTimedOut,
          stdinOpen: false,
          waitingForInputHint: false,
          ...(stdoutCapture.truncated ? { stdoutTruncated: true } : {}),
          completionSummary: outcome.ok ? buildSummary(exitCode, stderr, stdout) : undefined,
          failureSummary: outcome.ok ? undefined : (buildSummary(exitCode, stderr, stdout) || outcome.label),
          ...(workspaceResult?.workspaceChanges.length ? {
            workspacePath: workspaceResult.workspacePath,
            workspaceChanges: workspaceResult.workspaceChanges,
            workspaceSnapshots: workspaceResult.workspaceSnapshots,
            workspaceChangeSource: workspaceResult.workspaceChangeSource,
            ...(workspaceResult.truncated ? { workspaceChangesTruncated: true } : {}),
          } : {}),
        }, 'process_run_exited');
        if (workspaceResult?.workspaceChanges.length) {
          this.persistAndBroadcast(record, 'workspace_changes', {
            runId: record.runId,
            sessionId: record.sessionId,
            toolCallId: record.toolCallId,
            workspacePath: workspaceResult.workspacePath,
            workspaceChanges: workspaceResult.workspaceChanges,
            workspaceSnapshots: workspaceResult.workspaceSnapshots,
            workspaceChangeSource: workspaceResult.workspaceChangeSource,
            ...(workspaceResult.truncated ? { workspaceChangesTruncated: true } : {}),
          });
        }
        this.active.delete(runId);
        resolve(exit);
      })(); });
    });

    const managed: ManagedProcessRun = {
      runId,
      pid: ptyProcess.pid,
      record,
      wait: async () => waitPromise,
      cancel: (reason = 'manual_cancel') => {
        if (settled) return;
        forcedReason = reason;
        updateRecord({ state: 'exiting', terminationReason: reason });
        try { ptyProcess.kill(); } catch {}
      },
      write: (data: string) => {
        if (settled) return false;
        ptyProcess.write(String(data));
        // Interactive terminals send every keystroke here: only persist and
        // broadcast when the record actually changes.
        if (record.waitingForInputHint || !record.stdinOpen) updateRecord({ waitingForInputHint: false, stdinOpen: true });
        return true;
      },
      closeStdin: () => {
        if (settled) return false;
        updateRecord({ stdinOpen: false, waitingForInputHint: false });
        return true;
      },
      resize: (cols: number, rows: number) => {
        if (settled) return false;
        try { ptyProcess.resize(cols, rows); } catch { return false; }
        record.cols = cols;
        record.rows = rows;
        return true;
      },
    };

    this.active.set(runId, managed);
    return managed;
  }

  cancel(runId: string, reason: ProcessTerminationReason = 'manual_cancel'): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    run.cancel(reason);
    return true;
  }

  write(runId: string, data: string, appendNewline = false): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    return run.write(appendNewline ? `${data}${run.record.pty ? '\r' : '\n'}` : data);
  }

  closeStdin(runId: string): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    return run.closeStdin();
  }

  resize(runId: string, cols: number, rows: number): boolean {
    const run = this.active.get(runId);
    return !!run?.resize && run.resize(cols, rows);
  }

  /** Remember (and broadcast) that Prom typed into a user terminal so the UI can mark it. */
  recordAgentInput(runId: string, text: string): void {
    const run = this.active.get(runId);
    if (!run || run.record.owner !== 'user') return;
    const entry = { at: nowIso(), text: String(text || '').slice(0, 500), offset: run.record.stdoutBytes };
    run.record.agentInputs = [...(run.record.agentInputs || []), entry].slice(-50);
    this.persistAndBroadcast(run.record, 'process_run_agent_input', { input: entry });
  }

  private readonly launcherObservers = new Map<string, Set<(exit: NonNullable<ProcessRunRecord['launcherExit']>) => void>>();

  /** Interactive waits can return early without completing the supervised run or its exit wakes. */
  observeCommand(runId: string, complete: (value: ProcessRunExit | { launcher: NonNullable<ProcessRunRecord['launcherExit']> } | null) => void, fail: (error: unknown) => void): () => void {
    const record = this.get(runId);
    if (record?.state === 'running' && record.launcherExit) {
      complete({ launcher: record.launcherExit });
      return () => {};
    }
    const listeners = this.launcherObservers.get(runId) ?? new Set();
    const notify = (launcher: NonNullable<ProcessRunRecord['launcherExit']>) => complete({ launcher });
    listeners.add(notify);
    this.launcherObservers.set(runId, listeners);
    const stop = this.observeExit(runId, complete, fail);
    return () => {
      stop();
      listeners.delete(notify);
      if (!listeners.size) this.launcherObservers.delete(runId);
    };
  }

  private readonly completionObservers = new CompletionObservers<ProcessRunExit>();

  observeExit(runId: string, complete: (exit: ProcessRunExit | null) => void, fail: (error: unknown) => void): () => void {
    const run = this.active.get(runId);
    if (run) return this.completionObservers.subscribe(run, () => run.wait(), complete, fail);
    // Historical/missing runs settle promptly, a carried run when its disk
    // record finishes; detaching also stops the carried-run polling.
    let subscribed = true;
    const stop = new AbortController();
    void this.wait(runId, { signal: stop.signal }).then((exit) => { if (subscribed) complete(exit); }, (error) => { if (subscribed) fail(error); });
    return () => { subscribed = false; stop.abort(); };
  }

  /**
   * Exit of a run. A run owned by a draining gateway is followed on disk until
   * it finishes (or its gateway is gone and it is retired). Null only when the
   * run is unknown, still unfinished and not followable, or `timeoutMs` /
   * `signal` ended the wait first; a finished run always returns its exit.
   */
  async wait(runId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ProcessRunExit | null> {
    const run = this.active.get(runId);
    if (!run) {
      const deadline = options.timeoutMs != null ? Date.now() + Math.max(0, options.timeoutMs) : Infinity;
      let record = this.get(runId);
      while (record && record.state !== 'exited' && this.carried.has(runId)) {
        const left = deadline - Date.now();
        if (options.signal?.aborted || left <= 0) return null;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, Math.min(this.discoveryMs, left));
          function done() { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve(); }
          options.signal?.addEventListener('abort', done, { once: true });
        });
        record = this.get(runId);
      }
      if (!record || record.state !== 'exited') return null;
      const logs = this.log(runId);
      return {
        runId,
        reason: record.terminationReason || 'exit',
        exitCode: record.exitCode ?? null,
        exitSignal: record.exitSignal ?? null,
        stdout: logs.stdout.trim(),
        stderr: logs.stderr.trim(),
        stdoutTruncated: record.stdoutTruncated || logs.truncated,
        stderrTruncated: record.stderrTruncated || logs.truncated,
        timedOut: record.timedOut === true,
        noOutputTimedOut: record.noOutputTimedOut === true,
        workspacePath: record.workspacePath,
        workspaceChanges: record.workspaceChanges,
        workspaceSnapshots: record.workspaceSnapshots,
        workspaceChangeSource: record.workspaceChangeSource,
        workspaceChangesTruncated: record.workspaceChangesTruncated,
      };
    }
    return run.wait();
  }

  private persistAndBroadcast(record: ProcessRunRecord, eventType: string, extra: Record<string, unknown> = {}): void {
    const now = Date.now();
    // Streaming logs are already asynchronously appended. Do not force a
    // synchronous temp-file write + rename for every output batch; lifecycle
    // updates (including exit) still checkpoint the complete record durably.
    if (eventType !== 'process_run_output') {
      try {
        this.store.writeRecord(record);
      } catch (error) {
        this.warnPersistenceFailure(`persisting record ${record.runId}`, error);
      }
    }
    try {
      // Full records, shellCommand and output logs remain available via process
      // status/log APIs; streaming output only needs identity + its new chunk.
      const run = eventType === 'process_run_output'
        ? { runId: record.runId, sessionId: record.sessionId, toolCallId: record.toolCallId,
            state: record.state, outputSeq: record.outputSeq }
        : { ...record, shellCommand: undefined,
            outputPreview: String(record.outputPreview || '').slice(-1_024),
            command: String(record.command || '').slice(0, 500),
            workspaceSnapshots: undefined, workspaceChanges: undefined };
      broadcastWS({ type: eventType, sessionId: record.sessionId, run, ...extra, timestamp: now });
    } catch {
      // WebSocket broadcast is best-effort.
    }
  }

  private async markStaleRunsExited(): Promise<void> {
    let corrected = 0;
    for (const record of this.store.unfinishedRecords()) {
      if (record.state !== 'running' && record.state !== 'starting' && record.state !== 'exiting') continue;
      if (this.active.has(record.runId)) continue;
      if (isOwnerGeneration(record.ownerGeneration)) {
        // Owned by a generation: never retired on age, only once that
        // generation is gone (a recycled PID does not keep it alive).
        if (record.ownerGeneration.id === this.generation.id) continue;
        this.carry(record);
        this.refreshCarried(record.runId);
        if (++corrected % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        continue;
      }
      if (Date.parse(record.startedAt) >= this.initializedAt) continue;
      const updated: ProcessRunRecord = {
        ...record,
        state: 'exited',
        completedAt: record.completedAt || nowIso(),
        updatedAt: nowIso(),
        terminationReason: record.terminationReason || 'gateway_exit',
      };
      try {
        this.store.writeRecord(updated);
      } catch (error) {
        this.warnPersistenceFailure(`marking stale record ${record.runId}`, error);
      }
      if (++corrected % 16 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Commands a draining predecessor starts after this inventory.
    this.discover(true);
    this.ensureDiscoveryTimer();
  }
}

const UNFINISHED_STATES = new Set(['starting', 'running', 'exiting']);

let supervisor: ProcessSupervisor | null = null;

export function getProcessSupervisor(): ProcessSupervisor {
  if (!supervisor) {
    const root = path.join(getConfig().getConfigDir(), 'processes');
    supervisor = new ProcessSupervisor(new ProcessRunStore(root));
    // Have a warm powershell.exe ready before the first shell-path command.
    if (process.platform === 'win32') {
      setImmediate(() => {
        try {
          prewarmPowerShell(
            process.env.PROMETHEUS_POWERSHELL_PATH || 'powershell.exe',
            resolveCommandEnv(),
            path.resolve(String(getConfig().getWorkspacePath() || process.cwd())),
          );
        } catch { /* best effort */ }
      });
    }
  }
  return supervisor;
}
