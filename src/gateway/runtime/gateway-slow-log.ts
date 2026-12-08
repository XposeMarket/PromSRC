/**
 * Gateway slow-request + event-loop-lag log (diagnostics only).
 *
 * Dec 8 2026: a desktop chat load (GET /api/sessions/:id) passed the web UI's
 * 10 s timeout while the PC sat at 100% CPU, and the cause could only be
 * inferred. Nothing recorded request durations, and the stall log only fires
 * on a >= 5 s heartbeat drift sampled every 5 s, so a run of 0.5-4 s blocks
 * stayed invisible. Two small NDJSON logs close that gap:
 *
 * - logs/gateway-slow-requests.ndjson: every non-streaming HTTP request slower
 *   than PROMETHEUS_GATEWAY_SLOW_REQUEST_MS (default 3000, 0 = off), with the
 *   sanitized route, status, whether the client gave up first, and how busy
 *   the event loop was while the request was open.
 * - logs/gateway-event-loop-lag.ndjson: every main-thread block longer than
 *   PROMETHEUS_GATEWAY_LAG_LOG_MS (default 1000, 0 = off), with the open
 *   requests and running runtimes at that moment. At most one line per 5 s;
 *   blocks in between are counted into the next line.
 *
 * Neither log changes restart/watchdog behavior. Paths go through
 * sanitizeRequestPath (no query strings, ids collapsed to ":id").
 */
import path from 'path';
import type http from 'http';
import { performance, type EventLoopUtilization } from 'node:perf_hooks';
import { enqueueAsyncAppend } from '../../runtime/async-file-queue';
import { listInflightHttp, sanitizeRequestPath, type InflightHttpEntry } from './inflight-http';

export const SLOW_REQUEST_LOG_FILE = 'gateway-slow-requests.ndjson';
export const EVENT_LOOP_LAG_LOG_FILE = 'gateway-event-loop-lag.ndjson';
export const SLOW_REQUEST_DEFAULT_MS = 3_000;
export const EVENT_LOOP_LAG_DEFAULT_MS = 1_000;
export const EVENT_LOOP_LAG_SAMPLE_MS = 250;
export const EVENT_LOOP_LAG_MIN_LOG_INTERVAL_MS = 5_000;
const LOG_ROTATE_BYTES = 2 * 1024 * 1024;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function slowRequestThresholdMs(): number {
  return envMs('PROMETHEUS_GATEWAY_SLOW_REQUEST_MS', SLOW_REQUEST_DEFAULT_MS);
}

