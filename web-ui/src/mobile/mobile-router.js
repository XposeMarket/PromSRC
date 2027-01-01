// Hash router for Prometheus Mobile. Entry point loaded by index.html.
// Activates ONLY when location.hash starts with "#mobile" or pathname starts with "/mobile".
// Otherwise stays out of the way so the desktop UI is untouched.

import { installChatImagePreview } from './mobile-chat-image-preview.js';
import { previewAttrs } from './inline-previews.js';
// The mobile entry owns media scheduling; API-only consumers need no DOM hooks.
if (typeof window !== 'undefined' && isMobileRoute()) window.__promMobilePreviewAttrs = previewAttrs;

import { markClientPerformance } from '../performance.js';

import { createMobileShell, invalidateMobileDrawerSessions } from './mobile-shell.js';
import {
  getDeviceToken,
  loadMobileSessionGroups,
  searchMobileChatSessions,
} from './mobile-api.js';
import {
  parseTargetNamespacedId,
  targetNamespacedId,
  bindMobileSessionTarget,
  getGateway, isCurrentGateway,
  getMobileSessionTarget,
  resolveMobileSessionGateway,
  hasAnyGatewayCredential,
  isMobileGatewayCatalogEnabled,
  getPendingGatewayPair,
  onGatewayCatalogChanged,
} from './mobile-gateway-catalog.js';
import { loadMobileGatewaySessionGroups, searchMobileGatewaySessions } from './mobile-gateway-sessions.js';
import { connectWS, ensureWSConnected } from '../ws.js';
import {
  buildMobileSettingsHandoffUrl,
  consumeMobileTutorialReplay,
  hasPendingMobileTutorialReplay,
  settingsHandoffParentUrl,
} from '../settings-return.js';
import {
  agentOwnedMobileRoute,
  forgetMobileChatTabRoute,
  rememberMobileChatTabRoute,
  resolveMobileChatTabRoute,
} from './mobile-session-route.js';

let mobileRenderGeneration = 0;
const mobileRouteOwnerPromises = new Map();
const mobileRouteOwnersReady = new Set();
const MOBILE_ROUTE_OWNER_LOADERS = Object.freeze({
  pair: () => import('./mobile-pairing-page.js'),
  gateways: () => import('./mobile-gateways-page.js'),
  chat: () => import('./mobile-pages.js'),
  // Chat and Voice still share live-call state and 38 lexical runtime bindings.
  // They remain one owner until the shared runtime lands; every secondary route
  // is independently loadable now and ordinary Chat does not evaluate it.
  voice: () => import('./mobile-pages.js'),
  schedule: () => import('./mobile-schedule-pages.js'),
  teams: () => import('./mobile-teams-pages.js'),
  tasks: () => import('./mobile-tasks-pages.js'),
  settings: () => import('./mobile-settings.js'),
  hub: () => import('./mobile-hub-pages.js'),
  more: () => import('./mobile-hub-pages.js'),
  proposals: () => import('./mobile-proposals-pages.js'),
  creative: () => import('./mobile-creative-pages.js'),
  subagents: () => import('./mobile-subagent-pages.js'),
});

if (typeof document !== 'undefined' && document.body) installChatImagePreview(document.body);

export function loadMobileRouteOwner(route) {
  const owner = Object.hasOwn(MOBILE_ROUTE_OWNER_LOADERS, route) ? route : 'chat';
  if (!mobileRouteOwnerPromises.has(owner)) {
    if (owner === 'chat') markClientPerformance('mobile_chat_chunk_requested', { surface: 'mobile' });
    const pending = MOBILE_ROUTE_OWNER_LOADERS[owner]()
      .then((module) => { mobileRouteOwnersReady.add(owner); return module; })
      .catch((error) => {
        mobileRouteOwnerPromises.delete(owner);
        mobileRouteOwnersReady.delete(owner);
        throw error;
      });
    mobileRouteOwnerPromises.set(owner, pending);
  }
  return mobileRouteOwnerPromises.get(owner);
}

// Once a device has ever entered mobile mode (or completed pairing), this flag
// is written to localStorage so we stay in mobile mode even when the URL loses
// its `#mobile/...` fragment or `?source=pwa` query — which iOS, Android, and
// the PWA install snapshot all do at various points. Without this flag the
// "I refreshed and now I see the desktop UI on my phone" bug returns.
const PM_FORCE_MOBILE_KEY = 'pm_force_mobile';
markClientPerformance('mobile_router_loaded', { surface: 'mobile' });

function _readForceMobile() {
  try { return localStorage.getItem(PM_FORCE_MOBILE_KEY) === '1'; } catch { return false; }
}
function _writeForceMobile() {
  try { localStorage.setItem(PM_FORCE_MOBILE_KEY, '1'); } catch {}
}
export function clearForceMobile() {
  try { localStorage.removeItem(PM_FORCE_MOBILE_KEY); } catch {}
}

