/**
 * Small, dependency-free policy helpers for the foreground Chat execution
 * owner.  Transport activity is intentionally not treated as semantic work:
 * an SSE heartbeat proves only that the connection is writable.
 */

export const MAIN_CHAT_ORPHAN_GRACE_MS = 2 * 60 * 1000;
export const MAIN_CHAT_SEMANTIC_STALL_MS = Math.max(
  30_000,
  Math.min(60 * 60 * 1000, Number(process.env.PROMETHEUS_MAIN_CHAT_SEMANTIC_STALL_MS || 10 * 60 * 1000)),
);
export const MAIN_CHAT_MAX_AGE_MS = Math.max(
  10 * 60 * 1000,
  Math.min(48 * 60 * 60 * 1000, Number(process.env.PROMETHEUS_MAIN_CHAT_MAX_AGE_MS || 6 * 60 * 60 * 1000)),
);
export const MAIN_CHAT_ABORT_SETTLE_GRACE_MS = 30_000;

/**
 * An abort signal is advisory: a provider/request promise may ignore it or
 * take a long time to unwind.  Once this grace period expires, reconciliation
 * must settle the runtime even if the visible stream has already closed.
 */
export function isMainChatAbortSettleExpired(input: {
  now?: number;
  abortRequestedAt?: number;
  settleMs?: number;
}): boolean {
  const requestedAt = Number(input.abortRequestedAt || 0);
  if (!requestedAt) return false;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const settleMs = Math.max(1_000, Number(input.settleMs || MAIN_CHAT_ABORT_SETTLE_GRACE_MS));
  return now - requestedAt > settleMs;
}

export type MainChatAbortSettlement = 'wait' | 'recover' | 'finish';

/** Choose the terminal action independently of whether the delivery stream remains visible. */
export function resolveMainChatAbortSettlement(input: {
  now?: number;
  abortRequestedAt?: number;
  abortSource?: string;
  settleMs?: number;
}): MainChatAbortSettlement {
  if (!isMainChatAbortSettleExpired(input)) return 'wait';
  return input.abortSource === 'main_chat_owner_watchdog' ? 'recover' : 'finish';
}

const NON_SEMANTIC_EVENTS = new Set([
  'heartbeat',
  'background_wait',
  'keepalive',
  'keep_alive',
  'ping',
  'runtime_heartbeat',
  'runtime_registered',
  'ui_preflight',
  'info',
  'warn',
  'progress_state',
  'session_title',
]);

export function isMainChatSemanticProgressEvent(event: unknown): boolean {
  const normalized = String(event || '').trim().toLowerCase();
  return !!normalized && !NON_SEMANTIC_EVENTS.has(normalized);
}

export function isMainChatStreamOwnerOrphaned(input: {
  now?: number;
  startedAt: number;
  lastSemanticProgressAt?: number;
  streamActive: boolean;
  runtimePresent: boolean;
  leaseAcquiredAt?: number;
}): boolean {
  if (!input.streamActive || input.runtimePresent) return false;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const activityAt = Math.max(
    Number(input.lastSemanticProgressAt || 0),
    Number(input.leaseAcquiredAt || 0),
    Number(input.startedAt || 0),
  );
  return activityAt > 0 && now - activityAt > MAIN_CHAT_ORPHAN_GRACE_MS;
}

export function isMainChatSemanticProgressStalled(input: {
  now?: number;
  lastSemanticProgressAt?: number;
  streamActive: boolean;
  runtimePresent: boolean;
  runtimeStatus?: string;
  abortRequestedAt?: number;
  stallMs?: number;
}): boolean {
  if (!input.streamActive || !input.runtimePresent) return false;
  if (String(input.runtimeStatus || 'running') !== 'running' || input.abortRequestedAt) return false;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const lastProgressAt = Number(input.lastSemanticProgressAt || 0);
  const stallMs = Math.max(30_000, Number(input.stallMs || MAIN_CHAT_SEMANTIC_STALL_MS));
  return lastProgressAt > 0 && now - lastProgressAt > stallMs;
}

