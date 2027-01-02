export const DEFAULT_PROCESS_WAIT_MS = 10_000;
/** Longest process_wait. Matches BLOCKING_WAIT_CAP_MS, the chat watchdog's allowance for a wait. */
export const MAX_PROCESS_WAIT_MS = 30 * 60_000;
/** Longest a run stays in the foreground before returning its runId. */
export const MAX_RUN_YIELD_MS = 300_000;
/** A new message lets a foreground command run this long before the run yields. */
export const RUN_INTERRUPT_GRACE_MS = 5_000;
export function processWaitBudget(raw: unknown, defaultMs = DEFAULT_PROCESS_WAIT_MS, maxMs = MAX_PROCESS_WAIT_MS): number {
  const value = Number(raw ?? defaultMs);
  return Number.isFinite(value) ? Math.max(1_000, Math.min(maxMs, value)) : defaultMs;
}

/** How often a wait on a live command renews the progress time of its task or plan. */
export const LIVE_WAIT_PROGRESS_MS = 5 * 60_000;
/** The periodic wait update, sent only while the command is known to be running. */
export function isLiveProcessWait(event: string, data: any): boolean {
  return event === 'tool_progress' && data?.phase === 'waiting' && data?.processRunning === true;
}

/** Compact m:ss clock for user-facing wait progress, e.g. 75_000 -> "1:15". */
export function formatWaitClock(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export type WaitCancellation = { aborted: boolean; signal?: AbortSignal };
export type BoundedWaitResult<T> =
  | { kind: 'completed'; value: T }
  | { kind: 'deadline' }
  | { kind: 'cancelled' }
  | { kind: 'interrupted' }
  | { kind: 'unavailable' };
export interface WaitClock {
  now(): number;
  every(callback: () => void, ms: number): unknown;
  after(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
const systemClock: WaitClock = {
  now: Date.now,
  every: (fn, ms) => setInterval(fn, ms),
  after: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => { clearTimeout(handle as NodeJS.Timeout); clearInterval(handle as NodeJS.Timeout); },
};

/** Observation only: cancellation must never terminate the observed process. */
export async function boundedProcessWait<T>(options: {
  timeoutMs?: unknown;
  cancellation?: WaitCancellation;
  subscribe: (complete: (value: T | null) => void, fail: (error: unknown) => void) => () => void;
  onProgress?: (elapsedMs: number, budgetMs: number) => void;
  /** End the wait early, e.g. for a new chat message. Ignored until `afterMs` has passed. */
  interrupt?: { afterMs?: number; subscribe: (interrupt: () => void) => () => void };
}, clock: WaitClock = systemClock): Promise<BoundedWaitResult<T>> {
  const budget = processWaitBudget(options.timeoutMs);
  const started = clock.now();
  const deadline = started + budget;
  const token = options.cancellation;
  const cancelled = () => token?.aborted || token?.signal?.aborted;
  if (cancelled()) return { kind: 'cancelled' };
  let settled = false;
  let unsubscribe: (() => void) | undefined;
  let stopInterrupt: (() => void) | undefined;
  const handles: unknown[] = [];
  let onAbort = () => {};
  try {
    return await new Promise<BoundedWaitResult<T>>((resolve, reject) => {
      const finish = (result: BoundedWaitResult<T>) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      onAbort = () => finish({ kind: 'cancelled' });
      token?.signal?.addEventListener('abort', onAbort, { once: true });
      if (cancelled()) { onAbort(); return; }
      handles.push(clock.after(() => finish({ kind: cancelled() ? 'cancelled' : 'deadline' }), budget));
      // Some agent owners mutate the wrapper even when a native signal also exists.
      if (token) handles.push(clock.every(() => { if (cancelled()) onAbort(); }, 100));
      if (options.onProgress) handles.push(clock.every(() => {
        if (settled) return;
        if (cancelled()) { onAbort(); return; }
        if (clock.now() >= deadline) { finish({ kind: 'deadline' }); return; }
        try { options.onProgress?.(clock.now() - started, budget); } catch { /* advisory transport */ }
      }, 15_000));
      unsubscribe = options.subscribe((value) => {
        if (cancelled()) { onAbort(); return; }
        if (clock.now() >= deadline) { finish({ kind: 'deadline' }); return; }
        finish(value === null ? { kind: 'unavailable' } : { kind: 'completed', value });
      }, (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      const { interrupt } = options;
      if (interrupt && !settled) {
        const listen = () => { stopInterrupt = interrupt.subscribe(() => finish({ kind: cancelled() ? 'cancelled' : 'interrupted' })); };
        if (interrupt.afterMs) handles.push(clock.after(listen, interrupt.afterMs));
        else listen();
      }
    });
  } finally {
    settled = true;
    for (const handle of handles) clock.clear(handle);
    token?.signal?.removeEventListener('abort', onAbort);
    unsubscribe?.();
    stopInterrupt?.();
  }
}
