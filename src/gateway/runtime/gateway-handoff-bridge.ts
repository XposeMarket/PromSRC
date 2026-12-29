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
  listLiveRuntimes,
  listLocalRunningRuntimes,
  listRemoteHandoffHostPids,
  markDurableRuntimeRecovered,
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
import { setHandoffHostRestartBlockCheck } from './gateway-restart-queue';
import {
  GatewayHandoffClient,
  adoptGatewayHandoffHosts,
  missingListenerMeansNotHosting,
  type GatewayHandoffClientAdapter,
  type GatewayHandoffClientState,
} from './gateway-handoff-client';
import {
  GATEWAY_HANDOFF_MANIFEST_VERSION,
  GATEWAY_HANDOFF_MAX_FRAME_BYTES,
  gatewayHandoffFrameBytes,
  isGatewayHandoffPidAlive,
  readGatewayHandoffManifests,
  removeGatewayHandoffManifest,
  resolveGatewayHandoffSocketPath,
  type GatewayHandoffManifest,
  type GatewayHandoffRuntimeSnapshot,
} from './gateway-handoff-protocol';

// ─── Client side (replacement gateway) ───────────────────────────────────────

const adoptedHosts = new Map<number, GatewayHandoffClient>();
/**
 * Live previous gateways this process could not adopt: no hello arrived (a
 * busy host, or the oversized hello of 2026-12-02), or an adopted host stopped
 * answering. They still own their turns, so recovery must not re-run them while
 * the process lives. The host watch adopts them once they answer and releases
 * them once the process exits or its handoff listener stays gone.
 */
const unadoptedHosts = new Map<number, GatewayHandoffManifest>();
/** Consecutive watch attempts that found no handoff listener at a live pid. */
const listenerMissingStrikes = new Map<number, number>();
/** When each unadopted host was first seen not answering (held, never greeted, or went silent). */
const unansweredSince = new Map<number, number>();
const unansweredBlockReleaseLogged = new Set<number>();
const DEFAULT_UNANSWERED_RESTART_BLOCK_MS = 20 * 60 * 1000;
const LISTENER_MISSING_STRIKES_TO_RELEASE = 2;
let recoveryHandler: ((runtimeIds?: string[], hostPids?: number[]) => void) | null = null;
let recoveryPassScheduled = false;
const pendingRecoveryRuntimeIds = new Set<string>();
const pendingRecoveryHostPids = new Set<number>();
/** Chats whose Goal ran in a previous gateway. Checked again when that gateway reconnects or ends, in case its handover message got lost. */
const hostGoalSessions = new Map<number, Set<string>>();
const waitingGoalSessions = new Set<string>();
let goalHandoverHandler: ((sessionIds: string[]) => void) | null = null;
let hostWatchTimer: NodeJS.Timeout | null = null;
let hostWatchRunning = false;
/** Bumped when upstream hosts are retired; an in-flight watch pass stops. */
let watchGeneration = 0;
let watchAttempt: GatewayHandoffClient | null = null;
const defaultPidAlive = (pid: number): boolean => isGatewayHandoffPidAlive(pid);
let handoffPidAlive: (pid: number) => boolean = defaultPidAlive;

/** Test hook: substitute the process-liveness check used for previous gateways. */
export function setHandoffPidAliveCheckForTest(check: ((pid: number) => boolean) | null): void {
  handoffPidAlive = check || defaultPidAlive;
}

/**
 * startup.ts registers the same interrupted-runtime recovery pass it runs at
 * boot, so runtimes a host interrupts (drain timeout / host crash) get the
 * normal task-pause + main-chat checkpoint handling. The handler receives the
 * runtime ids and host pids a previous gateway released; it must not touch
 * anything else.
 */
export function setHandoffRecoveryHandler(handler: ((runtimeIds?: string[], hostPids?: number[]) => void) | null): void {
  recoveryHandler = handler;
}

/** Takes over Goals a previous gateway handed on. Set once startup recovery is done; Goals that arrive earlier wait for it. */
export function setGoalHandoverHandler(handler: ((sessionIds: string[]) => void) | null): void {
  goalHandoverHandler = handler;
  takeOverGoals([]);
}

