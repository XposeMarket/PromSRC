// src/gateway/broadcaster.ts
// WebSocket broadcast, team SSE registry, notification channels — extracted from server-v2.ts (Step 15.1, Phase 3).
// Exports: wss, broadcastWS, broadcastTeamEvent, addTeamSseClient, removeTeamSseClient,
//          sendTeamNotificationToChannels, resolveChannelsConfig,
//          isModelBusy, setModelBusy, lastMainSessionId, setLastMainSessionId,
//          TelegramChannelConfig, DiscordChannelConfig, WhatsAppChannelConfig, ChannelsConfig

import { WebSocketServer } from 'ws';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { enqueueAsyncAppend, enqueueAsyncWrite } from '../../runtime/async-file-queue';
import { getTeamNotificationTargets } from '../teams/managed-teams';
import { triggerManagerReview } from '../teams/team-manager-runner';
import { getNodeRuntimeSnapshot } from '../runtime/node-runtime';
import { getRuntimeWorkerDiagnostics } from '../process/runtime-worker-broker.js';
import { STALL_PROFILER_SAMPLING_US as DEFAULT_STALL_SAMPLING_US, StallProfiler } from '../runtime/stall-profiler';
import { canAttemptRecoveryGc, decideMemoryRecoveryAfterGc, decideActiveWorkMemoryRecovery, gcConfirmThresholdBytes, isMemoryPressureSample, runMemoryRecoveryRestart, runRecoveryGc, shouldKeepSkippingWithinGcWindow } from '../runtime/gateway-memory-recovery';
import { countLocalRunningRuntimes, listLocalRunningRuntimes } from '../live-runtime-registry';
import { listInflightHttp } from '../runtime/inflight-http';
import { buildMemoryHighWaterEvent, createMemoryHighWaterState, formatMemoryHighWaterLine, MEMORY_HIGHWATER_DEFAULT_FLOOR_BYTES, MEMORY_HIGHWATER_DEFAULT_STEP_BYTES, MEMORY_HIGHWATER_LOG_FILE, nextMemoryHighWater } from '../runtime/gateway-memory-highwater';
import { getHeapStatistics } from 'node:v8';
import { freemem } from 'node:os';

// ─── Model-Busy Guard ──────────────────────────────────────────────────────────
// Prevents cron scheduler from firing while user chat is in-flight.

function readPersistedLastMainSessionId(): string {
  try {
    const p = path.join(getConfig().getConfigDir(), 'gateway-runtime-status.json');
    if (!fs.existsSync(p)) return 'default';
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return String(parsed?.lastMainSessionId || '').trim() || 'default';
  } catch {
    return 'default';
  }
}

let _modelBusyCount = 0;
let _lastMainSessionId = readPersistedLastMainSessionId();
let _runtimeHeartbeatTimer: NodeJS.Timeout | null = null;
let _modelBusySince = 0;
let _lastHeartbeatAt = 0;
let _maxHeartbeatDriftMs = 0;
let _lastHeartbeatDriftEventAt = 0;
let _lastHeartbeatDriftEventMs = 0;
let _lastRestartableHeartbeatDriftAt = 0;
let _lastRestartableHeartbeatDriftMs = 0;
let _eventLoopStallRestartScheduled = false;
let _memoryPressureRestartScheduled = false;
let _memoryPressureConsecutiveSamples = 0;
let _memoryPressureDeferredForActiveWork = false;
let _lastMemoryRecoveryGcAt = 0;
let _lastMemoryRecoverySkippedAfterGcAt = 0;
// Set when a memory recovery restart left this process serving (aborted warm
// handoff / failed spawn). Routine recovery waits until then.
let _memoryPressureRetryAfter = 0;
// Emergency readings are confirmed with a forced GC at most this often; a heap
// that is back at the emergency line within the interval is a real emergency.
const EMERGENCY_CONFIRM_GC_MIN_INTERVAL_MS = 30_000;
let _lastEmergencyConfirmGcAt = 0;
let _lastHeartbeatCpuUsage = process.cpuUsage();
// Warm handoff: once this gateway is draining, the replacement owns the
// supervisor-facing status file, the auto-restart triggers, and the WebSocket
// clients. Broadcasts are relayed to it instead.
let _gatewayDraining = false;
let _drainBroadcastRelay: ((data: object) => void) | null = null;

export function isGatewayDraining(): boolean { return _gatewayDraining; }

export function enterGatewayDrainMode(relay: ((data: object) => void) | null): void {
  _gatewayDraining = true;
  _drainBroadcastRelay = relay;
  stopStallProfiler();
  if (_runtimeHeartbeatTimer) {
    clearInterval(_runtimeHeartbeatTimer);
    _runtimeHeartbeatTimer = null;
  }
}
const _nodeRuntime = getNodeRuntimeSnapshot();
const _eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
_eventLoopDelayMonitor.enable();

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

// A stalled main thread can strand mobile WebSockets and exceed the relay's
// response-header deadline well before the old 45s recovery threshold. Hand
// active runtimes to a replacement after the first sustained stall instead of
// leaving the public gateway unresponsive through the rest of a busy run.
const EVENT_LOOP_STALL_RESTART_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_RESTART_MS', 8_000);
const EVENT_LOOP_STALL_RESTART_MIN_UPTIME_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_RESTART_MIN_UPTIME_MS', 120_000);
const stallAutorestartEnv = String(process.env.PROMETHEUS_GATEWAY_STALL_AUTORESTART || '').trim().toLowerCase();
const EVENT_LOOP_STALL_AUTORESTART_ENABLED = !['0', 'false', 'off', 'no'].includes(stallAutorestartEnv);
const EVENT_LOOP_STALL_DIAGNOSTIC_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_DIAGNOSTIC_MS', 5_000);
// Rolling CPU profile so stall records name the code that blocked the loop.
// PROMETHEUS_GATEWAY_STALL_PROFILER=0 disables it.
const stallProfilerEnv = String(process.env.PROMETHEUS_GATEWAY_STALL_PROFILER || '').trim().toLowerCase();
const STALL_PROFILER_ENABLED = !['0', 'false', 'off', 'no'].includes(stallProfilerEnv);
const STALL_PROFILER_SAMPLING_US = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_PROFILER_INTERVAL_US', DEFAULT_STALL_SAMPLING_US);
// 0 = derive from the sampling interval (fixed sample budget per window).
const STALL_PROFILER_ROTATE_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_PROFILER_ROTATE_MS', 0);
let _stallProfiler: StallProfiler | null = null;

// Memory high-water log: one line in logs/gateway-memory-highwater.ndjson each
// time the process peak climbs a step above the last logged peak, naming what
// was running. Diagnostics only. PROMETHEUS_GATEWAY_MEMORY_HIGHWATER=0 disables.
const memoryHighWaterEnv = String(process.env.PROMETHEUS_GATEWAY_MEMORY_HIGHWATER || '').trim().toLowerCase();
const MEMORY_HIGHWATER_ENABLED = !['0', 'false', 'off', 'no'].includes(memoryHighWaterEnv);
const MEMORY_HIGHWATER_FLOOR_BYTES = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_MEMORY_HIGHWATER_FLOOR_BYTES', MEMORY_HIGHWATER_DEFAULT_FLOOR_BYTES);
const MEMORY_HIGHWATER_STEP_BYTES = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_MEMORY_HIGHWATER_STEP_BYTES', MEMORY_HIGHWATER_DEFAULT_STEP_BYTES) || MEMORY_HIGHWATER_DEFAULT_STEP_BYTES;
const MEMORY_HIGHWATER_ROTATE_BYTES = 2 * 1024 * 1024;
const _memoryHighWater = createMemoryHighWaterState();

