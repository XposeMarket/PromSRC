/**
 * Wires the warm-handoff host/client into the live gateway subsystems.
 *
 * Host side (the gateway that is draining after a planned restart):
 *   - routes its durable runtime writes to the replacement instead of the
 *     shared ledger file, relays WebSocket broadcasts, and answers control
 *     requests (abort/steer/pause/cancel) for the turns it still owns.
 *
 * Client side (the replacement gateway):
 *   - mirrors the host's still-running runtimes as remote records so admission,
 *     task listings, and the UI see them as busy, forwards control requests,
 *     and drops stale session/task caches when the host reports a write.
 */
import { getConfig } from '../../config/config';
import { broadcastWS, enterGatewayDrainMode, isGatewayDraining } from '../comms/broadcaster';
import { suspendRuntimeProgressLeaseWrites } from '../gateway-progress-lease';
import {
  abortLiveRuntime,
  addPendingRuntimeSteer,
  countLocalRunningRuntimes,
  dropRemoteLiveRuntimesForHost,
  getLiveRuntime,
  listDurableRuntimes,
  listLocalRunningRuntimes,
  listRemoteHandoffHostPids,
  markRemoteHostRuntimesInterrupted,
  removeRemoteLiveRuntime,
  setLiveRuntimePersistenceSink,
  setRemoteRuntimeControlForwarder,
  syncRemoteLiveRuntimes,
  toDurableLiveRuntimeSnapshot,
  upsertRemoteLiveRuntime,
  type LiveRuntimeSnapshot,
  type RemoteRuntimeControlOp,
} from '../live-runtime-registry';
import { evictSessionFromCache, setSessionWriteObserver } from '../session';
import { invalidateTaskIndexCaches } from '../tasks/task-store';
import { GatewayHandoffHost, type GatewayHandoffControlResult } from './gateway-handoff-host';
import { runtimeBelongsToLiveHandoffHost } from './handoff-replacement-bind';
import {
  GatewayHandoffClient,
  adoptGatewayHandoffHosts,
  type GatewayHandoffClientAdapter,
  type GatewayHandoffClientState,
} from './gateway-handoff-client';
import {
  GATEWAY_HANDOFF_MAX_FRAME_BYTES,
  gatewayHandoffFrameBytes,
  isGatewayHandoffPidAlive,
  readGatewayHandoffManifests,
  removeGatewayHandoffManifest,
  type GatewayHandoffManifest,
  type GatewayHandoffRuntimeSnapshot,
} from './gateway-handoff-protocol';

// ─── Client side (replacement gateway) ───────────────────────────────────────

const adoptedHosts = new Map<number, GatewayHandoffClient>();
/**
 * Live previous gateways this process could not adopt: their listener accepted
 * a connection but the handshake never finished (a busy host, or the oversized
 * hello of 2026-12-02), or an adopted host stopped answering. They still own
 * their turns, so recovery must not re-run them while the process lives. The
 * host watch adopts them once they answer and recovers their turns once they exit.
 */
const unadoptedHosts = new Map<number, GatewayHandoffManifest>();
let recoveryHandler: (() => void) | null = null;
let recoveryPassScheduled = false;
let hostWatchTimer: NodeJS.Timeout | null = null;
let hostWatchRunning = false;
const defaultPidAlive = (pid: number): boolean => isGatewayHandoffPidAlive(pid);
let handoffPidAlive: (pid: number) => boolean = defaultPidAlive;

/** Test hook: substitute the process-liveness check used for previous gateways. */
export function setHandoffPidAliveCheckForTest(check: ((pid: number) => boolean) | null): void {
  handoffPidAlive = check || defaultPidAlive;
}

/**
 * startup.ts registers the same interrupted-runtime recovery pass it runs at
 * boot, so runtimes a host interrupts (drain timeout / host crash) get the
 * normal task-pause + main-chat checkpoint handling.
 */
export function setHandoffRecoveryHandler(handler: (() => void) | null): void {
  recoveryHandler = handler;
}

