
/**
 * browser-tools.ts - Browser Automation for Prometheus
 *
 * Strategy: use the Electron in-house browser by default in the desktop app.
 * The Prometheus-owned Chrome/CDP lane and the user's Chrome extension remain
 * available as explicit secondary targets.
 * Background agents, tasks, and team agents get isolated persistent profiles
 * and CDP ports derived from their stable owner identity.
 *
 * Snapshot: DOM-based element scraping (reliable across all Playwright versions).
 * No dependency on deprecated page.accessibility or page.ariaSnapshot APIs.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

import { BrowserPerformanceObserver, markBrowserPerformance, BrowserProfileKind } from './types.js';


export let playwrightModule: any = null;
export let playwrightChecked = false;

export function ensurePlaywrightBrowsersPath(): void {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  try {
    const os = require('os') as typeof import('os');
    const path = require('path') as typeof import('path');
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(os.homedir(), '.playwright-browsers');
  } catch {
    // Best-effort only; Playwright has its own defaults.
  }
}

export async function findBundledChromiumExecutable(): Promise<string | null> {
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  const home = os.homedir();
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, '.playwright-browsers'),
    path.join(home, '.playwright-browsers'),
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Caches', 'ms-playwright')
      : process.platform === 'win32'
        ? path.join(home, 'AppData', 'Local', 'ms-playwright')
        : path.join(home, '.cache', 'ms-playwright'),
  ];

  const exeCandidates = process.platform === 'darwin'
    ? ['chrome-mac/Chromium.app/Contents/MacOS/Chromium']
    : process.platform === 'win32'
      ? ['chrome-win/chrome.exe']
      : ['chrome-linux/chrome'];

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.toLowerCase().startsWith('chromium-'))
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a));
      for (const dir of dirs) {
        for (const rel of exeCandidates) {
          const candidate = path.join(root, dir, rel);
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    } catch {
      // Continue scanning other roots.
    }
  }
  return null;
}

export async function findBrowserExecutableForPlaywright(): Promise<string | null> {
  const fs = await import('fs');
  const chromePaths = [
    process.env.CHROME_PATH,
    process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '',
    process.platform === 'linux' ? '/usr/bin/google-chrome' : '',
    process.platform === 'linux' ? '/usr/bin/google-chrome-stable' : '',
    process.platform === 'linux' ? '/usr/bin/chromium-browser' : '',
    process.platform === 'linux' ? '/usr/bin/chromium' : '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    await findBundledChromiumExecutable(),
  ].filter(Boolean) as string[];
  return chromePaths.find((candidate) => fs.existsSync(candidate)) || null;
}

export async function getPW(): Promise<any | null> {
  if (playwrightChecked) return playwrightModule;
  playwrightChecked = true;
  ensurePlaywrightBrowsersPath();
  try {
    playwrightModule = await (Function('return import("playwright")')() as Promise<any>);
    return playwrightModule;
  } catch {
    console.warn('[Browser] Playwright not installed. Run: npm install playwright && npx playwright install chromium');
    return null;
  }
}

export async function isPortOpen(port: number, timeoutMs: number = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
      cache: 'no-store',
    } as any);
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function escapePowerShellSingleQuoted(value: string): string {
  return String(value || '').replace(/'/g, "''");
}

export function escapeRegExp(value: string): string {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Value of `--option=value` in a command line, or ''. The option must start a token
 * (line start, whitespace, or a quote). Windows (Node) quotes an argument with spaces
 * as `"--option=C:\a b\c"`. POSIX `ps` joins args unquoted, so an unquoted value runs
 * up to whitespace before the next `-flag`, or the end of the line.
 */