function maybeLogMemoryHighWater(configDir: string, memory: NodeJS.MemoryUsage, now: number): void {
  if (!MEMORY_HIGHWATER_ENABLED) return;
  try {
    let maxRssBytes = 0;
    try { maxRssBytes = Math.max(0, Number(process.resourceUsage().maxRSS) || 0) * 1024; } catch {}
    const previousPeakBytes = _memoryHighWater.lastLoggedPeakBytes;
    const decision = nextMemoryHighWater({
      state: _memoryHighWater,
      rssBytes: memory.rss,
      maxRssBytes,
      floorBytes: MEMORY_HIGHWATER_FLOOR_BYTES,
      stepBytes: MEMORY_HIGHWATER_STEP_BYTES,
      now,
    });
    if (!decision.log) return;
    const event = buildMemoryHighWaterEvent({
      now,
      pid: process.pid,
      uptimeSec: process.uptime(),
      decision,
      previousPeakBytes,
      memory,
      heapLimitBytes: getHeapStatistics().heap_size_limit,
      modelBusyCount: _modelBusyCount,
      lastMainSessionId: _lastMainSessionId,
      runtimes: listLocalRunningRuntimes(),
      runtimeWorkers: getRuntimeWorkerDiagnostics(),
      inflightHttp: listInflightHttp(now),
    });
    enqueueAsyncAppend(path.join(configDir, 'logs', MEMORY_HIGHWATER_LOG_FILE), JSON.stringify(event) + '\n', undefined, MEMORY_HIGHWATER_ROTATE_BYTES);
    console.warn(formatMemoryHighWaterLine(event));
  } catch {}
}

const STALL_PROFILER_START_DELAY_MS = parseNonNegativeIntEnv('PROMETHEUS_STALL_PROFILER_START_DELAY_MS', 3_000);

function startStallProfiler(): void {
  if (!STALL_PROFILER_ENABLED || _stallProfiler || _gatewayDraining) return;
  try {
    const profiler = new StallProfiler({
      samplingIntervalUs: STALL_PROFILER_SAMPLING_US,
      rotateMs: STALL_PROFILER_ROTATE_MS || undefined,
      profileDir: path.join(getConfig().getConfigDir(), 'logs', 'stall-profiles'),
    });
    if (profiler.start()) _stallProfiler = profiler;
  } catch {}
}

function stopStallProfiler(): void {
  const profiler = _stallProfiler;
  _stallProfiler = null;
  try { profiler?.stop(); } catch {}
}

const MEMORY_PRESSURE_RSS_BYTES = parseNonNegativeIntEnv(
  'PROMETHEUS_GATEWAY_MEMORY_PRESSURE_RSS_BYTES',
  Math.floor(2.5 * 1024 * 1024 * 1024),
);
const MEMORY_RESTART_RSS_BYTES = parseNonNegativeIntEnv(
  'PROMETHEUS_GATEWAY_MEMORY_RESTART_RSS_BYTES',
  4 * 1024 * 1024 * 1024,
);
const MEMORY_RESTART_CONSECUTIVE_SAMPLES = Math.max(1, parseNonNegativeIntEnv(
  'PROMETHEUS_GATEWAY_MEMORY_RESTART_CONSECUTIVE_SAMPLES',
  3,
));
const MEMORY_RESTART_MIN_UPTIME_MS = parseNonNegativeIntEnv(
  'PROMETHEUS_GATEWAY_MEMORY_RESTART_MIN_UPTIME_MS',
  120_000,
);
const memoryAutorestartEnv = String(process.env.PROMETHEUS_GATEWAY_MEMORY_AUTORESTART || '').trim().toLowerCase();
const MEMORY_AUTORESTART_ENABLED = !['0', 'false', 'off', 'no'].includes(memoryAutorestartEnv);
const MEMORY_RESTART_RETRY_COOLDOWN_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_MEMORY_RETRY_COOLDOWN_MS', 5 * 60_000);

interface EventLoopMetrics {
  maxMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  utilization: number;
  activeMs: number;
  idleMs: number;
}

function finiteMetric(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : 0;
}

function sampleEventLoopMetrics(): EventLoopMetrics {
  const histogram = _eventLoopDelayMonitor;
  const utilization = performance.eventLoopUtilization();
  const metrics = {
    maxMs: finiteMetric(histogram.max / 1e6),
    meanMs: finiteMetric(histogram.mean / 1e6),
    p50Ms: finiteMetric(histogram.percentile(50) / 1e6),
    p95Ms: finiteMetric(histogram.percentile(95) / 1e6),
    p99Ms: finiteMetric(histogram.percentile(99) / 1e6),
    utilization: finiteMetric(utilization.utilization),
    activeMs: finiteMetric(utilization.active),
    idleMs: finiteMetric(utilization.idle),
  };
  histogram.reset();
  return metrics;
}

function appendEventLoopStallDiagnostic(
  configDir: string,
  now: number,
  heartbeatDriftMs: number,
  elapsedMs: number,
  cpuMs: number,
  cpuPercent: number,
  eventLoop: EventLoopMetrics,
  memory: NodeJS.MemoryUsage,
): void {
  if (EVENT_LOOP_STALL_DIAGNOSTIC_MS <= 0 || heartbeatDriftMs < EVENT_LOOP_STALL_DIAGNOSTIC_MS) return;
  try {
    let runtimes: any[] = [];
    try {
      const runtimePath = path.join(configDir, 'runtimes', 'active-runtimes.json');
      const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf-8'));
      runtimes = Object.values(parsed?.runtimes || {}).map((runtime: any) => ({
        id: runtime?.id,
        kind: runtime?.kind,
        status: runtime?.status,
        sessionId: runtime?.sessionId,
        taskId: runtime?.taskId,
        agentId: runtime?.agentId,
        ageMs: Number(runtime?.startedAt) > 0 ? Math.max(0, now - Number(runtime.startedAt)) : undefined,
      })).slice(0, 25);
    } catch {}
    const record = {
      timestamp: new Date(now).toISOString(),
      pid: process.pid,
      nodeRuntime: _nodeRuntime,
      heartbeatDriftMs,
      elapsedMs,
      cpuMs,
      eventLoopCpuPercent: cpuPercent,
      memory,
      eventLoop,
      memoryPressure: {
        rssBytes: memory.rss,
        thresholdBytes: MEMORY_PRESSURE_RSS_BYTES,
        high: memory.rss >= MEMORY_PRESSURE_RSS_BYTES,
      },
      modelBusy: _modelBusyCount > 0,
      modelBusyAgeMs: _modelBusySince > 0 ? now - _modelBusySince : 0,
      lastMainSessionId: _lastMainSessionId,
      runtimeWorkers: getRuntimeWorkerDiagnostics(),
      runtimes,
    };
    const stallsPath = path.join(configDir, 'gateway-event-loop-stalls.ndjson');
    const profiler = _stallProfiler;
    if (!profiler) {
      enqueueAsyncAppend(stallsPath, `${JSON.stringify(record)}\n`);
      return;
    }
    // The live profile window spans the whole stall (rotation cannot run while
    // the loop is blocked), so summarize the elapsed heartbeat interval.
    profiler.capture(elapsedMs + 1_000, `drift-${Math.round(heartbeatDriftMs / 1000)}s`, (cpuProfile) => {
      const withProfile = cpuProfile ? { ...record, cpuProfile } : { ...record, cpuProfile: null };
      enqueueAsyncAppend(stallsPath, `${JSON.stringify(withProfile)}\n`);
    });
  } catch {}
}

// Load lifecycle via require(), never a dynamic import(). Under tsx source mode
// import() from a non-entry module creates a SECOND lifecycle instance whose
// shutdown hooks were never registered, so every warm handoff aborted with
// "listener ownership hooks are not registered". require() reuses the instance
// server-v2 initialized (same pattern as server-v2.ts and voice/dispatch.ts).
function loadLifecycle(): typeof import('../lifecycle') {
  return require('../lifecycle') as typeof import('../lifecycle');
}

// gracefulRestart can return while this process keeps serving (aborted warm
// handoff, failed replacement spawn). The stall latch must never outlive that:
// a stuck latch also blocks the memory-pressure watchdog for the rest of the
// process lifetime (Nov 2026 heap-OOM crashes). It clears immediately on a
// "still serving" outcome, or after a bounded wait when no outcome proves the
// process is leaving, then a cooldown prevents a restart loop.
const EVENT_LOOP_STALL_LATCH_TIMEOUT_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_LATCH_TIMEOUT_MS', 120_000);
const EVENT_LOOP_STALL_RETRY_COOLDOWN_MS = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_RETRY_COOLDOWN_MS', 10 * 60_000);
let _eventLoopStallRestartCooldownUntil = 0;

