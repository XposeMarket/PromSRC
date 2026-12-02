/**
 * Failover between connected Claude (setup-token) accounts.
 *
 * Settings lets a user connect several Anthropic accounts, but until Dec 2026
 * only the selected one was ever used: a 5-hour/weekly limit on it stopped
 * the chat even with a second account connected. The Codex, OpenAI-key and
 * xAI pools already retry the next account; this gives Claude the same rule.
 *
 * - Only failures that belong to the account move to the next one (usage or
 *   rate limits, auth, billing, "out of extra usage"). Invalid requests stay
 *   put so a bad prompt can't burn through every account, and 529/overloaded
 *   is Anthropic capacity, which the adapter already backs off and retries.
 *   5xx, 408 and 409 are server or transient request errors, not account
 *   limits, so they stay on the selected account and start no cooldown.
 * - A failed account cools down until its reset (Anthropic's unified
 *   rate-limit headers or retry-after), so later calls go straight to an
 *   account that works instead of re-hitting the limit. Cooling accounts are
 *   moved last, never dropped, and the selected account wins again once ready.
 * - State is in-process (each model-call worker learns on its first failure).
 */
import { isRetryableAccountFailure } from '../auth/provider-account-pool';

const DEFAULT_LIMIT_COOLDOWN_MS = 60_000;
const AUTH_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_MS = 8 * 24 * 60 * 60_000;

const cooldownUntil = new Map<string, number>();
const accountKey = (accountId?: string): string => String(accountId || '').trim() || 'default';

/** True when another account may succeed where this one failed. */
export function isAnthropicAccountFailure(status: number, raw: string, outOfExtraUsage = false): boolean {
  if (status === 529 || /"type"\s*:\s*"overloaded_error"/.test(String(raw || ''))) return false;
  if (outOfExtraUsage) return true;
  if (status === 401 || status === 402 || status === 403 || status === 429) return true;
  if (status === 408 || status === 409 || status >= 500) return false;
  return isRetryableAccountFailure(status, raw);
}

/** Absolute ms from an epoch-seconds, epoch-ms or ISO header value; NaN when unusable. */
function resetTime(value: unknown, now: number): number {
  if (value == null || value === '') return NaN;
  const n = Number(value);
  const ms = Number.isFinite(n) ? n * (n < 1e12 ? 1000 : 1) : Date.parse(String(value));
  return Number.isFinite(ms) && ms > now ? ms : NaN;
}

/** When this account should be tried first again, from the rejection's headers. */
export function anthropicAccountCooldownUntil(status: number, headers: Record<string, string> = {}, now = Date.now()): number {
  const resets: number[] = [];
  for (const window of ['', '-5h', '-7d']) {
    const prefix = `anthropic-ratelimit-unified${window}`;
    if (headers[`${prefix}-status`] === 'rejected') resets.push(resetTime(headers[`${prefix}-reset`], now));
  }
  const retryAfter = String(headers['retry-after'] || '');
  if (/^\d+$/.test(retryAfter)) resets.push(now + Number(retryAfter) * 1000);
  const known = resets.filter(Number.isFinite);
  const until = known.length
    ? Math.max(...known)
    : now + (status === 401 || status === 403 ? AUTH_COOLDOWN_MS : DEFAULT_LIMIT_COOLDOWN_MS);
  return Math.min(until, now + MAX_COOLDOWN_MS);
}

export function noteAnthropicAccountFailure(accountId: string | undefined, status: number, headers: Record<string, string> = {}, now = Date.now()): void {
  cooldownUntil.set(accountKey(accountId), anthropicAccountCooldownUntil(status, headers, now));
}

export function noteAnthropicAccountServed(accountId: string | undefined): void {
  cooldownUntil.delete(accountKey(accountId));
}

/** Keep the configured order, but move accounts that are still cooling down to the back (soonest reset first). */
export function orderAnthropicAccountCandidates<T extends string | undefined>(candidates: T[], now = Date.now()): T[] {
  const until = (id: T) => cooldownUntil.get(accountKey(id)) || 0;
  const ready = candidates.filter((id) => until(id) <= now);
  const cooling = candidates.filter((id) => until(id) > now).sort((a, b) => until(a) - until(b));
  return [...ready, ...cooling];
}

export function resetAnthropicAccountCooldowns(): void {
  cooldownUntil.clear();
}
