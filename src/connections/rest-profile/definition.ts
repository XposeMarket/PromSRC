import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';

// Draft metadata ONLY. No credential selectors, executable hooks, grants, or free-form headers.
const field = z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine(s => !['prototype', 'constructor'].includes(s));
const path = z.string().min(2).max(256).regex(/^\/[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~-]+)*$/);
function httpsLocation(s: string, originOnly: boolean): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !isIP(u.hostname)
      && u.hostname.includes('.') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}$/.test(u.hostname)
      && !/\.(?:local|internal|localhost|invalid|onion|home\.arpa)$/.test(u.hostname)
      && (originOnly ? s === u.origin : s === u.origin + u.pathname && !/[\\%]/.test(s));
  } catch { return false; }
}
const parameterName = field.refine(s => !/(?:auth|bearer|credential|token|secret|passw(?:or)?d|signature|key)/i.test(s));
const query = z.object({ name: parameterName, value: z.string().min(1).max(180).regex(/^[A-Za-z0-9._~/-]+$/) }).strict();
const definition = z.object({
  version: z.literal(1), id: z.string().max(40).regex(/^[a-z][a-z0-9]+$/),
  aliases: z.array(z.string().max(50).regex(/^[a-z0-9]+(?:[ .-][a-z0-9]+)*$/)).max(12),
  docs: z.string().max(1024).refine(s => httpsLocation(s, false)),
  origin: z.string().max(253).refine(s => httpsLocation(s, true)),
  auth: z.enum(['Bearer', 'Key', 'Token', 'X-API-Key']),
  probe: z.object({ path, query: z.array(query).max(8), arrayField: field, itemId: field,
    // e.g. require the requested model's identifier, not just a response containing `prices: []`.
    matchId: z.string().min(1).max(180).regex(/^[A-Za-z0-9._~/-]+$/).optional(),
  }).strict(),
}).strict();
export type RestProfile = z.infer<typeof definition>;
const normalizedId = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function invalid(): never { throw new Error('INVALID_REST_PROFILE'); }

/** Parse and snapshot untrusted JSON, without echoing input. Parsing proves structure, NOT provenance. */
export function prepareRestProfile(raw: unknown, reservedIdentities: readonly string[]) {
  const parsed = definition.safeParse(raw);
  if (!parsed.success) return invalid();
  const p = parsed.data;
  const identities = [p.id, ...p.aliases].map(normalizedId);
  if (new Set(identities).size !== identities.length || reservedIdentities.some(i => identities.includes(normalizedId(i)))) {
    throw new Error('REST_PROFILE_ID_CONFLICT');
  }
  if (new Set(p.probe.query.map(q => q.name.toLowerCase())).size !== p.probe.query.length) return invalid();
  // Normalize collection order, keep case and spelling of path/query values intact.
  p.aliases.sort(); p.probe.query.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // Canonical bytes, not a mutable reference. A digest is an integrity label, never an approval.
  const json = JSON.stringify(p);
  return Object.freeze({ json, digest: createHash('sha256').update(json).digest('hex'), toolName: `connector_${p.id}_api_request` });
}

/** For host-side use with reviewed data. URLSearchParams owns encoding; the draft cannot supply a URL as a path. */
export function probeTarget(p: RestProfile): string {
  const u = new URL(p.probe.path, p.origin);
  for (const { name, value } of p.probe.query) u.searchParams.set(name, value);
  return u.href;
}
