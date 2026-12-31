#!/usr/bin/env node

// First: compiled module graph from dist/boot/module-pack.bin (no-op under tsx).
import '../boot/module-pack.js';
import { Command } from 'commander';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import http from 'http';
import net from 'net';
import { execSync, spawn, type ChildProcess } from 'child_process';
import readline from 'readline/promises';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { stdin as input, stdout as output } from 'process';
import { pathToFileURL } from 'url';
import { getConfig } from '../config/config';
import {
  buildGatewayUrl,
  DEFAULT_GATEWAY_PORT,
  parseGatewayPort,
  resolveGatewayPort,
} from '../config/gateway-port';
import { resolveGatewayDataDir } from './gateway-instance-mode';
import { ownersFromWindowsNetstat } from './windows-port-owners';
// Electron launches this CLI as its supervisor. Only individual CLI commands
// need the jobs database/model client; do not load either before spawning the gateway.
const getDatabase = () => (require('../db/database') as typeof import('../db/database')).getDatabase();
const getOllamaClient = () => (require('../agents/ollama-client') as typeof import('../agents/ollama-client')).getOllamaClient();
import * as ui from './ui.js';
import {
  appendGatewaySupervisorEvidence,
  buildGatewaySupervisorEvidence,
  classifyGatewaySupervisorObservation,
  nextGatewayHealthFailureCount,
  readGatewayRuntimeStatus,
  readGatewaySupervisorState,
  type GatewayRuntimeStatusSnapshot,
} from './gateway-supervisor-policy.js';
import {
  takeSupervisorRestartRequest,
  type SupervisorRestartRequest,
} from '../runtime/supervisor-restart-request.js';
import { GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE, isGatewayHandoffDrainBeat, isGatewayHandoffLauncherNotice } from '../gateway/runtime/gateway-handoff-protocol.js';
import {
  DrainingGatewayGuard,
  awaitPendingKillEscalations,
  exitSupervisorForDesktop,
  killGatewayProcessTree,
  killGatewayProcessTreeAndWait,
  resolveDrainingGatewayLimits,
  retireDrainingGateways,
  type DrainingGatewayRetirement,
} from './draining-gateway-guard.js';
import { getInjectedMasterKey } from '../security/vault-key-bootstrap.js';
import { HANDOFF_RESTART_RESULT, handoffRestartTarget, isHandoffRestartRequest, isHandoffRestartResult } from '../gateway/runtime/handoff-restart-forward.js';
import { quickRestartPool } from '../gateway/vault-warmup.js';
import { gatewayNodeFlagExtras } from '../gateway/runtime/gateway-node-flags.js';
import { createSystemCpuMeter } from '../gateway/core/system-cpu.js';
import {
  readCanonicalUpdateStatus,
} from '../update/canonical-updater';
// AgentOrchestrator removed — legacy pipeline superseded by reactor + multi-agent orchestration

const program = new Command();

program
  .name('prometheus')
  .description('Local AI agent powered by your choice of LLM provider')
  .version('1.0.2');

function runCapture(command: string, cwd: string, timeoutMs: number = 10000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const out = execSync(command, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf-8',
      timeout: timeoutMs,
    });
    return { ok: true, stdout: String(out || ''), stderr: '' };
  } catch (err: any) {
    const stdout = err?.stdout ? String(err.stdout) : '';
    const stderr = err?.stderr ? String(err.stderr) : String(err?.message || '');
    return { ok: false, stdout, stderr };
  }
}

function runStep(label: string, command: string, cwd: string): boolean {
  ui.stepRunning(label);
  try {
    execSync(command, { cwd, stdio: 'inherit' });
    ui.step(label, true);
    return true;
  } catch (err: any) {
    ui.step(label, false);
    if (err?.message) ui.error(err.message);
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const GATEWAY_STARTUP_TIMEOUT_MS = parsePositiveInt(process.env.PROMETHEUS_GATEWAY_STARTUP_TIMEOUT_MS, 180_000);
const GATEWAY_START_ATTEMPTS = parsePositiveInt(process.env.PROMETHEUS_GATEWAY_START_ATTEMPTS, 3);
const GATEWAY_BUSY_RESTART_GRACE_MS = parsePositiveInt(process.env.PROMETHEUS_SUPERVISOR_BUSY_GRACE_MS, 45_000);
const GATEWAY_HEALTH_TIMEOUT_MS = parsePositiveInt(process.env.PROMETHEUS_SUPERVISOR_HEALTH_TIMEOUT_MS, 5_000);
// Gateway exit code asking the desktop app to relaunch itself (see lifecycle.ts).
const GATEWAY_APP_RELAUNCH_EXIT_CODE = 43;
// Gateway exit code for its own planned restart under a supervisor (lifecycle.gracefulRestart:
// gateway_restart, Settings restart, memory-pressure recycle, queued restarts). The gateway
// closed its listeners and exited on purpose, so the port is free and no crash backoff applies.
const GATEWAY_PLANNED_RESTART_EXIT_CODE = 42;
// Shared with electron/main.js and lifecycle.ts: may this source checkout run dist/ instead of tsx?
const { checkCompiledBuildFreshness } = require('../../electron/compiled-build-freshness.js') as {
  checkCompiledBuildFreshness(rootDir: string): { fresh: boolean; reason: string; checkMs: number };
};
const GATEWAY_HEALTH_FAILURE_LIMIT = parsePositiveInt(process.env.PROMETHEUS_SUPERVISOR_HEALTH_FAILURE_LIMIT, 2);

let gatewayPortOverride: number | undefined;

function getGatewayPort(): number {
  if (gatewayPortOverride) return gatewayPortOverride;
  return resolveGatewayPort(getConfig().getConfig());
}

function getGatewayUrl(host = '127.0.0.1'): string {
  return buildGatewayUrl(getGatewayPort(), host);
}

function getGatewayStateRoot(): string {
  return getConfig().getConfigDir();
}

function getPairingAdminTokenPath(): string {
  return path.join(getGatewayStateRoot(), 'pairing-admin-token');
}

function ensureManualPairingAdminCredential(): { token: string; path: string; generated: boolean; persisted: boolean } | null {
  if (process.env.PROMETHEUS_ELECTRON_MANAGED === '1') return null;

  const configured = String(process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN || '').trim();
  if (configured) return { token: configured, path: getPairingAdminTokenPath(), generated: false, persisted: false };

  const tokenPath = getPairingAdminTokenPath();
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing) {
      process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN = existing;
      return { token: existing, path: tokenPath, generated: false, persisted: true };
    }
  } catch {}

  const token = crypto.randomBytes(32).toString('hex');
  let persisted = false;
  try {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    persisted = true;
  } catch {
    // If another instance won a simultaneous first-start race, reuse its token.
    try {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing) {
        process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN = existing;
        return { token: existing, path: tokenPath, generated: false, persisted: true };
      }
    } catch {}
  }

  process.env.PROMETHEUS_PAIRING_ADMIN_TOKEN = token;
  return { token, path: tokenPath, generated: true, persisted };
}

function isGatewayPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    let settled = false;
    const done = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };
    probe.once('error', () => done(false));
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      probe.close(() => done(true));
    });
  });
}

function getConfiguredGatewayHttpsPort(): number | undefined {
  const config = getConfig().getConfig() as any;
  const https = config?.gateway?.https;
  const enabled = ['1', 'true'].includes(String(process.env.GATEWAY_HTTPS_ENABLED || '').toLowerCase())
    || https?.enabled === true;
  if (!enabled) return undefined;
  return parseGatewayPort(https?.port)
    || parseGatewayPort(process.env.GATEWAY_HTTPS_PORT)
    || 18790;
}

async function findAvailableGatewayPort(startPort: number): Promise<number> {
  const httpsPort = getConfiguredGatewayHttpsPort();
  for (let offset = 0; offset < 1000 && startPort + offset <= 65535; offset += 1) {
    const candidate = startPort + offset;
    if (httpsPort && candidate === httpsPort) continue;
    if (await isGatewayPortAvailable(candidate)) return candidate;
  }
  throw new Error(`Prometheus could not find an available gateway port starting at ${startPort}.`);
}

const DEV_GATEWAY_INSTANCE_FILE = path.join(resolveInstallRoot(), '.prometheus', 'dev-gateway-instance.json');

function readCanonicalDevGatewayPort(): number {
  try {
    const saved = JSON.parse(fs.readFileSync(DEV_GATEWAY_INSTANCE_FILE, 'utf8'));
    return parseGatewayPort(saved?.port) || (DEFAULT_GATEWAY_PORT + 1);
  } catch {
    return DEFAULT_GATEWAY_PORT + 1;
  }
}