function isMobileRoute() {
  const h = (window.location.hash || '').replace(/^#/, '');
  const p = window.location.pathname || '';
  try {
    const q = new URLSearchParams(window.location.search || '');
    if (q.get('desktop') === '1' || q.get('mode') === 'desktop') return false;
  } catch {}
  if (h.startsWith('mobile') || p === '/mobile' || p.startsWith('/mobile/')) return true;
  try {
    const q = new URLSearchParams(window.location.search || '');
    if (q.get('pair')) return true;
    if (q.get('source') === 'pwa') return true;
  } catch {}
  // Sticky mobile mode: once this device has been recognised as mobile (force
  // flag set, OR a paired-device token is on file), keep mobile mode regardless
  // of URL — paired phones are by definition mobile clients.
  if (_readForceMobile()) return true;
  try { if (localStorage.getItem('pm_device_token')) return true; } catch {}
  if (hasAnyGatewayCredential()) return true;
  return false;
}

function _pairCodeFromUrl() {
  try {
    const q = new URLSearchParams(window.location.search || '');
    return q.get('pair') || '';
  } catch { return ''; }
}

// iOS can restore the document's previous scroll offset after a cold PWA
// launch or while a route shell is being replaced. Mobile chat uses the
// document as its scroller, so that offset makes the whole UI appear to jump
// upward until the user drags it back down. Start each mobile route render at
// a deterministic top position; chat history still uses its own explicit
// latest-message anchor after it mounts.
function _resetMobileDocumentScroll() {
  if (!document.body?.classList?.contains('pm-mobile-document-scroll')) return;
  try { history.scrollRestoration = 'manual'; } catch {}
  const reset = () => {
    try { window.scrollTo({ left: 0, top: 0, behavior: 'auto' }); } catch {
      try { window.scrollTo(0, 0); } catch {}
    }
    const scrollingElement = document.scrollingElement || document.documentElement;
    if (scrollingElement && scrollingElement.scrollTop) scrollingElement.scrollTop = 0;
    if (document.body && document.body.scrollTop) document.body.scrollTop = 0;
  };
  reset();
  // Safari may apply its saved offset again after the new shell gets a layout
  // box. Reassert the position over the next two frames without animation.
  requestAnimationFrame(() => {
    reset();
    requestAnimationFrame(reset);
  });
}

function normalizeMobileRouteParts(parts) {
  const clean = Array.isArray(parts) ? parts.map(p => String(p || '').trim()).filter(Boolean) : [];
  if (clean[0] === 'm') clean[0] = 'mobile';
  if (clean[0] !== 'mobile') clean.unshift('mobile');
  let page = clean[1] || 'chat';
  let arg = clean[2] || null;
  let extra = clean.slice(3);

  const aliases = {
    c: 'chat',
    v: 'voice',
    task: 'tasks',
    jobs: 'schedule',
    job: 'schedule',
    team: 'teams',
    agent: 'subagents',
    subagent: 'subagents',
    proposal: 'proposals',
    prop: 'proposals',
    approvals: 'proposals',
    plugins: 'more',
    plugin: 'more',
  };
  page = aliases[page] || page;
  if (!['chat', 'voice', 'schedule', 'teams', 'tasks', 'settings', 'hub', 'subagents', 'proposals', 'creative', 'more', 'pair', 'gateways'].includes(page)) {
    extra = [arg, ...extra].filter(Boolean);
    arg = page || null;
    page = 'chat';
  }
  return { page, arg, extra };
}

export function mobileRouteFromLocation() {
  let raw = (window.location.hash || '').replace(/^#/, '');
  if (!raw && (window.location.pathname || '').startsWith('/mobile')) {
    raw = window.location.pathname.replace(/^\//, '');
  }
  if (!raw) {
    try {
      const q = new URLSearchParams(window.location.search || '');
      const route = q.get('mobile') || q.get('pm_route') || q.get('route') || '';
      if (route) raw = route.replace(/^#?\/?/, '');
    } catch {}
  }
  return normalizeMobileRouteParts(String(raw || 'mobile/chat').split('/'));
}

export function mobileDeepLink(route = 'chat', arg = '', extra = [], opts = {}) {
  const cleanRoute = String(route || 'chat').replace(/^#?\/?mobile\/?/, '').replace(/^\/+/, '') || 'chat';
  const parts = ['mobile', cleanRoute, arg, ...(Array.isArray(extra) ? extra : [extra])]
    .map(p => String(p || '').trim())
    .filter(Boolean)
    .map((p, i) => i <= 1 ? p.replace(/^\/+|\/+$/g, '') : encodeURIComponent(p));
  const suffix = parts.join('/');
  if (opts.path === true) return `/${suffix}`;
  if (opts.absolute === true) return `${window.location.origin}/${suffix}`;
  return `#${suffix}`;
}

export function mobileNavigate(route) {
  if (!route) return;
  if (!route.startsWith('#')) route = '#' + (route.replace(/^\//, '').startsWith('mobile') ? route.replace(/^\//, '') : 'mobile/' + route.replace(/^\//, ''));
  // Leaving a chat for another page: remember it from the live URL. A new
  // chat's first send swaps the URL to its real id via replaceState without a
  // route render, so the hash is the only reliable source here.
  if (!/^#mobile\/chat(?:\/|$)/.test(route)) {
    const current = String(window.location.hash || '').match(/^#mobile\/chat\/([^/?#]+)/);
    if (current) rememberMobileChatTabRoute(current[1]);
  }
  // "Go to Chat" (tab bar, back buttons) returns to the conversation the user
  // was last in. New Chat clears that memory before it navigates here.
  route = resolveMobileChatTabRoute(route);
  // A pair URL is a one-time transport envelope. Once the pairing page leaves
  // the pair route, remove it so a successful approval cannot be replayed by
  // the router on the next render. Keep all unrelated PWA query state.
  if (!/^#mobile\/pair(?:\/|$)/.test(route)) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('pair')) {
        url.searchParams.delete('pair');
        history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {}
  }
  // Preserve the `?source=pwa` query so an installed PWA never falls out of
  // PWA-launch mode through internal navigation.
  if (window.location.hash === route) {
    safeRender();
  } else {
    window.location.hash = route;
  }
}

// Ignore a second hashchange after popstate while leaving for Settings.
let leavingForSettings = false;
function openMobileSettings(section = '') {
  const tab = String(section || '').trim();
  const modal = document.getElementById('settings-modal');
  // The lightweight /mobile document deliberately omits desktop markup. Move
  // to the full app document once, then the shared desktop settings modal can
  // remain the single authoritative settings surface.
  if (!modal) {
    const handoffUrl = buildMobileSettingsHandoffUrl(window.location, tab);
    // This entry stays behind the handoff document. If it is a Settings route,
    // Back to app lands on it and hands off again (loop), so rewrite it to the
    // Settings parent before leaving.
    const parentUrl = settingsHandoffParentUrl(window.location);
    if (parentUrl) {
      try { window.history.replaceState(window.history.state, '', parentUrl); } catch {}
    }
    leavingForSettings = true;
    try { window.location.assign(handoffUrl); } catch (error) { leavingForSettings = false; throw error; }
    return true;
  }
  document.body.classList.add('pm-mobile-overlay-open');
  try {
    if (modal.parentElement !== document.body) document.body.appendChild(modal);
    if (typeof window.openSettings === 'function') window.openSettings(tab || undefined);
    else import('../pages/SettingsPage.js').then(() => openMobileSettings(tab)).catch((error) => {
      console.warn('[mobile settings] could not load desktop Settings', error);
    });
  } catch (error) {
    console.warn('[mobile settings] could not open desktop Settings', error);
  }
  return true;
}
window.pmOpenSettings = openMobileSettings;

function closeMobileSettings() {
  const modal = document.getElementById('settings-modal');
  if (modal && modal.style.display !== 'none' && typeof window.closeSettings === 'function') {
    try { window.closeSettings(); } catch {}
  }
  document.body.classList.remove('pm-mobile-overlay-open');
}

const TAB_FOR_PAGE = {
  chat: 'chat', voice: 'voice', tasks: 'tasks', hub: 'hub',
  schedule: null, teams: null, subagents: null, proposals: null, creative: 'hub', settings: null, more: null, gateways: null,
};

function isDedicatedAgentChatRoute(route = {}) {
  const page = String(route?.page || '').toLowerCase();
  return (page === 'teams' || page === 'subagents')
    && !!route?.arg
    && String(route?.extra?.[0] || '').toLowerCase() === 'chat';
}

function _repairNamespacedChatRoute(page, arg) {
  if (page !== 'chat' || !arg) return arg;
  try {
    const decoded = decodeURIComponent(arg);
    const parsed = parseTargetNamespacedId(decoded);
    if (!parsed) return arg;
    // A currently valid explicit gateway selection is authoritative. Repair is
    // only for routes whose embedded gateway identity disappeared after the
    // same computer was re-registered under a replacement identity.
    if (getGateway(parsed.gatewayId)) return arg;
    const bound = getMobileSessionTarget(parsed.targetId);
    if (!bound?.gatewayId) return arg;
    // A different computer can own a chat with the very same local id.
    if (parsed.gatewayId !== bound.gatewayId && parsed.gatewayId !== bound.previousGatewayId) return arg;
    const recoveredGateway = resolveMobileSessionGateway(parsed.targetId, { fallbackToCurrentGateway: false });
    if (!recoveredGateway?.gatewayId || recoveredGateway.gatewayId === parsed.gatewayId) return arg;

    // Only an existing persisted session binding is eligible for repair. The
    // resolver may follow that binding's recorded same-origin replacement, but
    // it never gets a chance to choose the unrelated active gateway for an
    // unbound/corrupt route.
    const repaired = targetNamespacedId(recoveredGateway.gatewayId, parsed.targetId);
    if (!repaired) return arg;
    const repairedHash = '#mobile/chat/' + encodeURIComponent(repaired);
    history.replaceState(null, '', (window.location.pathname || '/') + (window.location.search || '') + repairedHash);
    return encodeURIComponent(repaired);
  } catch {
    return arg;
  }
}

function render() {
  const renderGeneration = ++mobileRenderGeneration;
  markClientPerformance('mobile_navigation', { surface: 'mobile' });
  try {
    navigator.serviceWorker?.controller?.postMessage('pm-clear-badge');
    navigator.clearAppBadge?.();
  } catch {}

  if (typeof window.__pmMobileCleanup === 'function') {
    try { window.__pmMobileCleanup(); } catch {}
    window.__pmMobileCleanup = null;
  }

  if (!isMobileRoute()) {
    window.__pmMobilePairingActive = false;
    document.body.classList.remove('pm-mobile-active', 'pm-mobile-document-scroll', 'pm-mobile-overlay-open');
    const root = document.getElementById('mobile-root');
    if (root) { root.hidden = true; root.innerHTML = ''; }
    return;
  }

  document.body.classList.add('pm-mobile-active', 'pm-mobile-document-scroll');
  _resetMobileDocumentScroll();
  // Allow auth-pending body to still show mobile root.
  document.body.classList.remove('auth-pending');

  // Persist the mobile-mode decision so the device sticks in mobile mode even
  // if the URL later loses its hash/query markers (iOS PWA cold-launch, SW
  // serving cached `/`, manual address-bar typing, etc.).
  _writeForceMobile();

  // If we were activated by the sticky flag on a bare URL (no `#mobile/...`,
  // no `?pair=`), backfill the hash so the address bar reflects where the user
  // actually is. Subsequent refreshes then short-circuit via the hash check.
  const _h = (window.location.hash || '').replace(/^#/, '');
  const _p = window.location.pathname || '';
  const _hasMarker = _h.startsWith('mobile')
    || _p === '/mobile' || _p.startsWith('/mobile/')
    || _pairCodeFromUrl();
  if (!_hasMarker) {
    try { history.replaceState(null, '', (window.location.pathname || '/') + (window.location.search || '') + '#mobile/chat'); } catch {}
  }

  let { page, arg, extra } = mobileRouteFromLocation();
  arg = _repairNamespacedChatRoute(page, arg);
  // Agent-owned sessions (team rooms, subagent chats, background agents) have
  // their own labelled pages. Never render them in the main chat page, where a
  // notification tap or a remembered "last chat" would let the user type into
  // an agent's room while it looks like main chat.
  if (page === 'chat') {
    if (arg) {
      let decoded = arg;
      try { decoded = decodeURIComponent(arg); } catch {}
      const ownedRoute = agentOwnedMobileRoute(parseTargetNamespacedId(decoded)?.targetId || decoded);
      if (ownedRoute) {
        const owner = parseTargetNamespacedId(decoded)?.gatewayId;
        if (owner && (!getGateway(owner) || !isCurrentGateway(getGateway(owner)))) {
          renderMobileBootError(new Error('Open the agent on its own gateway. This connection cannot open that agent chat.'));
          return;
        }
        try { history.replaceState(null, '', (window.location.pathname || '/') + (window.location.search || '') + '#' + ownedRoute); } catch {}
        ({ page, arg, extra } = mobileRouteFromLocation());
      }
    } else {
      try {
        const remembered = String(localStorage.getItem('pm_mobile_last_chat_session') || '').trim();
        if (remembered && agentOwnedMobileRoute(parseTargetNamespacedId(remembered)?.targetId || remembered)) {
          localStorage.removeItem('pm_mobile_last_chat_session');
        }
      } catch {}
    }
  }
  if (page === 'chat' && arg) rememberMobileChatTabRoute(arg);
  const pairCode = _pairCodeFromUrl();
  const scannerPairCode = page === 'pair' && arg === 'add' ? getPendingGatewayPair() : '';
  const activePairCode = pairCode || scannerPairCode;
  const gatewayCatalogEnabled = isMobileGatewayCatalogEnabled();

  // Chat and Voice API calls are target-aware. Clear a chat target before
  // rendering an unrelated surface so a prior remote target cannot constrain
  // or redirect unrelated local UI calls.
  if (!['chat', 'voice'].includes(page)) {
    try {
      window.__pmMobileActiveGatewayOrigin = '';
      window.__pmMobileActiveGatewayId = '';
      window.__pmMobileActiveGatewayToken = '';
      window.__pmMobileActiveGatewayExecutionEnabled = false;
    } catch {}
  }

  // Pairing gate:
  //   - `?pair=<code>` in URL or `#mobile/pair` route → always show pair page
  //     (and consume the code from the query string for the pair flow).
  //   - No device token saved → force pair page on every other route, so an
  //     unpaired phone can never accidentally hit /api endpoints.
  if (pairCode) page = 'pair';
  else if (!getDeviceToken() && !hasAnyGatewayCredential() && page !== 'pair') page = 'pair';
  window.__pmMobilePairingActive = page === 'pair';

  // The lightweight PWA must never render its retired settings owner. Hand
  // every settings deep link to the canonical desktop document before the
  // mobile shell or route chunk is created.
  if (page === 'settings' && !document.getElementById('settings-modal')) {
    openMobileSettings(arg ? decodeURIComponent(arg) : '');
    return Promise.resolve();
  }

  if (page !== 'settings') closeMobileSettings();

  // Team/subagent conversations are chat surfaces even though their route
  // owners are separate. Keeping the Chat tab active also makes the shared
  // tabbar mount with the same stacking/keyboard contract as main Chat.
  const activeTab = isDedicatedAgentChatRoute({ page, arg, extra })
    ? 'chat'
    : (TAB_FOR_PAGE[page] || null);
  const shell = createMobileShell({
    activeTab,
    onNavigate: (route) => mobileNavigate(route),
    onNewChat: () => {
      try {
        localStorage.removeItem('pm_mobile_last_chat_session');
        forgetMobileChatTabRoute();
        const chat = window.__pmChat;
        if (chat && typeof chat === 'object') {
          chat.activeSessionId = 'mobile_default';
          chat.threads = chat.threads && typeof chat.threads === 'object' ? chat.threads : {};
          chat.attachments = chat.attachments && typeof chat.attachments === 'object' ? chat.attachments : {};
          chat.threads.mobile_default = [];
          chat.attachments.mobile_default = [];
          chat.editingMessageIndex = -1;
        }
        const voice = window.__pmVoice;
        if (voice && typeof voice === 'object') {
          voice.targetSessionId = 'mobile_default';
          voice.targetSessionLabel = 'Mobile - New Chat';
          voice.targetSessionChannel = 'mobile';
          voice.targetSessionForced = true;
          voice.pendingInterruptContext = null;
          voice.lastInterruptionEvent = null;
          if (voice.activeVoiceRuntime) voice.activeVoiceRuntime.isStreamActive = false;
          voice.activeVoiceRuntime = null;
        }
      } catch {}
      invalidateMobileDrawerSessions('mobile');
      mobileNavigate('#mobile/chat');
    },
    onOpenSession: (sessionId, sessionChannel = '') => {
      const parsedTarget = parseTargetNamespacedId(sessionId);
      const openSessionId = parsedTarget?.targetId || sessionId;
      if (parsedTarget?.gatewayId) bindMobileSessionTarget(openSessionId, parsedTarget.gatewayId, { started: true });
      if (String(sessionChannel || '') === 'voice_room' || String(sessionId || '').startsWith('voice_room_')) {
        mobileNavigate(`#mobile/voice/${encodeURIComponent(openSessionId)}`);
        return;
      }
      const picker = window.__pmVoiceTargetPicker;
      if (typeof picker === 'function') {
        picker(openSessionId);
      } else {
        mobileNavigate(`#mobile/chat/${encodeURIComponent(parsedTarget?.namespacedId || openSessionId)}`);
      }
    },
    loadSessions: gatewayCatalogEnabled ? loadMobileGatewaySessionGroups : loadMobileSessionGroups,
    searchSessions: gatewayCatalogEnabled ? searchMobileGatewaySessions : searchMobileChatSessions,
  });
  const slot = shell.page;
  // Expose the active mobile surface to the theme layer. This keeps chat and
  // voice accents native in Blue/Violet while allowing the rest of the app to
  // share the Prometheus One gold component language.
  slot.dataset.mobilePage = page;
  slot.dataset.mobileAgentChatRoute = isDedicatedAgentChatRoute({ page, arg, extra })
    ? (page === 'teams' ? 'team' : 'subagent')
    : '';
  slot.classList.toggle('pm-agent-chat-page', isDedicatedAgentChatRoute({ page, arg, extra }));
  // The shell is created synchronously, but each route owner is lazy-loaded.
  // Keep that hand-off explicit so a slow chunk cannot look like a valid empty
  // page (and so resume recovery can distinguish a real route from a shell
  // that never finished mounting).
  slot.dataset.mobileRouteState = 'loading';
  slot.dataset.mobileRouteStartedAt = String(Date.now());
  slot.setAttribute('aria-busy', 'true');
  const routeOwner = page === 'settings' && document.getElementById('settings-modal') ? 'chat' : page;
  // A cached route renders on the next microtask. Avoid flashing a loading
  // screen between two already available pages.
  if (!mobileRouteOwnersReady.has(routeOwner)) {
    slot.innerHTML = `
      <div class="pm-mobile-route-loading" role="status" aria-live="polite">
        <span class="pm-mobile-route-loading-spinner" aria-hidden="true"></span>
        <span>Loading Prometheus…</span>
      </div>
    `;
  }
  window.__pmMobileCleanup = () => {
    if (typeof slot._pmCleanup === 'function') slot._pmCleanup();
  };
  // If a cold PWA launch loses its first lazy-chunk request, there may be no
  // later focus/pageshow event to trigger recovery. Retry the hand-off once
  // after the same window used by foreground recovery.
  window.setTimeout(() => {
    if (renderGeneration !== mobileRenderGeneration || slot.isConnected === false) return;
    if (slot.dataset.mobileRouteState === 'loading') safeRender();
  }, 8500);
  if (getDeviceToken()) {
    queueMicrotask(() => {
      try {
        ensureWSConnected({ timeoutMs: 6000 });
      } catch {
        try { connectWS({ force: true, timeoutMs: 6000, reconnectDelayMs: 0 }); } catch {}
      }
    });
  }

  if (page === 'chat' || page === 'voice' || isDedicatedAgentChatRoute({ page, arg, extra })) {
    try {
      if (typeof window.__PROM_ENSURE_MARKDOWN_LIBS === 'function') {
        window.__PROM_EXTERNAL_LIBS_READY = window.__PROM_ENSURE_MARKDOWN_LIBS();
      }
    } catch {}
  }

  const isCurrentRender = () => renderGeneration === mobileRenderGeneration && slot.isConnected !== false;
  return loadMobileRouteOwner(routeOwner).then((owner) => {
    // Navigation may win while a route owner is still crossing the network.
    if (renderGeneration !== mobileRenderGeneration) return undefined;
    switch (page) {
    case 'pair':
      return owner.renderPairPage(slot, { code: activePairCode, addMode: arg === 'add', navigate: mobileNavigate });
    case 'gateways': return owner.renderMobileGatewaysPage(slot, { navigate: mobileNavigate });
    case 'chat':      return owner.renderChatPage(slot, { isCurrentRender, navigate: mobileNavigate, sessionId: arg ? decodeURIComponent(arg) : null, voiceRoomTranscript: String(extra?.[0] || '').toLowerCase() === 'voice-room' });
    case 'voice':     return owner.renderVoicePage(slot, { navigate: mobileNavigate, sessionId: arg ? decodeURIComponent(arg) : null, autoStart: !!arg });
    case 'schedule':
      if (String(arg || '').toLowerCase() === 'edit' && extra?.[0]) {
        return owner.renderScheduleEditorPage(slot, {
          scheduleId: decodeURIComponent(extra[0]),
          navigate: mobileNavigate,
        });
      }
      if (String(arg || '').toLowerCase() === 'new') {
        return owner.renderScheduleEditorPage(slot, { create: true, navigate: mobileNavigate });
      }
      return owner.renderSchedulePage(slot, { navigate: mobileNavigate });
    case 'teams':
      if (arg && String(extra?.[0] || '').toLowerCase() === 'chat') return owner.renderTeamChatPage(slot, { teamId: decodeURIComponent(arg), navigate: mobileNavigate });
      if (arg) return owner.renderTeamDetailPage(slot, { teamId: arg, navigate: mobileNavigate, initialTab: extra?.[0] || '' });
      return owner.renderTeamsPage(slot, { navigate: mobileNavigate });
    case 'tasks':     return owner.renderTasksPage(slot, { navigate: mobileNavigate, taskId: arg ? decodeURIComponent(arg) : '' });
    case 'settings':
      if (document.getElementById('settings-modal')) {
        const chatRender = owner.renderChatPage(slot, { isCurrentRender, navigate: mobileNavigate, sessionId: null });
        openMobileSettings(arg ? decodeURIComponent(arg) : '');
        return chatRender;
      }
      openMobileSettings(arg ? decodeURIComponent(arg) : '');
      return undefined;
    case 'hub':       return owner.renderHubPage(slot, { navigate: mobileNavigate });
    case 'subagents':
      if (arg && String(extra?.[0] || '').toLowerCase() === 'chat') return owner.renderSubagentChatPage(slot, { agentId: decodeURIComponent(arg), navigate: mobileNavigate });
      if (arg) return owner.renderSubagentDetailPage(slot, { agentId: decodeURIComponent(arg), navigate: mobileNavigate, initialTab: extra?.[0] || '' });
      return owner.renderSubagentsPage(slot, { navigate: mobileNavigate });
    case 'proposals': return owner.renderProposalsPage(slot, { proposalId: arg ? decodeURIComponent(arg) : '', navigate: mobileNavigate });
    case 'creative':  return owner.renderCreativePage(slot, { navigate: mobileNavigate });
    case 'more':      return owner.renderMorePage(slot, { section: arg || '', navigate: mobileNavigate });
    default:          return owner.renderChatPage(slot, { isCurrentRender, navigate: mobileNavigate });
    }
  }).then((result) => {
    if (renderGeneration === mobileRenderGeneration && slot.isConnected !== false) {
      slot.dataset.mobileRouteState = 'ready';
      slot.removeAttribute('aria-busy');
      runPendingPhoneTutorial();
      if (page !== 'pair') window.dispatchEvent(new Event('pm-route-ready'));
    }
    return result;
  }).catch((error) => {
    // An old lazy render can reject after navigation. It no longer owns the
    // document and must not replace the current route with a stale boot error.
    if (renderGeneration !== mobileRenderGeneration || slot.isConnected === false) return undefined;
    slot.dataset.mobileRouteState = 'error';
    slot.removeAttribute('aria-busy');
    throw error;
  });
}

// Settings > Replay tutorial on a phone sets a one-shot same-tab marker in the
// handoff document, then returns here. Run the tour on the chat surface with
// phone targets (the composer, model badge, menu, tab bar and More button).
let phoneTutorialActive = false;
function runPendingPhoneTutorial() {
  if (phoneTutorialActive || window.__pmMobilePairingActive || !hasPendingMobileTutorialReplay()) return;
  const route = mobileRouteFromLocation();
  if (route.page !== 'chat') {
    const path = String(window.location.pathname || '').startsWith('/mobile/') ? '/mobile' : window.location.pathname;
    try { window.history.replaceState(window.history.state, '', `${path}${window.location.search}#mobile/chat`); } catch {}
    safeRender();
    return;
  }
  phoneTutorialActive = true;
  const startedAt = Date.now();
  const waitForComposer = () => {
    if (!document.getElementById('pm-composer-input')) {
      if (Date.now() - startedAt < 5000) { window.setTimeout(waitForComposer, 120); return; }
      phoneTutorialActive = false;
      return;
    }
    if (!consumeMobileTutorialReplay()) { phoneTutorialActive = false; return; }
    import('../onboarding/tutorial-overlay.js')
      .then(({ showTutorial, PHONE_TOUR_STEPS }) => showTutorial({ steps: PHONE_TOUR_STEPS }))
      .catch((error) => console.warn('[mobile] tutorial replay failed:', error))
      .finally(() => { phoneTutorialActive = false; });
  };
  window.setTimeout(waitForComposer, 300);
}

function renderMobileBootError(err) {
  const root = document.getElementById('mobile-root');
  if (!root) return;
  const message = String(err?.message || err || 'Mobile boot failed.');
  const safeMessage = message.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
  document.body.classList.add('pm-mobile-active', 'pm-mobile-document-scroll');
  document.body.classList.remove('auth-pending');
  root.hidden = false;
  root.innerHTML = `
    <div class="pm-mobile-boot-screen pm-mobile-boot-error">
      <div class="pm-mobile-boot-mark"><img src="/assets/Prometheus.png" alt="Prometheus" /></div>
      <div>Prometheus Mobile could not load.</div>
      <div class="pm-mobile-boot-detail">${safeMessage}</div>
      <div class="pm-mobile-boot-actions">
        <button type="button" class="pm-btn primary" id="pm-mobile-retry-boot">Retry</button>
        <button type="button" class="pm-btn ghost" id="pm-mobile-clear-cache">Clear cache</button>
      </div>
    </div>
  `;
  root.querySelector('#pm-mobile-retry-boot')?.addEventListener('click', () => safeRender());
  root.querySelector('#pm-mobile-clear-cache')?.addEventListener('click', async () => {
    try {
      const keys = await caches?.keys?.();
      await Promise.all((keys || []).filter((key) => String(key).startsWith('prometheus-')).map((key) => caches.delete(key)));
    } catch {}
    try { location.reload(); } catch { safeRender(); }
  });
}

function safeRender() {
  if (leavingForSettings) return true;
  try {
    const result = render();
    if (result && typeof result.catch === 'function') {
      result.catch((err) => {
        console.error('[mobile] async render failed:', err);
        renderMobileBootError(err);
      });
    }
    return true;
  } catch (err) {
    console.error('[mobile] render failed:', err);
    renderMobileBootError(err);
    return false;
  }
}

function recoverMobileBootSurface() {
  if (!isMobileRoute()) return;
  const root = document.getElementById('mobile-root');
  const route = mobileRouteFromLocation();
  const needsPairing = !getDeviceToken() && !hasAnyGatewayCredential() && route.page !== 'pair';
  const expectedPage = needsPairing ? 'pair' : route.page;
  const slot = root?.querySelector('.pm-page');
  const routePending = slot?.dataset?.mobileRouteState === 'loading';
  const routeAge = Date.now() - Number(slot?.dataset?.mobileRouteStartedAt || 0);
  const chatSurfaceReady = expectedPage !== 'chat' || !!slot?.querySelector('#pm-chat-body');
  const routeReady = slot?.dataset?.mobileRouteState === 'ready'
    && slot?.dataset?.mobilePage === expectedPage
    && chatSurfaceReady;
  let targetedChat = false;
  if (route.page === 'chat' && route.arg) {
    try {
      const parsedTarget = parseTargetNamespacedId(decodeURIComponent(route.arg));
      // Only a targeted chat whose embedded gateway id is GONE (stale after an
      // identity refresh) needs a rebuild. Rebuilding a healthy chat on every
      // focus/pageshow/visibilitychange tore down the thread, reconnected, and
      // reset the document scroll to the top (router _resetMobileDocumentScroll).
      // iOS fires focus on return from the photo picker too, which also wiped
      // the just-added attachment preview and closed the composer.
      targetedChat = Boolean(parsedTarget) && !getGateway(parsedTarget.gatewayId);
    } catch {}
  }
  // iOS can keep a fully rendered page alive while the gateway catalog changes
  // underneath it. Re-render targeted chats on resume/focus so route repair can
  // clear a stale unavailable-gateway banner without forcing the user to leave
  // the thread first.
  // Do not restart a route merely because its lazy owner is still loading; the
  // loading surface is intentional. If it remains pending for eight seconds,
  // retry it. A completed route with a missing chat body is always repairable.
  const routeStalled = routePending && routeAge > 8000;
  const missingRouteSurface = !routePending && !routeReady;
  // A focused dedicated composer is in the middle of an iOS keyboard handoff.
  // A focus/pageshow recovery pass must not rebuild the shell underneath it:
  // rebuilding removes the textarea, closes the keyboard, and falls back to
  // the default Chat surface on the next browser focus event.
  const focusedDedicatedComposer = isDedicatedAgentChatRoute(route)
    && slot?.classList?.contains('pm-agent-chat-page')
    && document.activeElement?.matches?.('.pm-agent-chat-composer textarea');
  if (!focusedDedicatedComposer && (!root || root.hidden || !root.querySelector('.pm-app') || targetedChat || routeStalled || missingRouteSurface)) {
    safeRender();
  }
  if (getDeviceToken()) {
    try { ensureWSConnected({ timeoutMs: 6000 }); } catch {}
  }
}

// Same-origin gateway identity replacement can happen while the mobile chat is
// visible. Repaint immediately; _repairNamespacedChatRoute() will canonicalize
// the old gateway-id::session-id route using only that session's persisted
// binding/origin, never the arbitrary active gateway.
onGatewayCatalogChanged((detail) => {
  if (detail?.type !== 'gateway_identity_migrated') return;
  const route = mobileRouteFromLocation();
  if (route.page === 'chat') safeRender();
});

window.addEventListener('hashchange', safeRender);
window.addEventListener('popstate', safeRender);
window.addEventListener('pm-device-revoked', safeRender);
window.addEventListener('online', recoverMobileBootSurface);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) leavingForSettings = false;
  recoverMobileBootSurface();
});
// A bfcache-restored page does not re-render; pick up a pending replay here.
window.addEventListener('pageshow', () => runPendingPhoneTutorial());
window.addEventListener('focus', () => {
  const route = mobileRouteFromLocation();
  const focusedDedicatedComposer = isDedicatedAgentChatRoute(route)
    && document.activeElement?.matches?.('.pm-agent-chat-composer textarea');
  if (!focusedDedicatedComposer) recoverMobileBootSurface();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') recoverMobileBootSurface();
});

if (document.readyState === 'loading') {
  let renderedBeforeDom = false;
  if (isMobileRoute() && document.getElementById('mobile-root')) {
    queueMicrotask(() => { renderedBeforeDom = safeRender(); });
  }
  document.addEventListener('DOMContentLoaded', () => {
    if (!renderedBeforeDom) safeRender();
  });
} else {
  safeRender();
}

// Expose for debugging / future native shells.
window.PrometheusMobile = { navigate: mobileNavigate, render: safeRender };
