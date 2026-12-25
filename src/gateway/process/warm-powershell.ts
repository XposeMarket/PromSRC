/**
 * Pre-warmed one-shot PowerShell processes for run_command / workspace_run.
 *
 * Starting powershell.exe costs ~350-500 ms before the first statement runs,
 * and every shell-path command (pipes, $vars, cmdlets, quotes) paid it. A
 * shared long-lived host would leak cwd, variables, `exit` and kill semantics
 * between commands, so instead we keep a small pool of *spare* processes that
 * have already started and are blocked waiting for a job. A command claims one and
 * the process runs the exact same wrapper the cold path uses, then exits. Each
 * command still gets a fresh process (fresh state, own pid tree, real exit
 * code, streaming stdout/stderr); only the startup cost moves off the critical
 * path. A replacement spare is started in the background after every claim.
 *
 * Transport: every spare runs a fixed runner script with `-File`. The runner
 * connects to a named pipe owned by this process, prints a ready marker, then
 * blocks reading ONE line from the pipe: the name of a per-command .ps1 (UTF-8
 * with BOM) in the same private directory. It closes the pipe, dot-sources that
 * file and exits with its exit code. Stdin is not used for the handover: child
 * programs inherit it, and `rg` without a path searches an inherited pipe
 * instead of the folder. Spares get the same ignored stdin as a cold start.
 * The command text never travels as base64 and nothing goes through
 * Invoke-Expression: Microsoft Defender's ML classifies the `FromBase64String(stdin) | Invoke-Expression`
 * bootstrap this module used to run as Trojan:Win32/Commando.B!ml.
 *
 * Only spares that connected and printed the ready marker are claimed. If spares keep dying
 * before they are ready (for example Group Policy forces an execution policy
 * that blocks -File), the pool turns itself off and every command takes the
 * cold `-Command` path, which execution policy does not affect.
 *
 * Set PROMETHEUS_DISABLE_WARM_SHELL=1 to turn this off.
 */
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessByStdio } from 'child_process';
import type { Readable } from 'stream';

export type WarmChild = ChildProcessByStdio<null, Readable, Readable>;

// Spares start in a neutral directory: an idle process whose cwd is a user
// folder holds a handle on it (EBUSY on rmdir / git worktree remove). Each
// command sets its real location before running.
const SPARE_CWD = os.tmpdir();

const POOL_SIZE = Math.max(0, Math.min(4, Number(process.env.PROMETHEUS_WARM_SHELL_POOL ?? 2) || 0));
// Spares are recycled periodically so a long-idle process never runs with a
// stale environment (PATH is also compared on every claim).
const MAX_SPARE_AGE_MS = 10 * 60_000;
// Spares that exit before printing the ready marker this many times turn the
// pool off for the rest of the process (cold path only).
const MAX_STARTUP_FAILURES = 3;

const READY_MARKER = '\u0001PMWARM\u0002';
const SCRIPT_NAME_RE = /^[0-9a-f]{32}\.ps1$/;
const DIR_PREFIX = 'prometheus-warm-ps-';
const RUNNER_NAME = 'runner.ps1';
const UTF8_BOM = '\uFEFF';

// Reads one line (a bare file name, validated), dot-sources that file from the
// runner's own directory so it runs at script level like -Command would, and
// exits with its exit code. The wrapper normally ends with an explicit `exit`. A closed
// pipe (gateway died / spare discarded) exits quietly.
export const WARM_RUNNER_SCRIPT = [
  'param([string]$__pmPipe)',
  'try {',
  "  $__pmClient = New-Object System.IO.Pipes.NamedPipeClientStream('.', $__pmPipe, [System.IO.Pipes.PipeDirection]::InOut)",
  '  $__pmClient.Connect(10000)',
  '  $__pmReader = New-Object System.IO.StreamReader($__pmClient)',
  '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 5 }',
  "[Console]::Out.Write([string][char]1 + 'PMWARM' + [string][char]2)",
  '[Console]::Out.Flush()',
  'try { $__pmName = $__pmReader.ReadLine() } catch { exit 0 }',
  '$__pmReader.Dispose()',
  'Remove-Variable __pmPipe, __pmClient, __pmReader',
  "if ($null -eq $__pmName -or $__pmName.Trim() -notmatch '^[0-9a-f]{32}\\.ps1$') { exit 0 }",
  '$__pmFile = Join-Path $PSScriptRoot $__pmName.Trim()',
  'Remove-Variable __pmName',
  '. $__pmFile',
  // Only reached when the wrapper's own `exit` did not run: a parse error, or `return`.
  '$__pmOk = $?',
  'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
  'if ($__pmOk) { exit 0 }',
  'exit 1',
  '',
].join('\r\n');

interface Spare {
  child: WarmChild;
  exe: string;
  pathValue: string;
  createdAt: number;
  announced: boolean; // printed the ready marker; also needs a pipe connection
  settled: boolean; // claimed or discarded: its exit is not a startup failure
  onStdout: ((chunk: Buffer) => void) | null;
}