function persistCanonicalDevGatewayPort(port: number): void {
  fs.mkdirSync(path.dirname(DEV_GATEWAY_INSTANCE_FILE), { recursive: true });
  fs.writeFileSync(DEV_GATEWAY_INSTANCE_FILE, JSON.stringify({ version: 1, port }, null, 2) + '\n');
}

async function configureGatewayInstance(options: { port?: string; dataDir?: string; primaryInstance?: boolean; newInstance?: boolean; autoInstance?: boolean; canonicalDevInstance?: boolean }): Promise<void> {
  let selectedPort: number | undefined;
  let preferredPort: number | undefined;
  const autoInstance = options.autoInstance || process.env.PROMETHEUS_AUTO_INSTANCE === '1';
  if (options.port !== undefined) {
    selectedPort = parseGatewayPort(options.port);
    if (!selectedPort) throw new Error(`Invalid gateway port: ${options.port}`);
  } else if (options.primaryInstance) {
    selectedPort = gatewayPortOverride || resolveGatewayPort(getConfig().getConfig()) || DEFAULT_GATEWAY_PORT;
  } else if (options.canonicalDevInstance) {
    selectedPort = readCanonicalDevGatewayPort();
    persistCanonicalDevGatewayPort(selectedPort);
  } else if (options.newInstance || process.env.PROMETHEUS_NEW_INSTANCE === '1') {
    selectedPort = await findAvailableGatewayPort(
      gatewayPortOverride || resolveGatewayPort(getConfig().getConfig()) || DEFAULT_GATEWAY_PORT,
    );
  } else if (autoInstance) {
    preferredPort = gatewayPortOverride || resolveGatewayPort(getConfig().getConfig()) || DEFAULT_GATEWAY_PORT;
    selectedPort = preferredPort;
    if (!(await isGatewayPortAvailable(preferredPort))) {
      selectedPort = await findAvailableGatewayPort(preferredPort + 1);
    }
  }
  if (selectedPort) {
    gatewayPortOverride = selectedPort;
    process.env.PROMETHEUS_GATEWAY_PORT = String(selectedPort);
  }
  const dataDir = resolveGatewayDataDir({
    installRoot: resolveInstallRoot(),
    requestedDataDir: options.dataDir || process.env.PROMETHEUS_DATA_DIR,
    selectedPort,
    primaryInstance: options.primaryInstance,
    canonicalDevInstance: options.canonicalDevInstance,
    newInstance: options.newInstance || process.env.PROMETHEUS_NEW_INSTANCE === '1',
    autoInstance,
    preferredPort,
  });
  if (dataDir) process.env.PROMETHEUS_DATA_DIR = dataDir;
}

function gatewaySupervisorEnabled(): boolean {
  return process.env.PROMETHEUS_SUPERVISOR === '1'
    && process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD !== '1'
    && process.env.PROMETHEUS_DISABLE_GATEWAY_SUPERVISOR !== '1';
}

function gatewaySupervisorRestartEnabled(): boolean {
  return process.env.PROMETHEUS_SUPERVISOR_RESTART === '1';
}

function gatewayChildArgs(): string[] {
  // Supervise the gateway server itself. Recursively spawning another CLI
  // created a CLI -> server grandchild tree, so killing a frozen server left
  // the watched CLI alive and forced recovery to wait for health timeouts.
  const entry = resolveGatewayEntryForTerminal();
  // Heap limit + optional near-limit snapshots for the gateway child (see gateway-node-flags.ts).
  const heapFlags = gatewayNodeFlagExtras({ configDir: getConfig().getConfigDir() });
  return entry.endsWith('.ts') ? [...sourceLoaderExecArgv(), ...heapFlags, entry] : [...heapFlags, entry];
}

const TSX_LOADER_ARG_RE = /[\\/]tsx[\\/]dist[\\/](?:preflight\.cjs|loader\.mjs)$/;

/**
 * Node flags a child needs to run src/*.ts. A supervisor started from dist/ (the
 * desktop app does that when dist/ is current) has no tsx loader of its own, so
 * a relaunch that falls back to source adds this checkout's tsx loader.
 */
function sourceLoaderExecArgv(): string[] {
  if (process.execArgv.some((arg) => TSX_LOADER_ARG_RE.test(arg))) return [...process.execArgv];
  const tsxDist = path.join(resolveInstallRoot(), 'node_modules', 'tsx', 'dist');
  return [
    ...process.execArgv,
    '--require', path.join(tsxDist, 'preflight.cjs'),
    '--import', pathToFileURL(path.join(tsxDist, 'loader.mjs')).href,
  ];
}

function killGatewayChild(child: ChildProcess, deadlineAt?: number): Promise<void> {
  // Tree kill; on POSIX the SIGKILL follow-up checks the real exit state
  // (child.killed is already true once SIGTERM is sent, so a hung child that
  // ignored SIGTERM used to be left running), SIGKILLs only pids whose start
  // time still matches (never a reused pid), fits its SIGTERM grace before
  // `deadlineAt` (the supervisor's exit budget), and is tracked so a supervisor
  // exit waits for it (awaitPendingKillEscalations) instead of cancelling it.
  return killGatewayProcessTree(child, undefined, { log: (line) => console.error(line), deadlineAt });
}

/** How long a failed startup attempt waits for its tree kill before retrying and clearing the port. */
const STARTUP_FAILURE_KILL_WAIT_MS = 5_000;

interface GatewayHealthProbe {
  healthy: boolean;
  durationMs: number;
  outcome: 'ok' | 'http_error' | 'timeout' | 'request_error';
  statusCode?: number;
}

async function probeGatewayHealth(timeoutMs = GATEWAY_HEALTH_TIMEOUT_MS): Promise<GatewayHealthProbe> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const done = (result: Omit<GatewayHealthProbe, 'durationMs'>) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };
    const req = http.request({
      host: '127.0.0.1',
      port: getGatewayPort(),
      path: '/api/health',
      method: 'GET',
      agent: false,
      headers: { Connection: 'close' },
      timeout: timeoutMs,
    }, (res) => {
      const ok = Number(res.statusCode || 0) >= 200 && Number(res.statusCode || 0) < 300;
      res.resume();
      const result = { healthy: ok, outcome: ok ? 'ok' : 'http_error', statusCode: res.statusCode } as const;
      res.once('end', () => done(result));
      res.once('close', () => done(result));
    });
    req.once('timeout', () => {
      req.destroy();
      done({ healthy: false, outcome: 'timeout' });
    });
    req.once('error', () => done({ healthy: false, outcome: 'request_error' }));
    req.end();
  });
}

async function checkGatewayHealth(timeoutMs = GATEWAY_HEALTH_TIMEOUT_MS): Promise<boolean> {
  return (await probeGatewayHealth(timeoutMs)).healthy;
}

function hasLiveGatewayHeartbeat(status: GatewayRuntimeStatusSnapshot | null, maxAgeMs = 20_000): boolean {
  if (!status || !Number.isFinite(Number(status.timestamp))) return false;
  if (Date.now() - Number(status.timestamp) > maxAgeMs) return false;
  const owners = getGatewayPortOwnerPids();
  const statusPid = Number(status.pid);
  return owners.length > 0 && (!Number.isFinite(statusPid) || owners.includes(statusPid));
}

function getGatewayPortOwnerPids(port = getGatewayPort()): number[] {
  if (process.platform === 'win32') {
    try {
      const out = execSync('netstat -ano', {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      const pids = ownersFromWindowsNetstat(out, port);
      if (pids !== null) return pids;
    } catch {}
    try {
      const out = execSync(
        `powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess"`,
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 },
      );
      return Array.from(new Set(
        out
          .split(/\r?\n/)
          .map(line => Number(line.trim()))
          .filter(pid => Number.isFinite(pid) && pid > 0),
      ));
    } catch {
      return [];
    }
  }

  try {
    const out = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return Array.from(new Set(
      out
        .split(/\r?\n/)
        .map(line => Number(line.trim()))
        .filter(pid => Number.isFinite(pid) && pid > 0),
    ));
  } catch {
    return [];
  }
}

function killPidTree(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', timeout: 5000 });
      return;
    } catch {}
  }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  setTimeout(() => {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }, 2500).unref?.();
}

/**
 * One-shot: true when the desktop launcher verified the gateway port free less
 * than 5s ago (PROMETHEUS_GATEWAY_PORT_PRECHECK, epoch ms). Consumed on first
 * read so only the supervisor's first launch can use it; never inherited by
 * gateway children.
 */
function consumeFreshPortPrecheck(now = Date.now()): boolean {
  const checkedAt = Number(process.env.PROMETHEUS_GATEWAY_PORT_PRECHECK || 0);
  delete process.env.PROMETHEUS_GATEWAY_PORT_PRECHECK;
  const ageMs = now - checkedAt;
  return checkedAt > 0 && ageMs >= 0 && ageMs < 5_000;
}

