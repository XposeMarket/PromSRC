export type GatewaySupervisorState =
  | 'healthy'
  | 'busy_progressing'
  | 'degraded_progressing'
  | 'waiting'
  | 'stalled'
  | 'exited'
  | 'identity_mismatch';

export type GatewaySupervisorAction = 'none' | 'wait' | 'restart' | 'relaunch';

export interface GatewayRuntimeStatusSnapshot {
  pid?: number;
  processStartedAt?: number;
  timestamp?: number;
  reason?: string;
  modelBusy?: boolean;
  modelBusySince?: number;
  modelBusyAgeMs?: number;
  heartbeatDriftMs?: number;
  maxHeartbeatDriftMs?: number;
  lastHeartbeatDriftAt?: number;
  lastHeartbeatDriftMs?: number;
  lastRestartableHeartbeatDriftAt?: number;
  lastRestartableHeartbeatDriftMs?: number;
  memory?: {
    rss?: number;
    heapTotal?: number;
    heapUsed?: number;
    external?: number;
    arrayBuffers?: number;
  };
}

export interface GatewayProgressLeaseSnapshot {
  version?: number;
  pid?: number;
  processStartedAt?: number;
  leaseId?: string;
  runtimeId?: string;
  kind?: string;
  state?: 'active' | 'idle' | string;
  phase?: string;
  activeToolName?: string;
  progressSeq?: number;
  startedAt?: number;
  lastProgressAt?: number;
  lastCheckpointAt?: number;
  expiresAt?: number;
  updatedAt?: number;
}

export interface GatewaySupervisorObservation {
  now: number;
  healthOk: boolean;
  childPid?: number;
  childExited: boolean;
  portOwnerPids: number[];
  consecutiveFailures: number;
  failureLimit: number;
  restartEnabled: boolean;
  heartbeatFreshMs: number;
  legacyBusyGraceMs: number;
  maxProgressAgeMs?: number;
  /** Whole-machine CPU use since the previous probe (0-100). */
  systemCpuPercent?: number;
  /** This child answered a probe or owned the port at least once. */
  childHasListened?: boolean;
  expectedProcessStartedAt?: number;
  runtimeStatus: GatewayRuntimeStatusSnapshot | null;
  progressLease: GatewayProgressLeaseSnapshot | null;
}

export interface GatewaySupervisorDecision {
  state: GatewaySupervisorState;
  action: GatewaySupervisorAction;
  reasonCode: string;
  resetFailures: boolean;
  heartbeatAgeMs: number | null;
  progressAgeMs: number | null;
  checkpointAgeMs: number | null;
  leaseExpiresInMs: number | null;
  pidAgreement: boolean;
}

export interface GatewaySupervisorEvidence {
  timestamp: string;
  supervisorPid: number;
  childPid?: number;
  childExit?: { code: number | null; signal: string | null };
  portOwnerPids: number[];
  probe: { healthy: boolean; durationMs: number; outcome: string; statusCode?: number };
  consecutiveFailures: number;
  state: GatewaySupervisorState;
  action: GatewaySupervisorAction;
  reasonCode: string;
  heartbeatAgeMs: number | null;
  progressAgeMs: number | null;
  checkpointAgeMs: number | null;
  leaseExpiresInMs: number | null;
  runtime?: {
    pid?: number;
    processStartedAt?: number;
    modelBusy?: boolean;
    heartbeatDriftMs?: number;
    lastHeartbeatDriftMs?: number;
    memory?: {
      rss?: number;
      heapTotal?: number;
      heapUsed?: number;
      external?: number;
      arrayBuffers?: number;
    };
  };
  lease?: {
    pid?: number;
    processStartedAt?: number;
    state?: string;
    fresh?: boolean;
    kind?: string;
    phase?: string;
    activeToolName?: string;
    progressSeq?: number;
  };
}

type SharedPolicyImplementation = {
  classifyGatewaySupervisorObservation: (
    observation: GatewaySupervisorObservation,
  ) => GatewaySupervisorDecision;
  readGatewayRuntimeStatus: (configDir: string) => GatewayRuntimeStatusSnapshot | null;
  readGatewaySupervisorState: (configDir: string) => {
    runtimeStatus: GatewayRuntimeStatusSnapshot | null;
    progressLease: GatewayProgressLeaseSnapshot | null;
    now: number;
  };
  buildGatewaySupervisorEvidence: (args: {
    now: number;
    supervisorPid: number;
    childPid?: number;
    childExit?: { code: number | null; signal: string | null };
    portOwnerPids: number[];
    probe: { healthy: boolean; durationMs: number; outcome: string; statusCode?: number };
    consecutiveFailures: number;
    decision: GatewaySupervisorDecision;
    runtimeStatus: GatewayRuntimeStatusSnapshot | null;
    progressLease: GatewayProgressLeaseSnapshot | null;
  }) => GatewaySupervisorEvidence;
  appendGatewaySupervisorEvidence: (configDir: string, evidence: GatewaySupervisorEvidence) => void;
};

const sharedPolicyRuntime = require('../../electron/gateway-supervisor-policy.js') as SharedPolicyImplementation;

/**
 * Failed health probes count against the child that produced them, so a new
 * child starts from zero. On 2026-12-02 a replacement inherited its
 * predecessor's failures (4, 5, 6 against a limit of 2) and was killed after
 * one slow probe, which pushed the next launch into a cold restart.
 */
export function nextGatewayHealthFailureCount(input: {
  previousCount: number;
  previousChildPid?: number;
  childPid?: number;
  healthy: boolean;
}): number {
  if (input.healthy) return 0;
  const sameChild = input.childPid === input.previousChildPid;
  return (sameChild ? Math.max(0, Math.floor(input.previousCount) || 0) : 0) + 1;
}

export const classifyGatewaySupervisorObservation = sharedPolicyRuntime.classifyGatewaySupervisorObservation;
export const readGatewayRuntimeStatus = sharedPolicyRuntime.readGatewayRuntimeStatus;
export const readGatewaySupervisorState = sharedPolicyRuntime.readGatewaySupervisorState;
export const buildGatewaySupervisorEvidence = sharedPolicyRuntime.buildGatewaySupervisorEvidence;
export const appendGatewaySupervisorEvidence = sharedPolicyRuntime.appendGatewaySupervisorEvidence;
