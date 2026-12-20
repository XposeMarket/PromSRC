/**
 * Snooze state for a chat. `until` null means "until it needs me". `ackKey` is
 * the attention key (pending question/approval/failure) that was already
 * showing when the user snoozed; that same item must not wake the chat again.
 */
export interface SessionSnooze {
  at: number;
  until: number | null;
  ackKey?: string;
  ackKeys?: string[]; // Other signals already pending when this chat was snoozed.
}

export function normalizeSessionSnooze(raw: unknown): SessionSnooze | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const at = Number(source.at);
  if (!Number.isFinite(at) || at <= 0) return undefined;
  const until = source.until === null || source.until === undefined ? null : Number(source.until);
  if (until !== null && (!Number.isFinite(until) || until <= 0)) return undefined;
  const ackKey = typeof source.ackKey === 'string' && source.ackKey.trim() ? source.ackKey.trim().slice(0, 200) : undefined;
  const ackKeys = Array.isArray(source.ackKeys) ? source.ackKeys.filter((k): k is string => typeof k === 'string' && k !== ackKey) : [];
  return { at, until, ...(ackKey ? { ackKey } : {}), ...(ackKeys.length ? { ackKeys } : {}) };
}

export interface SessionAttentionSignal { reason: 'question' | 'approval' | 'failed' | 'task'; key: string; at: number }

/** Snooze stays in force until it expires or a NEW attention item arrives. Unread replies never wake it. */
export function isSnoozeInForce(snooze: unknown, signal: SessionAttentionSignal | undefined, now = Date.now()): boolean {
  const s = normalizeSessionSnooze(snooze);
  if (!s) return false;
  if (s.until !== null && s.until <= now) return false;
  if (signal && signal.key !== s.ackKey && !s.ackKeys?.includes(signal.key)) return false;
  return true;
}
