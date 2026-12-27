import { createHash, randomUUID } from 'node:crypto';
import { getModelCallWorkerPoolStatus } from '../process/model-call-worker-pool';

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type Phase = 'preparing' | 'committed' | 'discarded' | 'failed';
type Report = (id: string, phase: Phase, reason: string, tokens: number) => void;
const busy = new Set<string>();
const cooling = new Map<string, number>();
const active = new Map<string, () => void>();
const waste = new WeakMap<object, { count: number; resumeAt: number }>();

export function cancelPreparation(sessionId?: string) {
  if (sessionId) active.get(sessionId)?.();
  else for (const cancel of [...active.values()]) cancel();
}

export function hasIdleWorker() {
  const pool = getModelCallWorkerPoolStatus();
  return pool.enabled && !pool.shuttingDown && !pool.queued && pool.ready > 0;
}

/** Only the turn owning the model messages can consume this result. The gateway
 * registry holds cancellation handles, never a transferable summary. */
export class BackgroundCompaction<T> {
  private job?: { cancel: () => void; finish: (phase: Phase, reason: string) => void; result: Promise<T | undefined> };
  constructor(readonly sessionId: string, readonly report: Report) {}

  start(owner: object, pool: string, projected: number, trigger: number,
    signal: AbortSignal | undefined, capture: () => (signal: AbortSignal, charge: (tokens: number) => void) => Promise<T | undefined>) {
    if (signal?.aborted || active.has(this.sessionId) || busy.has(pool) || this.limited(pool)) return;
    const prior = waste.get(owner);
    if (prior?.resumeAt && projected < prior.resumeAt) return;
    const prepare = capture(); // Freeze the admitted frontier before yielding.
    if (prior?.resumeAt) waste.delete(owner);
    const id = randomUUID();
    const controller = new AbortController();
    let spent = 0;
    const finish = (phase: Phase, reason: string) => {
      if (active.get(this.sessionId) !== cancel) return;
      active.delete(this.sessionId);
      signal?.removeEventListener('abort', cancel);
      this.job = undefined;
      if (phase === 'committed') waste.delete(owner);
      else {
        const count = (waste.get(owner)?.count || 0) + 1;
        waste.set(owner, { count, resumeAt: count >= 2 ? projected + trigger * 0.15 : 0 });
      }
      this.report(id, phase, reason, spent);
    };
    const cancel = () => { controller.abort(); finish('discarded', 'cancelled'); };
    active.set(this.sessionId, cancel);
    busy.add(pool);
    signal?.addEventListener('abort', cancel, { once: true });
    const result = Promise.resolve().then(() => prepare(controller.signal, n => { spent += n; })).catch(error => {
      const limited = error?.status === 429 || /\b429\b|rate.limit/i.test(String(error?.message));
      if (limited) cooling.set(pool, Date.now() + 600_000);
      finish('failed', limited ? '429' : 'provider');
      return undefined;
    }).then(value => {
      if (!value) finish('failed', 'invalid');
      return controller.signal.aborted ? undefined : value;
    }).finally(() => busy.delete(pool));
    this.job = { cancel, finish, result };
    this.report(id, 'preparing', 'threshold', 0);
  }

  limited(pool: string) { return (cooling.get(pool) || 0) > Date.now(); }
  get pending() { return !!this.job; }
  async take() {
    const job = this.job;
    const candidate = await job?.result;
    return this.job === job ? candidate : undefined;
  }
  settle(hit: boolean, reason: string) { this.job?.finish(hit ? 'committed' : 'discarded', reason); }
  close() { this.job?.cancel(); }
}