function releaseStallLatch(scheduledAt: number, reason: string): void {
  if (!_eventLoopStallRestartScheduled) return;
  _eventLoopStallRestartScheduled = false;
  _eventLoopStallRestartCooldownUntil = Date.now() + EVENT_LOOP_STALL_RETRY_COOLDOWN_MS;
  console.warn(`[GatewayRuntime] Event-loop stall recovery did not replace this gateway (${reason}); stall and memory watchdogs re-armed.`);
  try {
    enqueueAsyncAppend(
      path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
      JSON.stringify({ timestamp: new Date().toISOString(), event: 'event_loop_stall_recovery_incomplete', reason, pid: process.pid, scheduledAt: new Date(scheduledAt).toISOString(), cooldownMs: EVENT_LOOP_STALL_RETRY_COOLDOWN_MS }) + '\n',
    );
  } catch {}
}

function expireStallLatchIfStillServing(scheduledAt: number): void {
  const timer = setTimeout(() => {
    if (_gatewayDraining) return;
    releaseStallLatch(scheduledAt, 'timeout');
  }, Math.max(1_000, EVENT_LOOP_STALL_LATCH_TIMEOUT_MS));
  (timer as any).unref?.();
}

// Below this share of one core the gateway was waiting, not working: the PC was
// overloaded or had been asleep. A restart fixes neither, and starting up on a
// starved PC stalls the replacement too (Dec 23 2026: 8 restarts, boots of up to
// 85 s). A gateway that stays unresponsive is still the supervisor's to replace.
const EVENT_LOOP_STALL_RESTART_MIN_CPU_PERCENT = parseNonNegativeIntEnv('PROMETHEUS_GATEWAY_STALL_RESTART_MIN_CPU_PERCENT', 50);

// Brain runtimes are intentionally not special here. A gateway event-loop
// stall is a process-health failure, so the normal lifecycle restart must own
// interruption and recovery for every active runtime, including Thought/Dream.
function maybeScheduleEventLoopStallRecovery(heartbeatDriftMs: number, now: number, cpuPercent: number): void {
  if (_gatewayDraining) return;
  if (!EVENT_LOOP_STALL_AUTORESTART_ENABLED) return;
  if (EVENT_LOOP_STALL_RESTART_MS <= 0) return;
  if (heartbeatDriftMs < EVENT_LOOP_STALL_RESTART_MS) return;
  if (process.uptime() * 1000 < EVENT_LOOP_STALL_RESTART_MIN_UPTIME_MS) return;
  if (_eventLoopStallRestartScheduled || _memoryPressureRestartScheduled) return;
  if (now < _eventLoopStallRestartCooldownUntil) return;
  if (cpuPercent < EVENT_LOOP_STALL_RESTART_MIN_CPU_PERCENT) {
    console.warn(`[GatewayRuntime] Event loop stalled for ${Math.round(heartbeatDriftMs / 1000)}s at ${cpuPercent}% CPU: the PC was overloaded or asleep, not restarting.`);
    try {
      enqueueAsyncAppend(
        path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
        JSON.stringify({ timestamp: new Date(now).toISOString(), event: 'event_loop_stall_recovery_skipped', reason: 'low_cpu', pid: process.pid, heartbeatDriftMs, cpuPercent, minCpuPercent: EVENT_LOOP_STALL_RESTART_MIN_CPU_PERCENT }) + '\n',
      );
    } catch {}
    return;
  }
  _eventLoopStallRestartScheduled = true;

  try {
    const recoveryEvent = {
      timestamp: new Date(now).toISOString(),
      event: 'event_loop_stall_recovery_scheduled',
      action: 'graceful_restart',
      pid: process.pid,
      nodeRuntime: _nodeRuntime,
      heartbeatDriftMs,
      thresholdMs: EVENT_LOOP_STALL_RESTART_MS,
      memory: process.memoryUsage(),
      runtimeWorkers: getRuntimeWorkerDiagnostics(),
      modelBusy: _modelBusyCount > 0,
      lastMainSessionId: _lastMainSessionId,
    };
    enqueueAsyncAppend(
      path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
      JSON.stringify(recoveryEvent) + '\n',
    );
  } catch {}

  const seconds = Math.round(heartbeatDriftMs / 1000);
  console.error(`[GatewayRuntime] Event loop stalled for ${seconds}s. Scheduling gateway recovery restart...`);
  const timer = setTimeout(async () => {
    try {
      const lifecycle = loadLifecycle();
      const outcome = await lifecycle.gracefulRestart({
        reason: 'repair',
        timestamp: now,
        previousSessionId: _lastMainSessionId,
        originChannel: _lastMainSessionId.startsWith('mobile_') || _lastMainSessionId === 'mobile_default' ? 'mobile' : 'web',
        title: 'Gateway event-loop stall recovery',
        summary: `Gateway event loop stopped responding for ${seconds}s, so Prometheus restarted itself to recover mobile/web connectivity.`,
      });
      if (lifecycle.restartLeftProcessServing(outcome)) releaseStallLatch(now, String(outcome));
      else expireStallLatchIfStillServing(now);
    } catch (err: any) {
      console.error('[GatewayRuntime] Event-loop stall recovery restart failed:', err?.message || err);
      // The lifecycle deliberately defers a restart while coordinated source
      // edits are crossing their apply barrier. Keep serving and retry on a
      // later stall; exiting here would bypass that protection entirely.
      if (String(err?.message || '').startsWith('Gateway restart deferred because')) {
        _eventLoopStallRestartScheduled = false;
        return;
      }
      process.exit(1);
    }
  }, 250);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
}

export function shouldScheduleGatewayMemoryRecovery(
  underPressure: boolean,
  consecutiveSamples: number,
  requiredSamples = MEMORY_RESTART_CONSECUTIVE_SAMPLES,
): boolean {
  return underPressure && consecutiveSamples >= Math.max(1, requiredSamples);
}

function readMemoryRecoveryDecision() {
  const memory = process.memoryUsage();
  return decideActiveWorkMemoryRecovery({
    activeWork: _modelBusyCount > 0 || countLocalRunningRuntimes() > 0,
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    freeMemoryBytes: freemem(),
    thresholdBytes: MEMORY_RESTART_RSS_BYTES,
  });
}

