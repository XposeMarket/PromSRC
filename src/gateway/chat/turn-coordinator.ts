import crypto from 'crypto';

// Admission must keep active request identities even after the replay TTL.
export const mainChatRequestDedupe = new Map<string, { at: number; sessionId: string; streamId: string; fingerprint: string }>();
const MAIN_CHAT_REQUEST_DEDUPE_TTL_MS = 2 * 60 * 1000;

export function normalizeClientRequestId(input: unknown): string {
  return String(input || '').trim().replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 160);
}

export function fingerprintMainChatRequest(input: Record<string, any>): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    message: input.message,
    pinnedMessages: input.pinnedMessages,
    attachments: input.attachments,
    attachmentPreviews: input.attachmentPreviews,
    reasoning: input.reasoning,
    callerContext: input.callerContext,
    excludedSkillIds: input.excludedSkillIds || input.excludedMatchingSkillIds,
    selectedSkillIds: input.selectedSkillIds || input.forcedSkillIds || input.matchedSkillIds,
  })).digest('hex');
}

export function pruneMainChatRequestDedupe(getMainChatStream: (id: string) => { active: boolean; streamId: string } | null | undefined, now = Date.now()): void {
  for (const [key, entry] of mainChatRequestDedupe.entries()) {
    const activeStream = getMainChatStream(entry.sessionId);
    if (activeStream?.active && activeStream.streamId === entry.streamId) continue;
    if (now - Number(entry?.at || 0) > MAIN_CHAT_REQUEST_DEDUPE_TTL_MS) {
      mainChatRequestDedupe.delete(key);
    }
  }
}

export function mainChatRequestDedupeKey(sessionId: string, clientRequestId: string): string {
  return `${String(sessionId || 'default')}::${clientRequestId}`;
}


export interface SessionTurnLease {
  sessionId: string;
  leaseId: string;
  acquiredAt: number;
}

type TurnWaiter = {
  resolve: (lease: SessionTurnLease) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

export type TurnAdmissionDecision =
  | { kind: 'new' }
  | { kind: 'duplicate'; streamId: string }
  | { kind: 'busy'; streamId?: string }
  | { kind: 'idempotency_conflict'; streamId: string };

export function decideTurnAdmission(input: {
  active: boolean;
  activeStreamId?: string;
  clientRequestId?: string;
  fingerprint: string;
  previous?: { streamId: string; fingerprint: string } | null;
}): TurnAdmissionDecision {
  const requestId = String(input.clientRequestId || '').trim();
  if (requestId && input.previous) {
    if (input.previous.fingerprint !== input.fingerprint) {
      return { kind: 'idempotency_conflict', streamId: input.previous.streamId };
    }
    return { kind: 'duplicate', streamId: input.previous.streamId };
  }
  if (input.active) return { kind: 'busy', streamId: input.activeStreamId };
  return { kind: 'new' };
}

export class SessionTurnCoordinator {
  private readonly active = new Map<string, SessionTurnLease>();
  private readonly waiters = new Map<string, TurnWaiter[]>();

  isActive(sessionId: string): boolean {
    return this.active.has(this.normalizeSessionId(sessionId));
  }

  getActive(sessionId: string): SessionTurnLease | null {
    return this.active.get(this.normalizeSessionId(sessionId)) || null;
  }

  tryAcquire(sessionId: string): SessionTurnLease | null {
    const sid = this.normalizeSessionId(sessionId);
    if (this.active.has(sid)) return null;
    const lease = this.createLease(sid);
    this.active.set(sid, lease);
    return lease;
  }

  acquire(sessionId: string, signal?: AbortSignal): Promise<SessionTurnLease> {
    const sid = this.normalizeSessionId(sessionId);
    if (signal?.aborted) return Promise.reject(this.abortError());
    const immediate = this.tryAcquire(sid);
    if (immediate) return Promise.resolve(immediate);
    return new Promise<SessionTurnLease>((resolve, reject) => {
      const waiter: TurnWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const queue = this.waiters.get(sid) || [];
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          if (!queue.length) this.waiters.delete(sid);
          reject(this.abortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      const queue = this.waiters.get(sid) || [];
      queue.push(waiter);
      this.waiters.set(sid, queue);
    });
  }

  release(lease: SessionTurnLease): boolean {
    const sid = this.normalizeSessionId(lease?.sessionId);
    const current = this.active.get(sid);
    if (!current || current.leaseId !== lease?.leaseId) return false;
    this.active.delete(sid);
    this.promoteNext(sid);
    return true;
  }

  /**
   * Remove an orphaned in-memory turn and reject any callers that were waiting
   * behind it.  This is deliberately different from `release`: promoting a
   * waiter after its predecessor has lost its owning runtime can silently run
   * an old request after the user has recovered the session.
   */
  discard(sessionId: string, reason = 'The previous chat turn is no longer active.'): boolean {
    const sid = this.normalizeSessionId(sessionId);
    const hadLease = this.active.delete(sid);
    const queue = this.waiters.get(sid) || [];
    this.waiters.delete(sid);
    for (const waiter of queue) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(this.discardedError(reason));
    }
    return hadLease || queue.length > 0;
  }

  private promoteNext(sessionId: string): void {
    const queue = this.waiters.get(sessionId) || [];
    while (queue.length) {
      const waiter = queue.shift()!;
      if (waiter.signal?.aborted) continue;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      const lease = this.createLease(sessionId);
      this.active.set(sessionId, lease);
      if (!queue.length) this.waiters.delete(sessionId);
      else this.waiters.set(sessionId, queue);
      waiter.resolve(lease);
      return;
    }
    this.waiters.delete(sessionId);
  }

  private createLease(sessionId: string): SessionTurnLease {
    return { sessionId, leaseId: crypto.randomUUID(), acquiredAt: Date.now() };
  }

  private normalizeSessionId(sessionId: string): string {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('Session id is required for turn coordination.');
    return sid;
  }

  private abortError(): Error {
    const error = new Error('Turn coordination was aborted.');
    error.name = 'AbortError';
    return error;
  }

  private discardedError(message: string): Error {
    const error = new Error(message);
    error.name = 'TurnDiscardedError';
    return error;
  }
}

export const mainChatTurnCoordinator = new SessionTurnCoordinator();
