/**
 * lifecycle.ts — Gateway Lifecycle Manager
 *
 * Handles graceful shutdown + self-restart for Prometheus.
 * Used by: proposal execution, self-repair, self-update, manual restart commands.
 *
 * Flow:
 *   1. Something calls gracefulRestart(reason, context)
 *   2. We write a restart-context.json with the reason, what changed, etc.
 *   3. We shut down HTTP server, WebSocket, Telegram polling, cron scheduler
 *   4. We spawn a new detached process (node dist/cli/index.js)
 *   5. Current process exits cleanly
 *
 * On next boot:
 *   boot.ts checks for restart-context.json
 *   If found, it injects the context into the first turn instead of full BOOT.md
 *   Then deletes the file so subsequent boots are normal
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DEFAULT_GATEWAY_PORT, getRuntimeGatewayPort } from '../config/gateway-port.js';
import { getConfig } from '../config/config.js';
import { spawn, execFileSync } from 'child_process';
import type { BootAutomatedSession } from './boot';
import { releaseHandoffListeners, canExitAfterFailedHandoff, runListenerReleaseHandoff } from './runtime/gateway-handoff-safe-abort';
import { processSingleton, registerModuleInstance } from './runtime/process-singleton';
import { prepareActiveRuntimesForGatewayShutdown, prepareInitiatingRuntimesForGatewayHandoff } from './runtime-recovery';
import { recordActiveMainChatGoalsInterruptedForRestart, recordMainChatGoalInterruptedForRestart } from './main-chat-goals';
import { getLastMainSessionId } from './comms/broadcaster';
import { desktopBackgroundShutdown } from './desktop-background';
import { flushLiveRuntimePersistence, listLocalRunningRuntimes, type LiveRuntimeSnapshot } from './live-runtime-registry';
import { flushSession } from './session';
import {
  prepareGatewayHandoffHost,
  activateGatewayHandoffHost,
  disposePreparedGatewayHandoffHost,
  completeGatewayHandoffHost,
  waitForGatewayHandoffDrain,
} from './runtime/gateway-handoff-bridge';
import { GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE, GATEWAY_HANDOFF_IPC_MESSAGE_TYPE, isGatewayHandoffDrainBeatRequest, type GatewayHandoffLauncherNotice } from './runtime/gateway-handoff-protocol';
import { setLongTimeout } from './runtime/long-timeout';
import { queueGatewayRestart } from './runtime/gateway-restart-queue';
import {
  HANDOFF_RESTART_REQUEST, HANDOFF_RESTART_RESULT, acceptHandoffRestart, isHandoffRestartRequest,
  isHandoffRestartResult, shouldForwardHandoffRestart, type HandoffRestartRequest,
} from './runtime/handoff-restart-forward';
import type { DevSourceEditContinuation } from './dev-source-approvals';
import { listCoordinatedRestartBlockers } from './dev-edit-coordinator';
import {
  removeSupervisorRestartRequest,
  writeSupervisorRestartRequest,
} from '../runtime/supervisor-restart-request';

function repoRootForElectron(): string {
  // dist/gateway/lifecycle.js and src/gateway/lifecycle.ts both sit two levels down.
  return path.resolve(__dirname, '..', '..');
}

function electronPidStartMs(pid: number): number {
  if (process.platform !== 'win32' || !Number.isFinite(pid) || pid <= 0) return 0;
  try {
    const { execFileSync } = require('child_process');
    const out = String(execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
    ], { timeout: 5000, windowsHide: true }) || '').trim();
    const ms = Date.parse(out);
    return Number.isFinite(ms) ? ms : 0;
  } catch { return 0; }
}

/**
 * When the running desktop app started (epoch ms), or 0 when unknown or not
 * Electron-managed. Electron stamps PROMETHEUS_ELECTRON_STARTED_AT; apps
 * started before that stamp existed fall back to the process start time
 * (Windows only).
 */
export function electronAppStartedAtMs(env: NodeJS.ProcessEnv = process.env): number {
  const stamped = Number(env.PROMETHEUS_ELECTRON_STARTED_AT || 0);
  if (Number.isFinite(stamped) && stamped > 0) return stamped;
  return electronPidStartMs(Number(env.PROMETHEUS_ELECTRON_PID || 0));
}

/** A restart whose job includes relaunching the desktop app (electron/ code or supervisor scope). */
export function restartNeedsAppRelaunch(ctx: Pick<RestartContext, 'restartScope' | 'affectedFiles'>): boolean {
  return ctx.restartScope === 'supervisor' || requiresElectronRelaunchForFiles(ctx.affectedFiles);
}

/**
 * True when a queued restart asked for a desktop app relaunch and the app
 * running now started before that request, so the relaunch never happened.
 * A stall-recovery warm handoff or crash restart replaces only the gateway and
 * keeps the old Electron main, so it must not count as having done the job.
 */
export function queuedAppRelaunchStillPending(
  pending: { createdAt: number; ctx: Pick<RestartContext, 'restartScope' | 'affectedFiles'> },
  env: NodeJS.ProcessEnv = process.env,
  root?: string,
): boolean {
  if (!env.PROMETHEUS_ELECTRON_PID && !env.PROMETHEUS_ELECTRON_STARTED_AT) return false;
  const startedAt = electronAppStartedAtMs(env);
  if (!(startedAt > 0)) return false;
  if (restartNeedsAppRelaunch(pending.ctx) && startedAt < pending.createdAt) return true;
  // A pull or deploy restart that named no electron/ files still owes the app a
  // relaunch when electron/ code on disk is newer than the running app.
  return electronCodeChangedSinceAppStart(env, root);
}

/** Newest mtime of the Electron main-process code under dir (tests and node_modules skipped). */
function newestElectronCodeMs(dir: string, depth = 0): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < 2) newest = Math.max(newest, newestElectronCodeMs(full, depth + 1));
    } else if (/\.[cm]?js$/i.test(entry.name) && !/\.test\.[cm]?js$/i.test(entry.name)) {
      newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
  }
  return newest;
}

/**
 * True when any electron/ code file changed after the running desktop app
 * started, so only an app relaunch loads it. A pull or deploy restart often
 * names no electron/ files, so this checks the files on disk, not the request.
 */
export function electronCodeChangedSinceAppStart(
  env: NodeJS.ProcessEnv = process.env,
  root: string = repoRootForElectron(),
): boolean {
  try {
    if (!env.PROMETHEUS_ELECTRON_PID && !env.PROMETHEUS_ELECTRON_STARTED_AT) return false;
    const startedAt = electronAppStartedAtMs(env);
    if (!startedAt) return false;
    const dir = path.join(root, 'electron');
    return fs.existsSync(dir) && newestElectronCodeMs(dir) > startedAt + 1000;
  } catch { return false; }
}

/**
 * Relaunch a dev-checkout Electron app that does not understand exit code 43.
 * Spawns a detached helper that waits for the app to exit, then starts
 * `electron.exe .` from the repo root; then terminates the app (which also
 * ends this gateway child). Returns false when it cannot safely do this.
 */
// NOTE: an external relaunch helper used to live here. It was spawned by the
// gateway, which Electron runs inside a kill-on-close Windows Job object, so
// killing Electron also killed the helper: the app closed and never came back.
// Relaunch now only happens through Electron itself (exit 43 -> app.relaunch()).

/** Files loaded by the Electron main process only reload when the app relaunches. */
export function requiresElectronRelaunchForFiles(files: unknown): boolean {
  if (!Array.isArray(files)) return false;
  return files.some((raw) => {
    const file = String(raw || '').trim().replace(/\\/g, '/').toLowerCase();
    return file.startsWith('electron/') || file.includes('/electron/');
  });
}


// ─── Types ────────────────────────────────────────────────────────────────────

export interface RestartContext {
  reason: 'proposal' | 'repair' | 'self_update' | 'manual' | 'build_deploy';
  timestamp: number;
  restartLauncher?: 'electron' | 'external_supervisor' | 'prom_gateway_start';
  restartScope?: 'gateway' | 'supervisor';
  electronManaged?: boolean;
  proposalId?: string;
  repairId?: string;
  title?: string;
  summary?: string;
  affectedFiles?: string[];
  buildOutput?: string;
  testInstructions?: string;
  previousSessionId?: string;
  /** Present when the restart was initiated from a durable background task. */
  taskId?: string;
  taskOriginatingSessionId?: string;
  taskInitiatedTool?: 'gateway_restart' | 'prom_apply_dev_changes';
  /** Explicit no-build/manual restart. This bypasses stale-session model continuation. */
  quickRestart?: boolean;
  /**
   * Warm handoff preference. `prefer` (default) keeps this process alive to
   * finish the runtimes it owns while the replacement serves new work;
   * `never` forces the legacy interrupt-and-exit restart.
   */
  handoffPolicy?: 'prefer' | 'never';
  /** Internal IPC marker: a restart request may cross only one handoff generation. */
  forwardedFromHandoff?: boolean;
  /** Filled in when a draining host successfully forwards a restart. */
  forwardedToPid?: number;
  /** Filled in by gracefulRestart when the restart became a warm handoff. */
  handoff?: {
    hostPid: number;
    socketPath: string;
    carriedRuntimeIds: string[];
  };
  suppressStandaloneRestartMessage?: boolean;
  /** Set when this restart was queued by gateway_restart and fired once the gateway went quiet. */
  queuedRestart?: {
    id: string;
    requestedAt: number;
    requesters: Array<{ sessionId: string; reason: string; continuation?: string; requestedAt: number }>;
    /** The queue runner fired it, so no running turn is waiting on this restart. */
    firedByQueue?: boolean;
  };
  /** Internal: a draining host asks its replacement to queue this restart for the given chat. */
  queueRequester?: { sessionId: string; reason: string; continuation?: string; requestedAt: number };
  originChannel?: 'web' | 'mobile' | 'telegram' | 'discord' | 'whatsapp' | 'unknown';
  respondToTelegram?: boolean;
  previousTelegramChatId?: string;
  previousTelegramUserId?: number;
  devReload?: {
    enabled: boolean;
    batchId?: string;
    reason?: string;
    surfaces?: string[];
    delayMs?: number;
  };
  devEditContinuation?: DevSourceEditContinuation;
  devApplyBatch?: {
    id: string;
    memberIds: string[];
    memberSessionIds: string[];
    files: string[];
    members: DevSourceEditContinuation[];
  };
}

