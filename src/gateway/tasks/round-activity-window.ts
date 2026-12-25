/**
 * Inactivity watchdog window for one background-task round.
 *
 * A round times out when nothing has happened for `baseMs`, where "something"
 * is a tool call starting or finishing. While tools run, the window stretches
 * to the longest running call's own bound plus a grace period. The bound is the
 * declared timeout_ms / wait_ms / wait_seconds (capped), or the usual default
 * tool timeout when none is declared. That way a legitimate long call, such as
 * `workspace_run wait timeout_ms:300000` or a two-minute command, is never
 * killed mid-call and counted as a failed attempt.
 *
 * Results pair with their own call by toolCallId, falling back to the oldest
 * open call with the same tool name for emitters without ids. A result for a
 * call that never started (for example a dispatch refusal) closes nothing, so it
 * cannot cut short another call's window.
 */

export const ROUND_TOOL_GRACE_MS = 30_000;
/** Covers the longest process_wait (MAX_PROCESS_WAIT_MS). */
export const ROUND_TOOL_WINDOW_CAP_MS = 30 * 60_000;
/** Bound assumed for a tool call that declares none (the usual default command/tool timeout). */
export const UNDECLARED_TOOL_BOUND_MS = 120_000;
export const MIN_ROUND_BASE_MS = 10_000;
/** Upper limit for a configured base window; keeps every timer far below Node's 2^31-1 ms limit. */
export const MAX_ROUND_BASE_MS = 30 * 60_000;

export function clampRoundBaseMs(ms: number): number {
  return Math.min(MAX_ROUND_BASE_MS, Math.max(MIN_ROUND_BASE_MS, Math.floor(ms)));
}

const MS_KEYS = ['timeout_ms', 'timeoutMs', 'wait_ms', 'waitMs'] as const;
const SECOND_KEYS = ['wait_seconds', 'timeout_seconds'] as const;

function declaredToolBoundMs(args: unknown): number {
  if (!args || typeof args !== 'object') return 0;
  const top = args as Record<string, unknown>;
  const sources: Record<string, unknown>[] = [top];
  for (const nestedKey of ['arguments', 'args']) {
    const nested = top[nestedKey];
    if (nested && typeof nested === 'object') sources.push(nested as Record<string, unknown>);
  }
  let bound = 0;
  for (const source of sources) {
    for (const key of MS_KEYS) {
      const ms = Number(source[key]);
      if (Number.isFinite(ms) && ms > bound) bound = ms;
    }
    for (const key of SECOND_KEYS) {
      const ms = Number(source[key]) * 1000;
      if (Number.isFinite(ms) && ms > bound) bound = ms;
    }
  }
  return Math.min(ROUND_TOOL_WINDOW_CAP_MS, bound);
}

/** Window to allow once a tool call starts: its bound (never below base) plus grace. */
export function resolveToolCallRoundWindowMs(args: unknown, baseMs: number): number {
  const declared = declaredToolBoundMs(args);
  return Math.max(baseMs, declared > 0 ? declared : UNDECLARED_TOOL_BOUND_MS) + ROUND_TOOL_GRACE_MS;
}

/** The tool_call / tool_result SSE payload fields this window reads. */
export interface RoundToolEvent {
  action?: unknown;
  args?: unknown;
  toolCallId?: unknown;
}

export interface RoundActivityWindow {
  /** A tool call started. Returns the watchdog window to use, in ms from now. */
  onToolCall(event: RoundToolEvent | undefined, now?: number): number;
  /** A tool call finished. Returns the watchdog window to use, in ms from now. */
  onToolResult(event: RoundToolEvent | undefined, now?: number): number;
}

interface OpenCall {
  id: string;
  action: string;
  deadlineAt: number;
}

const idOf = (event?: RoundToolEvent): string => String(event?.toolCallId ?? '').trim();
const actionOf = (event?: RoundToolEvent): string => String(event?.action ?? '').trim();

export function createRoundActivityWindow(baseMs: number): RoundActivityWindow {
  const open: OpenCall[] = [];
  const windowFrom = (now: number): number => {
    let deadlineAt = 0;
    for (const call of open) if (call.deadlineAt > deadlineAt) deadlineAt = call.deadlineAt;
    return deadlineAt > now ? deadlineAt - now : baseMs;
  };
  return {
    onToolCall(event, now = Date.now()) {
      open.push({ id: idOf(event), action: actionOf(event), deadlineAt: now + resolveToolCallRoundWindowMs(event?.args, baseMs) });
      return windowFrom(now);
    },
    onToolResult(event, now = Date.now()) {
      const id = idOf(event);
      const action = actionOf(event);
      let index = id ? open.findIndex((call) => call.id === id) : -1;
      if (index < 0) index = open.findIndex((call) => (!id || !call.id) && call.action === action);
      if (index >= 0) open.splice(index, 1);
      return windowFrom(now);
    },
  };
}