function maybeScheduleMemoryPressureRecovery(memory: NodeJS.MemoryUsage, now: number): void {
  if (_gatewayDraining) return;
  const previouslyDeferred = _memoryPressureDeferredForActiveWork;
  _memoryPressureDeferredForActiveWork = false;
  // RSS alone fired only at the V8 OOM point on a default 4 GB heap, so the
  // real heap limit is a first-class signal too (isMemoryPressureSample).
  if (!isMemoryPressureSample({
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    rssThresholdBytes: MEMORY_RESTART_RSS_BYTES,
  })) {
    _memoryPressureConsecutiveSamples = 0;
    return;
  }
  _memoryPressureConsecutiveSamples += 1;
  if (!MEMORY_AUTORESTART_ENABLED) return;
  if (process.uptime() * 1000 < MEMORY_RESTART_MIN_UPTIME_MS) return;
  if (!shouldScheduleGatewayMemoryRecovery(true, _memoryPressureConsecutiveSamples)) return;
  if (_memoryPressureRestartScheduled || _eventLoopStallRestartScheduled) return;
  // A recovery restart that left this process serving waits out a cooldown;
  // otherwise every sample would re-run listener release/reopen.
  if (now < _memoryPressureRetryAfter && readMemoryRecoveryDecision() !== 'restart_emergency') return;
  const gcThresholdBytes = gcConfirmThresholdBytes(MEMORY_RESTART_RSS_BYTES, getHeapStatistics().heap_size_limit);
  // High RSS/heap under allocation churn is often uncollected garbage, not
  // live memory. Confirm with one full GC (throttled) before interrupting
  // every running turn and agent with a recycle. Inside the throttle window
  // after a GC-confirmed skip, a pre-GC reading cannot disprove that GC, so
  // keep skipping; only an emergency that survives a forced GC (below)
  // recycles early. A real leak recycles at the next GC.
  const withinConfirmedSkipWindow = shouldKeepSkippingWithinGcWindow({
    now,
    lastGcAt: _lastMemoryRecoveryGcAt,
    lastSkipAt: _lastMemoryRecoverySkippedAfterGcAt,
  });
  if (withinConfirmedSkipWindow && readMemoryRecoveryDecision() !== 'restart_emergency') {
    _memoryPressureConsecutiveSamples = 0;
    return;
  }
  let gcRanThisTick = false;
  if (canAttemptRecoveryGc(_lastMemoryRecoveryGcAt, now)) {
    _lastMemoryRecoveryGcAt = now;
    const gcResult = runRecoveryGc();
    gcRanThisTick = gcResult.gcRan;
    // The forced GC pause is intentional; don't let it read as a heartbeat stall.
    _lastHeartbeatAt = Date.now();
    if (decideMemoryRecoveryAfterGc({ ...gcResult, thresholdBytes: gcThresholdBytes }) === 'skip_after_gc'
      && readMemoryRecoveryDecision() !== 'restart_emergency') {
      _lastMemoryRecoverySkippedAfterGcAt = now;
      _memoryPressureConsecutiveSamples = 0;
      try {
        enqueueAsyncAppend(
          path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
          JSON.stringify({
            timestamp: new Date(now).toISOString(),
            event: 'memory_pressure_recovery_skipped_after_gc',
            pid: process.pid,
            memory,
            postGcHeapUsedBytes: gcResult.postGcHeapUsedBytes,
            postGcRssBytes: gcResult.postGcRssBytes,
            gcMs: gcResult.gcMs,
            thresholdBytes: gcThresholdBytes,
          }) + '\n',
        );
      } catch {}
      console.warn(`[GatewayRuntime] RSS was high but a full GC brought the heap to ${Math.round((gcResult.postGcHeapUsedBytes || 0) / 1048576)} MB; skipping memory-pressure recycle.`);
      return;
    }
  }
  let decision = readMemoryRecoveryDecision();
  if (decision === 'restart_emergency' && !gcRanThisTick
    && now - _lastEmergencyConfirmGcAt >= EMERGENCY_CONFIRM_GC_MIN_INTERVAL_MS) {
    _lastEmergencyConfirmGcAt = now;
    // Emergency readings are pre-GC and cold-recycle active work. Confirm with
    // one forced GC first (the 5 min throttle limits routine GCs, not this).
    runRecoveryGc();
    _lastHeartbeatAt = Date.now();
    decision = readMemoryRecoveryDecision();
    if (decision !== 'restart_emergency' && withinConfirmedSkipWindow) {
      _memoryPressureConsecutiveSamples = 0;
      return;
    }
  }
  if (decision === 'defer_active_work') {
    _memoryPressureDeferredForActiveWork = true;
    if (!previouslyDeferred) console.warn('[GatewayRuntime] Deferring routine memory recovery until active work finishes. Emergency limits remain enforced.');
    return;
  }
  _memoryPressureRestartScheduled = true;

  const rssGb = Math.round((memory.rss / (1024 * 1024 * 1024)) * 100) / 100;
  try {
    enqueueAsyncAppend(
      path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        event: 'memory_pressure_recovery_scheduled',
        action: 'graceful_restart',
        decision,
        pid: process.pid,
        nodeRuntime: _nodeRuntime,
        memory,
        thresholdBytes: MEMORY_RESTART_RSS_BYTES,
        consecutiveSamples: _memoryPressureConsecutiveSamples,
        runtimeWorkers: getRuntimeWorkerDiagnostics(),
        modelBusy: _modelBusyCount > 0,
        lastMainSessionId: _lastMainSessionId,
      }) + '\n',
    );
  } catch {}

  console.warn(`[GatewayRuntime] RSS remained at ${rssGb} GB. Scheduling ${decision} memory recovery...`);
  const timer = setTimeout(async () => {
    try {
      if (_gatewayDraining) { _memoryPressureRestartScheduled = false; return; }
      const result = await runMemoryRecoveryRestart(readMemoryRecoveryDecision, async () => {
        const lifecycle = loadLifecycle();
        return async (handoffPolicy) => {
          if (_gatewayDraining) return;
          const restartWith = (policy: typeof handoffPolicy, summary: string) => lifecycle.gracefulRestart({
            reason: 'repair',
            timestamp: Date.now(),
            previousSessionId: _lastMainSessionId,
            originChannel: _lastMainSessionId.startsWith('mobile_') || _lastMainSessionId === 'mobile_default' ? 'mobile' : 'web',
            title: 'Gateway memory-pressure recovery',
            summary,
            handoffPolicy: policy,
          });
          let outcome = await restartWith(handoffPolicy, handoffPolicy === 'never'
            ? 'Emergency memory exhaustion required checkpointing active work and recycling the gateway.'
            : 'Routine memory recovery waited for active work to finish before restarting.');
          // Idle and the warm handoff did not take effect: nothing is running,
          // so one cold restart loses nothing and actually frees the memory.
          if (outcome === 'handoff_aborted' && handoffPolicy !== 'never'
            && !_gatewayDraining && readMemoryRecoveryDecision() === 'restart_idle') {
            console.warn(`[GatewayRuntime] Warm memory recovery did not replace this gateway (${String(outcome)}); no active work, so recycling cold.`);
            outcome = await restartWith('never', 'Routine memory recovery: the warm handoff did not take effect and no work was running, so the gateway was recycled cold.');
          }
          // Same stuck-latch class as the stall watchdog: a restart that leaves
          // this process serving must re-arm the memory watchdog (with cooldown).
          if (lifecycle.restartLeftProcessServing?.(outcome)) {
            _memoryPressureRestartScheduled = false;
            _memoryPressureConsecutiveSamples = 0;
            _memoryPressureRetryAfter = Date.now() + MEMORY_RESTART_RETRY_COOLDOWN_MS;
            console.warn(`[GatewayRuntime] Memory recovery restart did not replace this gateway (${String(outcome)}); retrying after ${Math.round(MEMORY_RESTART_RETRY_COOLDOWN_MS / 1000)}s unless memory becomes an emergency.`);
            try {
              enqueueAsyncAppend(
                path.join(getConfig().getConfigDir(), 'gateway-recovery-events.ndjson'),
                JSON.stringify({ timestamp: new Date().toISOString(), event: 'memory_pressure_recovery_incomplete', reason: String(outcome), pid: process.pid, retryAfterMs: MEMORY_RESTART_RETRY_COOLDOWN_MS }) + '\n',
              );
            } catch {}
          }
        };
      });
      if (result === 'defer_active_work') {
        _memoryPressureRestartScheduled = false;
        _memoryPressureDeferredForActiveWork = true;
      }
    } catch (err: any) {
      console.error('[GatewayRuntime] Memory-pressure recovery restart failed:', err?.message || err);
      if (_gatewayDraining || readMemoryRecoveryDecision() !== 'restart_emergency'
        || String(err?.message || '').startsWith('Gateway restart deferred because')) {
        _memoryPressureRestartScheduled = false;
        return;
      }
      process.exit(1);
    }
  }, 250);
  timer.unref?.();
}

