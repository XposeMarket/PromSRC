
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

import path from 'path';

import { getConfig } from '../../config/config.js';
import { getActiveWorkspace } from '../../tools/workspace-context.js';

import { BrowserSelectorPack } from './extraction.js';
import { BrowserSession } from './types.js';
import { getBrowserProfileLabel } from './chrome.js';

// Tracks the user-selected element per session so we can re-resolve its bounds
// on every frame and keep the overlay glued to the element through scroll/layout shifts.
export interface BrowserLiveSelectionTracker {
  pack: BrowserSelectorPack;
  fingerprint: string;
}

export const MAX_CACHED_BROWSER_SNAPSHOT_CHARS = 120_000;
export const MAX_NETWORK_INTERCEPT_ENTRIES = 500;

// Mask at the observation boundary. Never change the private element identity
// used to revalidate a ref, or infer a new ref from the displayed text.
export function redactSnapshotCredentials(text: string): string {
  return text
    .replace(/\b(?:GOCSPX-|gh[pousr]_|github_pat_|sk-(?:proj-|live-|test-)?|AKIA|AIza)[\w-]{8,}/g, '[redacted]')
    .replace(/\b((?:client[ _-]?secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret[ _-]?key|password)\b["']?[ \t]*[:=][ \t]*["']?|bearer[ \t]+)[^\s"'&<>]+/gi, '$1[redacted]')
    .replace(/\b((?:client[ _-]?secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret[ _-]?key)[ \t]+|copy(?: to clipboard| secret)?[: \t]+)[A-Za-z0-9_.~+/=-]{20,}/gi, '$1[redacted]');
}

export function boundedBrowserSnapshot(value: unknown): string {
  const snapshot = redactSnapshotCredentials(String(value || ''));
  if (snapshot.length <= MAX_CACHED_BROWSER_SNAPSHOT_CHARS) return snapshot;
  return `${snapshot.slice(0, MAX_CACHED_BROWSER_SNAPSHOT_CHARS)}\n[Snapshot truncated to the gateway cache limit.]`;
}

type InAppSnapshotElement = { ref?: unknown; role?: unknown; tag?: unknown; name?: unknown; selector?: unknown; isInput?: unknown; frame?: unknown };

const oneLine = (value: unknown, max: number): string => redactSnapshotCredentials(String(value ?? '').replace(/\s+/g, ' ').trim()).slice(0, max);

/**
 * Render an in-app snapshot from Electron's structured elements, whole rows
 * only, within `budget` characters. The returned `elements` are exactly the
 * rows in `text`: a ref that did not fit (or had no whole-number ref) is not
 * returned, so it can neither act nor request approval. Rows are rendered from
 * structured fields; page text is never parsed back into authority. Same row
 * format as electron/native-browser-frames.js formatNativeSnapshot.
 */
export function renderInAppSnapshotRows(
  result: { title?: unknown; url?: unknown; elements?: unknown },
  budget = MAX_CACHED_BROWSER_SNAPSHOT_CHARS,
): { text: string; elements: InAppSnapshotElement[]; omitted: number } {
  const all = (Array.isArray(result?.elements) ? result.elements : []) as InAppSnapshotElement[];
  const usable = all.filter((el) => typeof el?.ref === 'number' && Number.isSafeInteger(el.ref) && (el.ref as number) > 0);
  const header = [
    `Page: ${oneLine(result?.title || result?.url, 300)}`,
    `URL: ${oneLine(result?.url, 2000)}`,
    `Elements (${usable.length}):`,
  ];
  const footerReserve = 260;
  let used = header.join('\n').length;
  const rows: string[] = [];
  const shown: InAppSnapshotElement[] = [];
  for (const el of usable) {
    const label = oneLine(el.name, 400) || oneLine(el.selector, 200) || oneLine(el.tag, 40);
    const row = `@${el.ref} [${el.isInput === true ? 'INPUT ' : ''}${oneLine(el.role, 60) || oneLine(el.tag, 40) || 'element'}] ${label}${el.frame ? ` (in frame ${oneLine(el.frame, 120)})` : ''}`;
    if (used + 1 + row.length > Math.max(0, budget - footerReserve)) break;
    rows.push(row);
    shown.push(el);
    used += 1 + row.length;
  }
  const omitted = usable.length - shown.length;
  const footer = omitted > 0
    ? [`[Element list cut at ${shown.length} of ${usable.length} to fit this result. The ${omitted} refs after @${shown.length ? shown[shown.length - 1].ref : 0} were not shown and cannot be used; scroll or narrow the page and observe again.]`]
    : [];
  return { text: [...header, ...rows, ...footer].join('\n'), elements: shown, omitted };
}


export function browserWorkspaceRoot(): string {
  const globalWorkspace = getConfig().getConfig().workspace.path;
  return getActiveWorkspace(globalWorkspace);
}

export function formatBrowserTabs(session: BrowserSession): string {
  const pages = session.context.pages();
  if (!pages.length) return 'No tabs are open in this browser context.';
  const lines = pages.map((page: any, index: number) => {
    const active = page === session.page ? '*' : ' ';
    const title = String(session.lastPageTitle && page === session.page ? session.lastPageTitle : '').trim();
    const url = String(page.url?.() || '').trim();
    return `${active} [${index}] ${title || '(untitled)'} ${url}`;
  });
  return [
    `Browser tabs for ${getBrowserProfileLabel(session.profileKind)} (${pages.length}):`,
    ...lines,
  ].join('\n');
}