async function clearUnhealthyGatewayPort(exemptPids: number[] = []): Promise<void> {
  if (await checkGatewayHealth(1200)) return;
  const runtimeStatus = readGatewayRuntimeStatus(getGatewayStateRoot());
  if (hasLiveGatewayHeartbeat(runtimeStatus)) return;
  const exempt = new Set([process.pid, ...exemptPids.filter(pid => Number.isFinite(pid))]);
  const owners = getGatewayPortOwnerPids().filter(pid => !exempt.has(pid));
  if (owners.length === 0) return;
  console.error(`[GatewaySupervisor] Port ${getGatewayPort()} is held by an unhealthy gateway process (${owners.join(', ')}). Terminating it before restart...`);
  for (const pid of owners) killPidTree(pid);
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    const remaining = getGatewayPortOwnerPids().filter(pid => !exempt.has(pid));
    if (remaining.length === 0) return;
  }
}

async function ensureGatewayForCli(): Promise<boolean> {
  if (await checkGatewayHealth(1000)) return true;
  if (hasLiveGatewayHeartbeat(readGatewayRuntimeStatus(getGatewayStateRoot()))) return true;
  const entry = process.argv[1];
  const child = spawn(process.execPath, [...process.execArgv, entry, 'gateway', 'start'], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    if (await checkGatewayHealth(1000)) return true;
  }
  return false;
}

function resolveGatewayEntryForTerminal(): string {
  const rootDir = resolveInstallRoot();
  const compiledEntry = path.join(rootDir, 'dist', 'gateway', 'server-v2.js');
  const sourceEntry = path.join(rootDir, 'src', 'gateway', 'server-v2.ts');
  // Installed/packaged layouts ship only dist/.
  if (!fs.existsSync(sourceEntry)) return compiledEntry;
  if (!fs.existsSync(compiledEntry) || process.env.PROMETHEUS_GATEWAY_USE_SOURCE === '1') return sourceEntry;
  if (process.env.PROMETHEUS_GATEWAY_USE_COMPILED === '1') return compiledEntry;
  // Electron ran this same check moments before starting the supervisor. Reuse
  // it for the first launch only; children never inherit it, and every later
  // relaunch checks again so an edit since then still switches to src/.
  const precheckAt = Number(process.env.PROMETHEUS_GATEWAY_COMPILED_PRECHECK || 0);
  delete process.env.PROMETHEUS_GATEWAY_COMPILED_PRECHECK;
  const precheckAgeMs = Date.now() - precheckAt;
  if (precheckAt > 0 && precheckAgeMs >= 0 && precheckAgeMs < 15_000 && fs.existsSync(compiledEntry)) {
    console.error(`[GatewaySupervisor] Gateway entry: compiled dist/ (desktop launcher checked it ${precheckAgeMs}ms ago).`);
    return compiledEntry;
  }
  // A source checkout runs dist/ only while the last completed backend build is
  // newer than every source file; after an edit without a build it runs src/
  // through tsx so the edit is live. Checked on every launch and relaunch.
  const freshness = checkCompiledBuildFreshness(rootDir);
  console.error(`[GatewaySupervisor] Gateway entry: ${freshness.fresh ? 'compiled dist/' : 'src/ via tsx'} (${freshness.reason}; checked in ${freshness.checkMs}ms).`);
  return freshness.fresh ? compiledEntry : sourceEntry;
}

function hasExplicitQuickRestartContext(stateDir: string): boolean {
  const candidates = [
    path.join(stateDir, 'restart-context.json'),
    process.env.PROMETHEUS_DATA_DIR ? path.join(process.env.PROMETHEUS_DATA_DIR, '.prometheus', 'restart-context.json') : '',
  ].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const context = JSON.parse(fs.readFileSync(filePath, 'utf8')) as any;
      const timestamp = Number(context?.timestamp || 0);
      if (context?.quickRestart === true
        && (!timestamp || Math.abs(Date.now() - timestamp) < 60_000)
        && !context?.taskId
        && (!Array.isArray(context?.affectedFiles) || context.affectedFiles.length === 0)) {
        return true;
      }
    } catch {}
  }
  return false;
}

function appendStreamToStartupLog(stream: NodeJS.ReadableStream | null, capture: (line: string) => void): void {
  if (!stream) return;
  let buffer = '';
  stream.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) capture(line);
  });
  stream.on('end', () => {
    if (buffer.trim()) capture(buffer);
    buffer = '';
  });
}

function buildTerminalStatusBoard(): any {
  const cfg = getConfig();
  const liveConfig = cfg.getConfig() as any;
  const activeProvider = liveConfig?.llm?.provider || 'ollama';
  const model =
    liveConfig?.llm?.providers?.[activeProvider]?.model ||
    liveConfig?.models?.primary ||
    'unknown';
  return {
    host: liveConfig?.gateway?.host || '127.0.0.1',
    port: getGatewayPort(),
    model,
    workspace: process.env.PROMETHEUS_WORKSPACE_DIR
      || (process.env.PROMETHEUS_DATA_DIR ? path.join(getGatewayStateRoot(), 'workspace') : cfg.getWorkspacePath()),
    skillsTotal: 0,
    skillsEnabled: 0,
    searchStatus: 'Checking...',
    memoryFiles: 'SOUL.md + USER.md + MEMORY.md',
    gpuInfo: 'Detecting GPU...',
    cronJobCount: 0,
  };
}

async function waitForGatewayHealthAndNotify(
  child: ChildProcess,
  notifyServerReady: (opts: any) => void,
  capture: (line: string) => void,
  readCapturedLogs?: () => string[],
): Promise<void> {
  const startedAt = Date.now();
  let spawnError: Error | null = null;
  child.once('error', (err) => {
    spawnError = err;
    capture(`[Gateway] Child process error: ${err.message}`);
  });
  const printFailureLogs = (reason: string) => {
    const logs = readCapturedLogs?.() || [];
    const recent = logs.slice(-80);
    if (recent.length > 0) {
      process.stderr.write(`\n[Gateway] Startup failed: ${reason}\n`);
      process.stderr.write('[Gateway] Recent startup logs:\n');
      for (const line of recent) process.stderr.write(`  ${line}\n`);
      process.stderr.write('\n');
    }
  };
  while (Date.now() - startedAt < GATEWAY_STARTUP_TIMEOUT_MS) {
    if (spawnError) {
      printFailureLogs((spawnError as Error).message);
      throw spawnError;
    }
    if (child.exitCode !== null) {
      capture(`[Gateway] Child exited before becoming ready (code=${child.exitCode}).`);
      printFailureLogs(`child exited with code ${child.exitCode}`);
      throw new Error('Gateway child exited before becoming ready');
    }
    if (await checkGatewayHealth(10_000)) {
      notifyServerReady(buildTerminalStatusBoard());
      return;
    }
    await sleep(500);
  }
  const seconds = Math.round(GATEWAY_STARTUP_TIMEOUT_MS / 1000);
  capture(`[Gateway] Still waiting for /api/health after ${seconds}s.`);
  printFailureLogs(`health timed out after ${seconds}s`);
  throw new Error(`Gateway did not become healthy within ${seconds}s`);
}