// ─── Paths ────────────────────────────────────────────────────────────────────

/**
 * Exit for a supervisor/Electron-owned restart once our log lines are out.
 * Pipe writes are asynchronous on Windows, so exiting at once could drop the
 * last lines; a fixed 250ms sleep used to cover that on every restart. Wait for
 * stdout and stderr to drain, but at least 60ms (so restart notices already
 * written to client sockets go out) and at most 250ms.
 */
const RESTART_EXIT_MIN_MS = 60;
const RESTART_EXIT_MAX_MS = 250;
export function exitAfterOutputFlush(code: number, exit: (code: number) => void = (c) => process.exit(c)): void {
  const startedAt = Date.now();
  let exited = false;
  let pending = 2;
  const finish = (): void => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const flushed = (): void => {
    if (--pending > 0) return;
    const wait = RESTART_EXIT_MIN_MS - (Date.now() - startedAt);
    if (wait > 0) setTimeout(finish, wait); else finish();
  };
  setTimeout(finish, RESTART_EXIT_MAX_MS);
  for (const stream of [process.stdout, process.stderr]) {
    // The write callback runs once everything written before it has flushed.
    if (!stream || (stream as any).destroyed || (stream as any).writable === false) { flushed(); continue; }
    try { stream.write('', () => flushed()); } catch { flushed(); }
  }
}

function getProjectRoot(): string {
  // In packaged Electron, __dirname resolves to inside app.asar (a file, not a dir).
  // PROMETHEUS_DATA_DIR is set by main.js to %APPDATA%\Prometheus — use that so
  // all .prometheus/ paths land in the correct user data directory.
  if (process.env.PROMETHEUS_APP_ROOT) return process.env.PROMETHEUS_APP_ROOT;
  return path.resolve(__dirname, '..', '..');
}

function getLifecycleStateRoot(): string {
  return getConfig().getConfigDir();
}

function getRestartContextPath(): string {
  const stateRoot = getLifecycleStateRoot();
  if (!fs.existsSync(stateRoot)) fs.mkdirSync(stateRoot, { recursive: true });
  return path.join(stateRoot, 'restart-context.json');
}

function getGatewayHealthUrl(): string {
  const port = getRuntimeGatewayPort() || DEFAULT_GATEWAY_PORT;
  return `http://127.0.0.1:${port}/api/health`;
}

export function shouldClosePreviousTerminalAfterRestart(ctx: RestartContext): boolean {
  if (process.env.PROMETHEUS_CLOSE_OLD_TERMINAL_ON_RESTART === '0') return false;
  if (process.env.PROMETHEUS_RESTART_CLOSE_OLD_TERMINAL === '0') return false;
  if (ctx.electronManaged || ctx.restartLauncher === 'electron') return false;
  // The shell/terminal that launched a supervised gateway also owns the
  // supervisor and every replacement child it creates. Killing that process
  // tree after the replacement becomes healthy would take the new gateway
  // down with it and leave nothing available to restart it again.
  if (
    ctx.restartLauncher === 'external_supervisor'
    || process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD === '1'
  ) return false;
  return true;
}

// Shared with the CLI supervisor and electron/main.js: a source checkout runs
// dist/ only while its last completed backend build is newer than every source file.
const { checkCompiledBuildFreshness } = require('../../electron/compiled-build-freshness.js') as {
  checkCompiledBuildFreshness(rootDir: string): { fresh: boolean; reason: string; checkMs: number };
};

// require() (not dynamic import()) so handoff/shutdown drains the SAME resource
// registry instance the running gateway writes to; a dynamic import() under tsx
// would load a second resource-store whose pending writes are empty.
function loadResourceStore(): typeof import('./resources/resource-store') {
  return require('./resources/resource-store') as typeof import('./resources/resource-store');
}

function resolveDirectGatewayLaunch(root: string): { entry: string; args: string[] } | null {
  const sourceEntry = path.join(root, 'src', 'gateway', 'server-v2.ts');
  const compiledEntry = path.join(root, 'dist', 'gateway', 'server-v2.js');
  const sourceExists = fs.existsSync(sourceEntry);
  const compiledExists = fs.existsSync(compiledEntry);
  const preferSource = process.env.PROMETHEUS_GATEWAY_USE_SOURCE === '1';
  const preferCompiled = process.env.PROMETHEUS_GATEWAY_USE_COMPILED === '1';
  if (compiledExists && !preferSource) {
    try {
      if (preferCompiled || !sourceExists || checkCompiledBuildFreshness(root).fresh) {
        return { entry: compiledEntry, args: [compiledEntry] };
      }
    } catch {}
  }
  if (sourceExists) {
    const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (fs.existsSync(tsxCli)) return { entry: sourceEntry, args: [tsxCli, sourceEntry] };
    return { entry: sourceEntry, args: [...process.execArgv, sourceEntry] };
  }
  if (compiledExists) return { entry: compiledEntry, args: [compiledEntry] };
  return null;
}

function findWindowsShellLauncherPid(gatewayPid: number, launcherPid: number): number | undefined {
  if (process.platform !== 'win32') return undefined;

  try {
    const script = [
      `$procId = ${Number(gatewayPid)}`,
      '$items = @()',
      'while ($procId -gt 0) {',
      '  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue',
      '  if (-not $p) { break }',
      '  $items += [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = [string]$p.Name }',
      '  $procId = [int]$p.ParentProcessId',
      '}',
      '$items | ConvertTo-Json -Compress',
    ].join('; ');
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5_000,
    }).trim();
    const parsed = raw ? JSON.parse(raw) : [];
    const ancestors = Array.isArray(parsed) ? parsed : [parsed];
    const shell = ancestors.find((item: any) => {
      const pid = Number(item?.pid || 0);
      const name = String(item?.name || '').toLowerCase();
      return pid > 0
        && pid !== gatewayPid
        && /^(pwsh|powershell|powershell_ise|cmd)\.exe$/.test(name);
    });
    return Number.isFinite(Number(shell?.pid)) ? Number(shell.pid) : undefined;
  } catch (err: any) {
    console.warn(`[lifecycle] Could not resolve shell launcher process: ${String(err?.message || err)}`);
    return Number.isFinite(launcherPid) && launcherPid > 0 ? launcherPid : undefined;
  }
}

function startPreviousTerminalCleanupWatcher(ctx: RestartContext): void {
  if (!shouldClosePreviousTerminalAfterRestart(ctx)) return;

  const oldGatewayPid = process.pid;
  const launcherPid = process.ppid;
  const targetPid = process.platform === 'win32'
    ? (findWindowsShellLauncherPid(oldGatewayPid, launcherPid) || launcherPid)
    : launcherPid;

  if (!Number.isFinite(targetPid) || targetPid <= 0 || targetPid === oldGatewayPid) return;

  const helper = `
const cp = require('child_process');
const http = require('http');
const opts = JSON.parse(process.argv[1] || '{}');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function healthOk(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.setTimeout(1200, () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
(async () => {
  const deadline = Date.now() + Number(opts.timeoutMs || 120000);
  while (Date.now() < deadline && pidAlive(Number(opts.oldGatewayPid))) await sleep(500);
  while (Date.now() < deadline) {
    if (await healthOk(String(opts.healthUrl))) break;
    await sleep(750);
  }
  if (Date.now() >= deadline) return;
  const targetPid = Number(opts.targetPid || 0);
  if (!targetPid || targetPid === process.pid) return;
  if (process.platform === 'win32') {
    cp.spawn('taskkill.exe', ['/PID', String(targetPid), '/T', '/F'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
    return;
  }
  try { process.kill(targetPid, 'SIGTERM'); } catch {}
  await sleep(1500);
  if (pidAlive(targetPid)) {
    try { process.kill(targetPid, 'SIGKILL'); } catch {}
  }
})().catch(() => {});
`;

  try {
    const child = spawn(process.execPath, ['-e', helper, JSON.stringify({
      oldGatewayPid,
      targetPid,
      healthUrl: getGatewayHealthUrl(),
      timeoutMs: 120_000,
    })], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    console.log(`[lifecycle] Previous terminal cleanup watcher started (target pid ${targetPid}).`);
  } catch (err: any) {
    console.warn(`[lifecycle] Could not start previous terminal cleanup watcher: ${String(err?.message || err)}`);
  }
}

// ─── Restart Context Read/Write ───────────────────────────────────────────────

export function writeRestartContext(ctx: RestartContext): void {
  const filePath = getRestartContextPath();
  fs.writeFileSync(filePath, JSON.stringify(ctx, null, 2), 'utf-8');
  console.log(`[lifecycle] Restart context written: ${ctx.reason} (${ctx.title || 'no title'})`);
}

export function readRestartContext(): RestartContext | null {
  const filePath = getRestartContextPath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as RestartContext;
  } catch {
    return null;
  }
}

