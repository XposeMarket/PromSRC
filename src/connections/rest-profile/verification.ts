import { prepareRestProfile, probeTarget, type RestProfile } from './definition.js';

interface ProbeReply { status: number; contentType?: string; json?: unknown }
// Both legs belong to one host-created, account-scoped transport. No raw key or auth material here.
// Implementations must pin approved public egress, reject redirects, limit bytes/time, and check the
// live owner grant/revision/credential generation again right before authenticated dispatch.
export interface BoundProbe {
  readonly approvedDigest: string;
  read(target: string, leg: 'anonymous' | 'account'): Promise<ProbeReply>;
}
type Outcome = 'private_read_ok' | 'approval_mismatch' | 'public_or_inconclusive' | 'incorrect_key'
  | 'insufficient_scope' | 'rate_limited' | 'service_unavailable' | 'unexpected_response';
function transient(status: number): Outcome | undefined {
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'service_unavailable';
}
function hasShape(reply: ProbeReply, p: RestProfile['probe']): boolean {
  if (!/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/i.test(reply.contentType || '')) return false;
  if (!reply.json || typeof reply.json !== 'object' || Array.isArray(reply.json) || !Object.hasOwn(reply.json, p.arrayField)) return false;
  const rows: unknown = (reply.json as Record<string, unknown>)[p.arrayField];
  if (!Array.isArray(rows)) return false;
  const ids: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.hasOwn(row, p.itemId)) return false;
    const id: unknown = row[p.itemId];
    if (typeof id !== 'string' || !id.trim()) return false;
    ids.push(id);
  }
  return p.matchId === undefined || ids.includes(p.matchId);
}

/** Internal verification primitive, not a grant or callable tool. Returns an enum, never provider bodies/errors. */
export async function verifyRestProfile(raw: unknown, binding: BoundProbe): Promise<Outcome> {
  let p: RestProfile;
  try {
    const draft = prepareRestProfile(raw, []);
    if (draft.digest !== binding.approvedDigest) return 'approval_mismatch';
    p = JSON.parse(draft.json);
  } catch { return 'approval_mismatch'; }
  const target = probeTarget(p);
  try {
    const control = await binding.read(target, 'anonymous');
    // 403 alone is ambiguous (e.g. WAF, geo-block); do not send a credential on that evidence.
    if (control.status !== 401) return transient(control.status) ?? 'public_or_inconclusive';
    const authenticated = await binding.read(target, 'account');
    if (authenticated.status === 401) return 'incorrect_key';
    if (authenticated.status === 403) return 'insufficient_scope';
    if (authenticated.status !== 200) return transient(authenticated.status) ?? 'unexpected_response';
    return hasShape(authenticated, p.probe) ? 'private_read_ok' : 'unexpected_response';
  } catch { return 'service_unavailable'; }
}
