/**
 * Warm gateway handoff protocol.
 *
 * A planned restart used to interrupt every live runtime, exit, and hope the
 * replacement could resume them from checkpoints. With a warm handoff the old
 * gateway ("host") releases its listeners and schedulers, keeps running the
 * turns it already owns, and streams their runtime state, WebSocket
 * broadcasts, and control results to the replacement gateway ("client") over a
 * local socket until the last owned runtime finishes.
 *
 * Keep this module dependency-free: both processes load it before their heavier
 * runtime modules, and the CLI supervisor reads manifests without the gateway.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GATEWAY_HANDOFF_PROTOCOL_VERSION = 1 as const;
export const GATEWAY_HANDOFF_MAX_FRAME_BYTES = 1024 * 1024;
export const GATEWAY_HANDOFF_MANIFEST_VERSION = 1 as const;
export const GATEWAY_HANDOFF_MANIFEST_DIRNAME = 'handoff-hosts';
/** IPC message a supervised gateway sends its launcher when it starts draining. */
export const GATEWAY_HANDOFF_IPC_MESSAGE_TYPE = 'gateway_handoff';

export type GatewayHandoffControlOp =
  | 'runtime_abort'
  | 'runtime_steer'
  | 'task_pause'
  | 'task_cancel'
  | 'goal_command';

/**
 * A bounded copy of LiveRuntimeSnapshot. The registry type is not imported so
 * this module stays free of gateway dependencies; the client re-validates.
 */
export type GatewayHandoffRuntimeSnapshot = Record<string, unknown> & {
  id: string;
  kind: string;
  label: string;
  startedAt: number;
  status?: string;
  sessionId?: string;
  taskId?: string;
  pid?: number;
};

export interface GatewayHandoffManifest {
  version: typeof GATEWAY_HANDOFF_MANIFEST_VERSION;
  hostPid: number;
  processStartedAt: number;
  socketPath: string;
  startedAt: number;
  reason: string;
  restartTimestamp?: number;
  runtimeIds: string[];
}

export type GatewayHandoffHostMessage =
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'hello';
    hostPid: number;
    processStartedAt: number;
    /** Authoritative set of runtimes still running in the host at connect time. */
    runtimes: GatewayHandoffRuntimeSnapshot[];
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'runtime_upsert';
    runtime: GatewayHandoffRuntimeSnapshot;
    eventType: string;
    extra?: Record<string, unknown>;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'runtime_delete';
    runtimeId: string;
    eventType: string;
    runtime?: GatewayHandoffRuntimeSnapshot;
    extra?: Record<string, unknown>;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'broadcast';
    data: Record<string, unknown>;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'session_flushed';
    sessionId: string;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'control_result';
    requestId: string;
    ok: boolean;
    error?: string;
    result?: Record<string, unknown>;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'heartbeat';
    at: number;
    runningCount: number;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'drain_complete';
    at: number;
    /** Runtimes the host had to interrupt because the drain window expired. */
    interruptedRuntimeIds: string[];
  };

export type GatewayHandoffClientMessage =
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'hello_ack';
    clientPid: number;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'control';
    requestId: string;
    op: GatewayHandoffControlOp;
    args: Record<string, unknown>;
  }
  | {
    protocolVersion: typeof GATEWAY_HANDOFF_PROTOCOL_VERSION;
    type: 'heartbeat';
    at: number;
  };

export type GatewayHandoffMessage = GatewayHandoffHostMessage | GatewayHandoffClientMessage;

/** Sent over the launcher IPC channel (or written as a file for pollers). */
export interface GatewayHandoffLauncherNotice {
  type: typeof GATEWAY_HANDOFF_IPC_MESSAGE_TYPE;
  hostPid: number;
  socketPath: string;
  reason: string;
  runtimeCount: number;
  /** The host's own drain cap; the supervisor kills it a grace period after this. */
  maxDrainMs?: number;
}

/**
 * Sent by a draining gateway over the launcher IPC channel every few seconds.
 * It proves the event loop still runs: the supervisor kills a draining child
 * whose beats stop (see src/cli/draining-gateway-guard.ts).
 */
export const GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE = 'gateway_handoff_drain_beat';

export interface GatewayHandoffDrainBeat {
  type: typeof GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE;
  hostPid: number;
  at: number;
  running: number;
  /** Set only on a beat that answers an exit probe: echoes the request's probeId. */
  probeId?: string;
}

