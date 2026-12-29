/**
 * Local process control for the executor: the job's shell and environment, and
 * stopping everything a job started.
 *
 * Known limit: on macOS and Linux a program that both starts its own session and
 * outlives the shell that launched it is no longer traceable to the job, so it
 * survives. Everything still in the job's process group or tree is stopped, and
 * `stopTree` reports false when something it can see refuses to die.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';

type Row = { pid: number; ppid: number; pgid: number; startedAt: number };
/** A job's shell. `startedAt` is the system's own figure once known; `endedAt` is set when its exit was seen. */
export type Root = { pid: number; startedAt: number; endedAt?: number };

const run = (command: string, args: string[], timeout = 15_000): Promise<{ ok: boolean; text: string }> => new Promise((resolve) => {
  execFile(command, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => resolve({ ok: !error, text: String(stdout || '') }));
});

const WINDOWS_LIST = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) }";

/** Null when the system could not say. A list without this very process in it is not a real list. */
async function listProcesses(): Promise<Row[] | null> {
  const windows = process.platform === 'win32';
  const { ok, text } = windows
    ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST], 60_000) // Slow on a busy PC, and giving up leaves the job's ending in doubt.
    : await run('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=']);
  if (!ok) return null;
  const all = text.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((row) => Number(row[0]) > 0).map((row) => (windows
    ? { pid: Number(row[0]), ppid: Number(row[1]), pgid: 0, startedAt: Number(row[2]), zombie: false }
    : { pid: Number(row[0]), ppid: Number(row[1]), pgid: Number(row[2]), startedAt: Date.parse(row.slice(4).join(' ')) || 0, zombie: row[3]?.startsWith('Z') === true }));
  return all.some((row) => row.pid === process.pid) ? all.filter((row) => !row.zombie) : null;
}

/** When the system says a process started. Compared later with the same source, so clock drift does not matter. */
export async function startOf(pid: number): Promise<number | null> {
  return (await listProcesses())?.find((row) => row.pid === pid)?.startedAt ?? null;
}

/**
 * The job's processes, by identity rather than by number alone, because ids are
 * reused: the shell must have the recorded start time, a child cannot be older
 * than its parent, and the shell has no new children after it ended.
 */
export function pickJobProcesses(rows: Row[], root: Root, self = process.pid): number[] {
  const slack = 2_000; // start times can be rounded to a second
  const top = rows.find((row) => row.pid === root.pid);
  const reused = Boolean(top) && Math.abs(top!.startedAt - root.startedAt) > slack;
  const ended = root.endedAt ?? (reused ? top!.startedAt : Infinity);
  const found = new Map<number, number>();
  const visit: Array<{ pid: number; startedAt: number; ended: number }> = [{ pid: root.pid, startedAt: root.startedAt - slack, ended }];
  if (top && !reused) found.set(top.pid, top.startedAt);
  // A process group keeps its number reserved while anything is left in it, so a reused number means the group is gone.
  if (!reused) for (const row of rows) {
    if (row.pgid !== root.pid || row.pid === root.pid || row.pid === self || row.startedAt < root.startedAt - slack) continue;
    found.set(row.pid, row.startedAt);
    visit.push({ pid: row.pid, startedAt: row.startedAt, ended: Infinity });
  }
  for (const seen = new Set<number>(); visit.length;) {
    const parent = visit.pop()!;
    if (seen.has(parent.pid)) continue;
    seen.add(parent.pid);
    for (const row of rows) {
      if (row.ppid !== parent.pid || row.pid === self || row.pid === root.pid || row.startedAt < parent.startedAt || row.startedAt > parent.ended) continue;
      found.set(row.pid, row.startedAt);
      visit.push({ pid: row.pid, startedAt: row.startedAt, ended: Infinity });
    }
  }
  return [...found.keys()];
}