function takeOverGoals(sessionIds: string[]): void {
  // Passed on to the next gateway when this one began to drain. Only that one resumes them.
  if (isGatewayDraining()) return;
  for (const id of sessionIds) if (id) waitingGoalSessions.add(id);
  if (!goalHandoverHandler || !waitingGoalSessions.size) return;
  const ids = Array.from(waitingGoalSessions);
  waitingGoalSessions.clear();
  try { goalHandoverHandler(ids); } catch (error: any) {
    console.warn('[gateway-handoff] taking over a Goal failed:', error?.message || error);
  }
}

function rememberHostGoal(hostPid: number, runtime: Record<string, any>): void {
  const sessionId = String(runtime.sessionId || '').trim();
  if (runtime.kind !== 'main_chat_goal' || !sessionId) return;
  const known = hostGoalSessions.get(hostPid) || new Set<string>();
  known.add(sessionId);
  hostGoalSessions.set(hostPid, known);
}

/** The Goal goes on from its checkpoint. A turn a watchdog cut short just before must not be recovered on top of that. */
function goalHandedOver(sessionId: string, fromPid: number): void {
  if (!sessionId) return;
  for (const runtime of listDurableRuntimes()) {
    if (runtime.kind !== 'main_chat_goal' || runtime.status !== 'interrupted' || !fromPid
      || String(runtime.sessionId || '') !== sessionId || Number(runtime.pid || 0) !== fromPid) continue;
    pendingRecoveryRuntimeIds.delete(runtime.id);
    markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'main_chat_goal_handed_over' });
  }
  takeOverGoals([sessionId]);
}

/** After recovery had its turn: whatever Goal of this host is still waiting to go on, goes on. */
function recheckHostGoals(hostPid: number, ended: boolean): void {
  const known = hostGoalSessions.get(hostPid);
  if (!known) return;
  setTimeout(() => {
    if (ended) hostGoalSessions.delete(hostPid);
    const running = new Set(listLiveRuntimes().filter((runtime) => runtime.status === 'running').map((runtime) => String(runtime.sessionId || '')));
    takeOverGoals(Array.from(known).filter((sessionId) => !running.has(sessionId)));
  }, 1_000).unref?.();
}