export function isLiveBackgroundJoin(input: {
  lastSemanticEvent?: string;
  lastSemanticProgressAt?: number;
  now?: number;
  activeBackgroundCount: number;
  /** Last finalization-gate keepalive. background_wait is non-semantic, so lastSemanticEvent never holds it. */
  lastBackgroundWaitAt?: number;
}): boolean {
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const keepaliveAt = Number(input.lastBackgroundWaitAt || 0);
  if (input.activeBackgroundCount > 0 && keepaliveAt > 0 && now - keepaliveAt < 2 * 60_000) return true;
  return (input.lastSemanticEvent === 'background_wait' || input.lastSemanticEvent === 'active_tool_wait')
    && input.activeBackgroundCount > 0
    && Number(input.lastSemanticProgressAt || 0) > 0
    && now - Number(input.lastSemanticProgressAt) < 2 * 60_000;
}

export function isMainChatExecutionAgeExceeded(input: {
  now?: number;
  startedAt: number;
  maxAgeMs?: number;
  streamActive: boolean;
}): boolean {
  if (!input.streamActive) return false;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const maxAgeMs = Math.max(10 * 60 * 1000, Number(input.maxAgeMs || MAIN_CHAT_MAX_AGE_MS));
  return Number(input.startedAt || 0) > 0 && now - Number(input.startedAt) > maxAgeMs;
}

export type BlockingWait = { name: string; args?: Record<string, any>; startedAt: number; id?: string };
export const BLOCKING_WAIT_DEFAULT_MS = 15 * 60_000;
export const BLOCKING_WAIT_CAP_MS = 30 * 60_000;
export const BLOCKING_WAIT_GRACE_MS = 2 * 60_000;

/** A transport heartbeat must never renew this fixed, tool-owned deadline. */
export function effectiveBlockingWaitDeadline(wait: BlockingWait): number {
  const action = String(wait.args?.action || '').toLowerCase();
  const unconditional = new Set(['process_wait', 'background_wait', 'background_join',
    'await_prometheus_question_response', 'ask_prometheus_questions', 'request_browser_login',
    'request_final_action_approval']);
  const blocking = unconditional.has(wait.name)
    || (wait.name === 'background_ops' && ['wait', 'join'].includes(action))
    || (wait.name === 'secure_access' && ['request', 'fill'].includes(action))
    || (['workspace_run', 'video_project'].includes(wait.name) && action === 'wait');
  if (!blocking || !Number.isFinite(wait.startedAt)) return 0;
  const declared = Number(wait.args?.timeout_ms ?? wait.args?.wait_ms ?? wait.args?.timeoutMs ?? BLOCKING_WAIT_DEFAULT_MS);
  const timeout = Number.isFinite(declared) && declared > 0 ? declared : BLOCKING_WAIT_DEFAULT_MS;
  return wait.startedAt + Math.min(timeout, BLOCKING_WAIT_CAP_MS) + BLOCKING_WAIT_GRACE_MS;
}

export function isBlockingWaitInFlight(waits: BlockingWait[], now = Date.now()): boolean {
  return waits.some((wait) => effectiveBlockingWaitDeadline(wait) > now);
}

/** Durable human input is not a stalled machine wait. Check the real card, not heartbeats. */
export function isQuestionWaitInFlight(
  waits: BlockingWait[], sessionId: string,
  loadPending: () => Array<{ id: string; sessionId?: string; status: string; expiresAt?: number; createdAt: string }>,
  now = Date.now(),
): boolean {
  const questionWaits = waits.filter((wait) => ['ask_prometheus_questions',
    'await_prometheus_question_response', 'request_browser_login'].includes(wait.name));
  if (!questionWaits.length) return false;
  return loadPending().some((question) => question.sessionId === sessionId
    && question.status === 'pending' && Number.isFinite(question.expiresAt) && Number(question.expiresAt) > now
    && questionWaits.some((wait) => wait.name === 'await_prometheus_question_response'
      ? question.id === wait.args?.question_id
      : Date.parse(question.createdAt) >= wait.startedAt && Date.parse(question.createdAt) <= now));
}

export type PendingApprovalWait = { id: string; sessionId?: string; status: string; createdAt: string; hasWaiter: boolean };