function scheduleRecoveryPass(reason: string): void {
  if (!recoveryHandler || recoveryPassScheduled) return;
  // A gateway that is itself draining is no longer the owner of new work; the
  // newest replacement (which also adopted this host) runs recovery instead.
  if (isGatewayDraining()) {
    console.log(`[gateway-handoff] skipped interrupted-runtime recovery (${reason}): this gateway is draining`);
    return;
  }
  recoveryPassScheduled = true;
  setTimeout(() => {
    recoveryPassScheduled = false;
    try {
      console.log(`[gateway-handoff] running interrupted-runtime recovery (${reason})`);
      recoveryHandler?.();
    } catch (error: any) {
      console.warn('[gateway-handoff] recovery pass failed:', error?.message || error);
    }
  }, 50).unref?.();
}

function forgetSessionState(runtime: Record<string, any> | LiveRuntimeSnapshot | null | undefined): void {
  const sessionId = String(runtime?.sessionId || '').trim();
  if (sessionId) evictSessionFromCache(sessionId);
  if (runtime?.taskId) invalidateTaskIndexCaches();
}

function isActiveClientState(state: GatewayHandoffClientState): boolean {
  return state === 'connected' || state === 'reconnecting' || state === 'connecting';
}

function handoffStateDir(): string {
  return getConfig().getConfigDir();
}

/** The host is gone: drop its mirrors and send its still-running turns to crash recovery. */
function routeHostRuntimesToRecovery(hostPid: number, reason: string): LiveRuntimeSnapshot[] {
  for (const runtime of dropRemoteLiveRuntimesForHost(hostPid)) forgetSessionState(runtime);
  const interrupted = markRemoteHostRuntimesInterrupted(hostPid, `handoff_host_lost:${reason}`);
  for (const runtime of interrupted) forgetSessionState(runtime);
  invalidateTaskIndexCaches();
  adoptedHosts.delete(hostPid);
  unadoptedHosts.delete(hostPid);
  if (interrupted.length) scheduleRecoveryPass(`host ${hostPid} lost`);
  broadcastWS({ type: 'gateway_handoff_lost', hostPid, reason, interruptedRuntimeIds: interrupted.map((runtime) => runtime.id) });
  return interrupted;
}

function createRegistryAdapter(): GatewayHandoffClientAdapter {
  return {
    syncHostRuntimes(hostPid, runtimes) {
      const result = syncRemoteLiveRuntimes(hostPid, runtimes as Array<Record<string, any>>);
      console.log(`[gateway-handoff] adopted host ${hostPid}: ${result.mirrored.length} running runtime(s) carried over${result.dropped.length ? `, ${result.dropped.length} already finished` : ''}`);
      invalidateTaskIndexCaches();
    },
    upsertHostRuntime(hostPid, runtime, eventType, extra) {
      const before = getLiveRuntime(String(runtime.id || ''));
      const snapshot = upsertRemoteLiveRuntime(hostPid, runtime as Record<string, any>, eventType, extra);
      if (snapshot?.status === 'interrupted') {
        forgetSessionState(snapshot);
        scheduleRecoveryPass(`host ${hostPid} interrupted runtime ${snapshot.id}`);
      } else if (snapshot && (!before || before.status !== snapshot.status) && snapshot.status !== 'running') {
        forgetSessionState(snapshot);
      }
    },
    deleteHostRuntime(hostPid, runtimeId, eventType, runtime, extra) {
      const previous = getLiveRuntime(runtimeId);
      const snapshot = removeRemoteLiveRuntime(hostPid, runtimeId, eventType, runtime as Record<string, any> | undefined, extra);
      forgetSessionState(snapshot || previous);
    },
    broadcast(data) {
      broadcastWS(data);
    },
    sessionFlushed(sessionId) {
      evictSessionFromCache(sessionId);
    },
    hostDrained(hostPid, interruptedRuntimeIds) {
      const dropped = dropRemoteLiveRuntimesForHost(hostPid);
      for (const runtime of dropped) forgetSessionState(runtime);
      invalidateTaskIndexCaches();
      adoptedHosts.delete(hostPid);
      unadoptedHosts.delete(hostPid);
      console.log(`[gateway-handoff] host ${hostPid} finished draining${interruptedRuntimeIds.length ? ` (${interruptedRuntimeIds.length} runtime(s) interrupted at the drain deadline)` : ''}`);
      if (interruptedRuntimeIds.length) scheduleRecoveryPass(`host ${hostPid} drain deadline`);
      broadcastWS({ type: 'gateway_handoff_complete', hostPid, interruptedRuntimeIds });
    },
    hostLost(hostPid, reason) {
      const manifest = adoptedHosts.get(hostPid)?.manifest || unadoptedHosts.get(hostPid);
      adoptedHosts.delete(hostPid);
      if (manifest && handoffPidAlive(hostPid)) {
        // Alive but silent (busy event loop, dropped socket). Re-running its
        // turns now would run each one twice, so they stay owned there; the
        // host watch re-adopts it or recovers them once the process exits.
        unadoptedHosts.set(hostPid, manifest);
        startHostWatch();
        console.warn(`[gateway-handoff] host ${hostPid} stopped answering (${reason}) but is still running; its runtimes stay owned there until it answers or exits`);
        return;
      }
      const interrupted = routeHostRuntimesToRecovery(hostPid, reason);
      console.warn(`[gateway-handoff] host ${hostPid} was lost (${reason}); ${interrupted.length} runtime(s) routed to crash recovery`);
    },
    log(message) {
      console.log(message);
    },
  };
}

