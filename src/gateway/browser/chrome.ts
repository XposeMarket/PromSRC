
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
import { isIP } from 'node:net';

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

// CommandLineToArgvW treats the executable specially: no backslash escaping,
// and the first closing quote ends a quoted executable even without a space.
function windowsArgs(line: string): string[] {
  if (!line || /^\p{White_Space}/u.test(line) || /[\0\r\n]/.test(line)) return [];
  let i = line[0] === '"' ? line.indexOf('"', 1) + 1 : line.search(/[ \t]/);
  if (i <= 0) return [];
  const args: string[] = []; // never use argv[0] as ownership evidence
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i === line.length) break;
    let arg = '', quotes = 0;
    while (i < line.length && (quotes || !/[ \t]/.test(line[i]))) {
      let slashes = 0;
      while (line[i] === '\\') { slashes++; i++; }
      if (line[i] !== '"') {
        arg += '\\'.repeat(slashes);
        if (i < line.length && (quotes || !/[ \t]/.test(line[i]))) arg += line[i++];
        continue;
      }
      arg += '\\'.repeat(Math.floor(slashes / 2));
      if (slashes % 2) arg += '"'; else quotes++;
      i++;
      while (line[i] === '"') {
        if (++quotes === 3) { arg += '"'; quotes = 0; }
        i++;
      }
      if (quotes === 2) quotes = 0;
    }
    args.push(arg);
  }
  return args;
}

type Argv = string | string[];
export function readCommandLineOption(line: Argv, option: string): string {
  // Kernel argv is already split. Refuse padded tokens there rather than infer
  // whether platform-specific trimming would change the value or hide a duplicate.
  if (Array.isArray(line) && line.some(arg => /^\p{White_Space}|\p{White_Space}$/u.test(arg))) return '';
  const args = Array.isArray(line) ? line : windowsArgs(line).map(arg => arg.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ''));
  if (args.includes('--') || args.some(arg => /^(?:--?|\/)single-argument(?:=|$)/i.test(arg))) return ''; // switches after the terminator are positional arguments
  const name = option.slice(2);
  const matches = args.filter(arg => /^(?:--?|\/)/.test(arg) && arg.replace(/^(?:--?|\/)/, '').split('=', 1)[0].toLowerCase() === name);
  return matches.length === 1 && matches[0].startsWith(`${option}=`) ? matches[0].slice(option.length + 1) : '';
}

