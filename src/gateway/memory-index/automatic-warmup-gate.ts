// Automatic memory recall must not be skipped just because a turn started while
// the startup warmup of the automatic search workers is still booting (the
// gateway listener no longer waits for them). A turn that finds a warmup in
// flight waits for it, bounded; with no warmup in flight nothing waits.

export type WarmupWaitOutcome = 'none' | 'settled' | 'timeout' | 'aborted';

/** Await an in-flight warmup for at most timeoutMs. Never rejects. */
export async function awaitPendingWarmup(
  pending: Promise<unknown> | null | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WarmupWaitOutcome> {
  if (!pending) return 'none';
  if (signal?.aborted) return 'aborted';
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race<WarmupWaitOutcome>([
      pending.then(() => 'settled' as const, () => 'settled' as const),
      new Promise<WarmupWaitOutcome>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs)); }),
      new Promise<WarmupWaitOutcome>((resolve) => {
        if (!signal) return;
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface AutomaticWorkerLoad { ready: number; active: number; queued: number }

// Bound on re-check rounds (warmup, then each slot's first-query prewarm) so a
// getter that keeps handing back already-settled promises cannot spin.
const MAX_WARMUP_WAIT_ROUNDS = 8;

/**
 * Decide whether automatic retrieval can run. When no slot is usable but
 * warmup work is pending (the process warmup, then the first-query prewarm
 * that keeps each fresh slot 'busy'), wait for it and re-check, repeating
 * until a slot is usable, nothing is pending, the signal aborts, or ONE
 * overall deadline (timeoutMs from the start of the wait) passes.
 */
export async function resolveAutomaticWorkerReadiness<S extends AutomaticWorkerLoad>(deps: {
  getStatus: () => S;
  getPendingWarmup: () => Promise<unknown> | null | undefined;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ usable: boolean; status: S; waited: WarmupWaitOutcome; waitMs: number }> {
  const usable = (s: S) => s.ready > 0 || s.active > 0 || s.queued > 0;
  let status = deps.getStatus();
  if (usable(status)) return { usable: true, status, waited: 'none', waitMs: 0 };
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, deps.timeoutMs);
  let waited: WarmupWaitOutcome = 'none';
  for (let round = 0; round < MAX_WARMUP_WAIT_ROUNDS && !usable(status); round++) {
    const pending = deps.getPendingWarmup();
    if (!pending) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) { waited = 'timeout'; break; }
    waited = await awaitPendingWarmup(pending, remainingMs, deps.signal);
    status = deps.getStatus();
    if (waited !== 'settled') break;
  }
  return { usable: usable(status), status, waited, waitMs: Date.now() - startedAt };
}