async function runMissionThroughGateway(mission: string, workspacePath: string): Promise<void> {
  const gatewayUrl = getGatewayUrl();
  const ready = await ensureGatewayForCli();
  if (!ready) {
    ui.error(`Gateway did not become ready at ${gatewayUrl}`);
    process.exitCode = 1;
    return;
  }

  const sessionId = `cli_${crypto.randomUUID()}`;
  ui.header('Prometheus Agent');
  ui.label('Mission', mission);
  ui.label('Workspace', workspacePath);
  ui.label('Session', sessionId);
  ui.label('UI', gatewayUrl);
  ui.blank();

  const res = await fetch(`${gatewayUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      message: mission,
      workspacePath,
      callerContext: '[CLI MISSION] Started from `prometheus agent`; treat this as a real coding/workspace task and use tools as needed.',
      origin: {
        channel: 'terminal',
        surface: 'terminal',
        device: 'computer',
        label: 'CLI',
        source: 'prometheus_agent_cli',
      },
    }),
  } as any);

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    ui.error(`Gateway request failed (${res.status}): ${text}`);
    process.exitCode = 1;
    return;
  }

  const lines = createInterface({ input: Readable.fromWeb(res.body as any), crlfDelay: Infinity });
  let finalText = '';
  let completed = false;
  let failed = false;
  let event = '';
  let fields: string[] = [];
  for await (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) fields.push(line.slice(5).trimStart());
    else if (!line) {
      if (fields.length) {
        const data = JSON.parse(fields.join('\n'));
        const kind = event || data.type;
        if (kind === 'error') {
          ui.error(data.message || 'Mission failed');
          failed = true;
        } else if (kind === 'final') {
          finalText = String(data.text || '');
        } else if (kind === 'done') {
          completed = true;
          failed ||= data.success === false;
          finalText ||= String(data.reply || '');
        } else if (kind === 'progress_state' && Array.isArray(data.items)) {
          const active = data.items.find((item: any) => item?.status === 'in_progress');
          if (active?.text) ui.info(active.text);
        }
      }
      event = '';
      fields = [];
    }
  }
  if (!completed && !failed) ui.error('Mission stream ended before completion.');
  if (failed || !completed) process.exitCode = 1;
  if (finalText) {
    ui.blank();
    ui.divider();
    process.stdout.write(finalText + '\n');
  }
}

const GATEWAY_CRASH_LOOP_THRESHOLD = 8;
const GATEWAY_CRASH_LOOP_BACKOFF_MS = 60_000;

async function runSupervisedGateway(): Promise<void> {
  let stopping = false;
  let restartCount = 0;
  let child: ChildProcess | null = null;
  let activeGatewayProcessStartedAt: number | null = null;
  let launchInFlight = false;
  // Warm handoff: a gateway that released its listeners but is still finishing
  // the turns it owns. It is no longer the supervised child; it exits on its
  // own and must never trigger a relaunch or be killed as "stale" (only the
  // drain guard below kills it: past its cap, or once its event loop hangs).
  const drainingChildren = new Map<number, ChildProcess>();
  // A draining child's own drain cap runs inside it, so a hung event loop never
  // reaches it. The supervisor enforces it from outside: past the cap (plus
  // grace), or once its drain beats stop, its process tree is killed and the
  // replacement recovers the turns it held (2026-12-02, pid 24980).
  const drainLimits = resolveDrainingGatewayLimits();
  const drainGuard = new DrainingGatewayGuard({
    limits: drainLimits,
    log: (line) => console.error(line),
    kill: (pid, killOptions) => {
      const draining = drainingChildren.get(pid);
      if (draining) void killGatewayChild(draining, killOptions?.deadlineAt);
      else drainGuard.untrack(pid);
    },
  });
  // Keeps sweeping while `stopping` is set: only stop() (which kills every
  // draining child itself) or a retirement below clears it.
  const drainGuardSweepMs = Math.max(500, Math.min(15_000, Math.floor(drainLimits.stallMs / 4)));
  const drainGuardTimer = setInterval(() => {
    if (!drainGuard.size) return;
    drainGuard.sweep();
  }, drainGuardSweepMs);
  drainGuardTimer.unref?.();
  let drainRetirement: DrainingGatewayRetirement | null = null;
  // This supervisor stops supervising but its process may stay alive (a
  // replacement supervisor took over, or another gateway already serves). The
  // draining children it tracks were announced only to it, so it keeps guarding
  // them (stalled ones are killed at once) until they exit or reach their
  // deadline, then exits with `exitCode` (null: leave the process to end on its
  // own). It holds no listener, lock or pid file, so it never blocks a successor.
  const retireSupervisor = (exitCode: number | null) => {
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    clearInterval(drainGuardTimer);
    // Pending SIGKILL follow-ups (from this retirement or an earlier sweep)
    // run before the process exits; their timers are ref'd, so a natural end
    // (exitCode null) waits for them too.
    const exit = (delayMs: number) => {
      if (exitCode === null) return;
      void awaitPendingKillEscalations(undefined, (line) => console.error(line))
        .then(() => { setTimeout(() => process.exit(exitCode), delayMs); });
    };
    if (!drainGuard.size) return exit(250);
    drainRetirement = retireDrainingGateways(drainGuard, { sweepMs: drainGuardSweepMs, log: (line) => console.error(line) });
    void drainRetirement.done.then((outcome) => {
      if (outcome === 'cancelled') return;
      console.error(`[GatewaySupervisor] Retiring supervisor's draining gateways are ${outcome === 'drained' ? 'gone' : 'past their deadline and killed'}; exiting.`);
      exit(50);
    });
  };
  // The desktop app relaunches (43) or finishes quitting/updating (0) only
  // when this process exits, so it cannot outlive the gateway to keep guarding.
  // Exit-time stall probe: every draining child is asked over IPC for a beat
  // echoing a fresh probe id (periodic or earlier beats do not count); one that
  // does not answer is hung and its tree is killed now (async taskkill/ps, all
  // drainers in parallel), one that answers keeps its in-process drain cap and
  // force exit. One shared budget covers probe, kills and pending SIGKILL
  // follow-ups: quit (0) probes min(PROMETHEUS_SUPERVISOR_EXIT_PROBE_MS, 8 s)
  // within 10 s, relaunch/update (43) 15 s within 25 s; past it the supervisor
  // exits anyway and logs the drainers left. A drainer that hangs only after
  // this exit is bounded by the replacement's 20 min unanswered-host
  // restart-blocker release.
  let desktopExitStarted = false;
  const exitDesktopSupervisor = (exitCode: number) => {
    stopping = true;
    clearInterval(drainGuardTimer);
    if (desktopExitStarted) return;
    desktopExitStarted = true;
    void exitSupervisorForDesktop(drainGuard, {
      exitCode,
      log: (line) => console.error(line),
      requestBeat: (pid, probeId) => {
        const draining = drainingChildren.get(pid);
        if (!draining || !draining.connected) return false;
        try {
          draining.send({ type: GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE, at: Date.now(), probeId }, () => undefined);
          return true;
        } catch {
          return false;
        }
      },
      // At the budget boundary, no extra delay: the exit code (43 relaunch /
      // 0 quit) must reach Electron within its own wait.
      exit: (code) => process.exit(code),
    });
  };
  const pendingHandoffRestarts = new Map<string, { source: ChildProcess; target: ChildProcess }>();
  let restartTimer: NodeJS.Timeout | null = null;
  let fastLaunchPending = false;
  let plannedLaunchPending = false;
  // The parent-provided value is only a seed for this supervisor. Each child
  // launch receives a fresh generation so a stale status file from an earlier
  // child cannot be mistaken for the currently supervised gateway. Heartbeat
  // freshness is evaluated separately as liveness.
  const configuredGatewayGeneration = Number(process.env.PROMETHEUS_GATEWAY_PROCESS_STARTED_AT);
  let lastGatewayProcessStartedAt = Number.isFinite(configuredGatewayGeneration) && configuredGatewayGeneration > 0
    ? Math.floor(configuredGatewayGeneration)
    : 0;
  const allocateGatewayProcessStartedAt = (): number => {
    lastGatewayProcessStartedAt = Math.max(Date.now(), lastGatewayProcessStartedAt + 1);
    return lastGatewayProcessStartedAt;
  };
  const supervisorStateDir = process.env.PROMETHEUS_SUPERVISOR_STATE_DIR
    || path.join(getGatewayStateRoot(), '.prometheus');
  // The desktop app (electron/main.js) launches this same supervisor.
  const desktopManaged = process.env.PROMETHEUS_ELECTRON_MANAGED === '1';
  const injectedVaultKey = desktopManaged ? getInjectedMasterKey() : null;
  const electronVaultKeyLine: string | null = desktopManaged
    ? `${injectedVaultKey ? injectedVaultKey.toString('hex') : ''}\n`
    : null;

  const launchReplacementSupervisor = async (request: SupervisorRestartRequest): Promise<boolean> => {
    try {
      const replacementEnv = {
        ...process.env,
        PROMETHEUS_SUPERVISOR: '1',
        PROMETHEUS_SUPERVISOR_RESTART: '1',
        PROMETHEUS_DISABLE_GATEWAY_SUPERVISOR: '0',
        PROMETHEUS_HOT_RESTART: '1',
        PROMETHEUS_SUPERVISOR_STATE_DIR: supervisorStateDir,
      } as NodeJS.ProcessEnv;
      delete replacementEnv.PROMETHEUS_SUPERVISED_GATEWAY_CHILD;
      const replacement = spawn(
        process.execPath,
        [...process.execArgv, ...process.argv.slice(1)],
        {
          cwd: process.cwd(),
          env: replacementEnv,
          detached: true,
          stdio: 'inherit',
          windowsHide: true,
        },
      );
      const started = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        replacement.once('spawn', () => done(true));
        replacement.once('error', () => done(false));
        setTimeout(() => done(!!replacement.pid), 5_000).unref?.();
      });
      if (!started) return false;
      replacement.unref();
      console.error(`[GatewaySupervisor] Replacement supervisor started for request ${request.id} (pid=${replacement.pid || 'unknown'}).`);
      return true;
    } catch (error: any) {
      console.error(`[GatewaySupervisor] Could not replace supervisor: ${error?.message || error}`);
      return false;
    }
  };

  // plannedRestart: the child exited with GATEWAY_PLANNED_RESTART_EXIT_CODE. It
  // relaunches after 100ms like an explicit quick restart and skips the port
  // ownership scan, but the replacement boots as an ordinary (non-hot) start and
  // still counts toward crash-loop protection.
  const scheduleLaunch = (explicitQuickRestart = false, plannedRestart = false) => {
    if (stopping || restartTimer || launchInFlight) return;
    restartCount++;
    // restartCount only resets on a healthy probe, so a gateway that dies on
    // every boot (corrupt state, bad build) used to relaunch every 10s forever.
    // Back off hard after a sustained loop and point at the diagnostics.
    const crashLooping = !explicitQuickRestart && restartCount > GATEWAY_CRASH_LOOP_THRESHOLD;
    const delayMs = explicitQuickRestart
      ? 100
      : crashLooping
        ? GATEWAY_CRASH_LOOP_BACKOFF_MS
        : plannedRestart
          ? 100
          : Math.min(10_000, 1000 + restartCount * 1000);
    if (crashLooping) {
      console.error(`[GatewaySupervisor] Gateway has failed ${restartCount} consecutive launches without a healthy probe (crash loop). Backing off to ${Math.round(delayMs / 1000)}s between attempts; see logs/gateway-exit-diagnostics.ndjson and *.corrupt-* state copies.`);
    }
    console.error(`[GatewaySupervisor] Scheduling gateway restart in ${delayMs}ms${explicitQuickRestart ? ' (explicit quick restart)' : plannedRestart && !crashLooping ? ' (planned restart)' : ''}...`);
    fastLaunchPending = explicitQuickRestart;
    plannedLaunchPending = plannedRestart && !crashLooping;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      const launchFast = fastLaunchPending;
      const launchPlanned = plannedLaunchPending;
      fastLaunchPending = false;
      plannedLaunchPending = false;
      launch(launchFast, launchPlanned).catch((err: any) => {
        console.error(`[GatewaySupervisor] Restart failed: ${err?.message || err}`);
        scheduleLaunch();
      });
    }, delayMs);
  };

  const launch = async (explicitQuickRestart = false, plannedRestart = false) => {
    if (stopping || launchInFlight || (child && child.exitCode === null && child.signalCode === null)) return;
    launchInFlight = true;
    try {
    // The gateway process has already emitted its exit event for an explicit
    // quick restart or a planned restart exit, so the supervisor can spawn
    // immediately. The health/port ownership probe (netstat: ~1.5s right after
    // a process exit on Windows) remains on crash-recovery and manual relaunch paths.
    // The desktop app proves its selected port free just before starting this
    // supervisor; the first launch reuses that instead of a netstat scan.
    // Every relaunch (and any launch without a fresh precheck) still scans.
    if (!explicitQuickRestart && !plannedRestart && !consumeFreshPortPrecheck()) await clearUnhealthyGatewayPort(child?.pid ? [child.pid] : []);
    if (stopping) return;
    const launchedGatewayProcessStartedAt = allocateGatewayProcessStartedAt();
    const newestDrainingPid = Array.from(drainingChildren.entries())
      .filter(([, draining]) => draining.exitCode === null && draining.signalCode === null)
      .map(([pid]) => pid)
      .pop();
    const launched = spawn(process.execPath, gatewayChildArgs(), {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PROMETHEUS_SUPERVISED_GATEWAY_CHILD: '1',
        PROMETHEUS_SUPERVISOR_STATE_DIR: supervisorStateDir,
        PROMETHEUS_GATEWAY_PROCESS_STARTED_AT: String(launchedGatewayProcessStartedAt),
        ...quickRestartPool(explicitQuickRestart, process.env.UV_THREADPOOL_SIZE),
        ...(explicitQuickRestart ? { PROMETHEUS_HOT_RESTART: '1' } : {}),
        // Name the newest draining predecessor, so the hot child keeps its
        // turns owned there and watches for its exit even without a manifest.
        ...(explicitQuickRestart && newestDrainingPid ? { PROMETHEUS_HANDOFF_HOST_PID: String(newestDrainingPid) } : {}),
      },
      // The IPC channel carries the warm-handoff notice; everything else the
      // gateway prints still goes to this terminal. When the desktop app owns
      // this supervisor, stdin already delivered the vault key to this process;
      // forward it to each child the same way instead of sharing stdin.
      stdio: [electronVaultKeyLine === null ? 'inherit' : 'pipe', 'inherit', 'inherit', 'ipc'],
      // A failed child may be relaunched several times while the supervisor
      // resolves ownership. Never surface each attempt as a new console on Windows.
      windowsHide: true,
    });
    if (electronVaultKeyLine !== null) {
      try { launched.stdin?.end(electronVaultKeyLine); } catch {}
    }
    child = launched;
    activeGatewayProcessStartedAt = launchedGatewayProcessStartedAt;
    launched.on('message', (message) => {
      if (isHandoffRestartResult(message)) {
        const pending = pendingHandoffRestarts.get(message.id);
        if (pending?.target === launched) {
          pendingHandoffRestarts.delete(message.id);
          try { pending.source.send(message); } catch {}
        }
        return;
      }
      if (isHandoffRestartRequest(message)) {
        const target = handoffRestartTarget(launched, child, drainingChildren.get(launched.pid || 0) === launched && !stopping, message);
        if (!target || target.exitCode !== null || target.signalCode !== null) {
          try { launched.send({ type: HANDOFF_RESTART_RESULT, id: message.id, accepted: false, error: 'No active replacement gateway is available' }); } catch {}
          return;
        }
        pendingHandoffRestarts.set(message.id, { source: launched, target });
        target.send(message, (error) => {
          if (!error) return;
          pendingHandoffRestarts.delete(message.id);
          try { launched.send({ type: HANDOFF_RESTART_RESULT, id: message.id, accepted: false, error: error.message }); } catch {}
        });
        return;
      }
      if (isGatewayHandoffDrainBeat(message)) {
        if (launched.pid && drainingChildren.get(launched.pid) === launched) drainGuard.beat(launched.pid, typeof message.probeId === 'string' ? message.probeId : undefined);
        return;
      }
      if (!isGatewayHandoffLauncherNotice(message) || child !== launched || stopping) return;
      const pid = Number(launched.pid || message.hostPid);
      drainingChildren.set(pid, launched);
      drainGuard.track(pid, { maxDrainMs: Number(message.maxDrainMs) || undefined });
      child = null;
      activeGatewayProcessStartedAt = null;
      console.error(`[GatewaySupervisor] Gateway ${pid} is handing off (${message.reason}); it keeps ${message.runtimeCount} runtime(s) running while the replacement starts.`);
      scheduleLaunch(true);
    });
    launched.once('exit', (code, signal) => {
      void (async () => {
      if (launched.pid) drainGuard.untrack(launched.pid);
      if (stopping) return;
      if (launched.pid && drainingChildren.delete(launched.pid)) {
        console.error(`[GatewaySupervisor] Drained gateway ${launched.pid} exited (${signal || (code ?? 'unknown')}).`);
        // The handoff host can time out waiting for a replacement and exit so
        // the supervisor can recover. If the replacement also exited, do not
        // treat this as an ordinary completed drain and leave the port empty.
        if (!child && !stopping) {
          const probe = await probeGatewayHealth(1200);
          if (!probe.healthy) {
            console.error('[GatewaySupervisor] Draining host exited without a live replacement; relaunching the gateway.');
            scheduleLaunch(true);
          }
        }
        return;
      }
      if (child === launched) {
        child = null;
        activeGatewayProcessStartedAt = null;
      }
      console.error(`[GatewaySupervisor] Gateway exited (${signal || (code ?? 'unknown')}).`);
      if (desktopManaged && code === GATEWAY_APP_RELAUNCH_EXIT_CODE) {
        // electron/ changed or a full restart was requested: the desktop app
        // relaunches itself and starts a fresh supervisor.
        console.error('[GatewaySupervisor] Gateway asked the desktop app to relaunch; handing off to Electron.');
        exitDesktopSupervisor(GATEWAY_APP_RELAUNCH_EXIT_CODE);
        return;
      }
      if (desktopManaged && code === 0) {
        // A clean exit (quit, update install, /api/internal/shutdown) is an
        // intentional stop, not a crash. Never resurrect it behind the app.
        console.error('[GatewaySupervisor] Gateway shut down cleanly; stopping the desktop supervisor.');
        exitDesktopSupervisor(0);
        return;
      }
      // A planned restart exit released its own listener; the netstat owner scan
      // would only delay the relaunch (measured ~1.5s right after the exit).
      const plannedRestart = code === GATEWAY_PLANNED_RESTART_EXIT_CODE;
      const probe = await probeGatewayHealth(1200);
      const portOwnerPids = plannedRestart ? [] : getGatewayPortOwnerPids();
      const { runtimeStatus, progressLease, now } = readGatewaySupervisorState(getGatewayStateRoot());
      const decision = classifyGatewaySupervisorObservation({
        now,
        healthOk: probe.healthy,
        childPid: launched.pid,
        childExited: true,
        portOwnerPids,
        consecutiveFailures: 0,
        failureLimit: GATEWAY_HEALTH_FAILURE_LIMIT,
        restartEnabled: gatewaySupervisorRestartEnabled(),
        heartbeatFreshMs: 20_000,
        legacyBusyGraceMs: GATEWAY_BUSY_RESTART_GRACE_MS,
        expectedProcessStartedAt: launchedGatewayProcessStartedAt,
        runtimeStatus,
        progressLease,
      });
      appendGatewaySupervisorEvidence(
        getGatewayStateRoot(),
        buildGatewaySupervisorEvidence({
          now,
          supervisorPid: process.pid,
          childPid: launched.pid,
          childExit: { code, signal },
          portOwnerPids,
          probe: {
            healthy: probe.healthy,
            durationMs: probe.durationMs,
            outcome: probe.healthy ? 'healthy_after_child_exit' : signal ? 'child_signal_exit' : 'child_exit',
            statusCode: probe.statusCode,
          },
          consecutiveFailures: 0,
          decision,
          runtimeStatus,
          progressLease,
        }),
      );
      const supervisorRequest = takeSupervisorRestartRequest(
        supervisorStateDir,
        Number(launched.pid || 0),
      );
      if (supervisorRequest.request) {
        console.error(`[GatewaySupervisor] Gateway requested full supervisor replacement (${supervisorRequest.request.reason}).`);
        if (await launchReplacementSupervisor(supervisorRequest.request)) {
          retireSupervisor(0);
          return;
        }
        console.error('[GatewaySupervisor] Full replacement failed; falling back to relaunching the gateway child under the current supervisor.');
      } else if (supervisorRequest.status !== 'none') {
        console.error(`[GatewaySupervisor] Ignored supervisor replacement request (${supervisorRequest.status}).`);
      }
      if (probe.healthy) {
        console.error(`[GatewaySupervisor] Child exited, but a healthy gateway is already serving port ${getGatewayPort()}. Stopping this supervisor instead of relaunching a duplicate.`);
        retireSupervisor(null);
        return;
      }
      scheduleLaunch(hasExplicitQuickRestartContext(supervisorStateDir), plannedRestart);
      })().catch((error: any) => {
        console.error(`[GatewaySupervisor] Child-exit handling failed: ${error?.message || error}`);
        scheduleLaunch();
      });
    });
    } finally {
      launchInFlight = false;
      if (!stopping && !child) scheduleLaunch();
    }
  };

  const stop = () => {
    // A retiring supervisor still owns its draining children: a signal kills them.
    if (stopping && !drainRetirement) return;
    stopping = true;
    drainRetirement?.cancel();
    drainRetirement = null;
    clearInterval(drainGuardTimer);
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (child) killGatewayChild(child);
    for (const draining of drainingChildren.values()) killGatewayChild(draining);
    drainingChildren.clear();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await launch();
  await sleep(20_000);

  let consecutiveFailures = 0;
  let failureChildPid: number | undefined;
  let listenedChildPid: number | undefined;
  const readCpuPercent = createSystemCpuMeter();
  while (!stopping) {
    await sleep(15_000);
    if (stopping) break;
    // Sample the child before probing. launch() assigns through a nested
    // closure, which TypeScript's control-flow analysis does not model after
    // the initial null assignment.
    const observedChild = child as ChildProcess | null;
    const childPid = observedChild?.pid;
    const probe = await probeGatewayHealth();
    const systemCpuPercent = readCpuPercent();
    // A handoff or relaunch during the probe: the result belongs to neither
    // child, so it must not count against the new one.
    if ((child as ChildProcess | null) !== observedChild) continue;
    consecutiveFailures = nextGatewayHealthFailureCount({
      previousCount: consecutiveFailures,
      previousChildPid: failureChildPid,
      childPid,
      healthy: probe.healthy,
    });
    failureChildPid = childPid;
    // PID inspection shells out on supported platforms. Keep the healthy path
    // cheap; ownership is required only before a failed probe may cause a kill.
    const portOwnerPids = probe.healthy ? [] : getGatewayPortOwnerPids();
    if (childPid && (probe.healthy || portOwnerPids.includes(childPid))) listenedChildPid = childPid;
    const { runtimeStatus, progressLease, now } = readGatewaySupervisorState(getGatewayStateRoot());
    const childExited = !observedChild || observedChild.exitCode !== null || observedChild.signalCode !== null;
    const decision = classifyGatewaySupervisorObservation({
      now,
      healthOk: probe.healthy,
      childPid,
      childExited,
      portOwnerPids,
      consecutiveFailures,
      failureLimit: GATEWAY_HEALTH_FAILURE_LIMIT,
      restartEnabled: gatewaySupervisorRestartEnabled(),
      heartbeatFreshMs: 20_000,
      legacyBusyGraceMs: GATEWAY_BUSY_RESTART_GRACE_MS,
      systemCpuPercent,
      childHasListened: !!childPid && listenedChildPid === childPid,
      expectedProcessStartedAt: activeGatewayProcessStartedAt ?? undefined,
      runtimeStatus,
      progressLease,
    });

    appendGatewaySupervisorEvidence(
      getGatewayStateRoot(),
      buildGatewaySupervisorEvidence({
        now,
        supervisorPid: process.pid,
        childPid,
        portOwnerPids,
        probe,
        consecutiveFailures,
        decision,
        runtimeStatus,
        progressLease,
      }),
    );

    if (decision.resetFailures) consecutiveFailures = 0;
    if (decision.state === 'healthy') {
      restartCount = 0;
      continue;
    }
    if (decision.state === 'busy_progressing' || decision.state === 'degraded_progressing') {
      const progressSeconds = Math.round(Math.max(0, decision.progressAgeMs ?? decision.heartbeatAgeMs ?? 0) / 1000);
      console.error(`[GatewaySupervisor] Health check failed, but gateway progress is fresh (${progressSeconds}s ago; ${decision.reasonCode}). Waiting instead of restarting.`);
      continue;
    }
    if (decision.state === 'identity_mismatch') {
      console.error(`[GatewaySupervisor] Gateway identity mismatch (child=${childPid || 'none'}, listeners=${portOwnerPids.join(',') || 'none'}). Refusing to kill a process until ownership agrees.`);
      continue;
    }
    if (decision.action === 'relaunch') {
      scheduleLaunch();
      continue;
    }
    if (decision.state === 'waiting') continue;
    if (decision.action !== 'restart') {
      console.error('[GatewaySupervisor] Gateway appears stalled, but auto-restart is disabled. Leaving the process running. Set PROMETHEUS_SUPERVISOR_RESTART=1 to enable confirmed-stall recovery.');
      continue;
    }
    console.error(`[GatewaySupervisor] Confirmed gateway stall (${decision.reasonCode}). Restarting gateway process...`);
    if (child) killGatewayChild(child);
    else scheduleLaunch();
  }
}

