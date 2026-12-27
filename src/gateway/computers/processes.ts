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

const run = (command: string, args: string[], timeout = 15_000): Promise<string> => new Promise((resolve) => {
  execFile(command, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 }, (_error, stdout) => resolve(String(stdout || '')));
});

const WINDOWS_LIST = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) }";

async function listProcesses(): Promise<Row[]> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LIST]);
    return out.split(/\r?\n/).map((line) => line.trim().split(' ').map(Number)).filter((row) => row.length === 3 && row[0] > 0)
      .map(([pid, ppid, startedAt]) => ({ pid, ppid, pgid: 0, startedAt }));
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,pgid=,stat=']);
  return out.split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row.length >= 4 && !row[3].startsWith('Z'))
    .map(([pid, ppid, pgid]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startedAt: 0 }));
}

async function jobProcesses(root: number, startedAt: number): Promise<number[]> {
  const rows = await listProcesses();
  const found = new Set<number>();
  if (process.platform !== 'win32') for (const row of rows) if (row.pgid === root) found.add(row.pid);
  const parents = [root];
  while (parents.length) {
    const parent = parents.pop()!;
    for (const row of rows) {
      // Windows keeps a dead parent's id and reuses ids, so an older process can
      // look like a child of this job. Only processes started after it count.
      if (row.ppid !== parent || found.has(row.pid) || (process.platform === 'win32' && row.startedAt < startedAt - 1_000)) continue;
      found.add(row.pid);
      parents.push(row.pid);
    }
    if (parent === root && rows.some((row) => row.pid === root && (process.platform !== 'win32' || row.startedAt >= startedAt - 1_000))) found.add(root);
  }
  found.delete(process.pid);
  return [...found];
}

const signal = (pid: number, name: NodeJS.Signals): void => { try { process.kill(pid, name); } catch { /* already gone */ } };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Stops the job's processes. True only when none that can be seen are left. */
export async function stopTree(root: number, startedAt: number): Promise<boolean> {
  let alive = await jobProcesses(root, startedAt);
  if (!alive.length) return true;
  if (process.platform !== 'win32') {
    for (const pid of alive) signal(pid, 'SIGTERM');
    for (let i = 0; i < 10 && alive.length; i += 1) { await pause(200); alive = await jobProcesses(root, startedAt); }
  }
  for (let i = 0; i < 5 && alive.length; i += 1) {
    if (process.platform === 'win32') await run('taskkill.exe', ['/F', ...alive.flatMap((pid) => ['/PID', String(pid)])]);
    else for (const pid of alive) signal(pid, 'SIGKILL');
    await pause(150);
    alive = await jobProcesses(root, startedAt);
  }
  return alive.length === 0;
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
    ? "foreach ($t in 'node','npm','git','python') { $c = Get-Command $t -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { \"$t=$((& $t --version 2>$null | Select-Object -First 1))\" } }"
    : "clt=1; if [ \"$(uname)\" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then clt=0; fi; for t in node npm git python3 swift xcodebuild; do p=$(command -v $t 2>/dev/null) || continue; case \"$p\" in /usr/bin/*) [ $clt = 1 ] || continue;; esac; if [ $t = xcodebuild ]; then v=$(xcodebuild -version 2>/dev/null | head -n 1); [ -n \"$v\" ] || continue; else v=$($t --version 2>/dev/null | head -n 1); fi; echo \"$t=$v\"; done";
  const out = await new Promise<string>((resolve) => {
    execFile(shell, args(script), { env: jobEnv(), cwd: os.homedir(), windowsHide: true, timeout: 30_000 }, (_error, stdout) => resolve(String(stdout || '')));
  });
  const tools: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const match = /^(node|npm|git|python3?|swift|xcodebuild)=(.{0,80})/.exec(line.trim());
    if (match) tools[match[1]] = match[2].replace(/^(v|git version |Python |Xcode )/, '').trim() || 'installed';
  }
  return tools;
}

export async function osVersion(): Promise<string> {
  if (process.platform === 'darwin') return `macOS ${(await run('/usr/bin/sw_vers', ['-productVersion'])).trim() || os.release()}`;
  return `${process.platform === 'win32' ? 'Windows' : os.type()} ${os.release()}`;
}
