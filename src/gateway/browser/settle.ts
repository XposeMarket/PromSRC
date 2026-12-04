// Bounded post-action readiness for the Chrome (Playwright/CDP) browser lane.
//
// Replaces blind `page.waitForTimeout(N)` settles after clicks/opens/snapshots.
// Contract:
// - Hard wall-clock cap = the caller's old fixed budget (maxMs). Never slower than
//   the sleep it replaces, even if page.evaluate never resolves (navigation,
//   hung renderer): the in-page wait is raced against a Node-side timer.
// - Returns early only when ALL of these hold: the DOM stayed quiet (no mutations,
//   at least one frame painted) for quietMs, no fetch/xhr/document request that
//   the action started is still in flight, and any cross-document navigation the
//   action requested has reached DOMContentLoaded on the new document.
// - DOM quiet alone is not proof the page finished: requests the action started
//   are tracked (watch), and a late response re-arms one more quiet window.
// Mirrors the in-app lane's waitForInHouseClickReadiness (electron side).

export type PageSettleReason =
  | 'skipped'
  | 'dom_quiet'
  | 'timeout'
  | 'navigated'
  | 'navigation_timeout'
  | 'network_timeout'
  | 'hidden_unverified'
  | 'unavailable';

export interface PageSettleResult {
  settledBy: PageSettleReason;
  waitedMs: number;
}

export interface SettlePage {
  evaluate: (fn: any, arg?: any) => Promise<any>;
  waitForTimeout: (ms: number) => Promise<any>;
  waitForLoadState?: (state: 'domcontentloaded' | 'load' | 'networkidle', options?: { timeout?: number }) => Promise<any>;
}

export const DEFAULT_SETTLE_QUIET_MS = 150;
/** Observed Chrome-lane click settle cap (was a fixed 1500 ms + 500 ms sleep). */
export const CHROME_CLICK_SETTLE_MAX_MS = 2000;
const TRACKED_RESOURCE_TYPES = new Set(['document', 'xhr', 'fetch']);

export interface NavigationWatch {
  /** A main-frame document navigation was requested after the watch started. */
  navigationRequested: () => boolean;
  /** A main-frame DOMContentLoaded fired after the watch started. */
  domContentLoadedSeen: () => boolean;
  /** fetch/xhr/document requests started after the watch started and not yet finished. */
  inflight: () => number;
  /** Resolves when inflight() reaches 0 or after ms. */
  waitForIdle: (ms: number) => Promise<boolean>;
  /** Resolves on the next main-frame DOMContentLoaded or after ms. */
  waitForDomContentLoaded: (ms: number) => Promise<boolean>;
  dispose: () => void;
}

/**
 * Start BEFORE dispatching an action. A click can schedule a navigation or a
 * fetch that has not finished when the click promise resolves; the old DOM may
 * look quiet meanwhile. Pages without an event API (the extension relay shim)
 * get an inert watch.
 */