const spares: Spare[] = [];
// Each spare's end of the handover pipe, once its runner has connected.
const jobPipes = new WeakMap<WarmChild, net.Socket>();
let refillScheduled = false;
let stats = { claimed: 0, cold: 0, spawned: 0, startupFailures: 0 };
let lastStartupError = '';
let scriptDirPath: string | null = null;
let runnerOverrideForTest: string | null = null;

export function isWarmShellEnabled(): boolean {
  return process.platform === 'win32'
    && POOL_SIZE > 0
    && stats.startupFailures < MAX_STARTUP_FAILURES
    && String(process.env.PROMETHEUS_DISABLE_WARM_SHELL || '').trim() !== '1';
}

function pathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path';
  return String(env[key] || '');
}

function alive(spare: Spare): boolean {
  const c = spare.child;
  return c.exitCode === null && c.signalCode === null && !c.killed && !!c.pid;
}

function isReady(spare: Spare): boolean {
  return spare.announced && jobPipes.get(spare.child)?.writable === true;
}

function discard(spare: Spare): void {
  spare.settled = true;
  abandonWarmPowerShell(spare.child);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === 'EPERM'; }
}

/** Remove private dirs left behind by gateways that are no longer running. */
function sweepStaleDirs(): void {
  let entries: string[] = [];
  try { entries = fs.readdirSync(os.tmpdir()); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const pid = Number(name.slice(DIR_PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    try { fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true }); } catch {}
  }
}

/** Private per-gateway directory holding the runner and per-command scripts. Throws when unwritable. */
function ensureScriptDir(): string {
  if (scriptDirPath && fs.existsSync(scriptDirPath)) return scriptDirPath;
  if (!scriptDirPath) sweepStaleDirs();
  const dir = path.join(os.tmpdir(), `${DIR_PREFIX}${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  scriptDirPath = dir;
  return dir;
}

/** Runner path, (re)written when missing or changed. Throws when it can't be written. */
function ensureRunner(): string {
  const file = path.join(ensureScriptDir(), RUNNER_NAME);
  const want = UTF8_BOM + (runnerOverrideForTest ?? WARM_RUNNER_SCRIPT);
  let have = '';
  try { have = fs.readFileSync(file, 'utf8'); } catch {}
  if (have !== want) fs.writeFileSync(file, want, 'utf8');
  return file;
}

/** Exact argv a spare is started with (exported for the regression). */
export function warmSpareArgs(runnerPath: string, pipeName: string): string[] {
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runnerPath, pipeName];
}

function startSpare(exe: string, env: NodeJS.ProcessEnv): Spare | null {
  let runner: string;
  try { runner = ensureRunner(); } catch { return null; }
  const pipeName = `prometheus-warm-${crypto.randomBytes(16).toString('hex')}`;
  const server = net.createServer();
  server.maxConnections = 1;
  server.on('error', () => { /* the runner can't connect, so the spare never becomes ready */ });
  try {
    server.listen(`\\\\.\\pipe\\${pipeName}`);
    server.unref();
    const child: WarmChild = spawn(exe, warmSpareArgs(runner, pipeName), {
      cwd: SPARE_CWD,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    stats.spawned += 1;
    const spare: Spare = { child, exe, pathValue: pathOf(env), createdAt: Date.now(), announced: false, settled: false, onStdout: null };
    server.once('connection', (socket) => {
      socket.on('error', () => { /* surfaced by isReady() */ });
      socket.resume(); // notice the runner closing its end
      socket.unref();
      jobPipes.set(child, socket);
      server.close();
    });
    let seen = '';
    let errText = '';
    const onStdout = (chunk: Buffer) => {
      seen += chunk.toString('latin1');
      if (seen.includes(READY_MARKER)) {
        spare.announced = true;
        child.stdout.off('data', onStdout);
        spare.onStdout = null;
      } else if (seen.length > 4096) {
        seen = seen.slice(-64);
      }
    };
    const onStderr = (chunk: Buffer) => { if (errText.length < 600) errText += chunk.toString('utf8'); };
    spare.onStdout = onStdout;
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.on('error', () => { server.close(); /* otherwise surfaced by alive() */ });
    // Spares must not keep the gateway alive or block shutdown.
    (child as any).unref?.();
    (child.stdout as any).unref?.();
    (child.stderr as any).unref?.();
    child.once('exit', () => {
      server.close();
      jobPipes.get(child)?.destroy();
      const i = spares.indexOf(spare);
      if (i >= 0) spares.splice(i, 1);
      if (!spare.announced && !spare.settled) {
        stats.startupFailures += 1;
        lastStartupError = errText.trim().slice(0, 300);
      }
    });
    return spare;
  } catch {
    server.close();
    return null;
  }
}

let lastSpawnArgs: { exe: string; env: NodeJS.ProcessEnv } | null = null;

function scheduleRefill(): void {
  if (refillScheduled || !lastSpawnArgs) return;
  refillScheduled = true;
  // Let the claimed command start first; the refill competes for CPU otherwise.
  setTimeout(() => {
    refillScheduled = false;
    if (!lastSpawnArgs || !isWarmShellEnabled()) return;
    while (spares.length < POOL_SIZE) {
      const spare = startSpare(lastSpawnArgs.exe, lastSpawnArgs.env);
      if (!spare) break;
      spares.push(spare);
    }
  }, 50).unref?.();
}

/**
 * Claim a ready process for `exe` with the given env. Returns null when none is
 * ready (caller spawns cold). Always schedules the pool to be topped up.
 */
export function claimWarmPowerShell(exe: string, env: NodeJS.ProcessEnv, _cwd: string): WarmChild | null {
  if (!isWarmShellEnabled()) return null;
  lastSpawnArgs = { exe, env };
  const wantPath = pathOf(env);
  const now = Date.now();
  let claimed: Spare | null = null;
  for (let i = spares.length - 1; i >= 0; i -= 1) {
    const spare = spares[i];
    const stale = !alive(spare) || spare.exe !== exe || spare.pathValue !== wantPath || now - spare.createdAt > MAX_SPARE_AGE_MS;
    if (stale) {
      spares.splice(i, 1);
      discard(spare);
      continue;
    }
    if (!claimed && isReady(spare)) {
      spares.splice(i, 1);
      claimed = spare;
    }
  }
  scheduleRefill();
  if (!claimed) {
    stats.cold += 1;
    return null;
  }
  stats.claimed += 1;
  claimed.settled = true;
  const child = claimed.child;
  // The ready marker has been consumed; the caller's own stdout listener sees
  // only the command's output. Stop the startup-error capture too.
  if (claimed.onStdout) child.stdout.off('data', claimed.onStdout);
  child.stderr.removeAllListeners('data');
  // Claimed processes are real runs again: they should hold the event loop.
  (child as any).ref?.();
  (child.stdout as any).ref?.();
  (child.stderr as any).ref?.();
  return child;
}

/**
 * Hand the script to a claimed process: write it to a private temp .ps1 and
 * send the file name. Sets cwd for both PowerShell and .NET. Throws when the
 * file can't be written or the pipe is gone; the caller then abandons the child
 * and runs cold.
 */
export function sendWarmScript(child: WarmChild, cwd: string, script: string): void {
  const pipe = jobPipes.get(child);
  if (!pipe?.writable) throw new Error('warm shell: handover pipe closed');
  const quotedCwd = `'${cwd.replace(/'/g, "''")}'`;
  // Never run the command from the spare's own directory when its cwd is gone.
  const full = `try { Set-Location -LiteralPath ${quotedCwd} -ErrorAction Stop; [System.Environment]::CurrentDirectory = ${quotedCwd} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\r\n${script}\r\n`;
  const name = `${crypto.randomBytes(16).toString('hex')}.ps1`;
  if (!SCRIPT_NAME_RE.test(name)) throw new Error('warm shell: bad script name');
  const file = path.join(ensureScriptDir(), name);
  fs.writeFileSync(file, UTF8_BOM + full, 'utf8');
  child.once('exit', () => { fs.rm(file, { force: true }, () => {}); });
  pipe.write(`${name}\n`);
}

