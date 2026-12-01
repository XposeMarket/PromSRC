/**
 * Inactivity watchdog window for one background-task round.
 *
 * A round times out when nothing has happened for `baseMs`, where "something"
 * is a tool call starting or finishing. While a tool runs, the window stretches
 * to that tool's own declared bound (timeout_ms / wait_ms / wait_seconds,
 * capped) plus a grace period. That way a legitimate long call, such as
 * `workspace_run wait timeout_ms:300000` or a two-minute build, is never killed
 * mid-call and counted as a failed attempt. Parallel calls keep the longest
 * deadline until the last one returns, and every final tool result restarts the
 * normal window.
 */

export const ROUND_TOOL_GRACE_MS = 30_000;
export const ROUND_TOOL_WINDOW_CAP_MS = 20 * 60_000;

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

/** Window to allow once a tool call starts: the tool's own bound (never below base) plus grace. */
export function resolveToolCallRoundWindowMs(args: unknown, baseMs: number): number {
  return Math.max(baseMs, declaredToolBoundMs(args)) + ROUND_TOOL_GRACE_MS;
}

export interface RoundActivityWindow {
  /** A tool call started. Returns the watchdog window to use, in ms from now. */
  onToolCall(args: unknown, now?: number): number;
  /** A tool call finished. Returns the watchdog window to use, in ms from now. */
  onToolResult(now?: number): number;
}

export function createRoundActivityWindow(baseMs: number): RoundActivityWindow {
  let inFlight = 0;
  let deadlineAt = 0;
  return {
    onToolCall(args, now = Date.now()) {
      inFlight += 1;
      deadlineAt = Math.max(deadlineAt, now + resolveToolCallRoundWindowMs(args, baseMs));
      return deadlineAt - now;
    },
    onToolResult(now = Date.now()) {
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight > 0 && deadlineAt > now) return deadlineAt - now;
      deadlineAt = 0;
      return baseMs;
    },
  };
}
