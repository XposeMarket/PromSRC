/**
 * Protected-entry lock: every desktop_* tool is refused while the owner types a
 * plugin key in the desktop app's protected form, so automation cannot read or
 * drive it. Electron main reports open/close (electron/protected-entry-lock.js),
 * signed with a key derived from the per-launch owner token, which only Electron
 * main and gateway memory hold (scrubbed from env at boot).
 */
import crypto from 'crypto';
import { secureAccessOwnerToken } from './secure-access-owner';

const LOCK_MAX_MS = 150_000;

type KeySource = () => string;
let keySource: KeySource = secureAccessOwnerToken;
let lockUntil = 0;
let lastLockTs = 0;
/** Test seam only. */
export function setConsentKeySourceForTests(fn: KeySource | null): void { keySource = fn || secureAccessOwnerToken; lockUntil = 0; lastLockTs = 0; }

export function deriveConsentKey(ownerToken: string): Buffer | null {
  if (!/^[a-f0-9]{64}$/.test(String(ownerToken || ''))) return null;
  return crypto.createHmac('sha256', ownerToken).update('prometheus-owner-consent-v1').digest();
}
function safeHexEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex'); const y = Buffer.from(b, 'hex');
  return x.length === 32 && y.length === 32 && crypto.timingSafeEqual(x, y);
}

export function lockCanonical(active: boolean, ts: number): string { return `lock|${active ? 1 : 0}|${ts}`; }
/** Electron main reports open/close of the protected form. HMAC-authenticated, monotonic. */
export function applyConsentLock(body: { active?: unknown; ts?: unknown; mac?: unknown }, now = Date.now()): boolean {
  const key = deriveConsentKey(keySource()); if (!key) return false;
  const active = body?.active === true; const ts = Number(body?.ts); const mac = String(body?.mac || '');
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 30_000 || ts <= lastLockTs || !/^[a-f0-9]{64}$/.test(mac)) return false;
  const want = crypto.createHmac('sha256', key).update(lockCanonical(active, ts)).digest('hex');
  if (!safeHexEqual(want, mac)) return false;
  lastLockTs = ts;
  lockUntil = active ? now + LOCK_MAX_MS : 0;
  return true;
}
export function ownerConsentActive(now = Date.now()): boolean { return lockUntil > now; }