export async function startNavigationWatch(page: any): Promise<NavigationWatch | null> {
  let requested = false;
  let dcl = false;
  const pending = new Set<any>();
  const waiters = new Set<() => void>();
  const wake = () => { for (const w of Array.from(waiters)) w(); };
  const mainFrame = () => { try { return page?.mainFrame?.(); } catch { return null; } };
  const onRequest = (request: any) => {
    try {
      const type = String(request?.resourceType?.() || '');
      if (request?.isNavigationRequest?.() && request?.frame?.() === mainFrame()) requested = true;
      if (TRACKED_RESOURCE_TYPES.has(type)) pending.add(request);
    } catch {}
  };
  const onRequestDone = (request: any) => { if (pending.delete(request)) wake(); };
  // Page-level DOMContentLoaded has no document identity. Use one ordered CDP
  // event stream for both the document request and its lifecycle event.
  let cdp: any;
  let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
  const setup = async () => {
    cdp = await page.context().newCDPSession(page);
    if (expired) { void cdp.detach().catch(() => {}); return; }
    await cdp.send('Page.enable');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const frameId = frameTree.frame.id;
    let loaderId = '';
    cdp.on('Network.requestWillBeSent', (e: any) => {
      if (e.type !== 'Document' || e.frameId !== frameId) return;
      requested = true; dcl = false; loaderId = e.loaderId;
    });
    cdp.on('Page.lifecycleEvent', (e: any) => {
      if (loaderId && e.frameId === frameId && e.loaderId === loaderId && e.name === 'DOMContentLoaded') { dcl = true; wake(); }
    });
    await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await cdp.send('Network.enable');
  };
  try {
    await Promise.race([setup(), new Promise<void>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(); }, 300);
    })]);
  } catch { /* no correlated lifecycle signal: wait the navigation budget */ }
  finally { clearTimeout(timer); }
  if (expired) {
    if (cdp) void cdp.detach().catch(() => {});
    return null; // settleAfterClick keeps the conservative fixed wait
  }
  const canListen = typeof page?.on === 'function' && typeof page?.off === 'function' && typeof page?.mainFrame === 'function';
  if (canListen) {
    page.on('request', onRequest);
    page.on('requestfinished', onRequestDone);
    page.on('requestfailed', onRequestDone);

  }
  const waitUntil = (predicate: () => boolean, ms: number) => new Promise<boolean>((resolve) => {
    if (predicate()) return resolve(true);
    if (ms <= 0) return resolve(false);
    let timer: any;
    const check = () => { if (predicate()) { clearTimeout(timer); waiters.delete(check); resolve(true); } };
    timer = setTimeout(() => { waiters.delete(check); resolve(predicate()); }, ms);
    waiters.add(check);
  });
  return {
    navigationRequested: () => requested,
    domContentLoadedSeen: () => dcl,
    inflight: () => pending.size,
    waitForIdle: (ms) => waitUntil(() => pending.size === 0, ms),
    waitForDomContentLoaded: (ms) => waitUntil(() => dcl, ms),
    dispose: () => {
      for (const w of Array.from(waiters)) waiters.delete(w);
      if (cdp) void cdp.detach().catch(() => {});
      if (!canListen) return;
      try { page.off('request', onRequest); } catch {}
      try { page.off('requestfinished', onRequestDone); } catch {}
      try { page.off('requestfailed', onRequestDone); } catch {}

    },
  };
}

/**
 * Only real Playwright pages get bounded readiness. The Personal Chrome
 * extension relay shim (user-chrome-transport.ts UserChromePage) has no
 * mainFrame/request events and keeps its legacy fixed sleeps unchanged.
 */
export function supportsAdaptiveSettle(page: any): boolean {
  return typeof page?.mainFrame === 'function' && typeof page?.evaluate === 'function' && typeof page?.on === 'function';
}

/** Replacement for a trailing `page.waitForTimeout(maxMs)`: same cap, early return when ready. */
export async function settlePageWithin(page: any, maxMs: number, options?: { quietMs?: number }): Promise<PageSettleResult> {
  const ms = Math.max(0, Math.floor(Number(maxMs) || 0));
  if (ms <= 0) return { settledBy: 'skipped', waitedMs: 0 };
  if (!supportsAdaptiveSettle(page)) {
    const startedAt = Date.now();
    await page.waitForTimeout(ms);
    return { settledBy: 'timeout', waitedMs: Date.now() - startedAt };
  }
  return waitForPageSettle(page, { maxMs: ms, quietMs: options?.quietMs });
}

function isContextTeardown(err: unknown): boolean {
  const message = String((err as any)?.message || err || '');
  return /Execution context was destroyed|Cannot find context|navigat|Target closed|frame was detached/i.test(message);
}

const WALL_CLOCK_EXPIRED = Symbol('settle-wall-clock');

