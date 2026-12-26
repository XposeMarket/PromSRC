import { isPersistentRoute, persistentDeadline, remainingPersistentMs } from '../../providers/codex-persistent';

// An admitted runtime, not a session or mutable model preference, owns the exemption.
const running = new Map<string, PersistentTurn>();
export function persistentTurnActive(runtimeId: string, now = Date.now()): boolean {
  const turn = running.get(runtimeId);
  if (!turn) return false;
  turn.check(now);
  return turn.active;
}

export class PersistentTurn {
  private timer?: ReturnType<typeof setTimeout>;
  private deadline?: number;
  private ended = false;
  active = false;
  constructor(private readonly id: string | undefined, private readonly startedAt: number,
    private readonly onExpire: () => void, private readonly signal?: AbortSignal) {}

  route(provider: string, model: string, effort: unknown, task: string, goal?: { persistentDeadlineAt?: number }) {
    this.check();
    this.active = !this.ended && !this.signal?.aborted && isPersistentRoute(provider, model, effort);
    if (!this.active) return undefined;
    if (!this.deadline) {
      const deadline = goal ? goal.persistentDeadlineAt : persistentDeadline(this.startedAt, task);
      const remaining = remainingPersistentMs(deadline);
      this.deadline = deadline;
      if (this.id) running.set(this.id, this);
      this.signal?.addEventListener('abort', this.close, { once: true });
      this.timer = setTimeout(this.expire, remaining);
      this.timer.unref();
    }
    return this.deadline;
  }
  check(now = Date.now()) {
    if (this.deadline && now >= this.deadline) this.expire();
  }
  private expire = () => {
    if (this.ended) return;
    this.close();
    this.onExpire();
  };
  close = () => {
    this.active = false;
    this.ended = true;
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort', this.close);
    if (this.id && running.get(this.id) === this) running.delete(this.id);
  };
}