export function clearRestartContext(): void {
  const filePath = getRestartContextPath();
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function buildRestartCompletionMessage(ctx: RestartContext): string {
  const lines: string[] = [
    `✅ Gateway restart complete (${ctx.reason}).`,
  ];

  if (ctx.restartLauncher === 'electron') {
    lines.push('Launcher: Electron app');
  } else if (ctx.restartLauncher === 'external_supervisor') {
    lines.push('Launcher: external gateway supervisor');
  } else if (ctx.restartLauncher === 'prom_gateway_start') {
    lines.push('Launcher: prom gateway start');
  }

  if (ctx.title) lines.push(`Change: ${ctx.title}`);
  if (ctx.summary) lines.push(`Summary: ${ctx.summary}`);
  if (ctx.proposalId) lines.push(`Proposal ID: ${ctx.proposalId}`);
  if (ctx.repairId) lines.push(`Repair ID: ${ctx.repairId}`);

  if (ctx.affectedFiles && ctx.affectedFiles.length > 0) {
    lines.push('Files changed:');
    for (const f of ctx.affectedFiles.slice(0, 10)) {
      lines.push(`- ${f}`);
    }
  }

  if (ctx.testInstructions) {
    lines.push(`Verify: ${ctx.testInstructions}`);
  }

  return lines.join('\n').trim();
}

export function consumePendingRestartNotification(): {
  sessionId: string;
  text: string;
  context: RestartContext;
  title: string;
  source: 'hot_restart';
  automatedSession: {
    id: string;
    title: string;
    history: Array<{ role: 'assistant' | 'user'; content: string }>;
    automated: true;
    unread: true;
    createdAt: number;
    source: 'hot_restart';
    previousSessionId?: string;
  };
} | null {
  const ctx = readRestartContext();
  if (!ctx) return null;

  const createdAt = Date.now();
  const reasonPart = String(ctx.reason || 'manual')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'manual';
  const sessionId = `auto_restart_${reasonPart}_${createdAt}`;
  const title = `🔁 Restart (${ctx.reason || 'manual'}) — ${new Date(createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
  const text = buildRestartCompletionMessage(ctx);
  clearRestartContext();

  return {
    sessionId,
    text,
    context: ctx,
    title,
    source: 'hot_restart',
    automatedSession: {
      id: sessionId,
      title,
      history: [{ role: 'assistant', content: text }],
      automated: true,
      unread: true,
      createdAt,
      source: 'hot_restart',
      previousSessionId: ctx.previousSessionId,
    },
  };
}


// ─── Build ────────────────────────────────────────────────────────────────────

export interface BuildResult {
  success: boolean;
  output: string;
  durationMs: number;
  /** Set by buildAndRestart when the build passed and a restart was attempted. */
  restartOutcome?: RestartOutcome;
}

/**
 * Run `npm run build` in-process (captured, same terminal).
 * Returns the build output and success status.
 */
export function runBuild(): Promise<BuildResult> {
  const root = getProjectRoot();
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn('npm', ['run', 'build'], {
      cwd: root,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    let timer: NodeJS.Timeout;
    const append = (chunk: any) => {
      output = `${output}${String(chunk || '')}`.slice(-16_000);
    };
    const finish = (success: boolean, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (extra) append(`\n${extra}`);
      resolve({ success, output: output.slice(-2000), durationMs: Date.now() - start });
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (err) => finish(false, err.message));
    child.once('exit', (code, signal) => finish(code === 0, code === 0 ? '' : `Build exited with ${signal || code}.`));
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(false, 'Build timed out after 180000ms.');
    }, 180_000);
    timer.unref?.();
  });
}

// ─── Shutdown Hooks ───────────────────────────────────────────────────────────

// These are set by server-v2.ts / startup.ts at boot time so lifecycle
// can cleanly shut down all subsystems without importing them directly.

interface ShutdownHooks {
  stopTelegram?: () => void;
  stopCron?: () => void;
  stopAutoSettle?: () => void;
  stopTimers?: () => void;
  stopInternalWatches?: () => void;
  stopHeartbeat?: () => void;
  stopBrain?: () => void;
  stopRuntimeWorkers?: () => void | Promise<void>;
  closeHttpServer?: () => Promise<void>;
  closeWebSocket?: () => void;
  flushSessions?: () => void | Promise<void>;
  /** Warm handoff: stop pollers/schedulers but keep in-flight runtimes alive. */
  stopSchedulersForHandoff?: () => void | Promise<void>;
  /** Warm handoff: release the listeners without destroying active SSE responses. */
  closeListenersForHandoff?: () => Promise<void>;
  /** Warm handoff: WebSocket/voice/relay teardown, only after the handoff is committed. */
  finishListenerHandoff?: () => void | Promise<void>;
  /** Warm handoff failure: re-bind released listeners on their startup port/host. */
  reopenListenersAfterFailedHandoff?: () => Promise<void>;
  hasListeningGateway?: () => boolean;
}

// Process-wide, not module-level: a duplicate lifecycle instance (dynamic
// import() under tsx source mode) must see the hooks server-v2 registered and
// the same handoff-draining flag. See runtime/process-singleton.ts.
const _lifecycleState = processSingleton('lifecycle', () => ({
  shutdownHooks: {} as ShutdownHooks,
  handoffDraining: false,
  ipcListenerInstalled: false,
}));
if (registerModuleInstance('lifecycle').instances > 1) {
  console.warn('[lifecycle] lifecycle module was loaded more than once in this process (dynamic import() under tsx?). Sharing process state; use require() or a static import.');
}

export function setShutdownHooks(hooks: ShutdownHooks): void {
  _lifecycleState.shutdownHooks = { ..._lifecycleState.shutdownHooks, ...hooks };
}

/** Diagnostics/tests: whether server-v2 registered a given hook in this process. */
export function hasRegisteredShutdownHook(name: keyof ShutdownHooks): boolean {
  return typeof _lifecycleState.shutdownHooks[name] === 'function';
}

/**
 * What a restart request actually did. gracefulRestart used to return void on
 * both a launched replacement and an aborted handoff, so watchdogs could not
 * tell that this process was still serving.
 */
export type RestartOutcome =
  | 'forwarded'        // draining host relayed the request to its replacement
  | 'handoff_started'  // warm handoff committed; this process drains then exits
  | 'handoff_aborted'  // warm handoff failed; this process keeps serving
  | 'exiting'          // full restart; this process exits shortly
  | 'spawn_failed'     // full restart could not launch a replacement; still serving
  | 'replacement_unconfirmed'; // listener already closed and no replacement proved it serves; this process exits (not serving)

export function restartLeftProcessServing(outcome: unknown): boolean {
  return outcome === 'handoff_aborted' || outcome === 'spawn_failed';
}

// ─── Startup/Restart Notification Queue (durable across reconnects) ───────────

export interface PendingStartupNotification {
  id: string;
  createdAt: number;
  sessionId: string;
  title: string;
  text: string;
  source: 'boot_startup' | 'hot_restart';
  automatedSession?: BootAutomatedSession | null;
  previousSessionId?: string;
  telegram?: {
    enabled: boolean;
    chatId?: number;
    userId?: number;
  };
  devReload?: RestartContext['devReload'];
  delivered: {
    web: boolean;
    telegram: boolean;
  };
}

interface PendingStartupNotificationStore {
  notifications: PendingStartupNotification[];
}

function getStartupNotificationsPath(): string {
  const prometheusDir = path.join(getLifecycleStateRoot(), '.prometheus');
  if (!fs.existsSync(prometheusDir)) fs.mkdirSync(prometheusDir, { recursive: true });
  return path.join(prometheusDir, 'startup-notifications.json');
}

function readStartupNotificationStore(): PendingStartupNotificationStore {
  const p = getStartupNotificationsPath();
  if (!fs.existsSync(p)) return { notifications: [] };
  try {
    const raw = fs.readFileSync(p, 'utf-8');
    const parsed = JSON.parse(raw);
    const notifications = Array.isArray(parsed?.notifications) ? parsed.notifications : [];
    return { notifications };
  } catch {
    return { notifications: [] };
  }
}

function writeStartupNotificationStore(store: PendingStartupNotificationStore): void {
  const p = getStartupNotificationsPath();
  const tmp = `${p}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
  fs.renameSync(tmp, p);
}

export function queueStartupNotification(notification: Omit<PendingStartupNotification, 'id' | 'createdAt' | 'delivered'>): PendingStartupNotification {
  const store = readStartupNotificationStore();
  const item: PendingStartupNotification = {
    ...notification,
    id: `start_note_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: Date.now(),
    delivered: {
      web: false,
      telegram: !notification.telegram?.enabled,
    },
  };
  store.notifications.push(item);
  // Keep queue bounded.
  store.notifications = store.notifications.slice(-100);
  writeStartupNotificationStore(store);
  return item;
}

export function listPendingStartupNotifications(): PendingStartupNotification[] {
  return readStartupNotificationStore().notifications;
}

export function markStartupNotificationDelivered(
  id: string,
  channel: 'web' | 'telegram',
): void {
  const store = readStartupNotificationStore();
  const idx = store.notifications.findIndex((n) => n.id === id);
  if (idx < 0) return;
  const next = { ...store.notifications[idx] };
  next.delivered = { ...(next.delivered || { web: false, telegram: false }), [channel]: true };
  store.notifications[idx] = next;
  // Drop fully delivered notifications.
  store.notifications = store.notifications.filter((n) => !(n.delivered?.web && n.delivered?.telegram));
  writeStartupNotificationStore(store);
}

/**
 * Gracefully shut down all gateway subsystems.
 * Does NOT exit the process — caller decides what to do next.
 */
async function shutdownGateway(restartTrigger = 'gateway_restart'): Promise<void> {
  const shutdownStartedAt = Date.now();
  let shutdownPhaseStartedAt = shutdownStartedAt;
  // Always record phase timings (cheap) so restart latency is measurable
  // without env flags; console output stays behind the profile flags.
  const recordedMarks: Array<{ phase: string; atMs: number; deltaMs: number }> = [];
  let lastRecordedAt = shutdownStartedAt;
  const shutdownMark = (phase: string): void => {
    const at = Date.now();
    recordedMarks.push({ phase, atMs: at - shutdownStartedAt, deltaMs: at - lastRecordedAt });
    lastRecordedAt = at;
    if (phase === 'shutdown complete') {
      try {
        fs.appendFileSync(
          path.join(getLifecycleStateRoot(), 'shutdown-timeline.jsonl'),
          `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, trigger: restartTrigger, totalMs: at - shutdownStartedAt, marks: recordedMarks })}\n`,
        );
      } catch {}
    }
    if (process.env.PROMETHEUS_LIFECYCLE_PROFILE !== '1' && process.env.PROMETHEUS_STARTUP_PROFILE !== '1') return;
    const now = Date.now();
    console.error(
      `[lifecycle-profile] +${String(now - shutdownStartedAt).padStart(5)}ms ` +
      `Δ${String(now - shutdownPhaseStartedAt).padStart(5)}ms ${phase}`,
    );
    shutdownPhaseStartedAt = now;
  };
  console.log('[lifecycle] Shutting down gateway subsystems...');
  shutdownMark('shutdown entered');

  // 1. Stop accepting new work
  try {
    // A goal runner has brief idle gaps between turns. Those gaps have no live
    // runtime for runtime-recovery to discover, but the goal still owns the
    // restart and must resume on the replacement gateway.
    const checkpointedGoals = recordActiveMainChatGoalsInterruptedForRestart(restartTrigger);
    if (checkpointedGoals.length) {
      console.log(`[lifecycle] Preserved ${checkpointedGoals.length} active main-chat goal(s) across restart.`);
    }
  } catch (e: any) {
    console.warn('[lifecycle] Main-chat goal restart checkpoint error:', e.message);
  }
  try {
    const interrupted = prepareActiveRuntimesForGatewayShutdown(restartTrigger);
    if (interrupted.length) {
      console.log(`[lifecycle] Preserved ${interrupted.length} active runtime(s) for restart recovery.`);
    }
  } catch (e: any) {
    console.warn('[lifecycle] Runtime recovery snapshot error:', e.message);
  }
  shutdownMark('main-chat goal checkpoints captured');
  shutdownMark('runtime checkpoints captured');
  try { _lifecycleState.shutdownHooks.stopCron?.(); } catch (e: any) {
    console.warn('[lifecycle] Cron stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopAutoSettle?.(); } catch (e: any) {
    console.warn('[lifecycle] Auto-settle stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopTimers?.(); } catch (e: any) {
    console.warn('[lifecycle] Timer stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopInternalWatches?.(); } catch (e: any) {
    console.warn('[lifecycle] Internal watch stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopHeartbeat?.(); } catch (e: any) {
    console.warn('[lifecycle] Heartbeat stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopBrain?.(); } catch (e: any) {
    console.warn('[lifecycle] Brain stop error:', e.message);
  }
  try { _lifecycleState.shutdownHooks.stopTelegram?.(); } catch (e: any) {
    console.warn('[lifecycle] Telegram stop error:', e.message);
  }
  try { await _lifecycleState.shutdownHooks.stopRuntimeWorkers?.(); } catch (e: any) {
    console.warn('[lifecycle] Runtime worker stop error:', e.message);
  }
  shutdownMark('runtime workers stopped');
  try { await desktopBackgroundShutdown(); } catch (e: any) {
    console.warn('[lifecycle] Desktop target stop error:', e.message);
  }
  shutdownMark('desktop background stopped');

  // 2. Flush sessions to disk
  try { await _lifecycleState.shutdownHooks.flushSessions?.(); } catch (e: any) {
    console.warn('[lifecycle] Session flush error:', e.message);
  }
  shutdownMark('sessions flushed');

  // 3. Close network listeners
  try { _lifecycleState.shutdownHooks.closeWebSocket?.(); } catch (e: any) {
    console.warn('[lifecycle] WebSocket close error:', e.message);
  }
  shutdownMark('websocket listeners closed');
  try { await _lifecycleState.shutdownHooks.closeHttpServer?.(); } catch (e: any) {
    console.warn('[lifecycle] HTTP server close error:', e.message);
  }
  shutdownMark('http listeners closed');

  console.log('[lifecycle] Gateway shutdown complete.');
  shutdownMark('shutdown complete');
}

// ─── Warm Handoff ─────────────────────────────────────────────────────────────
// A planned restart no longer has to kill every running turn. When this
// process can hand its listeners to a replacement, it interrupts only the
// runtime(s) that asked for the restart (they must continue on the new code),
// then keeps running everything else until it finishes on its own.

type HandoffLauncher = 'supervisor_ipc' | 'electron_ipc' | 'self_spawn';

function hasLauncherIpcChannel(): boolean {
  return typeof process.send === 'function' && process.connected === true;
}

/** Acknowledged child → launcher → active-child relay; never invoke a second restart on this host. */
async function forwardDrainingRestart(ctx: RestartContext): Promise<number | undefined> {
  if (!hasLauncherIpcChannel()) throw new Error('No launcher IPC channel is connected');
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const request: HandoffRestartRequest = {
    type: HANDOFF_RESTART_REQUEST, id, forwarded: true,
    context: { ...ctx, forwardedFromHandoff: true },
  };
  return new Promise<number | undefined>((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Replacement did not acknowledge within 5 seconds')), 5_000);
    const onMessage = (value: unknown) => {
      if (!isHandoffRestartResult(value) || value.id !== id) return;
      finish(value.accepted ? undefined : new Error(value.error || 'Replacement refused the request'), value.pid);
    };
    const finish = (error?: Error, pid?: number) => {
      clearTimeout(timeout);
      process.off('message', onMessage);
      if (error) reject(error); else resolve(pid);
    };
    process.on('message', onMessage);
    try {
      process.send!(request, (error: Error | null) => { if (error) finish(error); });
    } catch (error) { finish(error as Error); }
  });
}

// The active child receives exactly one hop. A draining replacement refuses it.
function handleHandoffRestartMessage(value: unknown): void {
  if (!isHandoffRestartRequest(value)) return;
  const sendResult = (accepted: boolean, error?: string) => {
    if (hasLauncherIpcChannel()) process.send!({
      type: HANDOFF_RESTART_RESULT, id: value.id, accepted,
      pid: process.pid, ...(error ? { error } : {}),
    });
  };
  if (!acceptHandoffRestart(_lifecycleState.handoffDraining, value)) {
    sendResult(false, 'Replacement is itself draining or the request lacks a single-hop marker');
    return;
  }
  if (value.context.queueRequester) {
    try {
      queueGatewayRestart({ ctx: value.context, requester: value.context.queueRequester });
      sendResult(true);
    } catch (error: any) {
      sendResult(false, `Could not queue the restart: ${error?.message || error}`);
    }
    return;
  }
  sendResult(true);
  setImmediate(() => {
    void gracefulRestart(value.context).catch((error) =>
      console.error(`[lifecycle] Forwarded restart failed: ${error?.message || error}`));
  });
}
// Installed once per process, so a duplicate module instance cannot handle a
// forwarded restart twice.
if (!_lifecycleState.ipcListenerInstalled) {
  _lifecycleState.ipcListenerInstalled = true;
  process.on('message', handleHandoffRestartMessage);
}

export function isGatewayHandoffDraining(): boolean {
  return _lifecycleState.handoffDraining;
}

function handoffMaxDrainMs(): number {
  const raw = Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_MAX_DRAIN_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.max(60_000, Math.floor(raw));
  return 12 * 60 * 60 * 1000;
}

/** Past its drain cap, a draining gateway force-exits after this much extra time. */
const HANDOFF_FORCE_EXIT_GRACE_MS = 15 * 60 * 1000;

function handoffDrainBeatMs(): number {
  const raw = Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_DRAIN_BEAT_MS);
  // Capped well below the supervisor's stall limit (and the 32-bit timer limit).
  if (Number.isFinite(raw) && raw > 0) return Math.min(5 * 60_000, Math.max(250, Math.floor(raw)));
  return 30_000;
}

/**
 * Tell the launcher (CLI supervisor) every few seconds that this draining
 * process still runs its event loop. The supervisor kills a draining child
 * whose beats stop, because a hung loop never reaches the drain cap below.
 */
function startHandoffDrainBeat(): void {
  if (!hasLauncherIpcChannel()) return;
  const send = (probeId?: string) => {
    if (!hasLauncherIpcChannel()) return;
    try {
      process.send!({
        type: GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE,
        hostPid: process.pid,
        at: Date.now(),
        running: listLocalRunningRuntimes().length,
        ...(probeId ? { probeId } : {}),
      }, () => undefined);
    } catch {}
  };
  send();
  const timer = setInterval(() => send(), handoffDrainBeatMs());
  timer.unref?.();
  // The supervisor probes right before it exits for the desktop app: an
  // immediate answer echoing its probe id proves this loop runs, so it is left
  // to its own force exit.
  process.on('message', (message: unknown) => {
    if (isGatewayHandoffDrainBeatRequest(message)) send(typeof message.probeId === 'string' ? message.probeId : undefined);
  });
}

/**
 * In-process backstop once the listener is closed: the drain loop retries
 * (replacement never connected, or disconnected) restart their own clock, so
 * the drain cap alone does not bound how long this process lingers. Past the
 * cap plus grace, checkpoint whatever still runs and exit. Unref'd: it never
 * keeps the process alive. A hung event loop cannot run it; the supervisor's
 * drain guard covers that case from outside.
 */
function armHandoffForceExit(maxDrainMs: number): void {
  // setLongTimeout: a configured cap above ~24.8 days must not overflow
  // Node's 32-bit timer and fire after 1 ms.
  setLongTimeout(() => {
    console.error(`[lifecycle] Draining gateway is still alive ${Math.round((maxDrainMs + HANDOFF_FORCE_EXIT_GRACE_MS) / 60_000)} min after its listener closed (drain cap ${Math.round(maxDrainMs / 60_000)} min); checkpointing remaining runtimes and forcing exit.`);
    // Hard deadline: finalization below must not keep this process alive.
    const hardExit = setTimeout(() => process.exit(1), HANDOFF_FORCE_EXIT_HARD_MS);
    hardExit.unref?.();
    if (handoffFinalization) {
      console.error('[lifecycle] Handoff drain finalization is already running; waiting for it (bounded) instead of finalizing twice.');
      return;
    }
    const finalization = claimHandoffFinalization(async () => {
      let interruptedIds: string[] = [];
      try {
        interruptedIds = prepareActiveRuntimesForGatewayShutdown('handoff_force_exit').map((runtime) => runtime.id);
      } catch (e: any) {
        console.warn('[lifecycle] Handoff force-exit checkpoint error:', e?.message || e);
      }
      await finalizeHandoffDrain(interruptedIds);
    });
    void finalization?.finally(() => setTimeout(() => process.exit(handoffFinalizationFailed ? 1 : 0), 250));
  }, maxDrainMs + HANDOFF_FORCE_EXIT_GRACE_MS, { unref: true });
}

/** Force exit: the process exits this long after the force-exit fires, finalized or not. */
const HANDOFF_FORCE_EXIT_HARD_MS = 10_000;
/**
 * The one finalization of this handoff host, claimed by whichever path gets
 * there first (normal drain end, force exit, or failed-handoff recovery). The
 * others wait for it instead of completing the host a second time or exiting
 * before it finished.
 */
let handoffFinalization: Promise<void> | null = null;
let handoffFinalizationFailed = false;

/** Claim and start the finalization; null when another path already owns it. */
function claimHandoffFinalization(run: () => Promise<void>): Promise<void> | null {
  if (handoffFinalization) return null;
  handoffFinalization = run().catch((e: any) => {
    handoffFinalizationFailed = true;
    console.error('[lifecycle] Handoff finalization failed; not reporting clean drain:', persistenceCodes(e));
  });
  return handoffFinalization;
}

/**
 * The shared end of a handoff drain: stop runtime workers and desktop
 * background work, flush sessions, then tell the replacement the host is done.
 * Each step is isolated so one failure does not skip the rest.
 */
async function finalizeHandoffDrain(interruptedIds: string[]): Promise<void> {
  try { await _lifecycleState.shutdownHooks.stopRuntimeWorkers?.(); } catch (e: any) {
    console.warn('[lifecycle] Handoff worker stop error:', e.message);
  }
  try { await desktopBackgroundShutdown(); } catch (e: any) {
    console.warn('[lifecycle] Handoff desktop stop error:', e.message);
  }
  try { await _lifecycleState.shutdownHooks.flushSessions?.(); } catch (e: any) {
    console.warn('[lifecycle] Handoff session flush error:', e.message);
  }
  await drainAndCompleteHost(interruptedIds);
}

export async function drainAndCompleteHost(ids: string[],
  drain = () => loadResourceStore().drainRegistryWrites(), complete = completeGatewayHandoffHost): Promise<void> {
  try { await drain(); }
  finally { await complete(ids); }
}

/** The runtime that owns the restart request must not keep running on the old code. */
export function isRestartInitiatingRuntime(runtime: LiveRuntimeSnapshot, ctx: RestartContext): boolean {
  // Requesters of a queued restart get a follow-up turn after boot. A turn that
  // merely queued, checked or cancelled one must not be interrupted as its owner.
  if (ctx.queuedRestart?.firedByQueue) return false;
  const toolName = String(runtime.checkpoint?.toolName || '').trim();
  if (toolName === 'gateway_restart' || toolName === 'prom_apply_dev_changes') return true;
  if (ctx.taskId && runtime.taskId && runtime.taskId === ctx.taskId) return true;
  const ownedSessions = new Set<string>();
  if (ctx.devEditContinuation?.sessionId) ownedSessions.add(String(ctx.devEditContinuation.sessionId));
  for (const sessionId of ctx.devApplyBatch?.memberSessionIds || []) ownedSessions.add(String(sessionId));
  for (const member of ctx.devApplyBatch?.members || []) {
    if (member?.sessionId) ownedSessions.add(String(member.sessionId));
  }
  return !!runtime.sessionId && ownedSessions.has(String(runtime.sessionId));
}

export interface GatewayHandoffPlan {
  eligible: boolean;
  reason: string;
  launcher?: HandoffLauncher;
  carried: LiveRuntimeSnapshot[];
}

export function planGatewayHandoff(ctx: RestartContext): GatewayHandoffPlan {
  const none = (reason: string): GatewayHandoffPlan => ({ eligible: false, reason, carried: [] });
  if (process.env.PROMETHEUS_GATEWAY_HANDOFF === '0') return none('disabled_by_env');
  if (ctx.handoffPolicy === 'never') return none('policy_never');
  if (ctx.restartScope === 'supervisor') return none('supervisor_replacement');
  // A warm handoff keeps the same Electron main process; electron/ edits need a
  // relaunch, whether the request lists them or a pull brought them. Recovery
  // restarts (stall, memory: reason 'repair') keep their warm handoff; a
  // still-owed relaunch is adopted from the restart queue afterwards.
  if ((ctx.electronManaged || ctx.restartLauncher === 'electron')
    && (requiresElectronRelaunchForFiles(ctx.affectedFiles)
      || (ctx.reason !== 'repair' && electronCodeChangedSinceAppStart()))) {
    return none('electron_main_changed');
  }
  let launcher: HandoffLauncher;
  if (ctx.electronManaged || ctx.restartLauncher === 'electron') {
    // Electron spawns the gateway with an IPC channel and starts the
    // replacement itself; an older Electron main without the channel falls
    // back to the code-42 restart it already understands.
    if (!hasLauncherIpcChannel()) return none('electron_without_ipc');
    launcher = 'electron_ipc';
  } else if (ctx.restartLauncher === 'external_supervisor') {
    if (!hasLauncherIpcChannel()) return none('supervisor_without_ipc');
    launcher = 'supervisor_ipc';
  } else {
    launcher = 'self_spawn';
  }
  const carried = listLocalRunningRuntimes().filter((runtime) => !isRestartInitiatingRuntime(runtime, ctx));
  if (!carried.length) return none('no_runtimes_to_carry');
  return { eligible: true, reason: 'carrying_live_runtimes', launcher, carried };
}

function withRestartLauncher(ctx: RestartContext): RestartContext {
  const electronManaged = process.env.PROMETHEUS_ELECTRON_MANAGED === '1';
  const externallySupervised = process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD === '1';
  return {
    ...ctx,
    restartLauncher: electronManaged ? 'electron' : externallySupervised ? 'external_supervisor' : 'prom_gateway_start',
    electronManaged,
  };
}

/**
 * True when this restart would interrupt nobody: a warm handoff carries every
 * local turn, or only a previous gateway's turns are left (they keep running
 * there and the next gateway adopts them again).
 */
export function restartKeepsRunningTurns(ctx: RestartContext): boolean {
  if (listCoordinatedRestartBlockers().length) return false;
  const plan = planGatewayHandoff(withRestartLauncher(ctx));
  return plan.eligible || plan.reason === 'no_runtimes_to_carry';
}

function spawnDetachedReplacementGateway(root: string, handoffHostPid: number | null = process.pid) {
  const replacementEnv = { ...process.env } as NodeJS.ProcessEnv;
  // Owner/pairing/RPC secrets were scrubbed from process.env at boot; hand them
  // to the replacement gateway only (never to tool children).
  try { Object.assign(replacementEnv, require('../security/secure-access-owner').gatewayRespawnSecrets()); } catch {}
  if (handoffHostPid) {
    replacementEnv.PROMETHEUS_HOT_RESTART = '1';
    replacementEnv.PROMETHEUS_HANDOFF_HOST_PID = String(handoffHostPid);
  } else {
    delete replacementEnv.PROMETHEUS_HOT_RESTART;
    delete replacementEnv.PROMETHEUS_HANDOFF_HOST_PID;
  }
  delete replacementEnv.PROMETHEUS_SUPERVISED_GATEWAY_CHILD;
  // A restart is a replacement of this exact instance, never a request for
  // the auto-instance allocator. Pin the replacement to the current port so
  // a stale inherited launcher flag cannot move it to the next free port and
  // leave the original gateway tree running beside it.
  delete replacementEnv.PROMETHEUS_AUTO_INSTANCE;
  delete replacementEnv.PROMETHEUS_NEW_INSTANCE;
  replacementEnv.PROMETHEUS_GATEWAY_PORT = String(
    getRuntimeGatewayPort() || DEFAULT_GATEWAY_PORT,
  );
  // Per-launch identity echoed by /api/health. Source mode runs through the
  // tsx CLI, which serves from a second Node child, so the serving PID never
  // equals the launcher PID; the inherited env value identifies either one.
  const launchId = crypto.randomUUID();
  replacementEnv.PROMETHEUS_GATEWAY_LAUNCH_ID = launchId;
  const launch = resolveDirectGatewayLaunch(root);
  const child = launch
    ? spawn(process.execPath, launch.args, {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: replacementEnv,
    })
    : spawn('prom', ['gateway', 'start'], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      shell: true,
      env: replacementEnv,
    });
  child.unref();
  return { entry: launch?.entry, child, launchId };
}

/**
 * True when a /api/health body proves it was served by the replacement we
 * launched: the per-launch identity matches (tsx source, compiled or shell), or,
 * for a compiled replacement that predates launch identities, the serving PID
 * is the direct child. A shell launch has no PID to compare (the shell is not
 * the gateway), so it needs the identity. Never accept this process or an
 * unrelated listener.
 */
export function isLaunchedReplacement(
  body: { pid?: unknown; launchId?: unknown } | null | undefined,
  launch: { launchId: string; childPid?: number; mode: 'compiled' | 'source' | 'shell'; selfPid?: number },
): boolean {
  const pid = Number(body?.pid);
  if (!(pid > 0) || pid === (launch.selfPid ?? process.pid)) return false;
  if (typeof body?.launchId === 'string' && body.launchId) return body.launchId === launch.launchId;
  // Source mode always runs this code, which echoes the launch identity; a
  // shell launch can be any listener. Only a legacy compiled child is matched by PID.
  return launch.mode === 'compiled' && pid === launch.childPid;
}

function persistenceCodes(error: any): string {
  const errors = error instanceof AggregateError ? error.errors : [error];
  return errors.map(e => String(e?.code || 'WRITE_FAILED')).join(', ');
}

// The listener has already closed. An independent gateway has no parent to
// launch its successor, even when local persistence failed. Confirm the new
// listener, not just successful creation of a detached child.
export async function confirmReplacement(root: string,
  timeoutMs = Math.max(1_000, Number(process.env.PROMETHEUS_RESTART_CONFIRM_TIMEOUT_MS) || 30_000)): Promise<{ servingPid: number; launcherPid?: number }> {
  const {child, entry, launchId} = spawnDetachedReplacementGateway(root, null);
  // Only a compiled entry is served by the direct child; tsx re-spawns Node.
  const mode = !entry ? 'shell' : entry.endsWith('.ts') ? 'source' : 'compiled';
  let failure: Error | undefined;
  child.once('error', error => { failure = error; });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    if (entry && (child.exitCode !== null || child.signalCode)) throw Error('Replacement exited before readiness');
    try {
      const res = await fetch(getGatewayHealthUrl(), { signal: AbortSignal.timeout(1000), redirect:'error' });
      const body = await res.json() as {pid?:number; launchId?: string};
      if (res.ok && isLaunchedReplacement(body, { launchId, childPid: child.pid, mode })) {
        return { servingPid: Number(body.pid), launcherPid: child.pid };
      }
    } catch { /* listener not ready yet */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw Error('Replacement readiness timed out');
}

/** Cold-recovery policy loop: retry until an idle, non-serving gateway may exit for the supervisor. */
function startColdRecoveryLoop(): void {
  const tick = async (): Promise<void> => {
    if (!(await restartAfterFailedHandoff())) setTimeout(tick, 5_000).unref?.();
  };
  void tick();
}

async function beginGatewayHandoff(restartCtx: RestartContext, plan: GatewayHandoffPlan): Promise<RestartOutcome> {
  // Order: prepare the socket/manifest (no globals) -> release listeners ->
  // commit (checkpoint, context, activate, drain mode, teardown). Any failure
  // after release reopens the predecessor's listeners; if that fails, cold recovery runs.
  const trigger = (
    restartCtx.devEditContinuation
    || restartCtx.devApplyBatch
    || restartCtx.devReload
    || restartCtx.reason === 'build_deploy'
  )
    ? 'prom_apply_dev_changes'
    : 'gateway_restart';
  const label = restartCtx.summary || restartCtx.title || restartCtx.reason;
  const carriedRuntimeIds = plan.carried.map((runtime) => runtime.id);
  let initiating: LiveRuntimeSnapshot[] = [];
  console.log(`[lifecycle] ═══ Warm handoff: ${plan.carried.length} runtime(s) keep running here while the replacement starts (${plan.launcher}) ═══`);

  const result = await runListenerReleaseHandoff({
    prepare: () => prepareGatewayHandoffHost({ reason: label, restartTimestamp: restartCtx.timestamp }),
    release: () => releaseHandoffListeners(_lifecycleState.shutdownHooks),
    commit: async (host) => {
      // 0. The restart-context write is the step that can realistically throw, so
      //    it runs before anything with side effects. A failure here aborts with
      //    no runtime checkpointed as interrupted and no client told to hold.
      writeRestartContext({
        ...restartCtx,
        handoff: { hostPid: process.pid, socketPath: host.socketPath, carriedRuntimeIds },
      });
      // 1. Restart-owning turn(s) checkpoint like a legacy restart so BOOT on the
      //    replacement resumes them on the new code.
      try {
        initiating = prepareInitiatingRuntimesForGatewayHandoff(trigger, (runtime) => isRestartInitiatingRuntime(runtime, restartCtx));
      } catch (e: any) {
        console.warn('[lifecycle] Handoff initiating-runtime checkpoint error:', e.message);
      }
      // 1b. The checkpoints above are written by an async drain. Freezing local
      //     ledger writes (activation below) discards queued writes, so flush first
      //     (2026-09-25: restart-owning turn went silent without an interrupted event).
      try {
        await Promise.race([
          flushLiveRuntimePersistence(),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
      } catch (e: any) {
        console.warn('[lifecycle] Handoff initiating-runtime flush error:', e.message);
      }
      // 2. From here the replacement owns the ledger, status/lease files, WebSocket clients.
      try {
        activateGatewayHandoffHost(host);
      } catch (error) {
        // Do not leave a handoff pointer that no replacement will ever consume.
        try { writeRestartContext(restartCtx); } catch {}
        throw error;
      }
      _lifecycleState.handoffDraining = true;
      try { await _lifecycleState.shutdownHooks.finishListenerHandoff?.(); } catch (e: any) {
        console.warn('[lifecycle] Handoff listener teardown error:', e.message);
      }
    },
    dispose: (host) => disposePreparedGatewayHandoffHost(host),
    reopen: async () => {
      if (!_lifecycleState.shutdownHooks.reopenListenersAfterFailedHandoff) throw new Error('Listener reopen hooks are not registered.');
      await _lifecycleState.shutdownHooks.reopenListenersAfterFailedHandoff();
    },
    coldRecover: () => startColdRecoveryLoop(),
    log: (message) => console.error(`[lifecycle] ${message}`),
  });
  if (!result.ok) {
    console.error(`[lifecycle] Warm handoff aborted at stage=${result.stage}; recovered=${result.recovered}. No replacement was launched.`);
    return 'handoff_aborted';
  }
  const host = result.host;

  // Goal interrupts only once the handoff is committed, so an aborted handoff
  // never leaves main-chat goals in 'restarting'.
  const initiatingSessions = new Set<string>();
  for (const runtime of initiating) {
    if (runtime.sessionId) initiatingSessions.add(String(runtime.sessionId));
  }
  if (restartCtx.devEditContinuation?.sessionId) initiatingSessions.add(String(restartCtx.devEditContinuation.sessionId));
  for (const sessionId of restartCtx.devApplyBatch?.memberSessionIds || []) initiatingSessions.add(String(sessionId));
  for (const sessionId of initiatingSessions) {
    try {
      const goal = recordMainChatGoalInterruptedForRestart(sessionId, trigger);
      if (goal?.status === 'restarting') console.log(`[lifecycle] Preserved main-chat goal for ${sessionId} across handoff.`);
    } catch (e: any) {
      console.warn('[lifecycle] Handoff goal checkpoint error:', e.message);
    }
    try { flushSession(sessionId); } catch {}
  }
  if (initiating.length) console.log(`[lifecycle] Checkpointed ${initiating.length} restart-initiating runtime(s) for the replacement.`);

  // Stop everything that would start *new* work here.
  try { await _lifecycleState.shutdownHooks.stopSchedulersForHandoff?.(); } catch (e: any) {
    console.warn('[lifecycle] Handoff scheduler stop error:', e.message);
  }

  // Start the replacement.
  const notice: GatewayHandoffLauncherNotice = {
    type: GATEWAY_HANDOFF_IPC_MESSAGE_TYPE,
    hostPid: process.pid,
    socketPath: host.socketPath,
    reason: label,
    runtimeCount: carriedRuntimeIds.length,
    maxDrainMs: handoffMaxDrainMs(),
  };
  if (plan.launcher === 'supervisor_ipc' || plan.launcher === 'electron_ipc') {
    const launcherName = plan.launcher === 'electron_ipc' ? 'Electron' : 'the supervisor';
    process.send!(notice, (error: Error | null) => {
      if (error) console.error(`[lifecycle] Handoff notice to ${launcherName} failed: ${error.message}`);
    });
    console.log(`[lifecycle] Handoff notice sent to ${launcherName}; it will launch the replacement.`);
  } else {
    try {
      const spawned = spawnDetachedReplacementGateway(getProjectRoot());
      console.log(`[lifecycle] Replacement gateway spawned${spawned.entry ? ` (${spawned.entry})` : ''}; draining ${carriedRuntimeIds.length} runtime(s).`);
    } catch (err: any) {
      console.error(`[lifecycle] Failed to spawn the replacement gateway: ${err.message}`);
    }
  }

  // The supervisor bounds a hung drain from outside; these bound a live one.
  if (plan.launcher === 'supervisor_ipc' || plan.launcher === 'electron_ipc') startHandoffDrainBeat();
  armHandoffForceExit(handoffMaxDrainMs());

  // Drain in the background. Callers (the restart tool, /restart routes)
  // must return promptly; the process exits on its own when done.
  void runGatewayHandoffDrain(host, carriedRuntimeIds.length);
  return 'handoff_started';
}


async function restartAfterFailedHandoff(): Promise<boolean> {
  // The force exit (or a normal drain end) already owns this host's
  // finalization: wait for it to finish instead of completing the host under
  // it; that path exits the process when it is done.
  if (handoffFinalization) {
    console.error('[lifecycle] Failed replacement: handoff finalization is already running; waiting for it instead of completing the host twice.');
    await handoffFinalization;
    return true;
  }
  const listening = _lifecycleState.shutdownHooks.hasListeningGateway?.() ?? true;
  const running = listLocalRunningRuntimes().length;
  if (!canExitAfterFailedHandoff(listening, running)) {
    console.error(`[lifecycle] Failed replacement: retaining predecessor (listening=${listening}, runtimes=${running}). No agents interrupted; handoff channel remains available.`);
    return false;
  }
  const finalization = claimHandoffFinalization(async () => {
    await drainAndCompleteHost([]);
  });
  if (!finalization) {
    await handoffFinalization;
    return true;
  }
  await finalization;
  if (handoffFinalizationFailed && (process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD === '1' || process.env.PROMETHEUS_ELECTRON_MANAGED === '1')) { exitAfterOutputFlush(1); return true; }
  const restartContext = readRestartContext();
  if (restartContext?.handoff) {
    const { handoff: _handoff, ...withoutHandoff } = restartContext;
    writeRestartContext(withoutHandoff);
  }
  if (process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD === '1') {
    // Exit as a failed gateway child so the existing supervisor relaunches only
    // the gateway; code 42 would unnecessarily restart the entire desktop app.
    setTimeout(() => process.exit(1), 250);
    return true;
  }
  if (process.env.PROMETHEUS_ELECTRON_MANAGED === '1') {
    setTimeout(() => process.exit(42), 250);
    return true;
  }
  try {
    await confirmReplacement(getProjectRoot());
    exitAfterOutputFlush(handoffFinalizationFailed ? 1 : 0);
  } catch (error: any) {
    console.error(`[lifecycle] Could not restart after failed handoff: ${error?.message || error}`);
    setTimeout(() => process.exit(1), 250);
  }
  return true;
}

async function runGatewayHandoffDrain(host: { waitForClient(ms: number): Promise<boolean>; status(): { connected: boolean } }, carriedCount: number): Promise<void> {
  const maxMs = handoffMaxDrainMs();
  const connected = await host.waitForClient(90_000);
  if (!connected) {
    console.error('[lifecycle] Replacement gateway did not connect; checking safe recovery without interrupting carried work.');
    if (!await restartAfterFailedHandoff()) {
      const retry = setTimeout(() => void runGatewayHandoffDrain(host, carriedCount), 5_000);
      retry.unref?.();
    }
    return;
  }
  let lastLogAt = 0;
  let disconnectedAt = 0;
  const drain = await waitForGatewayHandoffDrain({
    maxMs,
    shouldAbort: () => {
      if (host.status().connected) { disconnectedAt = 0; return false; }
      if (!disconnectedAt) disconnectedAt = Date.now();
      return Date.now() - disconnectedAt >= 30_000;
    },
    onTick: (running, waitedMs) => {
      if (Date.now() - lastLogAt < 60_000) return;
      lastLogAt = Date.now();
      console.log(`[lifecycle] Handoff drain: ${running} runtime(s) still running after ${Math.round(waitedMs / 1000)}s${host.status().connected ? '' : ' (replacement not connected)'}.`);
    },
  });
  if (drain.aborted) {
    console.error('[lifecycle] Replacement stayed disconnected for 30s; checking safe recovery without interrupting carried work.');
    if (!await restartAfterFailedHandoff()) {
      const retry = setTimeout(() => void runGatewayHandoffDrain(host, carriedCount), 5_000);
      retry.unref?.();
    }
    return;
  }
  // The force exit already finalized (or is finalizing) this host.
  const finalization = claimHandoffFinalization(async () => {
    let interruptedIds: string[] = [];
    if (drain.timedOut) {
      console.warn(`[lifecycle] Handoff drain deadline (${Math.round(maxMs / 60_000)} min) reached; checkpointing remaining runtimes for recovery.`);
      try {
        interruptedIds = prepareActiveRuntimesForGatewayShutdown('handoff_drain_timeout').map((runtime) => runtime.id);
      } catch (e: any) {
        console.warn('[lifecycle] Handoff timeout checkpoint error:', e.message);
      }
    } else {
      console.log(`[lifecycle] Handoff drain complete: all ${carriedCount} carried runtime(s) finished in ${Math.round(drain.waitedMs / 1000)}s.`);
    }
    await finalizeHandoffDrain(interruptedIds);
  });
  if (!finalization) return;
  await finalization;
  if (!handoffFinalizationFailed) console.log('[lifecycle] Drained gateway exiting.');
  setTimeout(() => process.exit(handoffFinalizationFailed ? 1 : 0), 250);
}

// ─── Graceful Restart ─────────────────────────────────────────────────────────

/**
 * The main entry point for self-restart.
 * 
 * 1. Writes restart context
 * 2. Shuts down all subsystems gracefully
 * 3. Spawns a new detached gateway process
 * 4. Exits the current process
 *
 * The new process will pick up the restart-context.json on boot.
 */
export async function gracefulRestart(ctx: RestartContext): Promise<RestartOutcome> {
  if (_lifecycleState.handoffDraining) {
    if (shouldForwardHandoffRestart(_lifecycleState.handoffDraining, !!ctx.forwardedFromHandoff)) {
      try {
        ctx.forwardedToPid = (await forwardDrainingRestart(ctx)) || 0;
        console.log(`[lifecycle] Restart forwarded to replacement gateway${ctx.forwardedToPid ? ` (pid=${ctx.forwardedToPid})` : ''}.`);
        return 'forwarded';
      } catch (error: any) {
        console.warn(`[lifecycle] Restart forwarding failed: ${error?.message || error}`);
      }
    }
    throw new Error(
      'This gateway is already handing off to a replacement and only finishing the work it owns. '
      + 'Further restarts must be requested from the replacement gateway once it is online. '
      + 'Open a new chat turn on the active gateway and request gateway_restart there (this draining host cannot restart itself).',
    );
  }
  if (!ctx.devApplyBatch) {
    const blockers = listCoordinatedRestartBlockers();
    if (blockers.length) {
      const summary = blockers.slice(0, 5).map((edit) => `${edit.id} (${edit.phase})`).join(', ');
      throw new Error(
        `Gateway restart deferred because ${blockers.length} coordinated Prometheus dev edit(s) are active: ${summary}. ` +
        'Let them reach the shared apply barrier, or explicitly resolve/abandon the blocked edits before restarting.',
      );
    }
  }
  const root = getProjectRoot();
  const electronManaged = process.env.PROMETHEUS_ELECTRON_MANAGED === '1';
  const externallySupervised = process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD === '1';
  const fallbackPreviousSessionId = String(ctx.previousSessionId || getLastMainSessionId?.() || '').trim();
  const restartCtx = withRestartLauncher({
    ...ctx,
    previousSessionId: fallbackPreviousSessionId || ctx.previousSessionId,
  });
  console.log(`[lifecycle] Launcher: ${restartCtx.restartLauncher}`);

  const handoffPlan = planGatewayHandoff(restartCtx);
  if (handoffPlan.eligible) {
    let outcome: RestartOutcome = 'handoff_aborted';
    try {
      outcome = await beginGatewayHandoff(restartCtx, handoffPlan);
    } catch (error: any) {
      // The watchdog caller historically exits on rejection. A partially
      // prepared handoff is NOT permission to destroy the runtimes still here.
      // Outcome unknown: the failure may have happened after listeners were released.
      console.error('[lifecycle] Warm handoff threw; outcome unknown:', error?.message || error);
      // Past the commit point this host is already draining toward a replacement.
      outcome = _lifecycleState.handoffDraining ? 'handoff_started' : 'handoff_aborted';
      if (!(_lifecycleState.shutdownHooks.hasListeningGateway?.() ?? true)) {
        try { await _lifecycleState.shutdownHooks.reopenListenersAfterFailedHandoff?.(); console.error('[lifecycle] Reopened listeners after unknown handoff outcome.'); }
        catch (reopenError: any) { console.error('[lifecycle] Reopen after unknown handoff outcome failed:', reopenError?.message || reopenError); startColdRecoveryLoop(); }
      }
    }
    return outcome;
  }
  console.log(`[lifecycle] Warm handoff not used (${handoffPlan.reason}); performing a full restart.`);

  console.log(`[lifecycle] ═══ Graceful restart initiated: ${ctx.reason} ═══`);
  console.log(`[lifecycle] Title: ${ctx.title || '(none)'}`);

  // Step 1: Write context for the next boot. Session persistence is flushed by
  // shutdownGateway below; flushing the previous session here duplicated the
  // same synchronous writes on every restart.
  writeRestartContext(restartCtx);
  // A desktop-managed supervisor is replaced by relaunching the app (exit 43),
  // never by spawning a detached supervisor outside Electron.
  if (externallySupervised && !electronManaged && restartCtx.restartScope === 'supervisor') {
    const supervisorStateDir = process.env.PROMETHEUS_SUPERVISOR_STATE_DIR
      || path.dirname(getRestartContextPath());
    try {
      const request = writeSupervisorRestartRequest(supervisorStateDir, {
        gatewayPid: process.pid,
        reason: restartCtx.summary || restartCtx.title || restartCtx.reason,
        affectedFiles: restartCtx.affectedFiles,
      });
      console.log(`[lifecycle] Full supervisor replacement requested (${request.id}).`);
    } catch (error) {
      removeSupervisorRestartRequest(supervisorStateDir);
      clearRestartContext();
      throw error;
    }
  }
  startPreviousTerminalCleanupWatcher(restartCtx);

  // Step 2: Shut down current gateway
  const restartTrigger = (
    restartCtx.devEditContinuation
    || restartCtx.devApplyBatch
    || restartCtx.devReload
    || restartCtx.reason === 'build_deploy'
  )
    ? 'prom_apply_dev_changes'
    : 'gateway_restart';
  const shutdownTimeoutMs = Math.max(5_000, Number(process.env.PROMETHEUS_RESTART_SHUTDOWN_TIMEOUT_MS || 12_000));
  let shutdownTimer: NodeJS.Timeout | null = null;
  await Promise.race([
    shutdownGateway(restartTrigger),
    new Promise<void>((resolve) => {
      shutdownTimer = setTimeout(() => {
        console.warn(`[lifecycle] Gateway shutdown exceeded ${shutdownTimeoutMs}ms; continuing with owned restart handoff.`);
        resolve();
      }, shutdownTimeoutMs);
    }),
  ]);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  try { await loadResourceStore().drainRegistryWrites(); }
  catch (error) {
    console.error('[lifecycle] Registry persistence failed:', persistenceCodes(error));
    if (!electronManaged && !externallySupervised) {
      try { await confirmReplacement(root); }
      catch (launchError: any) { console.error('[lifecycle] Replacement failed:', launchError?.message); }
    }
    exitAfterOutputFlush(1);
    return 'exiting';
  }

  // If Electron spawned this gateway, let Electron own the replacement process.
  // That keeps packaged apps on the correct executable, env, data dir, and UI reload path.
  if (electronManaged) {
    // Exit 42 only respawns this gateway child, so electron/main.js changes
    // never loaded. Exit 43 asks Electron to relaunch the whole app.
    // Older Electron mains treat unknown exit codes as a crash, so only ask
    // for a relaunch when this Electron advertises support for it.
    const wantsRelaunch = restartCtx.restartScope === 'supervisor'
      || requiresElectronRelaunchForFiles(restartCtx.affectedFiles)
      || electronCodeChangedSinceAppStart();
    const relaunchApp = wantsRelaunch && process.env.PROMETHEUS_ELECTRON_SUPPORTS_RELAUNCH === '1';
    if (wantsRelaunch && !relaunchApp) {
      // Never kill an Electron that cannot relaunch itself: fall back to a
      // gateway-only restart and say plainly that the app window is stale.
      console.warn('[lifecycle] electron/ changed but this Electron main cannot relaunch itself; restarting the gateway only. Quit and reopen the app once to load electron/main.js.');
    }
    console.log(relaunchApp
      ? '[lifecycle] Electron-managed gateway: electron/ changed or full restart requested. Asking Electron to relaunch the app...'
      : '[lifecycle] Electron-managed gateway detected. Handing restart to Electron...');
    exitAfterOutputFlush(relaunchApp ? 43 : 42);
    return 'exiting';
  }

  // A supervised gateway must never spawn a second detached `prom` tree. Exit
  // back to the parent that already owns health checks and restart backoff.
  // This also prevents the child-only environment flag from leaking into a
  // replacement and silently disabling supervision.
  if (externallySupervised) {
    console.log('[lifecycle] Externally supervised gateway detected. Handing restart to the supervisor...');
    exitAfterOutputFlush(42);
    return 'exiting';
  }

  // Step 3: Spawn a detached gateway process directly. The previous shell ->
  // global `prom` -> CLI -> gateway chain paid several process handoffs and
  // could re-enter the supervisor. Prefer a compiled entry when it is newer
  // than the source tree; otherwise preserve source-mode TSX execution.
  try {
    const ready = await confirmReplacement(root);
    console.log(`[lifecycle] Replacement ready (serving pid ${ready.servingPid}, launcher pid ${ready.launcherPid ?? 'n/a'}). Exiting old process...`);
  } catch (err: any) {
    // The listener closed in step 2, so this process is no longer serving.
    // Staying alive would let a restart queue or watchdog treat it as still
    // serving and launch again beside a replacement that is only slow.
    console.error(`[lifecycle] Replacement not confirmed (replacement_unconfirmed): ${err.message}`);
    console.error('[lifecycle] Listener already closed; exiting. If no gateway comes up, a manual restart is required.');
    exitAfterOutputFlush(1);
    return 'replacement_unconfirmed';
  }

  // Step 4: Exit current process.
  // The child is fully detached and does not depend on the old process.
  setTimeout(() => {
    process.exit(0);
  }, Math.max(100, Number(process.env.PROMETHEUS_RESTART_EXIT_DELAY_MS || 250)));
  return 'exiting';
}

// ─── Build + Restart Combo ────────────────────────────────────────────────────

/**
 * Convenience: build, then restart if successful.
 * Used by proposal executor and self-repair after applying code changes.
 */
export async function buildAndRestart(
  ctx: Omit<RestartContext, 'buildOutput'>,
  onProgress?: (message: string) => void,
): Promise<BuildResult> {
  const emit = (message: string): void => {
    console.log(`[lifecycle] ${message}`);
    try { onProgress?.(message); } catch {}
  };

  emit('Running build before restart...');
  const buildResult = await runBuild();

  if (!buildResult.success) {
    emit(`Build FAILED (${buildResult.durationMs}ms). Gateway will stay online.`);
    return buildResult;
  }

  emit(`Build succeeded (${buildResult.durationMs}ms). Initiating restart...`);
  const restartOutcome = await gracefulRestart({
    ...ctx,
    buildOutput: buildResult.output,
    timestamp: ctx.timestamp || Date.now(),
  });
  if (restartLeftProcessServing(restartOutcome)) emit(`Restart did not take effect (${restartOutcome}); this gateway is still serving the previous code.`);

  return { ...buildResult, restartOutcome };
}

// ─── Proposal-Specific Helper ─────────────────────────────────────────────────

/**
 * Called after a proposal's code changes have been applied.
 * Builds, and if successful, restarts with full proposal context.
 */
export async function buildAndRestartForProposal(
  proposal: {
    id: string;
    title: string;
    summary: string;
    affectedFiles?: Array<{ path: string; action: string }>;
    requiresBuild?: boolean;
  },
  previousSessionId?: string,
  options?: {
    originChannel?: RestartContext['originChannel'];
    respondToTelegram?: boolean;
  }
): Promise<BuildResult> {
  return buildAndRestart({
    reason: 'proposal',
    timestamp: Date.now(),
    proposalId: proposal.id,
    title: proposal.title,
    summary: proposal.summary,
    affectedFiles: proposal.affectedFiles?.map(f => f.path),
    previousSessionId,
    originChannel: options?.originChannel,
    respondToTelegram: options?.respondToTelegram,
    testInstructions: `Proposal "${proposal.title}" was just applied. Verify the changes work correctly.`,
  });
}
