/**
 * Post-listen background warmups (skill catalog warm, internal watch and
 * thread supervision first scans, memory-atom prewarm, GPU probe) are not
 * readiness dependencies, but each one blocks the event loop for tens to
 * hundreds of milliseconds. Started on fixed timers right after listen they
 * landed exactly on the desktop renderer's first burst of ~150 module and API
 * requests: the first load after a launch took ~950ms to a usable composer
 * against ~280ms for the same page on an idle gateway (Dec 10 2026 bench).
 *
 * whenRequestsQuiet() lets those warmups wait until the HTTP traffic that
 * follows listen has paused, with a hard cap so nothing is starved: a gateway
 * with no UI attached starts them at their original delay.
 */

let lastRequestAt = 0;

/** Record that an HTTP request (or upgrade) just started. Cheap; call per request. */
export function noteGatewayRequest(now = Date.now()): void {
  lastRequestAt = now;
}

export interface QuietWindowOptions {
  /** Never start earlier than this (the warmup's original fixed delay). */
  minDelayMs: number;
  /** Start once no request has begun for this long. */
  quietMs?: number;
  /** Start by this time regardless of traffic. */
  maxDelayMs?: number;
}

export const STARTUP_QUIET_MS = 500;
export const STARTUP_QUIET_MAX_DELAY_MS = 4_000;

export function whenRequestsQuiet(options: QuietWindowOptions, clock: () => number = Date.now): Promise<void> {
  const minDelayMs = Math.max(0, options.minDelayMs);
  const quietMs = Math.max(0, options.quietMs ?? STARTUP_QUIET_MS);
  const maxDelayMs = Math.max(minDelayMs, options.maxDelayMs ?? STARTUP_QUIET_MAX_DELAY_MS);
  const startedAt = clock();
  return new Promise((resolve) => {
    const check = (): void => {
      const now = clock();
      const elapsed = now - startedAt;
      const quietFor = now - lastRequestAt;
      if (elapsed >= maxDelayMs || (elapsed >= minDelayMs && quietFor >= quietMs)) {
        resolve();
        return;
      }
      const untilMin = minDelayMs - elapsed;
      const untilQuiet = quietMs - quietFor;
      const waitMs = Math.min(maxDelayMs - elapsed, Math.max(untilMin, untilQuiet, 25));
      const timer = setTimeout(check, waitMs);
      (timer as any).unref?.();
    };
    check();
  });
}
