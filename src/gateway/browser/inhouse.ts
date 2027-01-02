
/**
 * browser-tools.ts - Browser Automation for Prometheus
 *
 * Strategy: use the Electron in-house browser by default in the desktop app.
 * The Prometheus-owned Chrome/CDP lane and the user's Chrome extension remain
 * available as explicit secondary targets.
 * Background agents, tasks, and team agents get isolated persistent profiles
 * and CDP ports derived from their stable owner identity.
 *
 * Snapshot: DOM-based element scraping (reliable across all Playwright versions).
 * No dependency on deprecated page.accessibility or page.ariaSnapshot APIs.
 */

import { getInHouseBrowserRpcConfig } from './chrome.js';
import { InHouseBrowserSession, BrowserSessionMetadata } from './types.js';
import { inHouseSessions, invalidateBrowserScreenshot, mainBrowserProfileDirectoryPreferences } from './state.js';
import { resolveSessionId } from './extraction.js';
import { inAppBrowserPolicyPayload } from './inapp-browser-settings.js';


export function isInHouseBrowserAvailable(): boolean {
  return !!getInHouseBrowserRpcConfig();
}

// The desktop app answers page problems itself (busy page after 10 s, slow load
// returns "still loading" after 15 s, a full render queue waits up to 8 s), so
// these only fire when the app's own process does not answer at all.
const INHOUSE_DEFAULT_TIMEOUT_MS = 25_000;
const INHOUSE_ROUTE_TIMEOUT_MS: Record<string, number> = {
  open: 35_000,
  navigate: 35_000,
  'new-tab': 35_000,
  attach: 35_000,
  state: 12_000,
  tabs: 12_000,
  metrics: 12_000,
};

/** Default RPC timeout for a route; callers with their own budget pass timeoutMs. */
export function inHouseRouteTimeoutMs(route: string): number {
  return INHOUSE_ROUTE_TIMEOUT_MS[String(route || '').replace(/^\/+/, '')] || INHOUSE_DEFAULT_TIMEOUT_MS;
}

/** Plain-language reason for an RPC transport failure (not a page failure). */
export function describeInHouseTransportError(route: string, error: any, timeoutMs: number): string {
  const name = String(route || '').replace(/^\/+/, '') || 'request';
  if (error?.name === 'AbortError') {
    return `The Prometheus desktop app did not answer the in-app browser "${name}" request within ${Math.round(timeoutMs / 1000)} s. The app may be frozen or very busy; try again in a moment.`;
  }
  const code = String(error?.cause?.code || error?.code || '');
  if (/ECONNREFUSED|ECONNRESET|EPIPE/.test(code) || /ECONNREFUSED/.test(String(error?.message || ''))) {
    return 'The in-app browser is not reachable: the Prometheus desktop app is closed or restarting.';
  }
  return `Could not reach the in-app browser: ${error?.message || error}`;
}

// Page dialogs (alert/confirm/prompt/beforeunload) reported by the desktop app,
// held per session until the next browser tool result shows them to the agent.
const pendingInHouseDialogNotes = new Map<string, string[]>();
const MAX_DIALOG_NOTES_PER_SESSION = 20;
const MAX_DIALOG_NOTE_SESSIONS = 50;

export function rememberInHouseDialogNotes(sessionId: string, notes: unknown): void {
  if (!Array.isArray(notes) || !notes.length) return;
  const key = resolveSessionId(sessionId);
  const list = pendingInHouseDialogNotes.get(key) || [];
  for (const note of notes) if (typeof note === 'string' && note.trim()) list.push(note.trim());
  pendingInHouseDialogNotes.delete(key);
  pendingInHouseDialogNotes.set(key, list.slice(-MAX_DIALOG_NOTES_PER_SESSION));
  while (pendingInHouseDialogNotes.size > MAX_DIALOG_NOTE_SESSIONS) {
    const oldest = pendingInHouseDialogNotes.keys().next().value;
    if (oldest === undefined) break;
    pendingInHouseDialogNotes.delete(oldest);
  }
}