function resolveInstallRoot(): string {
  return path.resolve(__dirname, '..', '..');
}

function resolveElectronDevExecutable(): string {
  const rootDir = resolveInstallRoot();
  const candidates = process.platform === 'win32'
    ? [
      path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
      path.join(rootDir, 'node_modules', '.bin', 'electron.cmd'),
    ]
    : [
      path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron'),
      path.join(rootDir, 'node_modules', '.bin', 'electron'),
    ];
  const executable = candidates.find(candidate => fs.existsSync(candidate));
  if (!executable) {
    throw new Error('The local Electron runtime is not installed. Run npm install in PromSRC first.');
  }
  return executable;
}

function launchElectronDev(options: { port?: string; dataDir?: string }): void {
  const rootDir = resolveInstallRoot();
  const executable = resolveElectronDevExecutable();
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PROMETHEUS_ELECTRON_DEV = '1';
  const requestedPort = options.port || process.env.PROMETHEUS_GATEWAY_PORT;
  if (requestedPort) {
    const port = parseGatewayPort(requestedPort);
    if (!port) throw new Error(`Invalid gateway port: ${requestedPort}`);
    env.PROMETHEUS_GATEWAY_PORT = String(port);
  }
  if (options.dataDir) {
    env.PROMETHEUS_ELECTRON_DATA_DIR = path.resolve(options.dataDir);
  }

  const child = spawn(executable, ['.'], {
    cwd: rootDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  // Electron's main process uses its explicit env override or its desktop
  // default; the terminal gateway config's port is not consulted here.
  const port = env.PROMETHEUS_GATEWAY_PORT || String(DEFAULT_GATEWAY_PORT);
  console.log(`[prom] Electron dev app launched from ${rootDir} (gateway port ${port}).`);
  console.log('[prom] This uses the local source runtime; no installer or package build is involved.');
}

function readPackageMeta(rootDir: string): { name: string; version: string } {
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf-8');
    const pkg = JSON.parse(raw) as any;
    return {
      name: String(pkg?.name || process.env.PROMETHEUS_NPM_PACKAGE || 'prometheus'),
      version: String(pkg?.version || '0.0.0'),
    };
  } catch {
    return {
      name: String(process.env.PROMETHEUS_NPM_PACKAGE || 'prometheus'),
      version: '0.0.0',
    };
  }
}

async function confirmUpdate(assumeYes: boolean): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question('Proceed with update now? [y/N] ');
    return /^y(?:es)?$/i.test(String(answer || '').trim());
  } finally {
    rl.close();
  }
}

