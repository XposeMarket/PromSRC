/**
 * chrome-signin-sync.ts - "Always use my Chrome sign-ins" grant.
 *
 * When the user turns the grant on (Settings toggle or mobile "Always do this"),
 * opening a site in the in-house browser copies that site's Chrome sign-in
 * (site + siblings + auth providers) through the paired Personal Chrome
 * extension. Cookie values never leave the Electron/extension path; logs carry
 * counts and domains only.
 *
 * Dependencies are injected (deps) so the regression test runs without Electron
 * or a live relay.
 */
import { randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';

import { getConfig } from '../../config/config';
import { getUserChromeRelay } from '../user-chrome-relay.js';
import { callInHouseBrowser } from './inhouse.js';
import { LOGIN_IMPORT_PROVIDER_DOMAINS, LOGIN_IMPORT_SIBLING_DOMAINS, registrableDomain } from './inhouse-actions.js';

export interface ChromeSigninGrant { enabled: boolean; grantedAt?: string; token?: string }

export interface GoogleAccount { email: string; name?: string; signedIn: boolean }

export interface ChromeSiteSummary { site: string; cookies: number }

export interface ChromeSigninSyncResult {
  synced: boolean;
  imported: number;
  domain: string;
  reason?: string;
}

/** The tab/profile the operation observed before any cookie write or reload. */
export interface ChromeSigninWriteTarget { profileId: string; tabId: string }

export interface ChromeSigninSyncDeps {
  getGrant(): ChromeSigninGrant;
  isPaired(): boolean;
  waitForPeer(ms: number): Promise<boolean>;
  requestRelay(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<any>;
  requestCookies(domains: string[]): Promise<any[]>;
  importCookies(sessionId: string, cookies: any[], target: ChromeSigninWriteTarget, grantToken: string): Promise<number>;
  reload(sessionId: string, target: ChromeSigninWriteTarget): Promise<void>;
  now(): number;
}

const SYNC_TTL_MS = 20 * 60 * 1000;
const MAX_SYNC_DOMAINS = 20;
const SITE_LIMIT = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RELOAD_EXTENSION_MESSAGE = 'Your Chrome is still running the old Prometheus extension. In Chrome open chrome://extensions and press the reload icon on "Prometheus Personal Chrome", then try again.';

export function chromeSigninGrantFile(): string {
  return path.join(getConfig().getConfigDir(), 'chrome-signin-sync.json');
}

/** Missing or broken file means the grant is off. */
export function readChromeSigninGrant(file: string = chromeSigninGrantFile()): ChromeSigninGrant {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value?.enabled !== true) return { enabled: false };
    return { enabled: true, token: value.token || value.grantedAt, grantedAt: typeof value.grantedAt === 'string' ? value.grantedAt : undefined };
  } catch {
    return { enabled: false };
  }
}

/** Turning the grant off clears the sync cache so auto-sync stops immediately. */
export function setChromeSigninGrant(enabled: boolean, file: string = chromeSigninGrantFile(), now: number = Date.now()): ChromeSigninGrant {
  grantEpoch += 1; // revokes in-flight auto-sync even if the grant is turned off and on again
  const grant: ChromeSigninGrant = enabled
    ? { enabled: true, token: randomUUID(), grantedAt: new Date(now).toISOString() }
    : { enabled: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(grant, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (!enabled) clearChromeSigninSyncCache();
  return grant;
}

/** Google ListAccounts returns an XSSI-prefixed JSON array; walk it defensively. */
export function parseGoogleListAccounts(raw: string): GoogleAccount[] {
  try {
    const text = String(raw || '').trim().replace(/^\)\]\}'\s*/, '');
    if (!text) return [];
    const data = JSON.parse(text);
    const out: GoogleAccount[] = [];
    const seen = new Set<string>();
    const walk = (node: any, depth: number) => {
      if (!Array.isArray(node) || depth > 8) return;
      const emailIndex = node.findIndex(v => typeof v === 'string' && EMAIL_RE.test(v));
      if (emailIndex >= 0) {
        const email = String(node[emailIndex]).trim();
        const key = email.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          const before = emailIndex > 0 ? node[emailIndex - 1] : undefined;
          const name = typeof before === 'string' && before.trim() && !EMAIL_RE.test(before) ? before.trim() : undefined;
          out.push({ email, ...(name ? { name } : {}), signedIn: node[5] !== 0 });
        }
        return;
      }
      for (const child of node) walk(child, depth + 1);
    };
    walk(data, 0);
    return out;
  } catch {
    return [];
  }
}

/** Normalizes the email list from Google's account switcher page (deduped, lowercased). */
export function googleAccountsFromEmails(emails: unknown): GoogleAccount[] {
  const out: GoogleAccount[] = [];
  const seen = new Set<string>();
  for (const value of Array.isArray(emails) ? emails : []) {
    const email = String(value || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ email, signedIn: true });
  }
  return out;
}

