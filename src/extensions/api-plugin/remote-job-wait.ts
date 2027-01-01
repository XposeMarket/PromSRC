import { setTimeout as delay } from 'node:timers/promises';
import type { PrometheusToolExecutionResult } from '../runtime-api.js';

const MAX_WAIT_MS = 25_000;
const WAITABLE = 'fal queue /requests/{id}/status (not /stream), GitHub Actions run, job or check-run by ID';
export const jobWaitParameter = { type: 'integer', minimum: 1, maximum: MAX_WAIT_MS, description: `Bounded GET wait (ms): ${WAITABLE}. Reuse the GET if pending.` };

export function jobStatusPath(connector: string, method: string, path: string): boolean {
  if (method !== 'GET') return false;
  const pathname = path.split('?')[0];
  if (connector === 'github') return /^\/repos\/[\w.-]+\/[\w.-]+\/(?:actions\/(?:runs|jobs)|check-runs)\/\d+$/.test(pathname);
  return connector === 'fal' && /^\/(?:[\w.-]+\/)+requests\/[\w-]+\/status$/.test(pathname);
}

type Reply = PrometheusToolExecutionResult;
type Read = (signal?: AbortSignal, observed?: (state: unknown) => void) => Promise<Reply>;

// Only known pending states schedule another read. Errors, terminal and new
// provider states return the original response for interpretation by the caller.
const pending = new Set(['in_queue', 'in_progress', 'queued', 'waiting', 'pending', 'requested']);

export async function readJobStatus(connector: string, method: string, path: string, budget: unknown, read: Read, cancellation?: AbortSignal): Promise<Reply> {
  if (budget === undefined) return read();
  // Some models send every number as text.
  if (typeof budget === 'string' && /^\d+$/.test(budget.trim())) budget = Number(budget);
  if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 1 || budget > MAX_WAIT_MS) {
    return { result: 'wait_ms must be an integer from 1 to 25000. Nothing was requested.', error: true };
  }
  if (!jobStatusPath(connector, method, path)) {
    if (method !== 'GET') return { result: `wait_ms only works on a GET. Nothing was requested; repeat this ${method} without it.`, error: true };
    const reply = await read(cancellation);
    return { ...reply, result: `${reply.result}\n[wait_ms ignored: this path was read once. It waits only on ${WAITABLE}.]` };
  }
  const deadline = AbortSignal.timeout(budget);
  const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
  let lastState = '';
  let onAbort: () => void;
  const stopped = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); });
  signal.addEventListener('abort', onAbort!, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      let state = '';
      const reply = await Promise.race([read(signal, (value) => { if (typeof value === 'string') state = value.toLowerCase(); }), stopped]);
      signal.throwIfAborted();
      if (reply.error || !pending.has(state)) return reply;
      lastState = state;
      await delay(2000, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    const cancelled = !!cancellation?.aborted;
    return { result: `${connector} GET ${path}: observation ${cancelled ? 'cancelled' : 'deadline reached'} (${lastState ? 'last observed ' + lastState : 'no status observed'}). Reuse this status path to check again.`, error: cancelled };
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}