function writeRuntimeStatus(reason = 'heartbeat'): void {
  if (_gatewayDraining) return;
  try {
    const now = Date.now();
    const expectedIntervalMs = 5000;
    const elapsedMs = _lastHeartbeatAt > 0 ? Math.max(0, now - _lastHeartbeatAt) : expectedIntervalMs;
    const heartbeatDriftMs = _lastHeartbeatAt > 0
      ? Math.max(0, elapsedMs - expectedIntervalMs)
      : 0;
    _maxHeartbeatDriftMs = Math.max(_maxHeartbeatDriftMs, heartbeatDriftMs);
    if (heartbeatDriftMs >= 1000) {
      _lastHeartbeatDriftEventAt = now;
      _lastHeartbeatDriftEventMs = heartbeatDriftMs;
    }
    if (EVENT_LOOP_STALL_RESTART_MS > 0 && heartbeatDriftMs >= EVENT_LOOP_STALL_RESTART_MS) {
      _lastRestartableHeartbeatDriftAt = now;
      _lastRestartableHeartbeatDriftMs = heartbeatDriftMs;
    }
    const configDir = getConfig().getConfigDir();
    const memory = process.memoryUsage();
    const eventLoop = sampleEventLoopMetrics();
    const cpu = process.cpuUsage(_lastHeartbeatCpuUsage);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    const cpuPercent = elapsedMs > 0 ? Math.round((cpuMs / elapsedMs) * 10_000) / 100 : 0;
    appendEventLoopStallDiagnostic(configDir, now, heartbeatDriftMs, elapsedMs, cpuMs, cpuPercent, eventLoop, memory);
    maybeLogMemoryHighWater(configDir, memory, now);
    _lastHeartbeatCpuUsage = process.cpuUsage();
    _lastHeartbeatAt = now;
    enqueueAsyncWrite(path.join(configDir, 'gateway-runtime-status.json'), JSON.stringify({
      pid: process.pid,
      processStartedAt: _nodeRuntime.processStartedAt,
      nodeVersion: _nodeRuntime.nodeVersion,
      nodeExecPath: _nodeRuntime.execPath,
      platform: _nodeRuntime.platform,
      arch: _nodeRuntime.arch,
      electronRunAsNode: _nodeRuntime.electronRunAsNode,
      nodeRuntime: _nodeRuntime,
      timestamp: now,
      reason,
      modelBusy: _modelBusyCount > 0,
      modelBusyCount: _modelBusyCount,
      modelBusySince: _modelBusySince || undefined,
      modelBusyAgeMs: _modelBusyCount > 0 && _modelBusySince > 0 ? now - _modelBusySince : 0,
      lastMainSessionId: _lastMainSessionId,
      heartbeatDriftMs,
      maxHeartbeatDriftMs: _maxHeartbeatDriftMs,
      lastHeartbeatDriftAt: _lastHeartbeatDriftEventAt || undefined,
      lastHeartbeatDriftMs: _lastHeartbeatDriftEventMs || 0,
      lastRestartableHeartbeatDriftAt: _lastRestartableHeartbeatDriftAt || undefined,
      lastRestartableHeartbeatDriftMs: _lastRestartableHeartbeatDriftMs || 0,
      eventLoopStallRestartThresholdMs: EVENT_LOOP_STALL_RESTART_MS,
      eventLoopStallAutoRestartEnabled: EVENT_LOOP_STALL_AUTORESTART_ENABLED,
      eventLoopStallRestartScheduled: _eventLoopStallRestartScheduled,
      memoryRestartThresholdBytes: MEMORY_RESTART_RSS_BYTES,
      memoryRestartConsecutiveSamplesRequired: MEMORY_RESTART_CONSECUTIVE_SAMPLES,
      memoryPressureConsecutiveSamples: _memoryPressureConsecutiveSamples,
      memoryAutoRestartEnabled: MEMORY_AUTORESTART_ENABLED,
      memoryPressureRestartScheduled: _memoryPressureRestartScheduled,
      memoryPressureDeferredForActiveWork: _memoryPressureDeferredForActiveWork,
      eventLoop,
      memoryPressure: {
        rssBytes: memory.rss,
        thresholdBytes: MEMORY_PRESSURE_RSS_BYTES,
        high: memory.rss >= MEMORY_PRESSURE_RSS_BYTES,
      },
      memory: {
        rss: memory.rss,
        heapTotal: memory.heapTotal,
        heapUsed: memory.heapUsed,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
      },
      runtimeWorkers: getRuntimeWorkerDiagnostics(),
    }));
    maybeScheduleMemoryPressureRecovery(memory, now);
    maybeScheduleEventLoopStallRecovery(heartbeatDriftMs, now, cpuPercent);
  } catch {}
}

export function isModelBusy(): boolean { return _modelBusyCount > 0; }
export function setModelBusy(v: boolean): void {
  const wasBusy = _modelBusyCount > 0;
  _modelBusyCount = v ? _modelBusyCount + 1 : Math.max(0, _modelBusyCount - 1);
  const isBusyNow = _modelBusyCount > 0;
  if (!wasBusy && isBusyNow) _modelBusySince = Date.now();
  if (!isBusyNow) _modelBusySince = 0;
  writeRuntimeStatus(_modelBusyCount > 0 ? 'model_busy' : 'model_idle');
}
export function getLastMainSessionId(): string { return _lastMainSessionId; }
export function setLastMainSessionId(v: string): void {
  _lastMainSessionId = v;
  writeRuntimeStatus('session_activity');
}
export function startRuntimeHeartbeat(): void {
  if (_runtimeHeartbeatTimer) return;
  writeRuntimeStatus('startup');
  // Starting the inspector sampler costs ~0.1 s of main thread; start it once the
  // listener is up instead of on the startup critical path. Heartbeat drift and
  // stall detection run from the first heartbeat as before.
  const stallProfilerTimer = setTimeout(startStallProfiler, STALL_PROFILER_START_DELAY_MS);
  if (typeof (stallProfilerTimer as any).unref === 'function') (stallProfilerTimer as any).unref();
  _runtimeHeartbeatTimer = setInterval(() => writeRuntimeStatus('heartbeat'), 5000);
  if (typeof (_runtimeHeartbeatTimer as any).unref === 'function') (_runtimeHeartbeatTimer as any).unref();
}

// ─── Telegram ↔ Session Bridge ─────────────────────────────────────────────────
// Maps a Telegram userId to the session that last communicated outbound to them.
// When the user replies on Telegram, we route through this linked session so
// the AI sees the full conversation history (web UI, cron, task — whatever sent
// the Telegram message). The link updates every time send_telegram fires from
// a new session, so Telegram always continues the most recent conversation.

const _telegramSessionBridge = new Map<number, string>(); // telegramUserId → sessionId
const _sessionChannelHints = new Map<string, SessionChannelHint & { timestamp: number }>();

/** Record that `sessionId` just sent an outbound Telegram message to `telegramUserId`. */
export function linkTelegramSession(telegramUserId: number, sessionId: string): void {
  _telegramSessionBridge.set(telegramUserId, sessionId);
  console.log(`[TelegramBridge] Linked user ${telegramUserId} → session ${sessionId}`);
}

/** Get the linked session for an inbound Telegram message, or null if none. */
export function getLinkedSession(telegramUserId: number): string | null {
  return _telegramSessionBridge.get(telegramUserId) || null;
}

/** Clear the bridge for a user (e.g. on /clear). */
export function unlinkTelegramSession(telegramUserId: number): void {
  _telegramSessionBridge.delete(telegramUserId);
}

export type SessionChannelHint = {
  channel: 'terminal' | 'telegram' | 'web' | 'mobile' | 'discord' | 'whatsapp';
  chatId?: number;
  userId?: number;
  timestamp?: number;
};

export function setSessionChannelHint(
  sessionId: string,
  hint: SessionChannelHint,
): void {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  _sessionChannelHints.set(sid, {
    channel: hint.channel,
    chatId: Number.isFinite(Number(hint.chatId)) ? Number(hint.chatId) : undefined,
    userId: Number.isFinite(Number(hint.userId)) ? Number(hint.userId) : undefined,
    timestamp: Number.isFinite(Number(hint.timestamp)) ? Number(hint.timestamp) : Date.now(),
  });
}

export function getSessionChannelHint(sessionId: string): (SessionChannelHint & { timestamp: number }) | null {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return _sessionChannelHints.get(sid) || null;
}

// ─── WebSocket Broadcast ───────────────────────────────────────────────────────

export let wss: WebSocketServer | undefined;
const wssInstances = new Set<WebSocketServer>();
export function setWss(instance: WebSocketServer): void {
  wss = instance;
  wssInstances.add(instance);
  instance.on('close', () => wssInstances.delete(instance));
}

