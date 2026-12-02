/**
 * When a background agent, task or team member run finishes, close the in-app
 * browser tabs it opened (awake and asleep) so a finished run stops holding a
 * Chromium renderer each. The Dec 1 2026 pressure test found a finished chat's
 * hidden tab still alive at ~320 MB hours later.
 *
 * The tab the user is looking at in the browser panel stays open (the desktop
 * app's close route with keepPresented). Main chats are not closed here: their
 * hidden tabs go to sleep after 10 idle minutes instead.
 *
 * Callers fire and forget: this never throws and never delays the run's end.
 */
import { callInHouseBrowser, getInHouseSession, isInHouseBrowserAvailable } from './inhouse.js';
import { clearInHouseSession } from './inhouse-sessions.js';
import { browserSessionMetadata } from './state.js';
import { removePersistedBrowserSessionRecord } from './streaming.js';
import { resolveSessionId } from './extraction.js';

const RUN_END_CLOSE_TIMEOUT_MS = 8_000;

export interface FinishedRunBrowserClose {
  closedTabs: number;
  keptPresented: boolean;
}

export async function closeInHouseTabsForFinishedRun(sessionId: string, reason = 'run finished'): Promise<FinishedRunBrowserClose | null> {
  const raw = String(sessionId || '').trim();
  if (!raw) return null;
  const resolved = resolveSessionId(raw);
  // Only sessions that actually used the in-app browser make a request.
  if (!resolved || !isInHouseBrowserAvailable() || !getInHouseSession(resolved)) return null;
  try {
    const result: any = await callInHouseBrowser('close', { sessionId: resolved, keepPresented: true }, RUN_END_CLOSE_TIMEOUT_MS);
    const keptPresented = result?.keptPresented === true;
    if (!keptPresented) {
      // Same bookkeeping as browserClose: the session has no tabs left.
      clearInHouseSession(resolved);
      browserSessionMetadata.delete(resolved);
      removePersistedBrowserSessionRecord(resolved);
    }
    const closedTabs = Number(result?.closedTabs || 0);
    if (closedTabs > 0) {
      console.log(`[inhouse-browser] ${reason}: closed ${closedTabs} tab(s) for ${resolved}${keptPresented ? ' (kept the tab on screen)' : ''}`);
    }
    return { closedTabs, keptPresented };
  } catch (err: any) {
    console.warn(`[inhouse-browser] ${reason}: could not close tabs for ${resolved}: ${err?.message || err}`);
    return null;
  }
}

/** Fire-and-forget form for run teardown paths (lazy import keeps runners light). */
export function releaseInHouseBrowserAfterRun(sessionIds: Array<string | undefined | null>, reason: string): void {
  const unique = [...new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean))];
  for (const id of unique) void closeInHouseTabsForFinishedRun(id, reason).catch(() => null);
}