async function forwardControl(hostPid: number, op: RemoteRuntimeControlOp, args: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  const client = adoptedHosts.get(hostPid);
  if (!client) return { ok: false, error: `No adopted handoff host with pid ${hostPid}.` };
  return client.control(op, args);
}

/**
 * Keep a live-but-unadopted host's turns owned there, and show them as busy
 * here the way an adopted host's mirrors are, so admission does not start a
 * second turn in those sessions meanwhile.
 */
function holdUnadoptedHost(manifest: GatewayHandoffManifest): number {
  unadoptedHosts.set(manifest.hostPid, manifest);
  let held = 0;
  for (const runtime of listDurableRuntimes()) {
    if (runtime.status !== 'running' || Number(runtime.pid || 0) !== manifest.hostPid) continue;
    if (upsertRemoteLiveRuntime(manifest.hostPid, runtime as unknown as Record<string, any>, 'remote_unadopted')) held += 1;
  }
  return held;
}

/**
 * Adopt every live draining host before interrupted-runtime recovery runs, so
 * their still-running work is mirrored instead of treated as crashed.
 */
export async function adoptGatewayHandoffHostsAtBoot(): Promise<{ hosts: number; staleManifests: number; unreachable: number; unadopted: number }> {
  if (process.env.PROMETHEUS_GATEWAY_HANDOFF === '0') return { hosts: 0, staleManifests: 0, unreachable: 0, unadopted: 0 };
  const result = await adoptGatewayHandoffHosts({
    stateDir: handoffStateDir(),
    adapter: createRegistryAdapter(),
    connectTimeoutMs: Math.max(1_000, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_CONNECT_TIMEOUT_MS || 8_000)),
    isPidAlive: handoffPidAlive,
  });
  for (const client of result.hosts) adoptedHosts.set(client.hostPid, client);
  for (const manifest of result.unreachableLive) {
    const held = holdUnadoptedHost(manifest);
    console.warn(`[gateway-handoff] host ${manifest.hostPid} is running but sent no handshake; its ${held} running runtime(s) stay owned there until it answers or exits`);
  }
  if (adoptedHosts.size || unadoptedHosts.size) setRemoteRuntimeControlForwarder(forwardControl);
  startHostWatch();
  return { hosts: result.hosts.length, staleManifests: result.staleManifests, unreachable: result.unreachable, unadopted: result.unreachableLive.length };
}

function startHostWatch(): void {
  if (hostWatchTimer || process.env.PROMETHEUS_GATEWAY_HANDOFF === '0') return;
  const intervalMs = Math.max(1_000, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_WATCH_MS || 5_000));
  hostWatchTimer = setInterval(() => { void runGatewayHandoffHostWatch(); }, intervalMs);
  hostWatchTimer.unref?.();
}

/**
 * Ownership check for previous gateways, run every few seconds. Mirrors and
 * held turns must never outlive their host: a host whose process exited, or
 * that stopped hosting (its drain ended and removed its manifest) while
 * nothing here was connected to it, has its mirrors dropped and its
 * still-running ledger entries routed to crash recovery. On 2026-12-02 four
 * mirrors of a dead host blocked a queued restart, and with it every scheduled
 * run, for 218 minutes. Live hosts that never finished the handshake are
 * retried and adopted as soon as they answer.
 */