export function readCommandLineOption(commandLine: string, option: string): string {
  const raw = String(commandLine || '');
  const needle = `${option}=`;
  let from = 0;
  for (;;) {
    const at = raw.indexOf(needle, from);
    if (at < 0) return '';
    if (at === 0 || /[\s"]/.test(raw[at - 1])) {
      const rest = raw.slice(at + needle.length);
      if (rest.startsWith('"')) {
        const end = rest.indexOf('"', 1);
        return (end < 0 ? rest.slice(1) : rest.slice(1, end)).trim();
      }
      // Whole argument quoted by the writer: "--opt=value with spaces". The value ends at the closing quote.
      if (at > 0 && raw[at - 1] === '"') {
        const end = rest.indexOf('"');
        return (end < 0 ? rest : rest.slice(0, end)).trim();
      }
      return rest.slice(0, rest.search(/\s+-|$/)).trim();
    }
    from = at + 1;
  }
}

/** Case is folded only on Windows, where the file system is case-insensitive by default. */
export function normalizeCommandLinePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = String(value || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  const sep = platform === 'win32' ? '\\' : '/';
  const normalized = path.resolve(trimmed).replace(/[\\/]+/g, sep).replace(/[\\/]+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Whether the command line's `--user-data-dir` is exactly this profile (after normalization). */
export function commandLineHasUserDataDir(commandLine: string, profileDir: string, platform: NodeJS.Platform = process.platform): boolean {
  const expected = normalizeCommandLinePath(profileDir, platform);
  const actual = readCommandLineOption(commandLine, '--user-data-dir');
  return !!expected && !!actual && normalizeCommandLinePath(actual, platform) === expected;
}

function commandLineHasDebugPort(commandLine: string, debugPort: number): boolean {
  return new RegExp(`(?:^|[\\s"])--remote-debugging-port=${Math.trunc(Number(debugPort))}(?=$|[\\s"])`).test(String(commandLine || ''));
}


/** Exact owner check: this command line serves Prometheus' debug port AND this profile. */
export function isPrometheusDebugProcess(commandLine: string, debugPort: number, profileDir: string, platform: NodeJS.Platform = process.platform): boolean {
  return commandLineHasDebugPort(commandLine, debugPort) && commandLineHasUserDataDir(commandLine, profileDir, platform);
}

/**
 * Pure ownership decision for a debug port that is already listening. Only the OS
 * socket owner counts: other processes that merely carry matching arguments cannot
 * vouch for it. Anything uncertain (no listener found, several listeners, argv not
 * readable) is refused, and nothing is terminated.
 */
export function decideDebugPortOwner(input: {
  debugPort: number;
  profileDir: string;
  listenerPids: number[] | null;
  listenerCommandLine: string | null;
  platform?: NodeJS.Platform;
}): { ok: true; pid: number } | { ok: false; reason: string } {
  const platform = input.platform ?? process.platform;
  const port = Math.trunc(Number(input.debugPort));
  const pids = input.listenerPids;
  if (pids === null) {
    return { ok: false, reason: `Could not determine which process listens on debug port ${port}. Prometheus will not attach to an unidentified Chrome.` };
  }
  if (pids.length === 0) {
    return { ok: false, reason: `No listening process could be identified on debug port ${port}. Prometheus will not attach to an unidentified Chrome.` };
  }
  if (pids.length > 1) {
    return { ok: false, reason: `Several processes (${pids.join(', ')}) listen on debug port ${port}. Prometheus will not guess which one is Chrome for ${input.profileDir}.` };
  }
  const pid = pids[0];
  if (input.listenerCommandLine === null) {
    return { ok: false, reason: `Could not read the command line of process ${pid} listening on debug port ${port}. Prometheus will not attach to it.` };
  }
  if (isPrometheusDebugProcess(input.listenerCommandLine, port, input.profileDir, platform)) {
    return { ok: true, pid };
  }
  if (!commandLineHasDebugPort(input.listenerCommandLine, port)) {
    return { ok: false, reason: `Process ${pid} listens on debug port ${port} but was not started with --remote-debugging-port=${port}. Prometheus will not attach to it.` };
  }
  const actual = readCommandLineOption(input.listenerCommandLine, '--user-data-dir');
  const using = actual ? `using ${actual}` : 'with no --user-data-dir (default profile)';
  return {
    ok: false,
    reason: `Chrome debug port ${port} is served by process ${pid}, a Chrome ${using}, not ${input.profileDir}. Prometheus will not attach to it. Close that Chrome window (or restart the browser target) and try again.`,
  };
}

function parsePidLines(text: string): number[] {
  const pids = new Set<number>();
  for (const line of String(text || '').split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

const PROBE_OPTIONS = { timeout: 5000, maxBuffer: 256 * 1024 };

/** PIDs holding a LISTEN socket on the debug port, from the OS socket table. null = not determinable. */
export async function findDebugPortListenerPids(debugPort: number): Promise<number[] | null> {
  const port = Math.trunc(Number(debugPort));
  if (!(port > 0 && port < 65536)) return null;
  try {
    if (process.platform === 'win32') {
      // netstat is native, so no PowerShell startup. Localized state words match nothing and fail closed.
      const result = await execFileCapture('netstat.exe', ['-ano', '-p', 'tcp'], PROBE_OPTIONS);
      const pids = result.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((cols) => cols.length === 5 && cols[3] === 'LISTENING' && cols[1].endsWith(`:${port}`)).map((cols) => cols[4]);
      return parsePidLines(pids.join('\n'));
    }
    if (process.platform === 'darwin') {
      const result = await execFileCapture('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], PROBE_OPTIONS);
      return parsePidLines(result.stdout.split(/\r?\n/).filter((line) => line.startsWith('p')).map((line) => line.slice(1)).join('\n'));
    }
    const result = await execFileCapture('ss', ['-H', '-ltnp', `sport = :${port}`], PROBE_OPTIONS);
    const pids: string[] = [];
    const re = /pid=(\d+)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(result.stdout))) pids.push(match[1]);
    return parsePidLines(pids.join('\n'));
  } catch {
    return null;
  }
}

/**
 * Join argv into one line that readCommandLineOption reads exactly: an argument with
 * whitespace is double-quoted. An argument containing a double quote cannot be parsed: null.
 */
export function joinPosixArgv(args: string[]): string | null {
  if (args.some((arg) => arg.includes('"'))) return null;
  return args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ');
}

/** Full command line of one PID (scoped read, never the platform-wide list). null = unreadable. */
export async function readProcessCommandLine(pid: number): Promise<string | null> {
  const id = Math.trunc(Number(pid));
  if (!(id > 0)) return null;
  try {
    if (process.platform === 'win32') {
      // wmic is scoped to one PID and starts far faster than PowerShell. CIM is the fallback when wmic is absent.
      try {
        const result = await execFileCapture('wmic.exe', ['process', 'where', `ProcessId=${id}`, 'get', 'CommandLine', '/value'], PROBE_OPTIONS);
        const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('CommandLine='));
        if (line !== undefined) return line.slice('CommandLine='.length).trim() || null;
      } catch { /* wmic missing: fall through to CIM */ }
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${id}").CommandLine`;
      const result = await execFileCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], PROBE_OPTIONS);
      return result.stdout.trim() || null;
    }
    if (process.platform === 'linux') {
      // Exact argv: NUL-separated and untruncated. Unreadable or quote-bearing argv returns null (refuse).
      const raw = fs.readFileSync(`/proc/${id}/cmdline`, 'utf8');
      const args = raw.split('\0').filter((arg) => arg.length > 0);
      return args.length ? joinPosixArgv(args) : null;
    }
    // macOS ps joins argv unquoted; readCommandLineOption stops an unquoted value at the next -flag.
    const result = await execFileCapture('ps', ['-o', 'args=', '-p', String(id)], PROBE_OPTIONS);
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Fail closed before attaching to a debug port that is already listening. The port
 * can answer for a Chrome on another profile (an old CHROME_PROFILE, or a Chrome the
 * user started on the same port). Nothing is cached: every attach re-reads the socket
 * owner, so a PID that was verified earlier is never trusted again on its own.
 */
export async function assertDebugPortOwnedByProfile(debugPort: number, profileDir: string): Promise<void> {
  const listenerPids = await findDebugPortListenerPids(debugPort);
  const listenerPid = listenerPids?.length === 1 ? listenerPids[0] : 0;
  const listenerCommandLine = listenerPid ? await readProcessCommandLine(listenerPid) : null;
  const decision = decideDebugPortOwner({ debugPort, profileDir, listenerPids, listenerCommandLine });
  if (!decision.ok) throw new Error(decision.reason);
}



export async function execFileCapture(command: string, args: string[], options: Record<string, any> = {}): Promise<{ stdout: string; stderr: string }> {
  const { execFile } = await import('child_process');
  return new Promise((resolve, reject) => {
    execFile(command, args, { ...options, windowsHide: true }, (error: any, stdout: any, stderr: any) => {
      if (error) {
        error.stdout = String(stdout || '');
        error.stderr = String(stderr || '');
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** Find only the browser process that owns Prometheus' exact debugger port and profile. */
export async function findPrometheusDebugProcesses(debugPort: number, profileDir: string): Promise<Array<{ pid: number; commandLine: string }>> {
  const portToken = `--remote-debugging-port=${debugPort}`;
  const profileToken = path.resolve(profileDir);
  try {
    if (process.platform === 'win32') {
      const script = `$port='${escapePowerShellSingleQuoted(portToken)}'; $targetProfile='${escapePowerShellSingleQuoted(profileToken)}'; ` +
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $port + '*') -and $_.CommandLine -like ('*' + $targetProfile + '*') } | ` +
        `Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
      const result = await execFileCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
      if (!result.stdout.trim()) return [];
      const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .map((row: any) => ({ pid: Number(row?.ProcessId || 0), commandLine: String(row?.CommandLine || '') }))
        .filter((row) => row.pid > 0 && row.pid !== process.pid && isPrometheusDebugProcess(row.commandLine, debugPort, profileDir));
    }
    const result = await execFileCapture('ps', ['-eo', 'pid=,args='], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    return result.stdout.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!match || !isPrometheusDebugProcess(match[2], debugPort, profileToken)) return [];
      const pid = Number(match[1]);
      return pid > 0 && pid !== process.pid ? [{ pid, commandLine: match[2] }] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Find top-level Chrome browser processes whose --user-data-dir basename starts
 * with `profilePrefix` under `profileRoot`. Child processes (--type=...) are
 * excluded because killing the browser process with /T reaps them.
 */
export async function findChromeProcessesByProfilePrefix(profileRoot: string, profilePrefix: string): Promise<Array<{ pid: number; commandLine: string; profileDir: string; debugPort: number }>> {
  const root = path.resolve(profileRoot);
  const match = (commandLine: string) => {
    if (!commandLine || /--type=/.test(commandLine)) return null;
    const profile = readCommandLineOption(commandLine, '--user-data-dir');
    if (!profile) return null;
    const resolved = path.resolve(profile);
    if (path.dirname(resolved).toLowerCase() !== root.toLowerCase()) return null;
    if (!path.basename(resolved).startsWith(profilePrefix)) return null;
    const debugPort = Number(readCommandLineOption(commandLine, '--remote-debugging-port') || 0);
    return { profileDir: resolved, debugPort };
  };
  try {
    if (process.platform === 'win32') {
      const token = `${path.sep}${profilePrefix}`;
      const script = `$token='${escapePowerShellSingleQuoted(token)}'; ` +
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $token + '*') -and $_.CommandLine -notlike '*--type=*' } | ` +
        `Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
      const result = await execFileCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
      if (!result.stdout.trim()) return [];
      const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows.flatMap((row: any) => {
        const pid = Number(row?.ProcessId || 0);
        const commandLine = String(row?.CommandLine || '');
        const info = match(commandLine);
        return info && pid > 0 && pid !== process.pid ? [{ pid, commandLine, ...info }] : [];
      });
    }
    const result = await execFileCapture('ps', ['-eo', 'pid=,args='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    return result.stdout.split(/\r?\n/).flatMap((line) => {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m) return [];
      const info = match(m[2]);
      const pid = Number(m[1]);
      return info && pid > 0 && pid !== process.pid ? [{ pid, commandLine: m[2], ...info }] : [];
    });
  } catch {
    return [];
  }
}

export async function killProcessTree(pid: number): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      await execFileCapture('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 8000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Actually shut down a Chrome process that this gateway launched.
 *
 * Playwright's browser.close() on a connectOverCDP() browser only DISCONNECTS;
 * the detached Chrome keeps running. That leaked one visible Chrome window per
 * isolated browser session (notably every X thread scrape). Ask Chrome to quit
 * over CDP first, then fall back to killing the exact port+profile process.
 */
export async function terminateLaunchedChrome(browser: any, debugPort?: number, profileDir?: string): Promise<boolean> {
  try {
    const cdp = await browser?.newBrowserCDPSession?.();
    if (cdp) await Promise.race([cdp.send('Browser.close'), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // Disconnect during Browser.close is expected.
  }
  if (!debugPort) return true;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (!(await isPortOpen(debugPort, 400))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!profileDir) return false;
  return recoverStuckPrometheusChrome(debugPort, profileDir);
}

export function isPrometheusManagedChromeProfile(profileDir: string): boolean {
  const resolved = path.resolve(profileDir);
  const root = path.resolve(os.homedir(), '.prometheus');
  const relative = path.relative(root, resolved);
  // The default and background profiles live below .prometheus. An explicit
  // opt-in is required before recovery can ever target a custom profile path.
  return (
    !!relative
    && !relative.startsWith('..')
    && !path.isAbsolute(relative)
  ) || process.env.PROMETHEUS_ALLOW_CDP_RECOVERY === '1';
}

export async function recoverStuckPrometheusChrome(debugPort: number, profileDir: string): Promise<boolean> {
  if (!isPrometheusManagedChromeProfile(profileDir)) return false;
  const processes = await findPrometheusDebugProcesses(debugPort, profileDir);
  if (!processes.length) return false;
  let terminated = false;
  for (const processInfo of processes) {
    try {
      if (process.platform === 'win32') {
        await execFileCapture('taskkill.exe', ['/PID', String(processInfo.pid), '/T', '/F'], { timeout: 8000 });
      } else {
        process.kill(processInfo.pid, 'SIGTERM');
      }
      terminated = true;
    } catch {}
  }
  if (!terminated) return false;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (!(await isPortOpen(debugPort, 500))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return !(await isPortOpen(debugPort, 500));
}

export async function connectOverCDPWithTimeout(pw: any, debugPort: number, timeoutMs: number = 5000): Promise<any> {
  return await pw.chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: timeoutMs });
}

export async function connectOverCDPWithRetry(
  pw: any,
  debugPort: number,
  onPerformanceStage?: BrowserPerformanceObserver,
): Promise<any> {
  const startedAt = Date.now();
  let lastError: unknown = null;
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, Math.min(1000, 250 * (attempt - 1))));
    markBrowserPerformance(onPerformanceStage, 'cdp_attach_attempt', { attempt, debugPort });
    try {
      const browser = await connectOverCDPWithTimeout(pw, debugPort);
      markBrowserPerformance(onPerformanceStage, 'cdp_attach_done', {
        attempt,
        attempts: attempt,
        durationMs: Math.max(0, Date.now() - startedAt),
        debugPort,
      });
      return browser;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        markBrowserPerformance(onPerformanceStage, 'cdp_attach_retry', { attempt, debugPort, errorCode: 'cdp_attach' });
      }
    }
  }
  markBrowserPerformance(onPerformanceStage, 'cdp_attach_error', {
    attempts,
    durationMs: Math.max(0, Date.now() - startedAt),
    debugPort,
    errorCode: 'cdp_attach',
  });
  throw lastError instanceof Error ? lastError : new Error('CDP attach failed.');
}

export function getMainChromeDebugPort(): number {
  return Number(process.env.CHROME_DEBUG_PORT || '9222');
}

export function getUserChromeDebugPort(): number {
  return Number(process.env.USER_CHROME_DEBUG_PORT || process.env.CHROME_USER_DEBUG_PORT || '9223');
}

export function normalizeBrowserProfileKind(value: unknown): BrowserProfileKind {
  const raw = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (['inhouse', 'in_house', 'in_app', 'electron', 'electron_browser', 'prometheus_inhouse', 'prometheus_in_house'].includes(raw)) return 'inhouse';
  if (['user', 'user_chrome', 'current', 'current_chrome', 'real', 'real_profile'].includes(raw)) return 'user';
  return 'prometheus';
}

export function getBrowserProfileLabel(kind: BrowserProfileKind): string {
  if (kind === 'inhouse') return 'Prometheus in-house browser';
  return kind === 'user' ? 'user Chrome profile' : 'Prometheus browser profile';
}

export function getInHouseBrowserRpcConfig(): { url: string; token: string } | null {
  const url = String(process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL || '').trim();
  // Captured from env at gateway boot (secure-access-owner.ts) so tool children cannot inherit it.
  const token = String((globalThis as any)[Symbol.for('prometheus.capturedGatewaySecrets')]?.browserRpc || process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}