function maybeNotifyUpdate(): void {
  if (process.env.PROMETHEUS_DISABLE_UPDATE_CHECK === '1') return;
  const status = readCanonicalUpdateStatus(getConfig().getConfigDir(), {
    currentVersion: readPackageMeta(resolveInstallRoot()).version,
    supported: process.env.PROMETHEUS_ELECTRON_MANAGED === '1'
      && process.env.PROMETHEUS_PUBLIC_BUILD === '1',
  });
  if (status.phase === 'available' || status.phase === 'ready') {
    ui.warn(status.message || 'A Prometheus update is ready.');
    ui.hint('Run `prometheus update` to request the safe packaged update flow.');
  }
}

async function runCanonicalCliUpdate(actionMode: 'check' | 'apply', assumeYes: boolean): Promise<void> {
  const requestRunningGatewayUpdate = (action: 'check' | 'apply', confirmed = false): Promise<any> => new Promise((resolve) => {
    const payload = JSON.stringify({ action, confirm: confirmed === true, source: 'cli' });
    const gatewayConfig = (getConfig().getConfig() as any)?.gateway || {};
    const rawToken = String(gatewayConfig?.auth?.token || gatewayConfig?.auth_token || '').trim();
    const token = String(getConfig().resolveSecret(rawToken) || rawToken).trim();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
      Connection: 'close',
    };
    if (token) headers['X-Gateway-Token'] = token;
    const req = http.request({
      hostname: '127.0.0.1',
      port: getGatewayPort(),
      path: '/api/lifecycle/update',
      method: 'POST',
      headers,
      timeout: 5000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 100_000) body += chunk; });
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
        if (Number(res.statusCode || 0) >= 200 && Number(res.statusCode || 0) < 300) {
          resolve(parsed || { ok: true });
          return;
        }
        resolve({ ...(parsed || {}), ok: false, error: parsed?.error || `Gateway update request failed (${res.statusCode || 0}).` });
      });
    });
    req.on('timeout', () => req.destroy(new Error('The running Prometheus gateway did not respond.')));
    req.on('error', (error) => resolve({ ok: false, error: 'No running packaged Prometheus gateway is available. Start the packaged app first; no Git/npm changes were made.' }));
    req.end(payload);
  });

  const checkResult = await requestRunningGatewayUpdate('check');
  if (!checkResult?.ok) {
    ui.error(String(checkResult?.error || 'Prometheus update check failed.'));
    process.exitCode = 1;
    return;
  }
  const check = checkResult.status || {};
  if (!check.supported) {
    ui.error(check.message || 'Safe updates require a packaged public Prometheus build.');
    process.exitCode = 1;
    return;
  }
  if (actionMode === 'check') {
    ui.label('Version', check.currentVersion);
    if (['available', 'ready'].includes(check.phase)) ui.warn(check.message || 'A Prometheus update is available.');
    else ui.info(check.message || 'Prometheus update status unavailable.');
    return;
  }
  if (!['available', 'ready'].includes(check.phase)) {
    ui.info(check.message || 'Prometheus is already up to date.');
    return;
  }
  const confirmed = await confirmUpdate(assumeYes);
  if (!confirmed) {
    ui.info('Update canceled.');
    return;
  }
  const applied = await requestRunningGatewayUpdate('apply', true);
  if (!applied?.ok) {
    ui.error(String(applied?.error || 'Prometheus could not start the safe update flow.'));
    process.exitCode = 1;
    return;
  }
  ui.success('Safe update accepted. Electron will verify, back up, drain, install, relaunch, and validate it.');
}