export async function runGatewayHandoffHostWatch(): Promise<{ recovered: number[]; adopted: number[] }> {
  const outcome = { recovered: [] as number[], adopted: [] as number[] };
  if (hostWatchRunning || isGatewayDraining()) return outcome;
  const watched = new Set<number>([...unadoptedHosts.keys(), ...listRemoteHandoffHostPids()]);
  watched.delete(process.pid);
  if (!watched.size) return outcome;
  hostWatchRunning = true;
  try {
    const manifests = new Map(readGatewayHandoffManifests(handoffStateDir()).map((manifest) => [manifest.hostPid, manifest] as const));
    for (const hostPid of watched) {
      const client = adoptedHosts.get(hostPid);
      // A connected client already reports its host's exit (hostLost/hostDrained).
      if (client && isActiveClientState(client.currentState)) continue;
      const manifest = manifests.get(hostPid);
      if (manifest && handoffPidAlive(hostPid)) {
        if (!unadoptedHosts.has(hostPid)) unadoptedHosts.set(hostPid, manifest);
        continue;
      }
      removeGatewayHandoffManifest(handoffStateDir(), hostPid);
      const interrupted = routeHostRuntimesToRecovery(hostPid, 'host_exited_unadopted');
      console.warn(`[gateway-handoff] host ${hostPid} is gone without finishing its handoff; ${interrupted.length} runtime(s) routed to crash recovery`);
      outcome.recovered.push(hostPid);
    }
    for (const [hostPid, manifest] of Array.from(unadoptedHosts.entries())) {
      if (adoptedHosts.has(hostPid)) {
        unadoptedHosts.delete(hostPid);
        continue;
      }
      const client = new GatewayHandoffClient({
        manifest,
        adapter: createRegistryAdapter(),
        connectTimeoutMs: Math.max(1_000, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_RETRY_TIMEOUT_MS || 3_000)),
        isPidAlive: handoffPidAlive,
        stateDir: handoffStateDir(),
      });
      if (await client.connect()) {
        unadoptedHosts.delete(hostPid);
        adoptedHosts.set(hostPid, client);
        setRemoteRuntimeControlForwarder(forwardControl);
        console.log(`[gateway-handoff] adopted host ${hostPid} on retry`);
        outcome.adopted.push(hostPid);
      } else if (client.currentState !== 'lost') {
        client.close();
      }
    }
  } finally {
    hostWatchRunning = false;
  }
  return outcome;
}

/** True while a live previous gateway still owns this runtime. */
export function isRuntimeHostedByLiveHandoffHost(runtime: Pick<LiveRuntimeSnapshot, 'pid' | 'status' | 'remoteHostPid'> | null | undefined): boolean {
  if (!runtime || runtime.status !== 'running') return false;
  const hostPid = Number(runtime.remoteHostPid || runtime.pid || 0);
  if (!hostPid || hostPid === process.pid) return false;
  const client = adoptedHosts.get(hostPid);
  if (client && isActiveClientState(client.currentState)) return true;
  // A live host this process could not adopt still owns its turns on every
  // boot, not only hot ones. Re-running them here would run each turn twice in
  // parallel (2026-12-02: a cold replacement re-ran five turns the old gateway
  // was still executing).
  if (unadoptedHosts.has(hostPid) && handoffPidAlive(hostPid)) return true;
  // The restart manifest can be visible before the socket's hello/remote_sync
  // reaches this process. During the explicit hot-restart boot, keep a live
  // predecessor's runtimes out of recovery until adoption catches up.
  if (process.env.PROMETHEUS_HOT_RESTART !== '1') return false;
  const expectedHostPid = Number(process.env.PROMETHEUS_HANDOFF_HOST_PID || 0);
  if (expectedHostPid && hostPid !== expectedHostPid) return false;
  return runtimeBelongsToLiveHandoffHost(runtime, hostPid, process.pid, handoffPidAlive);
}

export function listAdoptedHandoffHosts(): Array<{ hostPid: number; state: string; lastHeartbeatAt: number }> {
  return [
    ...Array.from(adoptedHosts.values()).map((client) => ({
      hostPid: client.hostPid,
      state: client.currentState,
      lastHeartbeatAt: client.lastHeartbeat,
    })),
    ...Array.from(unadoptedHosts.keys())
      .filter((hostPid) => !adoptedHosts.has(hostPid))
      .map((hostPid) => ({ hostPid, state: 'unadopted', lastHeartbeatAt: 0 })),
  ];
}

