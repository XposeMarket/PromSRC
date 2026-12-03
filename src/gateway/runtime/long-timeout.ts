/**
 * setTimeout for durations that may exceed Node's 32-bit timer limit.
 *
 * Node fires a setTimeout whose delay is above 2,147,483,647 ms (~24.8 days)
 * after 1 ms, so a configured long drain cap would force-exit a healthy
 * gateway at once. This schedules against an absolute deadline and re-arms in
 * increments no larger than the limit until the deadline is reached.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface LongTimeoutHandle {
  cancel(): void;
}

export function setLongTimeout(
  callback: () => void,
  delayMs: number,
  options: { unref?: boolean; now?: () => number; maxStepMs?: number } = {},
): LongTimeoutHandle {
  const now = options.now || Date.now;
  const maxStepMs = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, Math.floor(options.maxStepMs ?? MAX_TIMER_DELAY_MS)));
  const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : MAX_TIMER_DELAY_MS * 4;
  const deadline = now() + safeDelay;
  let timer: NodeJS.Timeout | null = null;
  let cancelled = false;
  const arm = () => {
    timer = setTimeout(fire, Math.max(0, Math.min(deadline - now(), maxStepMs)));
    if (options.unref !== false) timer.unref?.();
  };
  const fire = () => {
    timer = null;
    if (cancelled) return;
    if (deadline - now() > 0) arm();
    else callback();
  };
  arm();
  return {
    cancel: () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