export function isGatewayHandoffDrainBeat(value: unknown): value is GatewayHandoffDrainBeat {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.type === GATEWAY_HANDOFF_DRAIN_BEAT_IPC_TYPE
    && Number.isInteger(record.hostPid)
    && Number(record.hostPid) > 0;
}

/**
 * Sent by the supervisor to a draining gateway right before the supervisor
 * itself exits for the desktop app (relaunch / quit / update). The gateway
 * answers with an immediate drain beat; one that does not answer within the
 * exit probe window has a hung event loop and is killed before the supervisor
 * leaves it unowned. The answer must echo `probeId`: a periodic beat, or one
 * queued before the request, does not count as an answer.
 */
export const GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE = 'gateway_handoff_drain_beat_request';

export interface GatewayHandoffDrainBeatRequest {
  type: typeof GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE;
  at: number;
  probeId?: string;
}

export function isGatewayHandoffDrainBeatRequest(value: unknown): value is GatewayHandoffDrainBeatRequest {
  return !!value && typeof value === 'object'
    && (value as Record<string, unknown>).type === GATEWAY_HANDOFF_DRAIN_BEAT_REQUEST_IPC_TYPE;
}

export function isGatewayHandoffMessage(value: unknown): value is GatewayHandoffMessage {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.protocolVersion === GATEWAY_HANDOFF_PROTOCOL_VERSION && typeof record.type === 'string';
}

export function isGatewayHandoffLauncherNotice(value: unknown): value is GatewayHandoffLauncherNotice {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.type === GATEWAY_HANDOFF_IPC_MESSAGE_TYPE
    && Number.isInteger(record.hostPid)
    && Number(record.hostPid) > 0
    && typeof record.socketPath === 'string';
}

export function gatewayHandoffFrameBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return Buffer.byteLength(serialized === undefined ? '' : serialized, 'utf-8') + 1;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Newline-delimited JSON. Returns null when the frame exceeds the bound. */
export function encodeGatewayHandoffFrame(message: GatewayHandoffMessage, maxBytes = GATEWAY_HANDOFF_MAX_FRAME_BYTES): string | null {
  const serialized = JSON.stringify(message);
  if (serialized === undefined) return null;
  if (Buffer.byteLength(serialized, 'utf-8') + 1 > maxBytes) return null;
  return `${serialized}\n`;
}

/** Fields a replacement needs to mirror a carried runtime as busy and route control to its host. */
const MINIMAL_HANDOFF_RUNTIME_FIELDS = [
  'id', 'kind', 'label', 'status', 'sessionId', 'taskId', 'teamId', 'agentId', 'scheduleId', 'source',
  'chatId', 'clientRequestId', 'startedAt', 'updatedAt', 'abortable', 'abortRequestedAt', 'recoveryPolicy', 'pid',
] as const;