export function buildDomQuietScript(maxMs: number, quietMs: number): string {
  const max = Math.max(0, Math.floor(Number(maxMs) || 0));
  const quietWindow = Math.max(1, Math.floor(Number(quietMs) || DEFAULT_SETTLE_QUIET_MS));
  return `new Promise((resolve) => {
    const doc = globalThis.document;
    let finished = false, quiet, cap, observer;
    const done = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(quiet); clearTimeout(cap);
      try { observer && observer.disconnect(); } catch {}
      resolve(why);
    };
    cap = setTimeout(() => done('timeout'), ${max});
    if (!doc || !doc.documentElement) return done('unavailable');
    // Background/hidden pages do not paint; fall back to a plain quiet window.
    const hidden = !!doc.visibilityState && doc.visibilityState !== 'visible';
    const arm = () => { clearTimeout(quiet); quiet = setTimeout(() => done(hidden ? 'hidden_unverified' : 'dom_quiet'), ${quietWindow}); };
    try {
      observer = new MutationObserver(() => arm());
      observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch { return done('unavailable'); }
    if (hidden || typeof requestAnimationFrame !== 'function') arm();
    else requestAnimationFrame(() => { if (!finished) arm(); });
  })`;
}

// In-page DOM-quiet probe, raced against a Node-side wall-clock bound.
async function domQuiet(page: SettlePage, maxMs: number, quietMs: number): Promise<string | typeof WALL_CLOCK_EXPIRED> {
  let timer: any;
  const bound = new Promise<typeof WALL_CLOCK_EXPIRED>((resolve) => { timer = setTimeout(() => resolve(WALL_CLOCK_EXPIRED), maxMs); });
  // A string expression (not a function) so transpilers that inject helpers such
  // as esbuild's __name (tsx) cannot break the in-page code.
  const probe = page.evaluate(buildDomQuietScript(maxMs, quietMs));
  // A late rejection after the wall clock won must not become unhandled.
  probe.catch(() => {});
  try {
    return await Promise.race([probe, bound]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForPageSettle(
  page: SettlePage,
  options: { maxMs: number; quietMs?: number; watch?: NavigationWatch | null },
): Promise<PageSettleResult> {
  const maxMs = Math.max(0, Math.floor(Number(options?.maxMs) || 0));
  const watch = options?.watch || null;
  if (maxMs <= 0) return { settledBy: 'skipped', waitedMs: 0 };
  const quietMs = Math.max(16, Math.min(maxMs, Math.floor(Number(options?.quietMs) || DEFAULT_SETTLE_QUIET_MS)));
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const remaining = () => Math.max(0, maxMs - elapsed());
  const result = (settledBy: PageSettleReason): PageSettleResult => ({ settledBy, waitedMs: elapsed() });

  const awaitNavigatedDocument = async (): Promise<PageSettleResult> => {
    if (watch) {
      return (await watch.waitForDomContentLoaded(remaining())) ? result('navigated') : result('navigation_timeout');
    }
    const left = remaining();
    if (left <= 0) return result('navigation_timeout');
    if (typeof page.waitForLoadState !== 'function') {
      await page.waitForTimeout(left).catch(() => {});
      return result('navigation_timeout');
    }
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: left });
      return result('navigated');
    } catch {
      return result('navigation_timeout');
    }
  };

  // At most two quiet rounds: the second only when a request the action started
  // finished after the first quiet window (late render).
  for (let round = 0; round < 2; round++) {
    const left = remaining();
    if (left <= 0) return result('timeout');
    let reason: string | typeof WALL_CLOCK_EXPIRED;
    try {
      reason = await domQuiet(page, left, quietMs);
    } catch (err) {
      if (isContextTeardown(err) || watch?.navigationRequested()) return awaitNavigatedDocument();
      // Unknown evaluate failure: keep the old conservative behavior for the rest of the budget.
      const rest = remaining();
      if (rest > 0) await page.waitForTimeout(rest).catch(() => {});
      return result('unavailable');
    }
    if (watch?.navigationRequested()) return awaitNavigatedDocument();
    if (reason === WALL_CLOCK_EXPIRED || reason === 'timeout') return result('timeout');
    if (!watch || watch.inflight() === 0) return result(String(reason || 'unavailable') as PageSettleReason);
    // DOM is quiet but the action's own fetch/xhr is still running: its response
    // may render more. Wait for it (bounded), then one more quiet window.
    const idle = await watch.waitForIdle(remaining());
    if (watch.navigationRequested()) return awaitNavigatedDocument();
    if (!idle) return result('network_timeout');
  }
  return result('dom_quiet');
}