// ---- ONBOARD ----
program
  .command('onboard')
  .description('Setup Prometheus for first-time use')
  .action(async () => {
    ui.header('Prometheus Setup');
    const config = getConfig();
    config.ensureDirectories();
    config.saveConfig();
    ui.success('Configuration directories created');
    ui.label('Config', config.getConfigDir());
    ui.label('Workspace', config.getWorkspacePath());
    getDatabase();
    ui.success('Job database initialized');
    ui.header('Next Steps');
    ui.info('1. Start the desktop app:  prom');
    ui.info('2. Start terminal/web mode: prom gateway start');
    ui.info('3. Go to Settings → Models to configure your LLM provider');
    ui.blank();
  });

// ---- GATEWAY ----
program
  .command('electron')
  .alias('desktop')
  .description('Launch the local Electron desktop app from source (no installer/build)')
  .option('--port <port>', 'Use a specific local gateway port')
  .option('--data-dir <path>', 'Use a separate Electron user-data directory')
  .action((options: { port?: string; dataDir?: string }) => {
    try {
      launchElectronDev(options);
    } catch (error: any) {
      ui.error(error?.message || String(error));
      process.exitCode = 1;
    }
  });

const gateway = program.command('gateway').description('Control the gateway server');

gateway
  .command('start')
  .description('Start the gateway + web UI server')
  .option('--port <port>', 'Use a dedicated gateway port for this instance')
  .option('--data-dir <path>', 'Use a dedicated data directory for this instance')
  .option('--primary-instance', 'Use the configured gateway port and primary workspace data')
  .option('--new-instance', 'Choose the next free port and an isolated instance data directory')
  .option('--auto-instance', 'Use the default instance when free, otherwise choose the next free isolated instance')
  .option('--canonical-dev-instance', 'Use the one persistent gateway assigned to this dev checkout')
  .action(async (options: { port?: string; dataDir?: string; primaryInstance?: boolean; newInstance?: boolean; autoInstance?: boolean; canonicalDevInstance?: boolean }) => {
    await configureGatewayInstance(options);
    const pairingAdmin = ensureManualPairingAdminCredential();
    if (pairingAdmin?.generated) {
      console.log(`[Pairing] Browser admin credential: ${pairingAdmin.token}`);
      console.log(pairingAdmin.persisted
        ? `[Pairing] Credential saved to: ${pairingAdmin.path}`
        : '[Pairing] Credential could not be saved; keep this terminal open or set PROMETHEUS_PAIRING_ADMIN_TOKEN explicitly.');
    }
    const gatewayUrl = getGatewayUrl();
    // ── Check if already running (skip during hot restart — old server is shutting down) ──
    if (!process.env.PROMETHEUS_HOT_RESTART) {
      try {
        if (await checkGatewayHealth(1200)) {
          console.log(`Gateway is already running at ${gatewayUrl}`);
          return;
        }
        const res = await fetch(`${gatewayUrl}/api/status`, {
          signal: AbortSignal.timeout(1200),
        });
        if (res.ok) {
          const data = await res.json() as any;
          console.log(`Gateway is already running at ${gatewayUrl}`);
          if (data?.currentModel) console.log(`Model: ${data.currentModel}`);
          return;
        }
      } catch {}
      const runtimeStatus = readGatewayRuntimeStatus(getGatewayStateRoot());
      if (hasLiveGatewayHeartbeat(runtimeStatus, 30_000)) {
        const ageMs = runtimeStatus?.timestamp ? Date.now() - Number(runtimeStatus.timestamp) : -1;
        console.log(`Gateway is already running at ${gatewayUrl} (runtime heartbeat ${Math.max(0, Math.round(ageMs / 1000))}s ago)`);
        return;
      }
    }

    // ── Collect any cached update notice ─────────────────────────────────────
    if (gatewaySupervisorEnabled()) {
      await runSupervisedGateway();
      return;
    }

    // ── Phase 1: suppress logs + start animated loading screen ───────────────
    const { suppressStartupLogs, runLoadingScreen, notifyServerReady, captureStartupLog, getStartupLogs } = require('../gateway/terminal-ui');
    suppressStartupLogs();

    const loading = runLoadingScreen();

    const gatewayArgs = gatewayChildArgs();
    const gatewayEntry = gatewayArgs[gatewayArgs.length - 1];
    let lastStartupError: unknown = null;
    for (let attempt = 1; attempt <= GATEWAY_START_ATTEMPTS; attempt++) {
      await clearUnhealthyGatewayPort();
      const suffix = GATEWAY_START_ATTEMPTS > 1 ? ` (attempt ${attempt}/${GATEWAY_START_ATTEMPTS})` : '';
      captureStartupLog(`[Gateway] Starting child process${suffix}: ${gatewayEntry}`);
      const child = spawn(process.execPath, gatewayArgs, {
        cwd: resolveInstallRoot(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      appendStreamToStartupLog(child.stdout, captureStartupLog);
      appendStreamToStartupLog(child.stderr, captureStartupLog);
      child.on('exit', (code, signal) => {
        captureStartupLog(`[Gateway] Child exited: ${signal || code}`);
      });

      try {
        await waitForGatewayHealthAndNotify(child, notifyServerReady, captureStartupLog, getStartupLogs);
        lastStartupError = null;
        break;
      } catch (err: any) {
        lastStartupError = err;
        if (await checkGatewayHealth(1500)) {
          captureStartupLog('[Gateway] Health became available after startup error; continuing with the healthy gateway.');
          notifyServerReady(buildTerminalStatusBoard());
          lastStartupError = null;
          break;
        }
        captureStartupLog(`[Gateway] Startup attempt ${attempt} failed: ${err?.message || err}`);
        // Bounded: the retry and port cleanup run only after the tree kill (and
        // its SIGKILL follow-up, grace fitted inside the wait) finished.
        await killGatewayProcessTreeAndWait(child, STARTUP_FAILURE_KILL_WAIT_MS, { log: (line) => captureStartupLog(line) });
        await clearUnhealthyGatewayPort(child.pid ? [child.pid] : []);
        if (attempt < GATEWAY_START_ATTEMPTS) {
          await sleep(Math.min(5_000, 1000 + attempt * 750));
        }
      }
    }

    if (lastStartupError) throw lastStartupError;

    // Run the loading screen — it blocks until server is ready, then shows
    // Phase 2 (status board) and Phase 3 (interactive menu) automatically.
    await loading;
  });

gateway
  .command('status')
  .description('Check gateway status')
  .action(async () => {
    const gatewayUrl = getGatewayUrl('localhost');
    ui.header('Gateway Status');
    try {
      const res  = await fetch(`${gatewayUrl}/api/status`);
      const data = await res.json() as any;
      ui.statusRow('Gateway', `Online  ${gatewayUrl}`, 'ok');
      ui.statusRow('Model',   data.currentModel || 'unknown',  'ok');
      if (data.provider) ui.statusRow('Provider', data.provider, 'ok');
    } catch {
      ui.statusRow('Gateway', 'Offline', 'error');
      ui.hint('Run: prom gateway start');
    }
    ui.blank();
  });

// ---- AGENT ----
program
  .command('agent <mission...>')
  .description('Run a mission via the gateway (starts gateway if needed)')
  .option('-p, --priority <number>', 'Job priority', '0')
  .option('--workspace <path>', 'Run in this project directory (defaults to the invoking directory)')
  .action(async (mission: string[], options: { workspace?: string }) => {
    const workspace = path.resolve(process.env.PROMETHEUS_CLI_INVOKING_DIR || process.cwd(), options.workspace || '.');
    await runMissionThroughGateway(mission.join(' '), workspace);
  });

// ---- JOBS ----
const jobs = program.command('jobs').description('Manage jobs');

jobs
  .command('list')
  .description('List all jobs')
  .action(() => {
    const db   = getDatabase();
    const list = db.listJobs();
    if (list.length === 0) { ui.info('No jobs found'); return; }

    // Color-code status
    const C_S: Record<string, string> = {
      completed: '\x1b[38;2;107;203;119m',
      running:   '\x1b[38;2;255;180;50m',
      failed:    '\x1b[91m',
      pending:   '\x1b[90m',
    };
    const colorStatus = (s: string) => {
      const color = C_S[s.toLowerCase()] ?? '\x1b[90m';
      return `${color}${s}\x1b[0m`;
    };

    ui.header(`Jobs  (${list.length})`);
    ui.table(
      list.map(j => [
        j.id.slice(0, 8),
        colorStatus(j.status),
        j.title || '(untitled)',
      ]),
      ['ID', 'Status', 'Title'],
    );
    ui.blank();
  });

jobs
  .command('show <id>')
  .description('Show job details')
  .action((id: string) => {
    const db  = getDatabase();
    const job = db.getJob(id);
    if (!job) { ui.error('Job not found'); return; }

    ui.header('Job Details');
    ui.label('ID',     job.id);
    ui.label('Title',  job.title || '(untitled)');
    ui.label('Status', job.status);

    const tasks = db.listTasksForJob(id);
    if (tasks.length) {
      ui.header(`Tasks  (${tasks.length})`);
      ui.table(
        (tasks as any[]).map((t: any) => [t.status || '?', t.title || '(untitled)']),
        ['Status', 'Title'],
      );
    }
    ui.blank();
  });

// ---- MODEL ----
const model = program.command('model').description('Manage models');

model.command('list').action(async () => {
  ui.header('Available Models');
  const models = await getOllamaClient().listModels();
  if (models.length === 0) {
    ui.warn('No models found — check your provider is running');
    return;
  }
  models.forEach(m => ui.info(m));
  ui.blank();
});

model.command('set <n>').action((name: string) => {
  const cfg = getConfig();
  const c   = cfg.getConfig();
  cfg.updateConfig({ ...c, models: { ...c.models, primary: name, roles: { manager: name, executor: name, verifier: name } } });
  ui.success(`Model set to: ${name}`);
  ui.hint('Restart the gateway to apply the change.');
  ui.blank();
});

// ---- DOCTOR ----
program.command('doctor').action(async () => {
  ui.header('Prometheus Health Check');

  const cfg      = getConfig().getConfig() as any;
  const provider = cfg.llm?.provider || 'ollama';
  ui.statusRow('Provider', provider, 'ok');

  // Backend / model connectivity
  const ollama    = getOllamaClient();
  const connected = await ollama.testConnection();
  ui.statusRow('Backend', connected ? 'Online' : 'Offline', connected ? 'ok' : 'error');
  if (connected) {
    const models = await ollama.listModels();
    ui.statusRow('Models', `${models.length} available`, models.length > 0 ? 'ok' : 'warn');
  }

  // Database
  const db       = getDatabase();
  const jobCount = db.listJobs().length;
  ui.statusRow('Database', `${jobCount} job${jobCount === 1 ? '' : 's'} stored`, 'ok');

  // Workspace
  ui.statusRow('Workspace', getConfig().getWorkspacePath(), 'ok');

  // Gateway
  let gatewayModel = '';
  const gatewayUrl = getGatewayUrl('localhost');
  try {
    const res  = await fetch(`${gatewayUrl}/api/status`, { signal: AbortSignal.timeout(2000) } as any);
    const data = await res.json() as any;
    gatewayModel = data?.currentModel ? `  (${data.currentModel})` : '';
    ui.statusRow('Gateway', `Online  ${gatewayUrl}${gatewayModel}`, 'ok');
  } catch {
    ui.statusRow('Gateway', 'Offline', 'error');
    ui.hint('Run: prom gateway start');
  }

  // Update check
  try {
    const status = readCanonicalUpdateStatus(getConfig().getConfigDir(), {
      currentVersion: readPackageMeta(resolveInstallRoot()).version,
      supported: process.env.PROMETHEUS_ELECTRON_MANAGED === '1'
        && process.env.PROMETHEUS_PUBLIC_BUILD === '1',
    });
    if (status.phase === 'available' || status.phase === 'ready') {
      ui.statusRow('Updates', status.message, 'update');
      ui.hint('Run: prometheus update');
    } else {
      ui.statusRow('Updates', status.supported ? `Up to date  (v${status.currentVersion})` : 'Packaged public build required', status.supported ? 'ok' : 'warn');
    }
  } catch {
    ui.statusRow('Updates', 'Could not check', 'warn');
  }

  ui.blank();
});

// ---- UPDATE ----
program
  .command('update [mode]')
  .description('Request the safe packaged Prometheus update flow (mode: check|apply)')
  .option('-y, --yes', 'Skip confirmation prompt when applying updates', false)
  .action(async (mode: string | undefined, options: { yes?: boolean }) => {
    const actionMode = String(mode || 'apply').toLowerCase();
    if (actionMode !== 'check' && actionMode !== 'apply') {
      ui.error(`Unknown mode "${actionMode}". Use "check" or "apply".`);
      process.exitCode = 1;
      return;
    }
    await runCanonicalCliUpdate(actionMode as 'check' | 'apply', Boolean(options.yes));
  });

// Default: calling `prom` with no arguments launches the local Electron app
// from source for fast desktop testing. The regular terminal/web gateway stays
// available explicitly through `prom gateway start`.
if (process.argv.slice(2).length === 0) {
  process.argv.push('electron');
}

program.parse();