/** Groups cookie counts by registrable domain. Names and values never appear. */
export function summarizeChromeSites(sites: Array<{ domain?: unknown; count?: unknown }>): ChromeSiteSummary[] {
  const totals = new Map<string, number>();
  for (const entry of Array.isArray(sites) ? sites : []) {
    const host = String(entry?.domain || '').trim().toLowerCase().replace(/^\.+/, '');
    if (!host) continue;
    const site = registrableDomain(host);
    totals.set(site, (totals.get(site) || 0) + Math.max(0, Number(entry?.count) || 0));
  }
  return [...totals.entries()]
    .map(([site, cookies]) => ({ site, cookies }))
    .sort((a, b) => b.cookies - a.cookies || a.site.localeCompare(b.site))
    .slice(0, SITE_LIMIT);
}

function isIpHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/** Registrable domain first, then siblings and auth providers. [] when not syncable. */
export function syncDomainsFor(url: string): string[] {
  let parsed: URL;
  try { parsed = new URL(String(url || '')); } catch { return []; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || isIpHost(host)) return [];
  const site = registrableDomain(host);
  if (!site || !site.includes('.')) return [];
  const list = [site, ...(LOGIN_IMPORT_SIBLING_DOMAINS[site] || []), ...LOGIN_IMPORT_PROVIDER_DOMAINS];
  return [...new Set(list)].slice(0, MAX_SYNC_DOMAINS);
}

const syncCache = new Map<string, number>();
// Bumped on every grant set/clear. An in-flight sync compares it across async boundaries.
let grantEpoch = 0;
const UNPAIRED_BACKOFF_MS = 2 * 60 * 1000;
let unpairedRetryAt = 0;

export function shouldSync(profileId: string, domain: string, now: number): boolean {
  const at = syncCache.get(`${profileId}|${domain}`);
  return at === undefined || now - at >= SYNC_TTL_MS;
}

export function markSynced(profileId: string, domain: string, now: number): void {
  syncCache.set(`${profileId}|${domain}`, now);
}

export function clearChromeSigninSyncCache(): void {
  grantEpoch += 1;
  syncCache.clear();
  unpairedRetryAt = 0;
}

export async function maybeAutoSyncChromeSignins(
  deps: ChromeSigninSyncDeps,
  input: { sessionId: string; profileId: string; url: string; openedTarget?: ChromeSigninWriteTarget | null },
): Promise<ChromeSigninSyncResult> {
  let domain = '';
  try {
    if (!deps.getGrant().enabled) return { synced: false, imported: 0, domain, reason: 'disabled' };
    const domains = syncDomainsFor(input.url);
    if (!domains.length) return { synced: false, imported: 0, domain, reason: 'not-syncable' };
    domain = domains[0];
    if (!shouldSync(input.profileId, domain, deps.now())) return { synced: false, imported: 0, domain, reason: 'cached' };
    // Grant epoch at start; any change (off, or off then on) or a disabled grant revokes this sync.
    const epoch = grantEpoch;
    const grantToken = deps.getGrant().token || '';
    const revoked = () => epoch !== grantEpoch || !deps.getGrant().enabled;
    // Identity is the tab and profile the open call itself returned, fixed before any cookie
    // request. The active tab is never re-read here: a tab selected later is a different tab.
    const target = input.openedTarget;
    if (!target?.profileId || !target?.tabId) return { synced: false, imported: 0, domain, reason: 'target-unknown' };
    if (revoked()) return { synced: false, imported: 0, domain, reason: 'revoked' };
    if (!deps.isPaired()) {
      // Back off after a failed wait so an unpaired Chrome doesn't add 3s to every open.
      if (deps.now() < unpairedRetryAt) return { synced: false, imported: 0, domain, reason: 'chrome-not-paired' };
      const paired = await deps.waitForPeer(3000);
      if (revoked()) return { synced: false, imported: 0, domain, reason: 'revoked' };
      if (!paired) {
        unpairedRetryAt = deps.now() + UNPAIRED_BACKOFF_MS;
        return { synced: false, imported: 0, domain, reason: 'chrome-not-paired' };
      }
    }
    unpairedRetryAt = 0;
    const cookies = await deps.requestCookies(domains);
    if (revoked()) return { synced: false, imported: 0, domain, reason: 'revoked' };
    if (!Array.isArray(cookies) || !cookies.length) {
      // Nothing to copy: no write and no reload.
      return { synced: false, imported: 0, domain, reason: 'no-cookies' };
    }
    const imported = await deps.importCookies(input.sessionId, cookies, target, grantToken);
    // A transfer that finished after a revoke is not stamped as cached and does not reload.
    if (revoked()) return { synced: false, imported, domain, reason: 'revoked' };
    // Nothing was written: no sync claim, no cache stamp, so the next open retries.
    if (imported <= 0) return { synced: false, imported: 0, domain, reason: 'no-cookies-written' };
    markSynced(input.profileId, domain, deps.now());
    await deps.reload(input.sessionId, target);
    console.log(`[chrome-signin-sync] domain=${domain} imported=${imported}`);
    return { synced: true, imported, domain };
  } catch (err: any) {
    return { synced: false, imported: 0, domain, reason: String(err?.message || err || 'sync-failed').slice(0, 200) };
  }
}