export function takeInHouseDialogNotes(sessionId: string): string[] {
  const key = resolveSessionId(sessionId);
  const notes = pendingInHouseDialogNotes.get(key) || [];
  pendingInHouseDialogNotes.delete(key);
  return notes;
}

// Every request carries the user's in-app browser settings (ad blocking,
// awake tabs per chat) with a stamp; the desktop app applies them when the
// stamp changes, so a restarted app is never left on stale settings.
function withInHouseBrowserPolicy(route: string, payload: Record<string, any>): Record<string, any> {
  const name = String(route || '').replace(/^\/+/, '');
  if (name === 'policy' || name.startsWith('protected-')) return payload || {};
  try {
    return { ...(payload || {}), policy: inAppBrowserPolicyPayload() };
  } catch {
    return payload || {};
  }
}

// Tab notes from the desktop app (a tab was put to sleep, woken, or closed at
// the per-chat limit) are shown to the agent with the page dialog reports.
function inHouseResultNotes(data: any): string[] {
  const dialogs = Array.isArray(data?.dialogs) ? data.dialogs : [];
  const tabNotes = Array.isArray(data?.tabNotes)
    ? data.tabNotes.filter((note: unknown) => typeof note === 'string' && note.trim()).map((note: string) => `NOTE: ${note.trim()}`)
    : [];
  return [...dialogs, ...tabNotes];
}

// Waiting site-permission requests in a reply go to inapp-site-permissions.ts
// (registered there, so this module has no import cycle with it).
type PermissionRequestListener = (sessionId: string, requests: unknown[]) => void;
let permissionRequestListener: PermissionRequestListener | null = null;
export function setInHousePermissionRequestListener(listener: PermissionRequestListener | null): void {
  permissionRequestListener = listener;
}

// No usable reply (timeout, dropped connection, unreadable body): the request
// may still be running in the desktop app. Input callers lock the tab on this.
function inHouseTransportError(message: string): Error {
  return Object.assign(new Error(message), { inHouseTransport: true });
}