export function minimalGatewayHandoffRuntimeSnapshot(runtime: GatewayHandoffRuntimeSnapshot): GatewayHandoffRuntimeSnapshot {
  const out: Record<string, unknown> = {};
  for (const key of MINIMAL_HANDOFF_RUNTIME_FIELDS) {
    const value = (runtime as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    out[key] = typeof value === 'string' ? value.slice(0, 512) : value;
  }
  // Tells the replacement to keep the detail it already holds for this runtime.
  out.handoffCompact = true;
  return out as GatewayHandoffRuntimeSnapshot;
}

export type GatewayHandoffHello = Extract<GatewayHandoffHostMessage, { type: 'hello' }>;

/**
 * The hello carries the host's whole running set in one frame, and a host whose
 * hello is dropped can never be adopted. On 2026-12-02 a host with 8 busy turns
 * overflowed the frame bound: both replacements gave up on it, and the cold one
 * re-ran its turns while it was still running them. Over the bound, send
 * identity-only snapshots (the host follows up with one bounded upsert per
 * runtime), and report `fits:false` only when even that cannot fit.
 */
export function fitGatewayHandoffHello(
  hello: GatewayHandoffHello,
  maxBytes = GATEWAY_HANDOFF_MAX_FRAME_BYTES,
): { hello: GatewayHandoffHello; compacted: boolean; fits: boolean } {
  if (gatewayHandoffFrameBytes(hello) <= maxBytes) return { hello, compacted: false, fits: true };
  const compact: GatewayHandoffHello = { ...hello, runtimes: hello.runtimes.map(minimalGatewayHandoffRuntimeSnapshot) };
  return { hello: compact, compacted: true, fits: gatewayHandoffFrameBytes(compact) <= maxBytes };
}

export interface GatewayHandoffFrameParser {
  push(chunk: Buffer | string): void;
  /** Bytes buffered for the frame currently being assembled. */
  readonly pendingBytes: number;
}

/**
 * Incremental NDJSON parser. A frame that grows past the bound is discarded
 * and reported once instead of buffering the rest of the stream forever.
 */
export function createGatewayHandoffFrameParser(
  onMessage: (message: GatewayHandoffMessage) => void,
  onError: (error: Error) => void,
  maxBytes = GATEWAY_HANDOFF_MAX_FRAME_BYTES,
): GatewayHandoffFrameParser {
  let buffer = '';
  let discarding = false;
  return {
    get pendingBytes() {
      return Buffer.byteLength(buffer, 'utf-8');
    },
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (discarding) {
          discarding = false;
        } else if (line.trim()) {
          try {
            const parsed = JSON.parse(line);
            if (isGatewayHandoffMessage(parsed)) onMessage(parsed);
            else onError(new Error('Unrecognized gateway handoff frame.'));
          } catch (error: any) {
            onError(error instanceof Error ? error : new Error(String(error)));
          }
        }
        newline = buffer.indexOf('\n');
      }
      if (!discarding && Buffer.byteLength(buffer, 'utf-8') > maxBytes) {
        discarding = true;
        buffer = '';
        onError(new Error(`Gateway handoff frame exceeded ${maxBytes} bytes and was dropped.`));
      }
    },
  };
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * Windows named pipes live in a flat namespace, so the state directory is
 * hashed into the name. POSIX sockets use the temp directory because macOS
 * limits socket paths to ~104 bytes and state directories can be long.
 */
export function resolveGatewayHandoffSocketPath(stateDir: string, hostPid: number, platform = process.platform): string {
  const key = shortHash(path.resolve(stateDir));
  if (platform === 'win32') return `\\\\.\\pipe\\prometheus-handoff-${key}-${hostPid}`;
  return path.join(os.tmpdir(), `prometheus-handoff-${key}-${hostPid}.sock`);
}

export function getGatewayHandoffManifestDir(stateDir: string): string {
  return path.join(stateDir, 'runtimes', GATEWAY_HANDOFF_MANIFEST_DIRNAME);
}

export function getGatewayHandoffManifestPath(stateDir: string, hostPid: number): string {
  return path.join(getGatewayHandoffManifestDir(stateDir), `${hostPid}.json`);
}

export function writeGatewayHandoffManifest(stateDir: string, manifest: GatewayHandoffManifest): string {
  const filePath = getGatewayHandoffManifestPath(stateDir, manifest.hostPid);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
  return filePath;
}

export function removeGatewayHandoffManifest(stateDir: string, hostPid: number): void {
  try { fs.rmSync(getGatewayHandoffManifestPath(stateDir, hostPid), { force: true }); } catch {}
}

export function readGatewayHandoffManifests(stateDir: string): GatewayHandoffManifest[] {
  const dir = getGatewayHandoffManifestDir(stateDir);
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const manifests: GatewayHandoffManifest[] = [];
  for (const entry of entries) {
    if (!/^\d+\.json$/.test(entry)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf-8'));
      if (parsed?.version !== GATEWAY_HANDOFF_MANIFEST_VERSION) continue;
      const hostPid = Number(parsed.hostPid);
      if (!Number.isInteger(hostPid) || hostPid <= 0 || typeof parsed.socketPath !== 'string') continue;
      manifests.push({
        version: GATEWAY_HANDOFF_MANIFEST_VERSION,
        hostPid,
        processStartedAt: Number(parsed.processStartedAt) || 0,
        socketPath: parsed.socketPath,
        startedAt: Number(parsed.startedAt) || 0,
        reason: String(parsed.reason || ''),
        restartTimestamp: Number(parsed.restartTimestamp) || undefined,
        runtimeIds: Array.isArray(parsed.runtimeIds) ? parsed.runtimeIds.map(String) : [],
      });
    } catch {}
  }
  return manifests.sort((a, b) => a.startedAt - b.startedAt);
}

export function isGatewayHandoffPidAlive(pid: number, kill: (pid: number, signal: number) => unknown = process.kill): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return pid === process.pid;
  try {
    kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === 'EPERM';
  }
}