export function eventLoopLagThresholdMs(): number {
  return envMs('PROMETHEUS_GATEWAY_LAG_LOG_MS', EVENT_LOOP_LAG_DEFAULT_MS);
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

// ─── Slow requests ─────────────────────────────────────────────────────────────

export interface SlowRequestInput {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  /** false when the socket closed before the response finished (client gave up). */
  finished: boolean;
  contentType?: string;
  streaming?: boolean;
  /** Event-loop utilization (0-1) while the request was open. */
  eventLoopUtilization?: number;
  inflightTotal?: number;
}

export interface SlowRequestRecord {
  ts: string;
  kind: 'slow_request';
  pid: number;
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  clientGaveUp: boolean;
  eventLoopUtilization: number | null;
  inflight: number | null;
}

/** Returns the log record for a slow request, or null when nothing should be logged. */
export function buildSlowRequestRecord(input: SlowRequestInput, thresholdMs: number, now = Date.now(), pid = process.pid): SlowRequestRecord | null {
  if (!(thresholdMs > 0)) return null;
  if (input.streaming) return null;
  if (/text\/event-stream/i.test(String(input.contentType || ''))) return null;
  const durationMs = Math.max(0, Math.round(Number(input.durationMs) || 0));
  if (durationMs < thresholdMs) return null;
  return {
    ts: new Date(now).toISOString(),
    kind: 'slow_request',
    pid,
    method: String(input.method || 'GET').toUpperCase().slice(0, 10),
    path: sanitizeRequestPath(input.path),
    status: input.finished ? Number(input.status) || 0 : null,
    durationMs,
    clientGaveUp: !input.finished,
    eventLoopUtilization: typeof input.eventLoopUtilization === 'number' ? round2(input.eventLoopUtilization) : null,
    inflight: typeof input.inflightTotal === 'number' ? input.inflightTotal : null,
  };
}

export function formatSlowRequestLine(record: SlowRequestRecord): string {
  const outcome = record.clientGaveUp ? `client gave up after ${seconds(record.durationMs)}` : `${record.status} in ${seconds(record.durationMs)}`;
  const busy = record.eventLoopUtilization == null ? '' : `; event loop busy ${Math.round(record.eventLoopUtilization * 100)}%`;
  const open = record.inflight == null ? '' : `; ${record.inflight} open requests`;
  return `[SlowRequest] ${record.method} ${record.path} ${outcome}${busy}${open}`;
}

function resolveLogPath(file: string): string | null {
  try {
    // Lazy: keeps this module importable from tests without loading config.
    const { getConfig } = require('../../config/config') as typeof import('../../config/config');
    return path.join(getConfig().getConfigDir(), 'logs', file);
  } catch {
    return null;
  }
}

function emit(file: string, record: object, line: string): void {
  try {
    const target = resolveLogPath(file);
    if (target) enqueueAsyncAppend(target, `${JSON.stringify(record)}\n`, undefined, LOG_ROTATE_BYTES);
    console.warn(line);
  } catch {}
}

/**
 * Time one HTTP request and log it if it ends up slow. Call once per request,
 * next to trackInflightHttp. Cost on the fast path: one ELU snapshot and two
 * listeners; all work beyond that happens only for slow requests.
 */
export function trackSlowRequest(req: http.IncomingMessage, res: http.ServerResponse, streaming = false): void {
  const thresholdMs = slowRequestThresholdMs();
  if (!(thresholdMs > 0) || streaming) return;
  const startedAt = Date.now();
  let eluStart: EventLoopUtilization | undefined;
  try { eluStart = performance.eventLoopUtilization(); } catch {}
  let done = false;
  const complete = (finished: boolean) => {
    if (done) return;
    done = true;
    const durationMs = Date.now() - startedAt;
    if (durationMs < thresholdMs) return;
    try {
      let utilization: number | undefined;
      try { if (eluStart) utilization = performance.eventLoopUtilization(eluStart).utilization; } catch {}
      const record = buildSlowRequestRecord({
        method: String(req.method || 'GET'),
        path: String(req.url || ''),
        status: res.statusCode,
        durationMs,
        finished,
        contentType: String(res.getHeader?.('content-type') || ''),
        eventLoopUtilization: utilization,
        inflightTotal: listInflightHttp(Date.now(), 0).total,
      }, thresholdMs);
      if (record) emit(SLOW_REQUEST_LOG_FILE, record, formatSlowRequestLine(record));
    } catch {}
  };
  res.once('finish', () => complete(true));
  res.once('close', () => complete(res.writableFinished === true));
}

// ─── Event-loop lag ────────────────────────────────────────────────────────────

export interface LagLogState {
  lastLoggedAt: number;
  suppressedCount: number;
  suppressedWorstMs: number;
}

export function createLagLogState(): LagLogState {
  return { lastLoggedAt: 0, suppressedCount: 0, suppressedWorstMs: 0 };
}

export interface LagDecision {
  log: boolean;
  /** The block being logged now; null for a summary of earlier suppressed blocks. */
  lagMs: number | null;
  suppressedCount: number;
  suppressedWorstMs: number;
}

/**
 * Rate-limited lag decision. Blocks >= threshold log immediately unless one
 * was logged within minIntervalMs; those are counted and folded into the next
 * line. A pending count with no new block is flushed as a summary once the
 * interval passes, so a final burst is never lost.
 */
export function nextLagDecision(state: LagLogState, lagMs: number, thresholdMs: number, now: number, minIntervalMs = EVENT_LOOP_LAG_MIN_LOG_INTERVAL_MS): LagDecision {
  const none: LagDecision = { log: false, lagMs: null, suppressedCount: 0, suppressedWorstMs: 0 };
  if (!(thresholdMs > 0)) return none;
  const blocked = lagMs >= thresholdMs;
  const intervalOpen = now - state.lastLoggedAt >= minIntervalMs;
  if (blocked && !intervalOpen) {
    state.suppressedCount += 1;
    state.suppressedWorstMs = Math.max(state.suppressedWorstMs, Math.round(lagMs));
    return none;
  }
  if (!blocked && !(state.suppressedCount > 0 && intervalOpen)) return none;
  const decision: LagDecision = {
    log: true,
    lagMs: blocked ? Math.round(lagMs) : null,
    suppressedCount: state.suppressedCount,
    suppressedWorstMs: state.suppressedWorstMs,
  };
  state.lastLoggedAt = now;
  state.suppressedCount = 0;
  state.suppressedWorstMs = 0;
  return decision;
}

export interface EventLoopLagRecord {
  ts: string;
  kind: 'event_loop_lag';
  pid: number;
  lagMs: number | null;
  suppressedCount: number;
  suppressedWorstMs: number;
  openRequests: InflightHttpEntry[];
  openRequestTotal: number;
  runningRuntimes: number | null;
  rssMb: number;
}

export function formatEventLoopLagLine(record: EventLoopLagRecord): string {
  const head = record.lagMs == null
    ? `[EventLoopLag] ${record.suppressedCount} more blocks (worst ${seconds(record.suppressedWorstMs)})`
    : `[EventLoopLag] gateway blocked ${seconds(record.lagMs)}${record.suppressedCount > 0 ? ` (+${record.suppressedCount} more, worst ${seconds(record.suppressedWorstMs)})` : ''}`;
  const oldest = record.openRequests[0];
  const open = `; ${record.openRequestTotal} open requests${oldest ? ` (oldest ${oldest.method} ${oldest.path} ${seconds(oldest.ageMs)})` : ''}`;
  const runtimes = record.runningRuntimes == null ? '' : `; ${record.runningRuntimes} runtimes running`;
  return `${head}${open}${runtimes}; rss ${record.rssMb} MB`;
}

function countRunningRuntimes(): number | null {
  try {
    const registry = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
    return registry.countLocalRunningRuntimes();
  } catch {
    return null;
  }
}

let lagTimer: NodeJS.Timeout | null = null;

/** Start the lag sampler once per process (unref'd; never keeps the process alive). */
export function startEventLoopLagLogger(): void {
  if (lagTimer) return;
  const thresholdMs = eventLoopLagThresholdMs();
  if (!(thresholdMs > 0)) return;
  const state = createLagLogState();
  let last = Date.now();
  lagTimer = setInterval(() => {
    const now = Date.now();
    const lagMs = Math.max(0, now - last - EVENT_LOOP_LAG_SAMPLE_MS);
    last = now;
    const decision = nextLagDecision(state, lagMs, thresholdMs, now);
    if (!decision.log) return;
    try {
      const open = listInflightHttp(now, 8);
      const record: EventLoopLagRecord = {
        ts: new Date(now).toISOString(),
        kind: 'event_loop_lag',
        pid: process.pid,
        lagMs: decision.lagMs,
        suppressedCount: decision.suppressedCount,
        suppressedWorstMs: decision.suppressedWorstMs,
        openRequests: open.requests,
        openRequestTotal: open.total,
        runningRuntimes: countRunningRuntimes(),
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      };
      emit(EVENT_LOOP_LAG_LOG_FILE, record, formatEventLoopLagLine(record));
    } catch {}
  }, EVENT_LOOP_LAG_SAMPLE_MS);
  if (typeof (lagTimer as any).unref === 'function') (lagTimer as any).unref();
}

export function stopEventLoopLagLogger(): void {
  if (lagTimer) clearInterval(lagTimer);
  lagTimer = null;
}