export async function callInHouseBrowser<T = any>(route: string, payload: Record<string, any> = {}, timeoutMs?: number): Promise<T> {
  const cfg = getInHouseBrowserRpcConfig();
  if (!cfg) {
    throw new Error('Prometheus in-house browser is only available in the Electron desktop app.');
  }
  // A reload can replace the document without changing its URL or tab id.
  if (payload.sessionId && ['open', 'navigate', 'select-tab', 'new-tab', 'close-tab', 'viewport'].includes(route)) {
    invalidateBrowserScreenshot(payload.sessionId);
  }
  const budgetMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : inHouseRouteTimeoutMs(route);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), budgetMs) : null;
  let resp: any;
  try {
    resp = await fetch(`${cfg.url}/${String(route || '').replace(/^\/+/, '')}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify(withInHouseBrowserPolicy(route, payload)),
      signal: controller?.signal,
    } as any);
  } catch (error: any) {
    throw inHouseTransportError(describeInHouseTransportError(route, error, budgetMs));
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  let data: any;
  try {
    data = await resp.json();
  } catch {
    throw inHouseTransportError(`Invalid JSON from in-house browser (${route}); session=${String(payload.sessionId || '')}.`);
  }
  if (payload?.sessionId) {
    rememberInHouseDialogNotes(String(payload.sessionId), inHouseResultNotes(data));
    // An empty list still matters: it lets stale permission cards be cancelled.
    if (permissionRequestListener) {
      try { permissionRequestListener(String(payload.sessionId), Array.isArray(data?.permissionRequests) ? data.permissionRequests : []); } catch {}
    }
  }
  // A well-formed error envelope ({ error: "..." }): the desktop app answered.
  if (data && typeof data === 'object' && typeof data.error === 'string' && data.error.trim()) {
    throw Object.assign(new Error(data.error), { inHouseReply: true });
  }
  // Anything else that is not { ok: true, result } (a bare non-OK status, ok:false
  // without a reason, a missing result) is an unknown envelope: no usable reply,
  // so input callers treat it like a lost reply and keep the tab locked.
  if (!resp.ok || data?.ok !== true || !Object.prototype.hasOwnProperty.call(data, 'result')) {
    throw inHouseTransportError(`Invalid response from in-house browser (${route}); session=${String(payload.sessionId || '')}: ${resp.ok ? 'missing success result' : `status ${resp.status} without an error`}.`);
  }
  return data.result as T;
}

/** Sends the saved in-app browser settings now. Returns the app's memory status, or null when the app is not running. */
export async function pushInHouseBrowserPolicy(): Promise<any | null> {
  if (!isInHouseBrowserAvailable()) return null;
  try {
    return await callInHouseBrowser('policy', inAppBrowserPolicyPayload(), 8_000);
  } catch {
    return null;
  }
}

/** Awake/asleep tab counts, limits and ad blocking status, or null when the app is not running. */
export async function readInHouseBrowserMemory(): Promise<any | null> {
  if (!isInHouseBrowserAvailable()) return null;
  try {
    return await callInHouseBrowser('memory', {}, 4_000);
  } catch {
    return null;
  }
}

export function getInHouseSession(sessionId: string): InHouseBrowserSession | undefined {
  return inHouseSessions.get(resolveSessionId(sessionId));
}

export function normalizeInHouseTabs(tabs: unknown): InHouseBrowserSession['tabs'] {
  if (!Array.isArray(tabs)) return [];
  return tabs.map((tab: any, index) => ({
    id: String(tab?.id || tab?.tabId || `native-tab-${index + 1}`).trim(),
    index: Number.isFinite(Number(tab?.index)) ? Number(tab.index) : index,
    title: String(tab?.title || '').trim() || 'New Tab',
    url: String(tab?.url || 'about:blank').trim() || 'about:blank',
    loading: tab?.loading === true,
    active: tab?.active === true,
    asleep: tab?.asleep === true,
    canGoBack: tab?.canGoBack === true,
    canGoForward: tab?.canGoForward === true,
  })).filter((tab) => tab.id);
}

export function normalizeInHouseProfileId(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * Default in-house profile for agent-owned (non-main) browser sessions.
 *
 * Resolution order: the agent's own `browser_profile` setting, then the global
 * `subagent_browser_profile` setting, then the shared "main" Prometheus
 * profile. The value "isolated" (or "agent"/"own") gives the agent its own
 * persistent partition derived from its stable owner identity; any other value
 * is used as a profile id ("main" = the same logins as main chat).
 */
export const SHARED_SUBAGENT_BROWSER_PROFILE = 'main';

/** Agent-owned sessions that default onto the in-house lane (verifiers/scrapers stay on Playwright). */
export function isAgentOwnedBrowserSession(metadata: BrowserSessionMetadata): boolean {
  return metadata.ownerType === 'background' || metadata.ownerType === 'task' || metadata.ownerType === 'team-agent';
}

// Clear, actionable message for tools not yet ported to the in-house browser, so
// the agent gets guidance instead of a misleading "No browser session" error.
export function inHouseUnsupportedToolMessage(tool: string, alternative: string): string {
  return `NOTE: ${tool} is not yet available in the Prometheus in-house browser. ${alternative} (Or switch this session to the regular Chrome lane with browser_session(action:"open", target:"prometheus").)`;
}

export function normalizeChromeProfileDirectory(value: unknown): string {
  return String(value || '').trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 80);
}

export function getUserChromeProfileDirectory(sessionId: string): string {
  const resolved = resolveSessionId(sessionId);
  return mainBrowserProfileDirectoryPreferences.get(resolved)
    || normalizeChromeProfileDirectory(process.env.USER_CHROME_PROFILE_DIRECTORY || process.env.CHROME_USER_PROFILE_DIRECTORY || '');
}