/** Give up on a claimed child (script could not be handed over). */
export function abandonWarmPowerShell(child: WarmChild): void {
  jobPipes.get(child)?.destroy();
  try { child.kill(); } catch {}
}

/** Start spares ahead of the first command (fire-and-forget). */
export function prewarmPowerShell(exe: string, env: NodeJS.ProcessEnv, _cwd: string): void {
  if (!isWarmShellEnabled()) return;
  lastSpawnArgs = { exe, env };
  scheduleRefill();
}

export function disposeWarmPowerShell(): void {
  while (spares.length) discard(spares.pop()!);
  lastSpawnArgs = null;
  if (scriptDirPath) {
    const dir = scriptDirPath;
    scriptDirPath = null;
    // Spares were just killed; give Windows a moment to release the runner.
    // Skip if a new pool re-created the same dir in the meantime.
    setTimeout(() => {
      if (scriptDirPath === dir) return;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }, 250).unref?.();
  }
}

export function getWarmPowerShellStats(): { spares: number; ready: number; claimed: number; cold: number; spawned: number; startupFailures: number; disabled: boolean; lastStartupError: string } {
  return {
    spares: spares.length,
    ready: spares.filter(isReady).length,
    ...stats,
    disabled: process.platform === 'win32' && stats.startupFailures >= MAX_STARTUP_FAILURES,
    lastStartupError,
  };
}

export function getWarmScriptDirForTest(): string | null {
  return scriptDirPath;
}

/** Test hook: replace the runner text (null restores the real one). */
export function setWarmRunnerScriptForTest(text: string | null): void {
  runnerOverrideForTest = text;
}

export function resetWarmPowerShellStatsForTest(): void {
  stats = { claimed: 0, cold: 0, spawned: 0, startupFailures: 0 };
  lastStartupError = '';
}