/** Read-only: the session's active tab and profile. The tabs route neither opens nor activates a view. */
export async function captureInHouseWriteTarget(sessionId: string): Promise<ChromeSigninWriteTarget | null> {
  try {
    const res: any = await callInHouseBrowser('tabs', { sessionId });
    const profileId = String(res?.profile || '').trim();
    const tabId = String(res?.activeTabId || '').trim();
    return profileId && tabId ? { profileId, tabId } : null;
  } catch {
    return null;
  }
}

export function defaultChromeSigninDeps(): ChromeSigninSyncDeps {
  const relay = () => getUserChromeRelay();
  return {
    getGrant: () => readChromeSigninGrant(),
    isPaired: () => { try { return !!relay().getStatus().authenticated; } catch { return false; } },
    waitForPeer: async (ms: number) => { try { return !!(await relay().waitForPeer(ms)); } catch { return false; } },
    requestRelay: (method, params, timeoutMs) => relay().request(method, params, timeoutMs),
    requestCookies: async (domains: string[]) => {
      const got: any = await relay().request('cookies.forDomains', { domains }, 20_000);
      return Array.isArray(got?.cookies) ? got.cookies : [];
    },
    importCookies: async (sessionId, cookies, target, grantToken) => {
      if (!target?.profileId || !target?.tabId) throw new Error('target-unknown');
      // Electron verifies this exact profile/tab before writing; it never opens or activates a view.
      const res: any = await callInHouseBrowser('import-cookies', { sessionId, cookies, grantToken, expectedProfileId: target.profileId, expectedTabId: target.tabId });
      return Number(res?.imported || 0);
    },
    reload: async (sessionId: string, target: ChromeSigninWriteTarget) => {
      if (!target?.profileId || !target?.tabId) return;
      try { await callInHouseBrowser('navigate', { sessionId, action: 'reload', expectedProfileId: target.profileId, expectedTabId: target.tabId }); } catch {}
    },
    now: () => Date.now(),
  };
}


export interface ChromeAccountsInventory {
  paired: boolean;
  accounts: GoogleAccount[];
  sites: ChromeSiteSummary[];
  reason?: string;
}

/** Read-only inventory for agents: Google account names and site counts. No cookie names or values. */
export async function listChromeAccounts(deps: ChromeSigninSyncDeps): Promise<ChromeAccountsInventory> {
  try {
    if (!deps.isPaired()) {
      const paired = await deps.waitForPeer(3000);
      if (!paired) return { paired: false, accounts: [], sites: [], reason: 'chrome-not-paired' };
    }
    const errors: string[] = [];
    const call = (method: string, timeoutMs: number) => deps.requestRelay(method, {}, timeoutMs)
      .catch((err: any) => { errors.push(String(err?.message || err)); return null; });
    const [google, sites] = await Promise.all([call('google.accounts', 15_000), call('cookies.sites', 20_000)]);
    // An unpacked extension keeps running old code until reloaded; say so instead of "none detected".
    if (errors.some(e => /Unsupported Personal Chrome relay method/i.test(e))) {
      return { paired: true, accounts: [], sites: [], reason: RELOAD_EXTENSION_MESSAGE };
    }
    const siteRows = Array.isArray(sites) ? sites : [];
    // 1.4.1+ returns { emails } from Google's account switcher. 1.4.0 returned the
    // ListAccounts body, which Google now rejects, so treat it as a stale extension.
    if (google && !Array.isArray(google.emails)) {
      const legacy = parseGoogleListAccounts(String(google.raw || ''));
      if (!legacy.length) return { paired: true, accounts: [], sites: summarizeChromeSites(siteRows), reason: RELOAD_EXTENSION_MESSAGE };
      return { paired: true, accounts: legacy, sites: summarizeChromeSites(siteRows) };
    }
    return { paired: true, accounts: googleAccountsFromEmails(google?.emails), sites: summarizeChromeSites(siteRows) };
  } catch (err: any) {
    return { paired: false, accounts: [], sites: [], reason: String(err?.message || err || 'inventory-failed').slice(0, 200) };
  }
}