export function getWebSocketClientCount(): number {
  let count = 0;
  wssInstances.forEach((server) => {
    server.clients.forEach((client: any) => {
      if (client.readyState === 1) count += 1;
    });
  });
  return count;
}

// A missing focus declaration is intentionally legacy: those connections see
// every frame, including raw provider internals. New clients opt in explicitly.
const FOCUS_FILTERED_STREAM_EVENTS: ReadonlySet<string> = new Set([
  'token', 'thinking_delta', 'reasoning_summary_delta', 'model_stream_event',
  'process_run_output', 'background_wait', 'heartbeat', 'tool_progress',
]);
const SNAPSHOT_TEXT_LIMIT = 512 * 1024;
type InFlightStream = {
  sessionId: string; turnId: string; seq: number; text: string; thinking: string;
  tools: Array<{ type: string; data: any; seq: number }>; summary: string; lastEventAt: number;
};
const inFlightStreams = new Map<string, InFlightStream>();

function rememberStreamFrame(data: any): void {
  if (data?.type !== 'main_chat_stream_event') return;
  const sessionId = String(data.sessionId || '').trim();
  const turnId = String(data.streamId || '').trim();
  if (!sessionId || !turnId) return;
  const event = String(data.event || '');
  if (event === 'done' || event === 'error') {
    inFlightStreams.delete(sessionId);
    return;
  }
  let stream = inFlightStreams.get(sessionId);
  if (!stream || stream.turnId !== turnId) {
    stream = { sessionId, turnId, seq: 0, text: '', thinking: '', tools: [], summary: '', lastEventAt: 0 };
    inFlightStreams.set(sessionId, stream);
  }
  stream.seq = Math.max(stream.seq, Number(data.seq || 0));
  stream.lastEventAt = Number(data.at || Date.now());
  const payload = data.data || {};
  if (event === 'token' && stream.text.length < SNAPSHOT_TEXT_LIMIT)
    stream.text += String(payload.text || '').slice(0, SNAPSHOT_TEXT_LIMIT - stream.text.length);
  if (event === 'thinking_delta' && stream.thinking.length < SNAPSHOT_TEXT_LIMIT)
    stream.thinking += String(payload.thinking || payload.text || '').slice(0, SNAPSHOT_TEXT_LIMIT - stream.thinking.length);
  if (event === 'reasoning_summary_delta') stream.summary = (stream.summary + String(payload.text || payload.summary || '')).slice(-8192);
  // The snapshot summary is the CURRENT live narration segment only. Letting it
  // accumulate across tool boundaries made a focus switch paint every
  // commentary segment of the turn as one merged paragraph under the trace.
  if (event === 'tool_call' || event === 'tool_result' || event === 'token') stream.summary = '';
  if (['tool_call', 'tool_result', 'tool_progress', 'progress_state', 'process_run_output', 'model_stream_event', 'info', 'ui_preflight'].includes(event)) {
    const tool = event === 'model_stream_event' ? String(payload.event?.type || '') : event;
    if (event !== 'model_stream_event' || tool === 'tool_call_start' || tool === 'tool_call_done') {
      // Keep current process/tool rows without retaining unbounded tool output.
      const bounded = event === 'progress_state'
        ? { source: payload.source, activeIndex: payload.activeIndex,
            items: Array.isArray(payload.items) ? payload.items.slice(0, 32).map((item: any) => ({
              id: String(item?.id || '').slice(0, 80), text: String(item?.text || '').slice(0, 120),
              status: String(item?.status || '').slice(0, 32),
            })) : [] }
        : { action: String(payload.action || '').slice(0, 120), name: String(payload.name || '').slice(0, 120),
            // Lets a fresh client pair each result with its call row.
            callId: String(payload.toolCallId || payload.tool_call_id || payload.callId || '').slice(0, 160),
            stepNum: Number.isFinite(Number(payload.stepNum)) ? Number(payload.stepNum) : undefined,
            message: String(payload.message || '').slice(0, 1024), result: String(payload.result || '').slice(0, 1024),
            status: String(payload.status || '').slice(0, 120),
            event: event === 'model_stream_event' ? {
              type: tool, name: String(payload.event?.name || '').slice(0, 120),
            } : undefined };
      stream.tools.push({ type: event, data: bounded, seq: Number(data.seq || 0) });
      if (stream.tools.length > 64) stream.tools.shift();
    }
  }
}

export function setWsClientStreamFocus(client: any, sessionIds: unknown, requestSnapshot = false): void {
  if (!client) return;
  const ids = Array.isArray(sessionIds)
    ? sessionIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 32)
    : [];
  const previous: Set<string> | undefined = client.__pmStreamFocus;
  client.__pmStreamFocus = new Set(ids);
  for (const sessionId of ids) {
    if (previous?.has(sessionId) && !requestSnapshot) continue;
    const stream = inFlightStreams.get(sessionId);
    if (!stream || client.readyState !== 1) continue;
    try { client.send(JSON.stringify({
      type: 'session_stream_snapshot', sessionId, turnId: stream.turnId,
      streamId: stream.turnId, seq: stream.seq, text: stream.text,
      thinking: stream.thinking, summary: stream.summary, tools: stream.tools, lastEventAt: stream.lastEventAt,
    })); } catch {}
  }
}

function isBackgroundProgressFrame(frame: any): boolean {
  return ['token', 'thinking', 'thinking_delta', 'reasoning_delta', 'reasoning_summary_delta',
    'tool_progress', 'process_run_output', 'heartbeat', 'info', 'model_stream_event'].includes(
      String(frame?.eventType || frame?.event || '').toLowerCase());
}

export function isUnfocusedProgressFrame(frame: any, focus: ReadonlySet<string> | undefined): boolean {
  const sid = String(frame?.sessionId || frame?.run?.sessionId || '').trim();
  if (!focus || !sid || focus.has(sid)) return false;
  if (frame?.type === 'main_chat_stream_event') {
    return FOCUS_FILTERED_STREAM_EVENTS.has(String(frame.event || ''))
      && !['tool_call_start', 'tool_call_done'].includes(String(frame?.data?.event?.type || ''));
  }
  if (frame?.type === 'process_run_output') return true;
  if (frame?.type === 'bg_agent_event') return isBackgroundProgressFrame(frame);
  return false;
}

/**
 * Needs-you change feed. Fingerprints the /api/needs-you item ids and pushes
 * `needs_you_changed` over the existing /ws broadcast when the set changes.
 * The desktop Tasks page and the mobile app both re-fetch on this event.
 */
let needsYouFingerprint: string | null = null;
export function notifyNeedsYouChanged(fingerprint: string): void {
  if (fingerprint === needsYouFingerprint) return;
  needsYouFingerprint = fingerprint;
  broadcastWS({ type: 'needs_you_changed', timestamp: Date.now() });
}

export function broadcastWS(data: object): void {
  if (_drainBroadcastRelay) {
    try { _drainBroadcastRelay(data); } catch {}
  }
  const frame: any = data;
  rememberStreamFrame(frame);
  // Don't serialize progress when every opted-in listener filters it out.
  let msg: string | undefined;
  wssInstances.forEach((server) => {
    server.clients.forEach((client: any) => {
      if (client.readyState !== 1) return;
      const focus: Set<string> | undefined = client.__pmStreamFocus;
      const sid = String(frame?.sessionId || frame?.run?.sessionId || '');
      if (isUnfocusedProgressFrame(frame, focus)) {
        const now = Date.now();
        const activity: Map<string, number> = client.__pmSessionActivityAt || (client.__pmSessionActivityAt = new Map());
        if (now - (activity.get(sid) || 0) < 1000) return;
        activity.set(sid, now);
        if (activity.size > 256) {
          const oldest = activity.keys().next();
          if (!oldest.done) activity.delete(oldest.value);
        }
        const summary = JSON.stringify({ type: 'session_activity', sessionId: sid,
          state: frame?.type === 'process_run_output' || frame?.type === 'bg_agent_event'
            || ['tool_progress', 'process_run_output', 'model_stream_event'].includes(String(frame.event)) ? 'tool' : 'streaming',
          lastEventAt: now, preview: String(frame?.message || frame?.text || frame?.data?.text || frame?.data?.message || '').slice(0, 120) });
        try { if (Number(client.bufferedAmount || 0) < 1024 * 1024) client.send(summary); } catch {}
        return;
      }
      try {
        const buffered = Number(client.bufferedAmount || 0);
        if (buffered > 5 * 1024 * 1024) {
          try { client.terminate?.(); } catch {}
          return;
        }
        // Completion/exit/error and structural frames are not disposable.
        if (buffered > 1024 * 1024 && (
          frame?.type === 'process_run_output'
          || frame?.type === 'main_chat_stream_event' && FOCUS_FILTERED_STREAM_EVENTS.has(String(frame.event || ''))
          || frame?.type === 'bg_agent_event' && isBackgroundProgressFrame(frame)
        )) return;
        client.send(msg ??= JSON.stringify(data));
      } catch {}
    });
  });
}