const signal = (pid: number, name: NodeJS.Signals): void => { try { process.kill(pid, name); } catch { /* already gone */ } };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Stops the job's processes. True only when the system confirmed that none are left. */
export async function stopTree(root: Root, list: () => Promise<Row[] | null> = listProcesses): Promise<boolean> {
  const look = async (): Promise<number[] | null> => {
    for (let attempt = 0; attempt < 3; attempt += 1) { const rows = await list(); if (rows) return pickJobProcesses(rows, root); await pause(300); }
    return null;
  };
  let alive = await look();
  if (alive?.length === 0) return true;
  if (process.platform !== 'win32') {
    for (const pid of alive || []) signal(pid, 'SIGTERM');
    for (let i = 0; i < 10 && alive?.length; i += 1) { await pause(200); alive = await look(); }
  }
  for (let i = 0; i < 5 && alive?.length; i += 1) {
    if (process.platform === 'win32') await run('taskkill.exe', ['/F', ...alive.flatMap((pid) => ['/PID', String(pid)])]);
    else for (const pid of alive) signal(pid, 'SIGKILL');
    await pause(150);
    alive = await look();
  }
  return alive?.length === 0;
}

export function jobShell(): { shell: string; args: (command: string) => string[] } {
  if (process.platform === 'win32') {
    return {
      shell: 'powershell.exe',
      args: (command) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }\nexit $LASTEXITCODE`],
    };
  }
  const own = process.env.SHELL || '';
  const shell = /^\/[\w./-]+\/(zsh|bash)$/.test(own) && fs.existsSync(own) ? own : fs.existsSync('/bin/zsh') && process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  return { shell, args: (command) => ['-lc', command] };
}

const ENV_POSIX = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'TMPDIR', 'TERM', 'TZ', '__CF_USER_TEXT_ENCODING'];
const ENV_WINDOWS = ['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];

/** Only named basics are passed on, so a key exported in the terminal that started the executor is not inherited. */
export function jobEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(process.platform === 'win32' ? ENV_WINDOWS : ENV_POSIX);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) if (allowed.has(process.platform === 'win32' ? key.toUpperCase() : key) || /^LC_[A-Z]+$/.test(key)) out[key] = value;
  return out;
}

/** Tool versions, resolved the same way a job resolves them. */
export async function detectTools(): Promise<Record<string, string>> {
  const { shell, args } = jobShell();
  // On a Mac without Apple's command line tools, git, python3 and swift in
  // /usr/bin are stubs that open an install window, so they are not run there.
  const script = process.platform === 'win32'
    ? "foreach ($t in 'node','npm','git','python','ffmpeg') { $c = Get-Command $t -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { \"$t=$((& $t --version 2>$null | Select-Object -First 1))\" } }"
    : "clt=1; if [ \"$(uname)\" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then clt=0; fi; for t in node npm git python3 ffmpeg swift xcodebuild; do p=$(command -v $t 2>/dev/null) || continue; case \"$p\" in /usr/bin/*) [ $clt = 1 ] || continue;; esac; if [ $t = xcodebuild ]; then v=$(xcodebuild -version 2>/dev/null | head -n 1); [ -n \"$v\" ] || continue; else v=$($t --version 2>/dev/null | head -n 1); fi; echo \"$t=$v\"; done";
  const out = await new Promise<string>((resolve) => {
    execFile(shell, args(script), { env: jobEnv(), cwd: os.homedir(), windowsHide: true, timeout: 30_000 }, (_error, stdout) => resolve(String(stdout || '')));
  });
  const tools: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const match = /^(node|npm|git|python3?|ffmpeg|swift|xcodebuild)=(.{0,80})/.exec(line.trim());
    if (match) tools[match[1]] = match[2].replace(/^(v|git version |Python |Xcode |ffmpeg version )/, '').trim() || 'installed';
  }
  // It does not know --version, so a found one answers with an error or nothing useful.
  if (tools.ffmpeg) tools.ffmpeg = 'installed';
  return tools;
}

/** Graphics cards by name. Empty when the system could not say. */
export async function detectGpu(): Promise<string[]> {
  const { text } = process.platform === 'win32'
    ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }'], 30_000)
    : process.platform === 'darwin' ? await run('/usr/sbin/system_profiler', ['SPDisplaysDataType'], 30_000) : { text: '' };
  const names = process.platform === 'darwin' ? [...text.matchAll(/Chipset Model: (.+)/g)].map((match) => match[1]) : text.split(/\r?\n/);
  return names.map((name) => name.trim()).filter(Boolean).slice(0, 4);
}

export async function osVersion(): Promise<string> {
  if (process.platform === 'darwin') return `macOS ${(await run('/usr/bin/sw_vers', ['-productVersion'])).text.trim() || os.release()}`;
  return `${process.platform === 'win32' ? 'Windows' : os.type()} ${os.release()}`;
}
