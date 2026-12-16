const MOBILE_SETTINGS_RETURN_PARAM = 'settingsReturn';
const MOBILE_SETTINGS_SOURCE_PARAM = 'settingsSource';

function locationUrl(locationLike) {
  if (locationLike instanceof URL) return new URL(locationLike.href);
  const href = String(locationLike?.href || 'http://localhost/');
  return new URL(href, 'http://localhost/');
}

export function normalizeMobileSettingsReturnRoute(value) {
  let route = String(value || '').trim();
  if (!route) return '';
  try { route = decodeURIComponent(route); } catch {}
  if (/^#mobile(?:\/|$)/.test(route)) return route;
  if (/^\/mobile(?:\/|$)/.test(route)) return `#${route.replace(/^\/+/, '')}`;
  return '';
}

export function mobileSettingsReturnRoute(locationLike = globalThis.location) {
  const url = locationUrl(locationLike);
  const hashRoute = normalizeMobileSettingsReturnRoute(url.hash);
  const pathRoute = normalizeMobileSettingsReturnRoute(url.pathname);
  const route = hashRoute || pathRoute || '#mobile/more';
  // Returning to the Settings route would immediately reopen the desktop
  // handoff. The mobile More page is the canonical parent for Settings.
  return /^#mobile\/settings(?:\/|$)/.test(route) ? '#mobile/more' : route;
}

export function buildMobileSettingsHandoffUrl(locationLike = globalThis.location, tab = '') {
  const url = locationUrl(locationLike);
  const query = new URLSearchParams({
    desktop: '1',
    settings: '1',
    [MOBILE_SETTINGS_RETURN_PARAM]: mobileSettingsReturnRoute(url),
  });
  const requestedTab = normalizeRequestedSettingsTab(tab);
  if (requestedTab) query.set('settingsTab', requestedTab);
  if (url.searchParams.get('source') === 'pwa') query.set(MOBILE_SETTINGS_SOURCE_PARAM, 'pwa');
  return `/?${query.toString()}`;
}

// Mobile deep-link section names that live inside a canonical Settings tab.
const SETTINGS_TAB_ALIASES = Object.freeze({ 'saved-access': 'security', 'secure-access': 'security' });

export function normalizeRequestedSettingsTab(tab) {
  const requested = String(tab || '').trim();
  return SETTINGS_TAB_ALIASES[requested] || requested;
}

const RETURN_STORAGE_KEY = 'pm_mobile_settings_return_url';

function sessionStore(windowRef) {
  try { return windowRef?.sessionStorage || globalThis.sessionStorage || null; } catch { return null; }
}

export function resolveMobileSettingsReturnUrl(locationLike = globalThis.location) {
  const url = locationUrl(locationLike);
  let route = normalizeMobileSettingsReturnRoute(url.searchParams.get(MOBILE_SETTINGS_RETURN_PARAM));
  if (!route) return '';
  // A Settings route as the return target would hand straight back to Settings.
  if (/^#mobile\/settings(?:[/?#]|$)/.test(route)) route = '#mobile/more';
  if (url.searchParams.get(MOBILE_SETTINGS_SOURCE_PARAM) === 'pwa') {
    return `/?source=pwa${route}`;
  }
  return `/${route.slice(1)}`;
}

function isSafeStoredReturnUrl(value) {
  const target = String(value || '');
  return /^\/\?source=pwa#mobile(?:\/|$)/.test(target) || /^\/mobile(?:\/|$)/.test(target);
}

export function returnFromMobileSettings(locationLike = globalThis.location, windowRef = globalThis.window) {
  const store = sessionStore(windowRef);
  let target = resolveMobileSettingsReturnUrl(locationLike);
  if (!target) {
    // The handoff query can be lost (reload/rewrite). The handoff page recorded
    // where it came from; never strand a mobile user on the desktop app.
    try {
      const stored = store?.getItem(RETURN_STORAGE_KEY) || '';
      if (isSafeStoredReturnUrl(stored)) target = stored;
    } catch {}
  }
  if (!target) return false;
  try { store?.removeItem(RETURN_STORAGE_KEY); } catch {}
  // A same-origin mobile referrer proves the preceding document is the app.
  // Restore it via bfcache when possible; direct/deep links use replace below.
  try {
    const previous = new URL(windowRef?.document?.referrer || '');
    const current = locationUrl(locationLike);
    if (previous.origin === current.origin
      && (previous.pathname === '/mobile' || previous.pathname.startsWith('/mobile/'))
      && windowRef?.history?.length > 1
      && typeof windowRef.history.back === 'function') {
      windowRef.history.back();
      return true;
    }
  } catch {}
  // replace (not assign): the desktop handoff document must leave history.
  // With assign, an iOS swipe-back or bfcache restore reopened that document
  // with Settings already closed, i.e. the full desktop UI on a phone.
  if (typeof locationLike.replace === 'function') locationLike.replace(target);
  else locationLike.assign(target);
  return true;
}

// Replay tutorial from the phone Settings handoff: the tour has to run in the
// phone app (phone controls), not in the desktop handoff document that is
// about to navigate away. The request is a short-lived same-tab sessionStorage
// marker, so a crafted URL alone can never start a tour.
const TUTORIAL_REPLAY_KEY = 'pm_mobile_tutorial_replay';
const TUTORIAL_REPLAY_TTL_MS = 60_000;

export function isMobileSettingsHandoff(locationLike = globalThis.location, windowRef = globalThis.window) {
  if (resolveMobileSettingsReturnUrl(locationLike)) return true;
  try { return isSafeStoredReturnUrl(sessionStore(windowRef)?.getItem(RETURN_STORAGE_KEY)); } catch { return false; }
}

export function requestMobileTutorialReplay(locationLike = globalThis.location, windowRef = globalThis.window, now = Date.now()) {
  if (!isMobileSettingsHandoff(locationLike, windowRef)) return false;
  try { sessionStore(windowRef)?.setItem(TUTORIAL_REPLAY_KEY, String(now)); return true; } catch { return false; }
}

export function hasPendingMobileTutorialReplay(windowRef = globalThis.window, now = Date.now()) {
  const store = sessionStore(windowRef);
  let at = 0;
  try { at = Number(store?.getItem(TUTORIAL_REPLAY_KEY) || 0); } catch { return false; }
  if (!at) return false;
  const age = now - at;
  if (age >= 0 && age < TUTORIAL_REPLAY_TTL_MS) return true;
  try { store?.removeItem(TUTORIAL_REPLAY_KEY); } catch {}
  return false;
}

export function consumeMobileTutorialReplay(windowRef = globalThis.window, now = Date.now()) {
  const pending = hasPendingMobileTutorialReplay(windowRef, now);
  try { sessionStore(windowRef)?.removeItem(TUTORIAL_REPLAY_KEY); } catch {}
  return pending;
}

/**
 * URL for the entry that launches the Settings handoff. That entry stays in
 * history behind the desktop document, so it must not be a Settings route:
 * Back to app (history.back / iOS swipe-back) would land on it and hand off
 * again. Returns '' when the current entry is already a non-Settings route.
 */
export function settingsHandoffParentUrl(locationLike = globalThis.location) {
  const url = locationUrl(locationLike);
  const onHash = /^#mobile\/settings(?:\/|$)/.test(url.hash);
  const onPath = !url.hash && /^\/mobile\/settings(?:\/|$)/.test(url.pathname);
  if (!onHash && !onPath) return '';
  const pathname = onPath ? '/mobile' : url.pathname;
  return `${pathname}${url.search}${mobileSettingsReturnRoute(url)}`;
}

export function installMobileSettingsReturnBridge(windowRef = globalThis.window) {
  if (!windowRef) return;
  const initialTarget = resolveMobileSettingsReturnUrl(windowRef.location);
  if (initialTarget) {
    try { sessionStore(windowRef)?.setItem(RETURN_STORAGE_KEY, initialTarget); } catch {}
    // bfcache restore of a handoff page whose Settings surface was already
    // closed would show the desktop app. Send it straight back to mobile.
    try {
      windowRef.addEventListener?.('pageshow', (event) => {
        if (!event?.persisted) return;
        const modal = windowRef.document?.getElementById?.('settings-modal');
        if (!modal || modal.style?.display === 'none') {
          const target = resolveMobileSettingsReturnUrl(windowRef.location) || initialTarget;
          if (typeof windowRef.location.replace === 'function') windowRef.location.replace(target);
          else windowRef.location.assign(target);
        }
      });
    } catch {}
  }
  windowRef.__PROM_RETURN_FROM_MOBILE_SETTINGS = () => returnFromMobileSettings(windowRef.location, windowRef);
  const closeSettings = windowRef.closeSettings;
  if (typeof closeSettings !== 'function' || closeSettings.__promMobileSettingsReturnBridge) return;
  const closeSettingsWithMobileReturn = (...args) => {
    if (windowRef.keepSettingsDraft?.()) return false;
    if (windowRef.__PROM_RETURN_FROM_MOBILE_SETTINGS()) return true;
    const result = closeSettings.apply(windowRef, args);
    windowRef.document?.body?.classList?.remove('pm-mobile-overlay-open');
    windowRef.__PROM_RETURN_FROM_MOBILE_SETTINGS();
    return result;
  };
  closeSettingsWithMobileReturn.__promMobileSettingsReturnBridge = true;
  windowRef.closeSettings = closeSettingsWithMobileReturn;
}