export function closeAdoptedHandoffHosts(): void {
  if (hostWatchTimer) {
    clearInterval(hostWatchTimer);
    hostWatchTimer = null;
  }
  for (const client of adoptedHosts.values()) client.close();
  adoptedHosts.clear();
  unadoptedHosts.clear();
  setRemoteRuntimeControlForwarder(null);
}

// ─── Host side (draining gateway) ────────────────────────────────────────────

let activeHost: GatewayHandoffHost | null = null;

export function getActiveHandoffHost(): GatewayHandoffHost | null {
  return activeHost;
}

async function handleHostControl(op: RemoteRuntimeControlOp, args: Record<string, unknown>): Promise<GatewayHandoffControlResult> {
  switch (op) {
    case 'runtime_abort': {
      const result = abortLiveRuntime(String(args.runtimeId || ''), String(args.reason || 'operator_abort'), { source: args.source ? String(args.source) : undefined });
      return { ok: result.ok, error: result.error };
    }
    case 'runtime_steer': {
      const input = (args.input && typeof args.input === 'object' ? args.input : {}) as any;
      const result = addPendingRuntimeSteer(String(args.runtimeId || ''), input);
      return { ok: result.ok, error: result.error, result: result.event ? { steerId: result.event.id } : undefined };
    }
    case 'task_pause': {
      const { BackgroundTaskRunner } = require('../tasks/background-task-runner') as typeof import('../tasks/background-task-runner');
      BackgroundTaskRunner.requestPause(String(args.taskId || ''));
      return { ok: true };
    }
    case 'task_cancel': {
      const { BackgroundTaskRunner } = require('../tasks/background-task-runner') as typeof import('../tasks/background-task-runner');
      const ok = BackgroundTaskRunner.cancelTask(String(args.taskId || ''), args.reason ? String(args.reason) : undefined);
      return { ok, error: ok ? undefined : 'Task not found.' };
    }
    default:
      return { ok: false, error: `Unsupported handoff control op: ${String(op)}` };
  }
}

function transportSnapshot(runtime: LiveRuntimeSnapshot): GatewayHandoffRuntimeSnapshot {
  // Interrupted runtimes carry their full process log for recovery. Send it
  // when it fits the frame bound; otherwise fall back to the compact form.
  if (gatewayHandoffFrameBytes(runtime) <= GATEWAY_HANDOFF_MAX_FRAME_BYTES - 1024) return runtime as unknown as GatewayHandoffRuntimeSnapshot;
  return toDurableLiveRuntimeSnapshot(runtime) as unknown as GatewayHandoffRuntimeSnapshot;
}

/**
 * Enter drain mode: open the handoff socket, stop advertising this process as
 * the live gateway, and route ledger writes and broadcasts to the replacement.
 */
/** Phase 1 of a warm handoff: open the socket and manifest. No global side effects. */
export async function prepareGatewayHandoffHost(input: { reason: string; restartTimestamp?: number }): Promise<GatewayHandoffHost> {
  const stateDir = getConfig().getConfigDir();
  const host = new GatewayHandoffHost({
    stateDir,
    reason: input.reason,
    restartTimestamp: input.restartTimestamp,
    listRunningRuntimes: () => listLocalRunningRuntimes().map(transportSnapshot),
    onControl: handleHostControl,
  });
  await host.start();
  return host;
}

/** Phase 2: route ledger writes, broadcasts, and drain mode to a prepared host. */
export function activateGatewayHandoffHost(host: GatewayHandoffHost): void {
  activeHost = host;
  suspendRuntimeProgressLeaseWrites();
  setLiveRuntimePersistenceSink({
    upsert: (runtime, eventType, extra) => host.upsertRuntime(transportSnapshot(runtime), eventType, extra),
    delete: (runtimeId, eventType, runtime, extra) => host.deleteRuntime(runtimeId, eventType, runtime ? transportSnapshot(runtime) : undefined, extra),
  });
  setSessionWriteObserver((sessionId) => host.sessionFlushed(sessionId));
  enterGatewayDrainMode((data) => host.broadcast(data as Record<string, unknown>));
}

