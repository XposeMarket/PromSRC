export type ProcessRunState = 'starting' | 'running' | 'exiting' | 'exited';

export type ProcessTerminationReason =
  | 'exit'
  | 'signal'
  | 'manual_cancel'
  | 'overall_timeout'
  | 'no_output_timeout'
  | 'spawn_error'
  /** The gateway that ran the command is gone; how the command itself ended is unknown. */
  | 'gateway_exit';

export type ProcessSpawnMode = 'foreground' | 'background';
export type ProcessShell = 'auto' | 'powershell' | 'cmd' | 'bash';
/** 'user' = a terminal the person opened in the right panel. Absent = a Prom/tool run. */
export type ProcessRunOwner = 'agent' | 'user';

/** The person's own login shell for an interactive user terminal. */
export interface ProcessInteractiveShell {
  shell: string;
  args: string[];
  kind: Exclude<ProcessShell, 'auto'>;
  /** Display name, e.g. "PowerShell 7.5". */
  label: string;
  /** Short tab name, e.g. "pwsh". */
  short: string;
}

/** Input Prom typed into a user terminal. offset = output bytes written before it, for replay markers. */
export interface ProcessAgentInput {
  at: string;
  text: string;
  offset: number;
}

export interface ProcessRunRecord {
  launcherExit?: { code: number | null; signal: string | null; durationMs: number };
  runId: string;
  sessionId?: string;
  toolCallId?: string;
  taskId?: string;
  codingSessionId?: string;
  command: string;
  cwd: string;
  mode: ProcessSpawnMode;
  shell?: ProcessShell;
  shellCommand?: string;
  title?: string;
  pty?: boolean;
  approvalId?: string;
  rerunOf?: string;
  /**
   * Gateway generation that owns this run (stdin, kill, resize and the final
   * record). Not the shell PID and not a control capability: another gateway
   * only reads a run it does not own (#1249).
   */
  ownerGeneration?: { id: string; pid: number; start: number };
  pid?: number;
  state: ProcessRunState;
  startedAt: string;
  updatedAt: string;
  lastOutputAt?: string;
  completedAt?: string;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  terminationReason?: ProcessTerminationReason;
  timedOut?: boolean;
  noOutputTimedOut?: boolean;
  durationMs?: number;
  stdinOpen?: boolean;
  waitingForInputHint?: boolean;
  failureSummary?: string;
  completionSummary?: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  outputPreview: string;
  outputSeq?: number;
  workspacePath?: string;
  workspaceChanges?: any[];
  workspaceSnapshots?: any[];
  workspaceChangeSource?: 'terminal';
  workspaceChangesTruncated?: boolean;
  owner?: ProcessRunOwner;
  /** True for an interactive login shell (no wrapped one-shot command). */
  interactive?: boolean;
  cols?: number;
  rows?: number;
  /** Newest last, capped. Only on user terminals. */
  agentInputs?: ProcessAgentInput[];
}

export interface ProcessRunExit {
  runId: string;
  reason: ProcessTerminationReason;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  timedOut: boolean;
  noOutputTimedOut: boolean;
  workspacePath?: string;
  workspaceChanges?: any[];
  workspaceSnapshots?: any[];
  workspaceChangeSource?: 'terminal';
  workspaceChangesTruncated?: boolean;
}

export interface ProcessSpawnInput {
  command: string;
  cwd: string;
  mode?: ProcessSpawnMode;
  shell?: ProcessShell;
  pty?: boolean;
  title?: string;
  sessionId?: string;
  toolCallId?: string;
  taskId?: string;
  codingSessionId?: string;
  approvalId?: string;
  rerunOf?: string;
  timeoutMs?: number;
  noOutputTimeoutMs?: number;
  stdinMode?: 'ignore' | 'pipe';
  input?: string;
  captureOutput?: boolean;
  workspacePath?: string;
  trackWorkspaceChanges?: boolean;
  owner?: ProcessRunOwner;
  /** Run this login shell interactively instead of wrapping `command` (pty only). */
  interactive?: ProcessInteractiveShell;
  cols?: number;
  rows?: number;
  /**
   * Checked again immediately before the child starts (after any awaited
   * workspace baseline). Once launched, the run ignores it: callers only stop
   * observing, they never terminate the process.
   */
  cancellation?: { aborted?: boolean; signal?: { aborted?: boolean } };
  /** Untruncated stdout (merged terminal output when using a PTY), before UI batching. */
  onStdoutChunk?: (chunk: string) => void;
  /** Live output is advisory; the supervisor's saved log remains authoritative. */
  onOutput?: (event: { runId: string; stream: 'stdout' | 'stderr' | 'combined'; chunk: string; sequence: number }) => void;
}

export interface ProcessLogResult {
  runId: string;
  stdout: string;
  stderr: string;
  combined: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
}

export interface ManagedProcessRun {
  runId: string;
  pid?: number;
  record: ProcessRunRecord;
  wait: () => Promise<ProcessRunExit>;
  cancel: (reason?: ProcessTerminationReason) => void;
  write: (data: string) => boolean;
  closeStdin: () => boolean;
  /** pty runs only. */
  resize?: (cols: number, rows: number) => boolean;
}