// ─── Channel Config Types & Resolution ────────────────────────────────────────

export type TelegramChannelConfig = {
  enabled: boolean;
  botToken: string;
  allowedUserIds: number[];
  streamMode: 'full' | 'partial';
  personas: Record<string, TelegramPersonaConfig>;
  teamRooms: Record<string, TelegramTeamRoomConfig>;
  completionNotifications: ChannelCompletionNotificationConfig;
};

export type TelegramPersonaConfig = {
  enabled: boolean;
  agentId: string;
  botToken: string;
  managedBotUserId?: number;
  botUsername?: string;
  allowedUserIds: number[];
  groupChatIds: number[];
  requireMentionInGroups: boolean;
  streamMode: 'full' | 'partial';
};

export type TelegramTeamRoomConfig = {
  enabled: boolean;
  teamId: string;
  chatId: number;
  topicId?: number;
  title?: string;
  usePersonaIdentities: boolean;
};

export type DiscordChannelConfig = {
  enabled: boolean;
  botToken: string;
  applicationId: string;
  guildId: string;
  channelId: string;
  webhookUrl: string;
  completionNotifications: ChannelCompletionNotificationConfig;
};

export type WhatsAppChannelConfig = {
  enabled: boolean;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  verifyToken: string;
  webhookSecret: string;
  testRecipient: string;
  completionNotifications: ChannelCompletionNotificationConfig;
};

export type ChannelsConfig = {
  telegram: TelegramChannelConfig;
  discord: DiscordChannelConfig;
  whatsapp: WhatsAppChannelConfig;
};

export type ChannelCompletionNotificationConfig = {
  enabled: boolean;
  desktop: boolean;
  mobile: boolean;
  includeSummary: boolean;
  includeLink: boolean;
  summaryMaxChars: number;
};

function resolveToken(raw: string | undefined): string {
  if (!raw) return '';
  return getConfig().resolveSecret(raw) || '';
}

export function normalizeCompletionNotificationConfig(raw: any): ChannelCompletionNotificationConfig {
  const maxChars = Number(raw?.summaryMaxChars);
  return {
    enabled: raw?.enabled === true,
    desktop: raw?.desktop === true,
    mobile: raw?.mobile === true,
    includeSummary: raw?.includeSummary !== false,
    includeLink: raw?.includeLink === true,
    summaryMaxChars: Number.isFinite(maxChars) ? Math.max(80, Math.min(1200, Math.floor(maxChars))) : 420,
  };
}

export function normalizeTelegramConfig(raw: any): TelegramChannelConfig {
  const personas: Record<string, TelegramPersonaConfig> = {};
  const rawPersonas = raw?.personas && typeof raw.personas === 'object' ? raw.personas : {};
  for (const [key, value] of Object.entries(rawPersonas)) {
    const accountId = String(key || '').trim();
    if (!accountId) continue;
    const persona = value as any;
    personas[accountId] = {
      enabled: persona?.enabled !== false,
      agentId: String(persona?.agentId || accountId).trim(),
      botToken: resolveToken(persona?.botToken),
      managedBotUserId: Number.isFinite(Number(persona?.managedBotUserId)) && Number(persona?.managedBotUserId) > 0
        ? Number(persona?.managedBotUserId)
        : undefined,
      botUsername: String(persona?.botUsername || '').replace(/^@/, '').trim() || undefined,
      allowedUserIds: Array.isArray(persona?.allowedUserIds)
        ? persona.allowedUserIds.map(Number).filter((n: number) => Number.isFinite(n) && n > 0)
        : [],
      groupChatIds: Array.isArray(persona?.groupChatIds)
        ? persona.groupChatIds.map(Number).filter((n: number) => Number.isFinite(n) && n !== 0)
        : [],
      requireMentionInGroups: persona?.requireMentionInGroups !== false,
      streamMode: persona?.streamMode === 'partial' ? 'partial' : 'full',
    };
  }

  const teamRooms: Record<string, TelegramTeamRoomConfig> = {};
  const rawTeamRooms = raw?.teamRooms && typeof raw.teamRooms === 'object' ? raw.teamRooms : {};
  for (const [key, value] of Object.entries(rawTeamRooms)) {
    const room = value as any;
    const chatId = Number(room?.chatId ?? key);
    if (!Number.isFinite(chatId) || chatId === 0) continue;
    const topicId = Number(room?.topicId);
    const normalizedKey = Number.isFinite(topicId) && topicId > 0 ? `${chatId}:topic:${topicId}` : String(chatId);
    teamRooms[normalizedKey] = {
      enabled: room?.enabled !== false,
      teamId: String(room?.teamId || '').trim(),
      chatId,
      topicId: Number.isFinite(topicId) && topicId > 0 ? topicId : undefined,
      title: String(room?.title || '').trim() || undefined,
      usePersonaIdentities: room?.usePersonaIdentities !== false,
    };
  }

  return {
    enabled: raw?.enabled === true,
    botToken: resolveToken(raw?.botToken),
    allowedUserIds: Array.isArray(raw?.allowedUserIds) ? raw.allowedUserIds.map(Number).filter((n: number) => Number.isFinite(n) && n > 0) : [],
    streamMode: raw?.streamMode === 'partial' ? 'partial' : 'full',
    personas,
    teamRooms,
    completionNotifications: normalizeCompletionNotificationConfig(raw?.completionNotifications),
  };
}

export function normalizeDiscordConfig(raw: any): DiscordChannelConfig {
  return {
    enabled: raw?.enabled === true,
    botToken: resolveToken(raw?.botToken),
    applicationId: String(raw?.applicationId || ''),
    guildId: String(raw?.guildId || ''),
    channelId: String(raw?.channelId || ''),
    webhookUrl: resolveToken(raw?.webhookUrl) || String(raw?.webhookUrl || ''),
    completionNotifications: normalizeCompletionNotificationConfig(raw?.completionNotifications),
  };
}

export function normalizeWhatsAppConfig(raw: any): WhatsAppChannelConfig {
  return {
    enabled: raw?.enabled === true,
    accessToken: resolveToken(raw?.accessToken),
    phoneNumberId: String(raw?.phoneNumberId || ''),
    businessAccountId: String(raw?.businessAccountId || ''),
    verifyToken: resolveToken(raw?.verifyToken) || String(raw?.verifyToken || ''),
    webhookSecret: resolveToken(raw?.webhookSecret) || String(raw?.webhookSecret || ''),
    testRecipient: String(raw?.testRecipient || ''),
    completionNotifications: normalizeCompletionNotificationConfig(raw?.completionNotifications),
  };
}

export function resolveChannelsConfig(): ChannelsConfig {
  const cfg = getConfig().getConfig() as any;
  const channels = cfg.channels || {};
  const legacyTelegram = cfg.telegram || {};
  return {
    telegram: normalizeTelegramConfig({ ...(channels.telegram || {}), ...legacyTelegram }),
    discord: normalizeDiscordConfig(channels.discord || {}),
    whatsapp: normalizeWhatsAppConfig(channels.whatsapp || {}),
  };
}

// ─── Notification Senders ─────────────────────────────────────────────────────