/**
 * A tool call parked on an approval card is waiting on the human, not stalled.
 * Only a pending approval that this session raised during the current turn and
 * that still has a live waiter counts, so a detached, resolved or foreign card
 * cannot suppress the watchdog. The approval queue's own max age bounds the wait.
 */
export function isApprovalWaitInFlight(
  sessionId: string, turnStartedAt: number,
  loadPending: () => PendingApprovalWait[],
  now = Date.now(),
): boolean {
  if (!sessionId || !Number.isFinite(turnStartedAt) || turnStartedAt <= 0) return false;
  return loadPending().some((approval) => approval.sessionId === sessionId
    && approval.status === 'pending' && approval.hasWaiter === true
    && Date.parse(approval.createdAt) >= turnStartedAt && Date.parse(approval.createdAt) <= now);
}


/**
 * Tools that can take long and can tell real work from silence, such as copying
 * a project to another computer. Progress means something actually moved. A wait
 * always has a fixed end. With neither, the stall limit applies as usual.
 */
type ToolWait = { progressAt: number; endsAt: number };
const toolWaits = new Map<string, Set<ToolWait>>();
const endOf = (ms: number, now: number): number => now + Math.min(Math.max(0, ms), BLOCKING_WAIT_CAP_MS) + BLOCKING_WAIT_GRACE_MS;

/** Ends with its own turn: a stopped turn must not protect the next one in the same chat. */
export function openToolWait(sessionId: string, signal?: AbortSignal): { until: (ms: number, now?: number) => void; close: () => void } {
  const wait: ToolWait = { progressAt: 0, endsAt: 0 };
  const open = toolWaits.get(sessionId) || new Set<ToolWait>();
  toolWaits.set(sessionId, open.add(wait));
  const close = (): void => {
    signal?.removeEventListener('abort', close);
    open.delete(wait);
    if (!open.size && toolWaits.get(sessionId) === open) toolWaits.delete(sessionId);
  };
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  return { until: (ms, now = Date.now()) => { wait.endsAt = endOf(ms, now); }, close };
}

/** `waitMs`: from here the tool waits for something else, for at most this long. */
export function noteToolProgress(sessionId: string, waitMs = 0, now = Date.now()): void {
  for (const wait of toolWaits.get(sessionId) || []) { wait.progressAt = now; if (waitMs > 0) wait.endsAt = endOf(waitMs, now); }
}

export function toolWaitState(sessionId: string, now = Date.now()): { progressAt: number; waiting: boolean } {
  const open = [...toolWaits.get(sessionId) || []];
  return { progressAt: Math.max(0, ...open.map((wait) => wait.progressAt)), waiting: open.some((wait) => wait.endsAt > now) };
}

/** Track all parallel calls by id, falling back to the runtime's name/step envelope. */
export function updateBlockingWaits(waits: BlockingWait[], event: string, data: any, at: number): BlockingWait[] {
  const name = String(data?.action || data?.name || data?.toolName || '');
  const id = String(data?.toolCallId || data?.tool_call_id || data?.callId || `${name}:${data?.stepNum ?? ''}`);
  const key = (wait: BlockingWait) => String((wait as BlockingWait & { id?: string }).id || '');
  if (['final', 'done', 'error'].includes(event)) return [];
  if (event === 'background_wait') {
    if (data?.finished || data?.pending === 0) return waits.filter((wait) => key(wait) !== 'finalization_join');
    if (waits.some((wait) => key(wait) === 'finalization_join')) return waits;
    return [...waits, { name: 'background_join', startedAt: at - Math.max(0, Number(data?.waitedMs || 0)), id: 'finalization_join', args: data } as BlockingWait];
  }
  if (event === 'tool_result') {
    const index = waits.findIndex((wait) => key(wait) === id);
    return index < 0 ? waits : waits.filter((_, i) => i !== index);
  }
  if (event !== 'tool_call') return waits;
  let args = data?.args || data?.arguments || data?.input || {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  const wait = { name, args, startedAt: at, id };
  return effectiveBlockingWaitDeadline(wait) ? [...waits, wait] : waits;
}