/** Undo a prepared host that was never activated: close its socket, remove its manifest. Touches no globals. */
export async function disposePreparedGatewayHandoffHost(host: GatewayHandoffHost): Promise<void> {
  host.stop();
}

export async function beginGatewayHandoffHost(input: { reason: string; restartTimestamp?: number }): Promise<GatewayHandoffHost> {
  if (activeHost) return activeHost;
  const host = await prepareGatewayHandoffHost(input);
  activateGatewayHandoffHost(host);
  return host;
}


export interface HandoffDrainWaitResult {
  timedOut: boolean;
  waitedMs: number;
  aborted?: boolean;
}

/** Resolve once no locally owned runtime is still running (plus a settle grace), or at the deadline. */
export async function waitForGatewayHandoffDrain(options: {
  maxMs: number;
  pollMs?: number;
  settleMs?: number;
  onTick?: (running: number, waitedMs: number) => void;
  shouldAbort?: () => boolean;
}): Promise<HandoffDrainWaitResult> {
  const startedAt = Date.now();
  const pollMs = Math.max(250, Number(options.pollMs || 2_000));
  const settleMs = Math.max(0, Number(options.settleMs ?? 3_000));
  let idleSince = 0;
  for (;;) {
    const running = countLocalRunningRuntimes();
    const waitedMs = Date.now() - startedAt;
    try { options.onTick?.(running, waitedMs); } catch {}
    try { if (options.shouldAbort?.()) return { timedOut: false, waitedMs, aborted: true }; } catch {}
    if (running === 0) {
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince >= settleMs) return { timedOut: false, waitedMs };
    } else {
      idleSince = 0;
    }
    if (waitedMs >= options.maxMs) return { timedOut: true, waitedMs };
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(50, options.maxMs - waitedMs))).unref?.());
  }
}

/**
 * Test fixture: a model-free long-running runtime so the end-to-end handoff
 * script can restart a real supervised gateway with live work and watch it
 * carry over. Enabled only by PROMETHEUS_HANDOFF_SYNTHETIC_RUNTIME_MS.
 */
export function startHandoffSyntheticRuntimeFixture(): void {
  const durationMs = Number(process.env.PROMETHEUS_HANDOFF_SYNTHETIC_RUNTIME_MS || 0);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return;
  const { registerLiveRuntime, updateLiveRuntimeCheckpoint, finishLiveRuntime } = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const abortSignal = { aborted: false as boolean, reason: undefined as string | undefined };
  const startedAt = Date.now();
  const runtimeId = registerLiveRuntime({
    kind: 'background_task',
    label: 'Handoff synthetic runtime (test fixture)',
    sessionId: 'handoff_synthetic_fixture',
    taskId: 'handoff-synthetic-fixture',
    source: 'handoff_fixture',
    recoveryPolicy: 'resume',
    abortSignal,
  });
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const elapsed = Date.now() - startedAt;
    if (abortSignal.aborted || elapsed >= durationMs) {
      clearInterval(timer);
      finishLiveRuntime(runtimeId);
      broadcastWS({ type: 'handoff_synthetic_done', runtimeId, pid: process.pid, tick, aborted: abortSignal.aborted });
      console.log(`[gateway-handoff] synthetic runtime ${runtimeId} finished after ${tick} tick(s)${abortSignal.aborted ? ' (aborted)' : ''}`);
      return;
    }
    updateLiveRuntimeCheckpoint(runtimeId, { event: 'working', message: `synthetic tick ${tick}`, tick });
    broadcastWS({ type: 'handoff_synthetic_tick', runtimeId, pid: process.pid, tick });
  }, 1_000);
  console.log(`[gateway-handoff] synthetic runtime ${runtimeId} registered for ${durationMs}ms`);
}

export async function completeGatewayHandoffHost(interruptedRuntimeIds: string[] = []): Promise<void> {
  const host = activeHost;
  if (!host) return;
  activeHost = null;
  setSessionWriteObserver(null);
  await host.complete(interruptedRuntimeIds);
  // Keep the ledger frozen: anything this process still writes after the
  // handoff is over would only clobber the replacement's copy.
  setLiveRuntimePersistenceSink({ upsert: () => undefined, delete: () => undefined });
}