function scheduleRecoveryPass(reason: string, runtimeIds: string[], hostPid: number): void {
  // Even with no interrupted runtimes, a released host may still own queued
  // background executions; the pid-scoped pass recovers those.
  if (!recoveryHandler) return;
  // A gateway that is itself draining is no longer the owner of new work; the
  // newest replacement (which also adopted this host) runs recovery instead.
  if (isGatewayDraining()) {
    console.log(`[gateway-handoff] skipped interrupted-runtime recovery (${reason}): this gateway is draining`);
    return;
  }
  for (const id of runtimeIds) pendingRecoveryRuntimeIds.add(id);
  pendingRecoveryHostPids.add(hostPid);
  if (recoveryPassScheduled) return;
  recoveryPassScheduled = true;
  setTimeout(() => {
    recoveryPassScheduled = false;
    const ids = Array.from(pendingRecoveryRuntimeIds);
    const pids = Array.from(pendingRecoveryHostPids);
    pendingRecoveryRuntimeIds.clear();
    pendingRecoveryHostPids.clear();
    // Handing off began after this pass was scheduled: the newest replacement
    // recovers these from the ledger instead.
    if (isGatewayDraining()) {
      console.log(`[gateway-handoff] skipped interrupted-runtime recovery (${reason}): this gateway started draining`);
      return;
    }
    try {
      console.log(`[gateway-handoff] running interrupted-runtime recovery for ${ids.length} runtime(s) and host(s) ${pids.join(', ')} (${reason})`);
      recoveryHandler?.(ids, pids);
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

function unansweredRestartBlockMs(): number {
  const raw = Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_UNANSWERED_BLOCK_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_UNANSWERED_RESTART_BLOCK_MS;
}

function markHostUnanswered(hostPid: number): void {
  if (!unansweredSince.has(hostPid)) unansweredSince.set(hostPid, Date.now());
}

function forgetHostUnanswered(hostPid: number): void {
  unansweredSince.delete(hostPid);
  unansweredBlockReleaseLogged.delete(hostPid);
}

/**
 * Whether a live previous gateway's mirrors still hold a queued restart open.
 * An answering host blocks (its turns are really running). One that has not
 * answered for the bounded window (a never-greeted host, or one whose event
 * loop hung) stops blocking: on Windows its pipe can stay open forever, so
 * without this bound a hung host held queued restarts until someone killed the
 * pid by hand. Its turns still stay owned there (never re-run while it lives);
 * the supervisor's drain guard kills a hung host from outside.
 */
export function handoffHostStillBlocksRestart(hostPid: number): boolean {
  const client = adoptedHosts.get(hostPid);
  if (client && client.currentState === 'connected') return true;
  const since = unansweredSince.get(hostPid);
  if (!since) return true;
  const silentMs = Date.now() - since;
  const limitMs = unansweredRestartBlockMs();
  if (silentMs < limitMs) return true;
  if (!unansweredBlockReleaseLogged.has(hostPid)) {
    unansweredBlockReleaseLogged.add(hostPid);
    console.warn(`[gateway-handoff] host ${hostPid} has not answered for ${Math.round(silentMs / 60_000)} min (limit ${Math.round(limitMs / 60_000)} min); its held turns no longer block a queued restart. They stay owned there until it answers or exits.`);
  }
  return false;
}

setHandoffHostRestartBlockCheck(handoffHostStillBlocksRestart);

/**
 * The manifest a host published, or one rebuilt from its pid: the socket path
 * is derived from the state dir and pid, so a host can be retried even when
 * its manifest cannot be read.
 */
function handoffManifestFor(hostPid: number): GatewayHandoffManifest {
  const stateDir = handoffStateDir();
  const published = readGatewayHandoffManifests(stateDir).find((manifest) => manifest.hostPid === hostPid);
  return published || {
    version: GATEWAY_HANDOFF_MANIFEST_VERSION,
    hostPid,
    processStartedAt: 0,
    socketPath: resolveGatewayHandoffSocketPath(stateDir, hostPid),
    startedAt: 0,
    reason: 'unknown',
    runtimeIds: [],
  };
}

/** Control requests reach a mirror's owner only through a connected client. */
function isHostControlReachable(hostPid: number): boolean {
  return adoptedHosts.get(hostPid)?.connected === true;
}

function installControlForwarder(): void {
  setRemoteRuntimeControlForwarder(forwardControl, isHostControlReachable);
}

/** The host is gone: drop its mirrors and send its still-running turns to crash recovery. */
function routeHostRuntimesToRecovery(hostPid: number, reason: string): LiveRuntimeSnapshot[] {
  for (const runtime of dropRemoteLiveRuntimesForHost(hostPid)) forgetSessionState(runtime);
  const interrupted = markRemoteHostRuntimesInterrupted(hostPid, `handoff_host_lost:${reason}`);
  for (const runtime of interrupted) forgetSessionState(runtime);
  invalidateTaskIndexCaches();
  adoptedHosts.delete(hostPid);
  unadoptedHosts.delete(hostPid);
  listenerMissingStrikes.delete(hostPid);
  forgetHostUnanswered(hostPid);
  scheduleRecoveryPass(`host ${hostPid} lost`, interrupted.map((runtime) => runtime.id), hostPid);
  recheckHostGoals(hostPid, true);
  broadcastWS({ type: 'gateway_handoff_lost', hostPid, reason, interruptedRuntimeIds: interrupted.map((runtime) => runtime.id) });
  return interrupted;
}

function createRegistryAdapter(): GatewayHandoffClientAdapter {
  return {
    syncHostRuntimes(hostPid, runtimes) {
      const before = listLiveRuntimes().filter((runtime) => Number(runtime.remoteHostPid || 0) === hostPid);
      const result = syncRemoteLiveRuntimes(hostPid, runtimes as Array<Record<string, any>>);
      console.log(`[gateway-handoff] adopted host ${hostPid}: ${result.mirrored.length} running runtime(s) carried over${result.dropped.length ? `, ${result.dropped.length} already finished` : ''}`);
      invalidateTaskIndexCaches();
      // Those ended while this connection was down, and so did the word that their session was saved.
      for (const runtime of before) if (!result.mirrored.includes(runtime.id)) forgetSessionState(runtime);
      for (const runtime of runtimes) rememberHostGoal(hostPid, runtime);
      recheckHostGoals(hostPid, false);
    },
    upsertHostRuntime(hostPid, runtime, eventType, extra) {
      rememberHostGoal(hostPid, runtime);
      const before = getLiveRuntime(String(runtime.id || ''));
      const snapshot = upsertRemoteLiveRuntime(hostPid, runtime as Record<string, any>, eventType, extra);
      if (snapshot?.status === 'interrupted') {
        forgetSessionState(snapshot);
        scheduleRecoveryPass(`host ${hostPid} interrupted runtime ${snapshot.id}`, [snapshot.id], hostPid);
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
      if (data.type === 'main_chat_goal_updated' && data.event === 'handed_over') goalHandedOver(String(data.sessionId || '').trim(), Number(data.fromPid || 0));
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
      listenerMissingStrikes.delete(hostPid);
      forgetHostUnanswered(hostPid);
      console.log(`[gateway-handoff] host ${hostPid} finished draining${interruptedRuntimeIds.length ? ` (${interruptedRuntimeIds.length} runtime(s) interrupted at the drain deadline)` : ''}`);
      scheduleRecoveryPass(`host ${hostPid} drain deadline`, interruptedRuntimeIds, hostPid);
      recheckHostGoals(hostPid, true);
      broadcastWS({ type: 'gateway_handoff_complete', hostPid, interruptedRuntimeIds });
    },
    hostLost(hostPid, reason) {
      const known = adoptedHosts.get(hostPid)?.manifest || unadoptedHosts.get(hostPid);
      adoptedHosts.delete(hostPid);
      if (handoffPidAlive(hostPid)) {
        // Alive but silent (busy event loop, dropped socket). Re-running its
        // turns now would run each one twice, so they stay owned there; the
        // host watch re-adopts it, or releases them once the process exits or
        // its handoff listener stays gone.
        unadoptedHosts.set(hostPid, known || handoffManifestFor(hostPid));
        markHostUnanswered(hostPid);
        installControlForwarder();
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

async function forwardControl(hostPid: number, op: RemoteRuntimeControlOp, args: Record<string, unknown>): Promise<GatewayHandoffControlResult> {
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
  markHostUnanswered(manifest.hostPid);
  let held = 0;
  for (const runtime of listDurableRuntimes()) {
    if (runtime.status !== 'running' || Number(runtime.pid || 0) !== manifest.hostPid) continue;
    if (upsertRemoteLiveRuntime(manifest.hostPid, runtime as unknown as Record<string, any>, 'remote_unadopted')) held += 1;
    rememberHostGoal(manifest.hostPid, runtime);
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
    // Register each host the moment it is adopted: if its connection drops
    // while later hosts are still being tried, its callbacks must find it.
    onAdopted: (client) => {
      adoptedHosts.set(client.hostPid, client);
      forgetHostUnanswered(client.hostPid);
      installControlForwarder();
    },
  });
  const held: GatewayHandoffManifest[] = [];
  for (const manifest of result.unreachableLive) {
    if (adoptedHosts.has(manifest.hostPid) || unadoptedHosts.has(manifest.hostPid)) continue;
    const count = holdUnadoptedHost(manifest);
    held.push(manifest);
    console.warn(`[gateway-handoff] host ${manifest.hostPid} is running but sent no handshake; its ${count} running runtime(s) stay owned there until it answers or exits`);
  }
  // A hot restart names its predecessor. Enroll it even without a usable
  // manifest so its exit is noticed and its turns are released then.
  const expectedHostPid = process.env.PROMETHEUS_HOT_RESTART === '1' ? Number(process.env.PROMETHEUS_HANDOFF_HOST_PID || 0) : 0;
  if (expectedHostPid > 0 && expectedHostPid !== process.pid && !adoptedHosts.has(expectedHostPid)
    && !unadoptedHosts.has(expectedHostPid) && handoffPidAlive(expectedHostPid)) {
    const manifest = handoffManifestFor(expectedHostPid);
    holdUnadoptedHost(manifest);
    held.push(manifest);
  }
  // Owners named only by the ledger (manifest missing or unreadable): probe
  // each live pid's deterministic socket path before recovery treats its
  // turns as crashed.
  const ledgerOwners = new Set<number>();
  for (const runtime of listDurableRuntimes()) {
    const pid = Number(runtime.pid || 0);
    if (runtime.status !== 'running' || !pid || pid === process.pid) continue;
    if (adoptedHosts.has(pid) || unadoptedHosts.has(pid)) continue;
    ledgerOwners.add(pid);
  }
  for (const pid of ledgerOwners) {
    if (!handoffPidAlive(pid)) continue;
    const manifest = handoffManifestFor(pid);
    const client = new GatewayHandoffClient({
      manifest,
      adapter: createRegistryAdapter(),
      connectTimeoutMs: Math.max(250, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_PROBE_TIMEOUT_MS || 1_500)),
      isPidAlive: handoffPidAlive,
      stateDir: handoffStateDir(),
    });
    const answered = await client.connect();
    if (answered && client.currentState === 'connected') {
      adoptedHosts.set(pid, client);
      installControlForwarder();
      continue;
    }
    if (client.currentState === 'lost' || client.currentState === 'drained') continue;
    const notHosting = client.lastAttemptOutcome === 'listener_missing' && missingListenerMeansNotHosting();
    client.close();
    if (notHosting) continue;
    const count = holdUnadoptedHost(manifest);
    held.push(manifest);
    console.warn(`[gateway-handoff] pid ${pid} still runs turns recorded in the ledger but sent no handshake; its ${count} running runtime(s) stay owned there until it answers or exits`);
  }
  if (adoptedHosts.size || unadoptedHosts.size) installControlForwarder();
  startHostWatch();
  return { hosts: result.hosts.length, staleManifests: result.staleManifests, unreachable: result.unreachable, unadopted: held.length };
}

function startHostWatch(): void {
  if (hostWatchTimer || process.env.PROMETHEUS_GATEWAY_HANDOFF === '0') return;
  const intervalMs = Math.max(1_000, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_WATCH_MS || 5_000));
  hostWatchTimer = setInterval(() => { void runGatewayHandoffHostWatch(); }, intervalMs);
  hostWatchTimer.unref?.();
}

function releaseGoneHost(hostPid: number, reason: string): void {
  removeGatewayHandoffManifest(handoffStateDir(), hostPid);
  const interrupted = routeHostRuntimesToRecovery(hostPid, reason);
  console.warn(`[gateway-handoff] host ${hostPid} is gone without finishing its handoff (${reason}); ${interrupted.length} runtime(s) routed to crash recovery`);
}

/**
 * Ownership check for previous gateways, run every few seconds. Mirrors and
 * held turns must never outlive their host. On 2026-12-02 four mirrors of a
 * dead host blocked a queued restart, and every scheduled run behind it, for
 * 218 minutes. A host is released (mirrors dropped, still-running ledger
 * entries routed to crash recovery once) only when its process is gone, or,
 * on Windows, when two attempts in a row find no handoff pipe for its pid (it
 * stopped hosting, or its pid now belongs to another process). On POSIX a live
 * pid is held until it exits (see missingListenerMeansNotHosting). Neither an
 * unreadable manifest nor a slow or busy listener releases a live host. Live
 * hosts that never finished the handshake are retried and adopted once they
 * answer.
 */
export async function runGatewayHandoffHostWatch(): Promise<{ recovered: number[]; adopted: number[] }> {
  const outcome = { recovered: [] as number[], adopted: [] as number[] };
  if (hostWatchRunning || isGatewayDraining()) return outcome;
  const watched = new Set<number>([...unadoptedHosts.keys(), ...listRemoteHandoffHostPids()]);
  watched.delete(process.pid);
  if (!watched.size) return outcome;
  hostWatchRunning = true;
  const generation = watchGeneration;
  try {
    for (const hostPid of watched) {
      if (isGatewayDraining() || generation !== watchGeneration) break;
      const owner = adoptedHosts.get(hostPid);
      // A connected client already reports its host's exit (hostLost/hostDrained).
      if (owner && isActiveClientState(owner.currentState)) continue;
      if (!handoffPidAlive(hostPid)) {
        releaseGoneHost(hostPid, 'host_exited');
        outcome.recovered.push(hostPid);
        continue;
      }
      const manifest = unadoptedHosts.get(hostPid) || handoffManifestFor(hostPid);
      unadoptedHosts.set(hostPid, manifest);
      markHostUnanswered(hostPid);
      const client = new GatewayHandoffClient({
        manifest,
        adapter: createRegistryAdapter(),
        connectTimeoutMs: Math.max(1_000, Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_RETRY_TIMEOUT_MS || 3_000)),
        isPidAlive: handoffPidAlive,
        stateDir: handoffStateDir(),
      });
      watchAttempt = client;
      let answered = false;
      try {
        answered = await client.connect();
      } finally {
        if (watchAttempt === client) watchAttempt = null;
      }
      if (isGatewayDraining() || generation !== watchGeneration) {
        // Upstream hosts were retired while the attempt ran (this process
        // started handing off): the newest replacement owns them now.
        client.close();
        break;
      }
      if (answered && client.currentState === 'connected') {
        listenerMissingStrikes.delete(hostPid);
        unadoptedHosts.delete(hostPid);
        forgetHostUnanswered(hostPid);
        adoptedHosts.set(hostPid, client);
        installControlForwarder();
        console.log(`[gateway-handoff] adopted host ${hostPid} on retry`);
        outcome.adopted.push(hostPid);
        continue;
      }
      if (client.currentState === 'lost') {
        // The process exited during the attempt; hostLost already released it.
        outcome.recovered.push(hostPid);
        continue;
      }
      if (client.currentState === 'drained') continue; // hostDrained released it
      const listenerMissing = client.lastAttemptOutcome === 'listener_missing' && missingListenerMeansNotHosting();
      client.close();
      if (!listenerMissing) {
        listenerMissingStrikes.delete(hostPid);
        continue;
      }
      const strikes = (listenerMissingStrikes.get(hostPid) || 0) + 1;
      listenerMissingStrikes.set(hostPid, strikes);
      if (strikes >= LISTENER_MISSING_STRIKES_TO_RELEASE) {
        releaseGoneHost(hostPid, 'host_listener_gone');
        outcome.recovered.push(hostPid);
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
  watchGeneration += 1;
  if (hostWatchTimer) {
    clearInterval(hostWatchTimer);
    hostWatchTimer = null;
  }
  // Cancel an attempt still connecting, so it cannot adopt (and evict the
  // newest replacement's connection) after the hosts were retired.
  if (watchAttempt) {
    watchAttempt.close();
    watchAttempt = null;
  }
  for (const client of adoptedHosts.values()) client.close();
  adoptedHosts.clear();
  unadoptedHosts.clear();
  listenerMissingStrikes.clear();
  unansweredSince.clear();
  unansweredBlockReleaseLogged.clear();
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
      if (args.reason === 'background_worker_stop') {
        const runtime = getLiveRuntime(String(args.runtimeId || ''));
        const { backgroundStopBlocked } = require('../tasks/task-runner') as typeof import('../tasks/task-runner');
        if (runtime?.kind !== 'background_agent' || !runtime.taskId || backgroundStopBlocked(runtime.taskId)) {
          return { ok: false, error: 'Worker unavailable or pending approval.' };
        }
      }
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
    case 'goal_command': {
      const { runForwardedMainChatGoalCommand } = require('../routes/chat/pipeline/goal-runner') as typeof import('../routes/chat/pipeline/goal-runner');
      return { ok: true, result: { message: runForwardedMainChatGoalCommand(String(args.sessionId || ''), String(args.command || '')).message } };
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
  // This process stops being the replacement. Hand every upstream host to the
  // newest gateway: a client kept here would reconnect, evict the newest
  // replacement's connection, and keep writing that host's mirrors.
  closeAdoptedHandoffHosts();
  activeHost = host;
  suspendRuntimeProgressLeaseWrites();
  setLiveRuntimePersistenceSink({
    upsert: (runtime, eventType, extra) => host.upsertRuntime(transportSnapshot(runtime), eventType, extra),
    delete: (runtimeId, eventType, runtime, extra) => host.deleteRuntime(runtimeId, eventType, runtime ? transportSnapshot(runtime) : undefined, extra),
  });
  setSessionWriteObserver((sessionId) => host.sessionFlushed(sessionId));
  enterGatewayDrainMode((data) => host.broadcast(data as Record<string, unknown>));
  // Goals that came from an earlier gateway and did not go on here yet belong to the next one.
  const { snapshotMainChatGoal } = require('../main-chat-goals') as typeof import('../main-chat-goals');
  for (const sessionId of new Set([...waitingGoalSessions, ...Array.from(hostGoalSessions.values()).flatMap((known) => [...known])])) {
    host.broadcast({ type: 'main_chat_goal_updated', event: 'handed_over', sessionId, goal: snapshotMainChatGoal(sessionId) });
    evictSessionFromCache(sessionId);
  }
  waitingGoalSessions.clear();
  hostGoalSessions.clear();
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
  const count = process.env.PROMETHEUS_HANDOFF_SYNTHETIC_SEVEN === '1' ? 7 : 1;
  // Queued-restart e2e: a chat turn keeps the first gateway busy after queuing its own restart.
  const queuesRestart = process.env.PROMETHEUS_HANDOFF_SYNTHETIC_QUEUE_RESTART === '1';
  if (queuesRestart && process.env.PROMETHEUS_HOT_RESTART === '1') return;
  for (let index = 0; index < count; index++) startOne(index ? `-${index}` : '');
  if (queuesRestart) {
    const { queueGatewayRestart } = require('./gateway-restart-queue') as typeof import('./gateway-restart-queue');
    queueGatewayRestart({
      ctx: { reason: 'manual', timestamp: Date.now(), summary: 'queued handoff e2e' },
      requester: { sessionId: 'handoff_synthetic_fixture', reason: 'queued handoff e2e', requestedAt: Date.now() },
    });
  }
  function startOne(suffix: string): void {
  const abortSignal = { aborted: false as boolean, reason: undefined as string | undefined };
  const startedAt = Date.now();
  const runtimeId = registerLiveRuntime({
    kind: queuesRestart ? 'main_chat' : 'background_task',
    label: 'Handoff synthetic runtime (test fixture)',
    sessionId: 'handoff_synthetic_fixture' + suffix,
    taskId: 'handoff-synthetic-fixture' + suffix,
    source: 'handoff_fixture',
    recoveryPolicy: 'resume',
    abortSignal,
  });
  // Hung-host e2e: once draining, freeze this process's event loop for good
  // after N ticks, so the supervisor's drain guard has to kill it from outside.
  const hangAfterDrainTicks = Number(process.env.PROMETHEUS_HANDOFF_SYNTHETIC_HANG_AFTER_DRAIN_TICKS || 0);
  let drainingTicks = 0;
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    if (hangAfterDrainTicks > 0 && isGatewayDraining() && ++drainingTicks >= hangAfterDrainTicks) {
      console.log(`[gateway-handoff] synthetic runtime ${runtimeId}: hanging this draining gateway's event loop (test fixture)`);
      const until = Number.POSITIVE_INFINITY;
      while (Date.now() < until) { /* intentionally hung */ }
    }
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