export async function sendDiscordNotification(text: string): Promise<void> {
  const dc = resolveChannelsConfig().discord;
  if (!dc.enabled) return;
  const content = String(text || '').trim();
  if (!content) return;

  if (dc.webhookUrl) {
    try {
      await fetch(dc.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: content.slice(0, 1800) }),
      });
    } catch {}
    return;
  }

  if (!dc.botToken || !dc.channelId) return;
  try {
    await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(dc.channelId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${dc.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: content.slice(0, 1800) }),
    });
  } catch {}
}

export async function sendWhatsAppNotification(text: string): Promise<void> {
  const wa = resolveChannelsConfig().whatsapp;
  if (!wa.enabled) return;
  if (!wa.accessToken || !wa.phoneNumberId || !wa.testRecipient) return;
  const body = String(text || '').trim();
  if (!body) return;

  try {
    await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(wa.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wa.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: wa.testRecipient,
        type: 'text',
        text: { body: body.slice(0, 900) },
      }),
    });
  } catch {}
}

// telegramChannel is a server-v2 singleton — injected at init time
let _telegramChannel: any = null;
export function setTelegramChannelForBroadcaster(tc: any): void { _telegramChannel = tc; }

export async function sendTelegramNotification(text: string): Promise<void> {
  const content = String(text || '').trim();
  if (!content) return;
  await _telegramChannel?.sendToAllowed(content);
}

/** Team events are previews of work in progress, so they stay text only. `finished` replies also upload embeds. */
export function sendTeamNotificationToChannels(text: string, teamId?: string, finished = false): void {
  const content = String(text || '').trim();
  if (!content) return;
  const targets = teamId ? getTeamNotificationTargets(teamId, 'telegram') : [];
  if (targets.length > 0) {
    for (const t of targets) {
      const chatId = Number(String(t.peerId || '').trim());
      if (Number.isFinite(chatId) && chatId > 0) {
        _telegramChannel?.sendMessage(chatId, content).catch(() => {});
      }
    }
  } else if (finished) {
    _telegramChannel?.sendToAllowed(content).catch(() => {});
  } else {
    _telegramChannel?.sendTextWithReceipt(null, content).catch(() => {});
  }
  sendDiscordNotification(content).catch(() => {});
  sendWhatsAppNotification(content).catch(() => {});
}

// ─── Team SSE Client Registry ─────────────────────────────────────────────────

const teamSseClients = new Map<string, Set<(data: object) => void>>();
let _teamEventMirror: ((data: object) => void | Promise<void>) | null = null;

export function setTeamEventMirror(fn: ((data: object) => void | Promise<void>) | null): void {
  _teamEventMirror = fn;
}

export function addTeamSseClient(teamId: string, send: (data: object) => void): void {
  if (!teamSseClients.has(teamId)) teamSseClients.set(teamId, new Set());
  teamSseClients.get(teamId)!.add(send);
}

export function removeTeamSseClient(teamId: string, send: (data: object) => void): void {
  teamSseClients.get(teamId)?.delete(send);
}

function formatTeamEventNotification(data: any): string | null {
  if (!data || typeof data !== 'object') return null;
  const type = String((data as any).type || '').trim();
  const teamName = String((data as any).teamName || '').trim();
  const teamId = String((data as any).teamId || '').trim();

  if (type === 'team_created') {
    const members = Array.isArray((data as any).subagentIds) ? (data as any).subagentIds.join(', ') : '';
    return `👥 Team created: ${teamName || teamId}${members ? `\nMembers: ${members}` : ''}`;
  }
  if (type === 'team_deleted') return `🗑️ Team deleted: ${teamName || teamId}`;
  if (type === 'team_updated') return `🛠️ Team updated: ${teamName || teamId}`;
  if (type === 'team_manager_review_done') {
    const proposed = Number((data as any).changesProposed || 0);
    const applied = Number((data as any).changesAutoApplied || 0);
    return `🧠 Team review complete: ${teamName || teamId}\nChanges proposed: ${proposed}, auto-applied: ${applied}`;
  }
  if (type === 'team_dispatch_complete') {
    const agentId = String((data as any).agentId || '').trim();
    const success = (data as any).success === true;
    const preview = String((data as any).resultPreview || '').trim();
    return `${success ? '✅' : '❌'} Team dispatch ${success ? 'complete' : 'failed'}: ${teamName || teamId} → ${agentId}${preview ? `\n${preview.slice(0, 500)}` : ''}`;
  }
  if (type === 'team_dispatch') {
    const agentId = String((data as any).agentId || '').trim();
    const task = String((data as any).task || '').trim();
    return `📋 Team dispatch: ${teamName || teamId} → ${agentId}${task ? `\n${task.slice(0, 400)}` : ''}`;
  }
  if (type === 'team_change_proposed') {
    const change = (data as any).change || {};
    return `⚠️ Team change proposed: ${teamName || teamId}\n${String(change.description || '').slice(0, 500)}`;
  }
  if (type === 'team_subagent_completed') {
    const agentName = String((data as any).agentName || (data as any).agentId || '').trim();
    const success = (data as any).success === true;
    return `${success ? '✅' : '❌'} Team member run ${success ? 'complete' : 'failed'}: ${teamName || teamId} → ${agentName}`;
  }
  if (type === 'team_paused') {
    const reason = String((data as any).reason || '').trim();
    return `⏸️ Team paused: ${teamName || teamId}${reason ? `\nReason: ${reason}` : ''}`;
  }
  if (type === 'team_resumed') return `▶️ Team resumed: ${teamName || teamId}`;
  if (type === 'team_chat_message') {
    const msg = String(
      typeof (data as any).message === 'string'
        ? (data as any).message
        : (data as any).text || (data as any).chatMessage?.content || '',
    ).trim();
    if (!msg) return null;
    return `💬 Team update (${teamName || teamId}): ${msg.slice(0, 500)}`;
  }
  if (type === 'team_main_agent_message') {
    const msg = String((data as any).message || '').trim();
    const msgType = String((data as any).messageType || 'planning');
    const prefix = msgType === 'error' ? '🚨' : msgType === 'status' ? '📊' : '💬';
    return `${prefix} Team coordinator → Main Agent (${teamName || teamId}): ${msg.slice(0, 500)}`;
  }
  if (type === 'team_main_agent_reply') {
    const msg = String((data as any).message || '').trim();
    return `💬 Main Agent → Team coordinator (${teamName || teamId}): ${msg.slice(0, 500)}`;
  }
  return null;
}

export function broadcastTeamEvent(data: object): void {
  broadcastWS(data);
  const teamId = String((data as any)?.teamId || '').trim();
  const targets = new Set<(d: object) => void>();
  if (teamId) {
    for (const fn of (teamSseClients.get(teamId) || [])) targets.add(fn);
  }
  for (const fn of (teamSseClients.get('*') || [])) targets.add(fn);
  for (const fn of targets) {
    try { fn(data); } catch {}
  }
  if (_teamEventMirror) {
    try {
      Promise.resolve(_teamEventMirror(data)).catch(() => {});
    } catch {}
  }
  try {
    const evt: any = data as any;
    const type = String(evt?.type || '').trim();
    if (type === 'team_change_proposed') {
      const evtTeamId = String(evt?.teamId || '').trim();
      const evtTeamName = String(evt?.teamName || evtTeamId).trim();
      const change = evt?.change || {};
      const changeId = String(change?.id || '').trim();
      if (evtTeamId && changeId) {
        const tgTargets = getTeamNotificationTargets(evtTeamId, 'telegram');
        if (tgTargets.length > 0) {
          for (const t of tgTargets) {
            const chatId = Number(String(t.peerId || '').trim());
            if (Number.isFinite(chatId) && chatId > 0) {
              _telegramChannel?.sendTeamChangeProposal(chatId, {
                teamId: evtTeamId,
                teamName: evtTeamName,
                changeId,
                description: String(change?.description || '').slice(0, 900),
                riskLevel: String(change?.riskLevel || ''),
              }).catch(() => {});
            }
          }
          return;
        }
      }
    }
    const text = formatTeamEventNotification(data as any);
    if (text) sendTeamNotificationToChannels(text, teamId || undefined);
  } catch {}
}