export function normalizeCommandLinePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!value || !p.isAbsolute(value)) return '';
  const normalized = p.normalize(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function commandLineHasUserDataDir(line: Argv, profileDir: string, platform: NodeJS.Platform = process.platform): boolean {
  const expected = normalizeCommandLinePath(profileDir, platform);
  return !!expected && normalizeCommandLinePath(readCommandLineOption(line, '--user-data-dir'), platform) === expected;
}
function commandLineHasDebugPort(line: Argv, port: number): boolean {
  return readCommandLineOption(line, '--remote-debugging-port') === String(port);
}
export function isPrometheusDebugProcess(line: Argv, port: number, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  return commandLineHasDebugPort(line, port) && commandLineHasUserDataDir(line, dir, platform);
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
  listenerCommandLine: string | string[] | null;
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

export function parseSsListeners(text: string): number[] | null {
  const pids = new Set<number>();
  for (const row of text.split(/\r?\n/).filter(line => line.trim())) {
    const owners = [...row.matchAll(/\bpid=(\d+)/g)];
    if (!owners.length) return null;
    for (const owner of owners) pids.add(Number(owner[1]));
  }
  return [...pids];
}

export function parseNetstatListeners(text: string, port: number): number[] | null {
  const pids = new Set<number>();
  const endpointPort = (field: string) => {
    const m = /^(?:\[([^\]]+)\]|([\d.]+)):(\d+)$/.exec(field);
    return m && isIP(m[1] || m[2]) === (m[1] ? 6 : 4) && Number(m[3]) <= 65535 ? Number(m[3]) : -1;
  };
  for (const row of text.split(/\r?\n/)) {
    const cols = row.trim().split(/\s+/);
    if (cols[0] !== 'TCP') continue; // headers and UDP rows
    const local = endpointPort(cols[1]);
    if (cols.length !== 5 || local < 0 || endpointPort(cols[2]) < 0 || !/^\d+$/.test(cols[4])) return null;
    if (local !== port || !/^(?:0\.0\.0\.0|\[::\]):0$/.test(cols[2])) continue;
    const pid = Number(cols[4]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    pids.add(pid);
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
      // Listening TCP endpoints have an unspecified peer with port zero, independent of locale.
      const result = await execFileCapture('netstat.exe', ['-ano'], PROBE_OPTIONS);
      return parseNetstatListeners(result.stdout, port);
    }
    if (process.platform === 'darwin') {
      const result = await execFileCapture('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], PROBE_OPTIONS);
      return parsePidLines(result.stdout.split(/\r?\n/).filter((line) => line.startsWith('p')).map((line) => line.slice(1)).join('\n'));
    }
    const result = await execFileCapture('ss', ['-H', '-ltnp', `sport = :${port}`], PROBE_OPTIONS);
    return parseSsListeners(result.stdout);
  } catch {
    return null;
  }
}


/** Full command line of one PID (scoped read, never the platform-wide list). null = unreadable. */
export async function readProcessCommandLine(pid: number): Promise<string | string[] | null> {
  const id = Math.trunc(Number(pid));
  if (!(id > 0)) return null;
  try {
    if (process.platform === 'win32') {
      // wmic is scoped to one PID and starts far faster than PowerShell. CIM is the fallback when wmic is absent.
      try {
        const result = await execFileCapture('wmic.exe', ['process', 'where', `ProcessId=${id}`, 'get', 'CommandLine', '/value'], PROBE_OPTIONS);
        const rows = result.stdout.split(/\r?\n/).filter(Boolean);
        if (rows.length === 1 && rows[0].startsWith('CommandLine=')) return rows[0].slice('CommandLine='.length) || null;
        // Multiline or unexpected output: never use a truncated argv as evidence.
      } catch { /* wmic missing: fall through to CIM */ }
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${id}").CommandLine`;
      const result = await execFileCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], PROBE_OPTIONS);
      return result.stdout.replace(/\r?\n$/, '') || null;
    }
    if (process.platform === 'linux') {
      // /proc preserves argument boundaries. Never reinterpret embedded quotes or spaces.
      const raw = fs.readFileSync(`/proc/${id}/cmdline`, 'utf8');
      const args = raw.split('\0').filter((arg) => arg.length > 0);
      return args.length ? args.slice(1) : null;
    }
    if (process.platform === 'darwin') {
      // KERN_PROCARGS2 returns argc, executable path + padding, then NUL-delimited argv.
      // Never use ps's flattened display string as ownership evidence.
      const probe = [
        'import ctypes as c, json, struct, sys',
        'lib = c.CDLL(None); mib = (c.c_int * 3)(1, 49, int(sys.argv[1]))',
        'size = c.c_size_t(); assert lib.sysctl(mib, 3, None, c.byref(size), None, 0) == 0',
        'buf = c.create_string_buffer(size.value); assert lib.sysctl(mib, 3, buf, c.byref(size), None, 0) == 0',
        'raw = buf.raw[:size.value]; argc = struct.unpack_from("=i", raw)[0]',
        'args = raw[raw.index(b"\\0", 4):].lstrip(b"\\0").split(b"\\0")',
        'assert 0 < argc <= len(args); print(json.dumps([s.decode() for s in args[1:argc]]))',
      ].join('\n');
      const { stdout } = await execFileCapture('/usr/bin/python3', ['-I', '-c', probe, String(id)], PROBE_OPTIONS);
      return JSON.parse(stdout);
    }
    // Other ps implementations flatten argument boundaries.
    return null;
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
export async function assertDebugPortOwnedByProfile(debugPort: number, profileDir: string): Promise<number> {
  const listenerPids = await findDebugPortListenerPids(debugPort);
  const listenerPid = listenerPids?.length === 1 ? listenerPids[0] : 0;
  const listenerCommandLine = listenerPid ? await readProcessCommandLine(listenerPid) : null;
  const decision = decideDebugPortOwner({ debugPort, profileDir, listenerPids, listenerCommandLine });
  if (!decision.ok) throw new Error(decision.reason);
  return decision.pid;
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
export async function findPrometheusDebugProcesses(debugPort: number, profileDir: string) {
  try { return [{ pid: await assertDebugPortOwnedByProfile(debugPort, profileDir) }]; } catch { return []; }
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

export async function killProcessTree(pid: number, debugPort: number, profileDir: string): Promise<boolean> {
  try {
    if (pid === process.pid || await assertDebugPortOwnedByProfile(debugPort, profileDir) !== pid) return false;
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
  if (!await killProcessTree(processes[0].pid, debugPort, profileDir)) return false;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (!(await isPortOpen(debugPort, 500))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return !(await isPortOpen(debugPort, 500));
}

export class ChromeOwnershipError extends Error {}

export async function confirmConnectedOwner(browser: any, pid: number, port: number, dir: string) {
  try {
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const owners = processInfo.filter((p: { type: string }) => p.type === 'browser');
      if (owners.length !== 1 || owners[0].id !== pid || await assertDebugPortOwnedByProfile(port, dir) !== pid) throw new Error('listener changed');
    } finally { await session.detach(); }
  } catch (error) {
    await browser.close().catch(() => {}); // disconnect the CDP client, not Browser.close over CDP
    throw new ChromeOwnershipError(`Cannot confirm connected Chrome owner: ${error}`);
  }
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
