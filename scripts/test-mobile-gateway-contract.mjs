import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readPageSource(path.join(root, relative));

function loadCatalogForTest() {
  let source = `${read('web-ui/src/mobile/mobile-gateway-catalog.js')}\n${read('web-ui/src/mobile/mobile-gateway-sessions.js').replace(/import\s+\{[\s\S]*?\}\s+from\s+'\.\/mobile-gateway-catalog\.js';/, '')}`;
  source = source.replace(/import\s+\{[\s\S]*?\}\s+from\s+'\.\/mobile-api\.js';/, '');
  source = source.replace(/\bexport\s+/g, '');
  const values = new Map();
  let deviceToken = '';
  const localStorage = {
    getItem: (key) => values.has(String(key)) ? values.get(String(key)) : null,
    setItem: (key, value) => values.set(String(key), String(value)),
    removeItem: (key) => values.delete(String(key)),
  };
  const window = {
    localStorage,
    location: { origin: 'https://phone.example' },
    dispatchEvent() {},
  };
  const context = {
    window,
    location: window.location,
    API: 'https://phone.example',
    getDeviceToken: () => deviceToken,
    clearDeviceToken: () => { deviceToken = ''; },
    Headers,
    URL,
    URLSearchParams,
    AbortController,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    setTimeout,
    clearTimeout,
    btoa: (value) => Buffer.from(String(value), 'binary').toString('base64'),
    atob: (value) => Buffer.from(String(value), 'base64').toString('binary'),
    escape,
    unescape,
    console,
  };
  vm.runInNewContext(`${source}\nthis.__catalog = {\n  normalizeGatewayDescriptor, targetNamespacedId, parseTargetNamespacedId,\n  upsertGateway, loadGatewayCatalog, getGateway, setGatewayToken, getGatewayToken,\n  saveGatewayCatalog, setGatewayFilter, getGatewayFilter, updateGatewayStatus, bindMobileSessionTarget,\n  resolveMobileSessionGateway, getMobileSessionTarget, encodePairingPayload, getPairingPayload, gatewayFetchJson, pairingGatewayFetchJson,\n  hasAnyGatewayCredential, filterOnlineGatewayEntries, loadMobileGatewaySessionPage, loadMobileGatewaySessionGroups,\n  searchMobileGatewaySessions, loadGatewayViews, chatTargetOf, newChatView, filterGatewayEntries, forgetGateway, loadMobileGatewayPinnedSessions\n};`, context, { filename: 'mobile-gateway-catalog.js' });
  context.__setDeviceToken = (value) => { deviceToken = String(value || ''); };
  return context;
}

async function assertContractFiles() {
  const catalog = read('web-ui/src/mobile/mobile-gateway-catalog.js') + read('web-ui/src/mobile/mobile-gateway-sessions.js');
  const identity = read('src/gateway/gateway-identity.ts');
  const pairing = read('src/gateway/routes/pairing.router.ts');
  const auth = read('src/gateway/gateway-auth.ts');
  const pages = [
    read('web-ui/src/mobile/mobile-pages.js'),
    read('web-ui/src/mobile/mobile-chat-page-runtime.js'),
    read('web-ui/src/mobile/mobile-chat-camera.js'),
  ].join('\n');
  const voicePage = read('web-ui/src/mobile/mobile-voice-page.js');
  const pairingPage = read('web-ui/src/mobile/mobile-pairing-page.js');
  const gatewaysPage = read('web-ui/src/mobile/mobile-gateways-page.js');
  const mobileApi = read('web-ui/src/mobile/mobile-api.js');
  const router = read('web-ui/src/mobile/mobile-router.js');
  const shell = read('web-ui/src/mobile/mobile-shell.js');
  // Drive the actual render loop through a cold open and a staggered refresh.
  const list = { dataset: {}, innerHTML: '', querySelector: () => list.innerHTML === 'complete' };
  const drawer = { querySelector: selector => selector === '#pm-drawer-session-head' ? {} : list, scrollTop: 0 };
  const noop = () => {};
  const frames = [];
  let grace;
  const peers = ['a', 'b'];
  let page;
  const fixture = {
    _drawerEl: drawer, _drawerPageStateFor: () => page, _drawerRenderSeq: 0, _drawerRenderInFlight: 0,
    _projectScope: 'all', _currentProjectScope: () => 'all', _drawerSessionView: 'active', _drawerKeepDepth: {},
    _drawerSearch: '', _sessLift: null, _sessLongPressTimer: null, _drawerPinnedSessions: [],
    document: { documentElement: { classList: { contains: () => false } } },
    requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame: noop,
    _renderDrawerProjects: noop, _renderDrawerPinnedSessions: noop, _wireDrawerInfiniteScroll: noop,
    _syncDrawerPriorityUi: noop, _wireDrawerSessionControls: noop, _noChatsText: noop,
    _hydrateDrawerSessionStates: rows => rows, _syncPinnedCacheFromSessions: noop,
    _loadDrawerProjects: async () => null, _drawerRequest: noop, _migrateLegacyPinnedSessionsToServer: async () => {},
    _sessionPageHtml: state => state.initialized ? 'complete' : 'partial',
    filterGatewayEntries: () => peers,
    setTimeout(fn, ms) { assert.ok(ms <= 1000); grace = fn; return 1; },
    clearTimeout() { grace = null; },
    async _loadDrawerSessionPage({ onGatewayPage, onVerified }) {
      const previous = list.innerHTML;
      if (!page.sleeping) onVerified({ gatewayId: 'b' });
      onGatewayPage({ gateway: { gatewayId: 'a' }, sessions: [] });
      await Promise.resolve();
      while (frames.length) frames.shift()();
      assert.equal(list.innerHTML, previous === 'complete' ? 'complete' : 'partial');
      if (previous === 'complete') {
        grace();
        while (frames.length) frames.shift()();
        assert.equal(list.innerHTML, page.sleeping ? 'partial' : 'complete', 'only unverified peers expire');
      }
      page.initialized = true;
    },
    console: { warn: (_, err) => { throw err; } },
  };
  vm.runInNewContext(shell.slice(shell.indexOf('async function _renderDrawerSessions('), shell.indexOf('function _activeDrawerSessionId(')), fixture);
  for (const sleeping of [false, false, true]) {
    page = { sessions: [], sleeping };
    await fixture._renderDrawerSessions({ loadSessions: Object.assign(noop, { loadPinned: async () => null }) });
    assert.equal(list.innerHTML, 'complete');
  }
  const css = [
    read('web-ui/src/styles/mobile.css'),
    read('web-ui/src/styles/mobile-shell.css'),
  ].join('\n');
  const index = read('web-ui/index.html');

  assert.match(catalog, /targetNamespacedId/);
  assert.match(catalog, /pm_mobile_gateway_token_v1/);
  assert.match(catalog, /GATEWAY_OFFLINE/);
  assert.match(catalog, /GATEWAY_REVOKED/);
  assert.match(identity, /gateway-identity\.json/);
  assert.match(identity, /gatewayId/);
  assert.match(identity, /catalog\.read/);
  assert.match(identity, /paired-device-direct/);
  assert.match(identity, /chat\.write/);
  assert.match(pairing, /api\/mobile\/gateway\/catalog/);
  assert.match(pairing, /resolveGatewayPort/, 'pairing must honor the effective per-instance gateway port');
  assert.match(pairing, /_resolveRemoteAccess/, 'pairing must reconcile the saved remote origin with the live Funnel route');
  assert.match(pairing, /x-pairing-device-fingerprint/);
  assert.match(pairing, /consumePendingRequestToken/);
  assert.match(pairing, /api\/pairing\/me\/revoke/);
  assert.match(auth, /X-Pairing-Device-Fingerprint/);
  assert.match(auth, /access-control-request-headers/);
  assert.match(auth, /pathname === '\/api\/gateway\/descriptor'/, 'descriptor liveness probes must be CORS-allowed');
  assert.match(auth, /pathname === '\/api\/status'/, 'legacy status fallback must remain CORS-allowed');
  assert.match(pages, /BarcodeDetector/);
  assert.match(pages, /jsQR/);
  assert.match(pages, /attemptBoth/);
  assert.match(pages, /not a valid Prometheus pairing QR/);
  assert.match(pages, /REMOTE_EXECUTION_NOT_ENABLED|read-only/);
  assert.match(pairingPage, /Confirm this gateway/);
  assert.match(pairingPage, /wrong gateway identity/i);
  assert.match(gatewaysPage, /View filter/);
  assert.doesNotMatch(gatewaysPage, /Aggregated read-only view/);
  assert.doesNotMatch(pages, /pm-mobile-gateway-pills/);
  assert.match(pages, /pm-chat-settings-connections/);
  assert.match(pages, /installMobileContextPopoverGuard/);
  assert.match(pages, /document\.addEventListener\('touchstart', onPointerDown, \{ capture: true, passive: false \}\)/);
  assert.match(pages, /document\.addEventListener\('click', onClick, true\)/);
  assert.match(pages, /pm-mobile-context-popover-open/);
  assert.match(pages, /requestedSession === MOBILE_CHAT_SESSION_ID \? `/, 'gateway selector must be limited to the new-chat draft');
  assert.match(pages, /requestedSession !== MOBILE_CHAT_SESSION_ID \|\| !view \|\| view === targetView/, 'an existing chat must not change its computer');
  assert.match(pages, /selectedGateway\.status !== MOBILE_GATEWAY_STATUS\.ONLINE/, 'chat sends must fail closed for every non-online target state');
  assert.match(pages, /probeGateway\(selectedGateway, \{ retryTransient: true \}\)/, 'chat sends must retry a transient liveness failure before admission');
  assert.match(pages, /gatewayExecutionRefresh\.then\(fetchMobileFirstHistoryPage\)/, 'opening a stale remote chat must refresh execution metadata before loading history');
  assert.match(pages, /const fetchMobileFirstHistoryPage = \(\) => loadMobileChatSession\(requestedSession,/);
  assert.match(voicePage, /refreshedVoiceGateway/, 'selecting a stale remote chat as a Voice target must refresh execution metadata first');
  assert.match(pages, /targetNamespacedId\(selectedGateway\?\.gatewayId, actualSessionId\)/, 'new remote chats must keep their gateway in the route after the first send');
  assert.match(pages, /_saveMobileLastChatContext\(\{[\s\S]*gatewayId: selectedGateway\.gatewayId/, 'chat sends must persist the selected gateway for legacy bare routes');
  assert.match(mobileApi, /_isCurrentMobileRequestTarget/);
  assert.match(mobileApi, /__pmMobileActiveGatewayExecutionEnabled/);
  assert.match(mobileApi, /if \(!_isCurrentMobileRequestTarget\(\)\) return ''/);
  assert.doesNotMatch(mobileApi, /chat execution is\s+strictly local/);
  assert.doesNotMatch(shell, /disabled in the first read-only multi-gateway slice/);
  assert.match(router, /loadMobileGatewaySessionGroups/);
  assert.match(router, /hasAnyGatewayCredential/);
  assert.doesNotMatch(shell, /pm-drawer-gateway-link/);
  assert.match(shell, /pm-drawer-gateway-filter/);
  assert.match(shell, /pm-drawer-gateway-pill/);
  assert.match(shell, /pm-session-gateway/);
  assert.match(shell, /gatewayAware/);
  assert.match(shell, /type === 'status_changed'/);
  assert.match(shell, /PM_DRAWER_GATEWAY_HEARTBEAT_MS/);
  assert.match(shell, /refreshGatewayStatuses/);
  assert.match(css, /--pm-drawer-width: 100vw/);
  assert.match(css, /\.pm-drawer\s*\{[\s\S]*?max-width: none;/, 'mobile drawer must occupy the full viewport');
  assert.match(shell, /data-mobile-drawer-close/, 'full-screen drawer must expose a local back control');
  assert.match(shell, /data-mobile-drawer-close[\s\S]*?closeDrawer\(\)/, 'drawer back control must close the drawer');
  assert.match(shell, /data-mobile-drawer-close[\s\S]*?\$\{ICONS\.chev\}/, 'drawer back control must point toward the chat');
  // Dec 2026 drawer rhythm: nav rows share the chat rows' 4px gap (measured by test-mobile-drawer-rhythm.mjs).
  assert.match(css, /\.pm-drawer-list\s*\{[\s\S]*?gap: 4px !important;/, 'drawer page tabs must use the shared compact row rhythm');
  assert.match(shell, /pm-drawer-bottom-bar/, 'drawer actions must live in the persistent bottom bar');
  assert.match(shell, /pm-drawer-scroll/, 'drawer content must scroll independently from the bottom actions');
  assert.match(css, /\.pm-drawer-scroll\s*\{[\s\S]*?overflow-y: auto;/, 'drawer session content must own the scroll container');
  assert.match(css, /\.pm-drawer-bottom-action\s*\{[\s\S]*?width: 46px[\s\S]*?height: 46px/, 'drawer action buttons must stay compact');
  assert.match(css, /pm-drawer-bottom-bar > \.pm-drawer-search::after[\s\S]*?linear-gradient\(to bottom/, 'drawer controls must share the fading top/bottom rim');
  assert.match(css, /body\.pm-mobile-active \.pm-drawer-scroll[\s\S]*?scrollbar-width: none/, 'drawer scrolling must not show a scrollbar rail');
  assert.match(css, /body\.pm-mobile-active \.pm-body[\s\S]*?scrollbar-width: none/, 'chat scrolling must not show a scrollbar rail');
  assert.match(css, /html:has\(> body\.pm-mobile-active\)[\s\S]*?::-webkit-scrollbar/, 'document-scroll mode must hide the browser scrollbar');
  assert.match(shell, /pm-drawer-search[\s\S]*?pm-drawer-bottom-bar/, 'drawer search must be mounted with the bottom actions');
  assert.match(shell, /pm-drawer-new-chat-icon[\s\S]*?\$\{ICONS\.compose\}/, 'drawer new chat must use the mobile compose icon');
  assert.doesNotMatch(shell, /pm-drawer-top-actions/, 'drawer must not keep the full-width New Chat row at the top');
  assert.doesNotMatch(shell, /data-mobile-drawer-search-toggle/, 'drawer search must not be hidden behind a top toggle');
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /\.pm-chat-target-chip \{[\s\S]*display: none/);
  assert.match(css, /pm-target-popover-open/);
  assert.match(css, /pm-drawer-gateway-filter/);
  assert.match(css, /pm-drawer-gateway-pills[\s\S]*overflow-x: auto/);
  assert.doesNotMatch(css, /pm-drawer-gateway-filter-inner|pm-drawer-gateway-filter-label/);
  assert.match(css, /\.pm-drawer\s*\{[\s\S]*?padding: max\(env\(safe-area-inset-top\), 12px\)/, 'drawer header must clear the mobile safe area without reserving excess height');
  assert.match(css, /\.pm-drawer-brand\s*\{[\s\S]*?min-height: 44px;[\s\S]*?margin: 0 94px 8px 0;/, 'drawer brand header must leave the gateway pills visible');
  assert.match(css, /\.pm-drawer-gateway-filter\s*\{[\s\S]*?margin: 0 0 8px;/, 'gateway filter spacing must stay compact');
  assert.match(css, /:root\[data-theme\] body\.pm-mobile-active \.pm-drawer-brand\s*\{[^}]*?min-height: 46px;[^}]*?margin: 0 94px 8px 0;/, 'shared drawer brand spacing must stay compact in light and dark themes');
  assert.match(css, /body\.pm-mobile-active \.pm-drawer-gateway-pill\.is-active[\s\S]*?color: #111 !important;/, 'active gateway pill text must stay readable on its white background');
  // The desktop pairing page tells phone users where to scan from.
  assert.match(index, /id="settings-panel-pairing"[\s\S]{0,400}Gateway Connections page[\s\S]{0,200}<h2>Pair a phone<\/h2>/);
  assert.match(index, /vendor\/jsqr\/jsQR\.js/);
  assert.doesNotMatch(index, /class="status-pill gateway-status-pill"/);
  assert.doesNotMatch(index, /id="gateway-status-pill"/);
  assert.match(css, /\.pm-header \.pm-online::before[\s\S]{0,120}display: none/);
  assert.match(shell, /pm-model-badge/);
  assert.match(catalog, /filterOnlineGatewayEntries/);
  assert.match(catalog, /await _loadOnlineSelectedGatewayEntries/);
}

async function run() {
  await assertContractFiles();
  const ctx = loadCatalogForTest();
  const c = ctx.__catalog;

  const mac = c.upsertGateway({ gatewayId: 'gw-mac', name: 'MacBook Prometheus', platform: 'darwin', version: '1.0.9', origin: 'https://mac.example', execution: { enabled: true, mode: 'paired-device-direct', scopes: ['chat.write'] } }, { token: 'mac-token', deviceId: 'dev-mac' });
  const desktop = c.upsertGateway({ gatewayId: 'gw-desktop', name: 'Desktop Prometheus', platform: 'win32', version: '1.0.9', origin: 'https://desktop.example', execution: { enabled: true, mode: 'paired-device-direct', scopes: ['chat.write'] } }, { token: 'desktop-token', deviceId: 'dev-desktop' });
  assert.equal(c.loadGatewayCatalog().length, 2, 'two independent gateways are catalogued');
  assert.notEqual(c.getGatewayToken(mac.gatewayId), c.getGatewayToken(desktop.gatewayId), 'credentials are target-scoped');
  assert.equal(c.getGateway(mac.gatewayId).execution.enabled, true, 'paired gateways advertise direct execution');
  assert.equal(c.targetNamespacedId(mac.gatewayId, 'same-session'), 'gw-mac::same-session');
  assert.equal(c.targetNamespacedId(desktop.gatewayId, 'same-session'), 'gw-desktop::same-session');
  assert.notEqual(c.targetNamespacedId(mac.gatewayId, 'same-session'), c.targetNamespacedId(desktop.gatewayId, 'same-session'), 'same local ids cannot collide across targets');
  const parsedTarget = c.parseTargetNamespacedId('gw-mac::same-session');
  assert.equal(parsedTarget.gatewayId, 'gw-mac');
  assert.equal(parsedTarget.targetId, 'same-session');
  assert.equal(parsedTarget.namespacedId, 'gw-mac::same-session');

  const selectedFilter = c.setGatewayFilter(['gw-mac']);
  assert.equal(selectedFilter.mode, 'selected');
  assert.equal(selectedFilter.gatewayIds[0], 'gw-mac');
  assert.equal(c.getGatewayFilter().mode, 'selected');
  assert.equal(c.getGatewayFilter().gatewayIds[0], 'gw-mac');
  c.setGatewayFilter(['gw-mac', 'gw-desktop']);
  assert.equal(c.getGatewayFilter().mode, 'all', 'selecting all targets restores aggregate mode');

  assert.equal(c.bindMobileSessionTarget('session-1', mac.gatewayId, { started: true, path: '/project/mac' }), true);
  assert.equal(c.bindMobileSessionTarget('session-1', desktop.gatewayId, { started: true }), false, 'started session cannot be retargeted');
  assert.equal(c.getMobileSessionTarget('session-1').gatewayId, mac.gatewayId);
  assert.equal(c.getMobileSessionTarget('session-1').origin, mac.origin, 'session bindings retain the gateway origin for recovery');
  assert.equal(c.bindMobileSessionTarget('mobile_default', desktop.gatewayId, { started: true }), false, 'draft slot is never persisted as a real target binding');

  // Existing chats must survive a descriptor/catalog refresh even when the
  // gateway id changes, while legacy local chats may recover to this PWA only.
  const repairedMac = c.upsertGateway({ gatewayId: 'gw-mac-repaired', name: 'MacBook Prometheus', platform: 'darwin', version: '1.0.10', origin: mac.origin }, { token: 'mac-repaired-token', deviceId: 'dev-mac-repaired' });
  c.saveGatewayCatalog([repairedMac, desktop]);
  c.updateGatewayStatus(repairedMac.gatewayId, { status: 'online' });
  assert.equal(c.resolveMobileSessionGateway('session-1').gatewayId, repairedMac.gatewayId, 'bound chats recover a replacement descriptor by origin');

  const current = c.upsertGateway({ gatewayId: 'gw-current', name: 'This Prometheus', platform: 'win32', version: '1.0.16', origin: 'https://phone.example' }, { token: 'current-token', deviceId: 'dev-current' });
  c.updateGatewayStatus(current.gatewayId, { status: 'online' });
  ctx.window.localStorage.setItem('pm_mobile_session_targets_v1', JSON.stringify({
    'legacy-session': { gatewayId: 'gw-old-local', immutable: true },
    'remote-session': { gatewayId: 'gw-old-remote', origin: 'https://remote.example', immutable: true },
  }));
  c.saveGatewayCatalog([current]);
  assert.equal(c.resolveMobileSessionGateway('legacy-session', { fallbackToCurrentGateway: true }).gatewayId, current.gatewayId, 'legacy local bindings recover the sole current gateway');
  assert.equal(c.resolveMobileSessionGateway('remote-session', { fallbackToCurrentGateway: true }), null, 'stale remote bindings do not route to the current gateway');
  c.saveGatewayCatalog([mac, desktop]);
  // Restoring the old fixture identity after testing an identity migration also
  // means restoring that identity's pairing grant. Production migration
  // correctly revokes the replaced gateway id/token pair.
  c.setGatewayToken(mac.gatewayId, 'mac-token');
  c.updateGatewayStatus(mac.gatewayId, { status: 'online' });

  const payload = c.encodePairingPayload({ gatewayId: desktop.gatewayId, origin: desktop.origin, challenge: 'one-time-challenge', expiresAt: Date.now() + 30_000, name: desktop.name, platform: desktop.platform, version: desktop.version });
  const decoded = c.getPairingPayload(payload);
  assert.equal(decoded.gatewayId, desktop.gatewayId);
  assert.equal(decoded.origin, desktop.origin);
  assert.equal(c.getPairingPayload(c.encodePairingPayload({ gatewayId: desktop.gatewayId, origin: desktop.origin, challenge: 'expired', expiresAt: Date.now() - 1 })), null, 'expired QR payload is rejected');
  assert.equal(c.getPairingPayload('not-a-pairing-payload'), null, 'malformed payload is rejected');

  c.updateGatewayStatus(mac.gatewayId, { status: 'online' });
  let request;
  ctx.fetch = async (url, options) => {
    request = { url, options };
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true }) };
  };
  await c.gatewayFetchJson(mac.gatewayId, '/api/mobile/gateway/catalog');
  assert.equal(request.url, 'https://mac.example/api/mobile/gateway/catalog');
  assert.equal(request.options.headers.get('X-Pairing-Token'), 'mac-token');
  assert.equal(new URL(request.url).search, '', 'target credentials never enter the URL');

  // Electron's stable relay reports a bounded backend replacement as a
  // retryable restart window, not as a generic offline gateway failure.
  ctx.fetch = async () => ({
    ok: false,
    status: 503,
    headers: new Headers({ 'X-Prometheus-Gateway-State': 'restarting' }),
    text: async () => JSON.stringify({ code: 'GATEWAY_RESTARTING', error: 'Prometheus gateway is restarting.' }),
  });
  await assert.rejects(
    () => c.gatewayFetchJson(mac.gatewayId, '/api/gateway/descriptor'),
    (error) => error.code === 'GATEWAY_RESTARTING' && error.retryable === true,
    'the mobile catalog must retain restart-aware error identity',
  );

  let pairingAttempts = 0;
  ctx.fetch = async () => {
    pairingAttempts += 1;
    if (pairingAttempts === 1) {
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'Retry-After': '0', 'X-Prometheus-Gateway-State': 'restarting' }),
        text: async () => JSON.stringify({ code: 'GATEWAY_RESTARTING', error: 'Prometheus gateway is restarting.' }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ success: true, requestId: 'req-recovered' }),
    };
  };
  const recoveredPairing = await c.pairingGatewayFetchJson(desktop.origin, '/api/pairing/claim', {
    method: 'POST',
    body: JSON.stringify({ code: 'PAIR-ABCD-1234', deviceFingerprint: 'test-device' }),
    restartRetryWindowMs: 1500,
  });
  assert.equal(pairingAttempts, 2, 'pairing retries the relay restart response instead of failing the QR immediately');
  assert.equal(recoveredPairing.requestId, 'req-recovered');

  pairingAttempts = 0;
  ctx.fetch = async () => {
    pairingAttempts += 1;
    return {
      ok: false,
      status: 503,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: 'ordinary backend failure' }),
    };
  };
  await assert.rejects(
    () => c.pairingGatewayFetchJson(desktop.origin, '/api/pairing/claim', {
      method: 'POST',
      body: '{}',
      restartRetryWindowMs: 1500,
    }),
    (error) => error.code === 'PAIRING_REQUEST_FAILED' && error.retryable === false,
    'pairing must not blindly replay ambiguous non-restart POST failures',
  );
  assert.equal(pairingAttempts, 1, 'non-restart pairing errors remain fail-fast');

  // Session aggregation is liveness-gated, not merely catalog-filtered. Both
  // independent targets can expose the same local session id without a
  // collision while they are live.
  let desktopReachable = true;
  ctx.fetch = async (url, options) => {
    request = { url, options };
    const parsed = new URL(url);
    const gatewayId = parsed.hostname === 'mac.example' ? mac.gatewayId : desktop.gatewayId;
    if (parsed.pathname === '/api/gateway/descriptor') {
      if (gatewayId === desktop.gatewayId && !desktopReachable) throw new TypeError('Failed to fetch');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ gateway: { gatewayId, name: gatewayId === mac.gatewayId ? mac.name : desktop.name, platform: gatewayId === mac.gatewayId ? 'darwin' : 'win32', version: '1.0.9' } }),
      };
    }
    if (parsed.pathname === '/api/mobile/gateway/catalog') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ sessions: [{ id: 'same-session', title: `${gatewayId} chat`, lastMessageAt: 10 }] }),
      };
    }
    if (parsed.pathname === '/api/sessions/search') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ sessions: [{ id: 'same-session', title: `${gatewayId} chat` }] }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true }) };
  };
  c.updateGatewayStatus(mac.gatewayId, { status: 'unknown' });
  c.updateGatewayStatus(desktop.gatewayId, { status: 'unknown' });
  const livePage = await c.loadMobileGatewaySessionPage({ limit: 20, offset: 0, state: 'active' });
  assert.deepEqual(new Set(livePage.sessions.map((session) => session.id)), new Set(['gw-mac::same-session', 'gw-desktop::same-session']), 'online aggregate includes both target-namespaced sessions');
  assert.deepEqual(Array.from(c.filterOnlineGatewayEntries(c.loadGatewayCatalog()), (entry) => entry.gatewayId).sort(), ['gw-desktop', 'gw-mac'], 'both live gateways pass the online-only filter');

  desktopReachable = false;
  const offlinePage = await c.loadMobileGatewaySessionPage({ limit: 20, offset: 0, state: 'active' });
  assert.deepEqual(Array.from(offlinePage.sessions, (session) => session.id), ['gw-mac::same-session'], 'offline gateway sessions disappear from aggregate results');
  assert.equal(c.getGateway(desktop.gatewayId).status, 'offline', 'failed liveness probe records offline state');
  assert.deepEqual(Array.from(await c.searchMobileGatewaySessions('same-session', { limit: 20 }), (session) => session.id), ['gw-mac::same-session'], 'search cannot return sessions from an offline gateway');

  desktopReachable = true;
  const recoveredPage = await c.loadMobileGatewaySessionPage({ limit: 20, offset: 0, state: 'active' });
  assert.deepEqual(new Set(Array.from(recoveredPage.sessions, (session) => session.id)), new Set(['gw-mac::same-session', 'gw-desktop::same-session']), 'sessions reappear after the target recovers');
  assert.equal(c.getGateway(desktop.gatewayId).status, 'online', 'recovery probe restores online state');

  const normalFetch = ctx.fetch;
  let releaseDesktop;
  const sleeping = new Promise(resolve => { releaseDesktop = resolve; });
  ctx.fetch = async (url, options) => {
    if (String(url).startsWith(desktop.origin + '/api/gateway/descriptor')) await sleeping;
    return normalFetch(url, options);
  };
  const partial = [];
  const verified = [];
  const pending = c.loadMobileGatewaySessionPage({
    onVerified: gateway => verified.push(gateway.gatewayId),
    onGatewayPage: page => {
      assert.ok(verified.includes(page.gateway.gatewayId), 'metadata can start before a provisional page paints');
      partial.push(page.gateway.gatewayId);
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(verified, [mac.gatewayId], 'do not start metadata for an unverified peer');
  releaseDesktop();
  assert.deepEqual(partial, [mac.gatewayId], 'a sleeping desktop must not block the Mac page');
  assert.equal((await pending).sessions.length, 2);
  const offsets = { mac: [], desktop: [] };
  let failOnce = true;
  ctx.fetch = async (url, options) => {
    const u = new URL(url);
    if (!['/api/mobile/gateway/catalog', '/api/sessions'].includes(u.pathname)) return normalFetch(url, options);
    const key = u.hostname === 'mac.example' ? 'mac' : 'desktop';
    const offset = Number(u.searchParams.get('offset'));
    if (u.pathname === '/api/sessions') throw new Error('legacy endpoint also unavailable');
    offsets[key].push(offset);
    if (key === 'desktop' && offset === 2 && failOnce) { failOnce = false; throw new Error('transient error'); }
    const total = key === 'mac' ? 3 : 5;
    const sessions = Array.from({length: Math.min(2, total - offset)}, (_, i) => ({id: String(i + offset)}));
    return { ok: true, status: 200, text: async () => JSON.stringify({ sessions, total, offset }) };
  };
  const load = c.loadMobileGatewaySessionGroups.loadPage;
  let page = await load({ limit: 2 });
  const seen = [...page.sessions];
  for (let i = 0; i < 3; i++) {
    assert.equal(page.hasMore, true);
    page = await load({ limit: 2, offset: seen.length, offsets: page.offsets });
    seen.push(...page.sessions);
  }
  assert.equal(page.hasMore, false);
  assert.deepEqual(offsets, { mac: [0,2], desktop: [0,2,2,4] }, 'retry only failed cursor; do not fetch exhausted computers');
  assert.equal(new Set(seen.map(s => s.id)).size, 8);
  assert.equal(seen.length, 8);
  ctx.fetch = normalFetch;
  let transientProbeCalls = 0;
  ctx.fetch = async (url, options) => {
    if (new URL(url).pathname !== '/api/gateway/descriptor') return normalFetch(url, options);
    transientProbeCalls += 1;
    if (transientProbeCalls === 1) throw new TypeError('Network handoff');
    assert.equal(c.getGateway(desktop.gatewayId).status, 'online', 'one transient failure must not mark the gateway suspect');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ gateway: { gatewayId: desktop.gatewayId, name: desktop.name, platform: 'win32', version: '1.0.9' } }),
    };
  };
  const afterHandoff = await ctx.probeGateway(desktop, { retryTransient: true });
  assert.equal(transientProbeCalls, 2, 'send-time liveness should retry one transient failure');
  assert.equal(afterHandoff.status, 'online');
  ctx.fetch = normalFetch;

  // A computer that works for a gateway keeps no chats of its own there. Choosing it shows the gateway's chats that used it.
  {
    const asked = [];
    let old = false;
    let computers = [{ id: 'pc_mac', name: 'Studio', host: `${mac.name}.local`, online: true }, { id: 'pc_box', name: 'Render box', host: 'box', online: false }];
    ctx.fetch = async (url, options) => {
      const u = new URL(url);
      const only = u.searchParams.get('computer');
      if (!['/api/mobile/gateway/catalog', '/api/sessions', '/api/sessions/search'].includes(u.pathname)) return normalFetch(url, options);
      asked.push([u.hostname.split('.')[0], u.pathname.split('/').pop(), only]);
      const own = u.hostname === 'mac.example' ? ['mac-chat'] : only ? ['used-it'] : ['used-it', 'plain'];
      return { ok: true, status: 200, text: async () => JSON.stringify({ sessions: own.map(id => ({ id, pinnedAt: 1 })), total: own.length, computers: u.hostname === 'mac.example' ? [] : computers, computer: old ? undefined : only ?? undefined }) };
    };
    const ids = (page) => Array.from(page.sessions, s => s.id).sort();
    assert.deepEqual(ids(await load({ limit: 20 })), ['gw-desktop::plain', 'gw-desktop::used-it', 'gw-mac::mac-chat']);
    // The Mac is paired too and shown once. The other one is only known through its gateway.
    assert.deepEqual(Array.from(c.loadGatewayViews(), v => [v.gatewayId, v.name, v.status]).sort(), [['gw-desktop#pc_box', 'Render box', 'offline'], ['gw-desktop', desktop.name, 'online'], ['gw-mac', mac.name, 'online']]);
    // A new chat for either is kept by the gateway they work for, and works on that computer. Never by a computer's own Prometheus.
    const target = (id) => { const { gatewayId, computer } = c.chatTargetOf(id); return [gatewayId, computer]; };
    assert.deepEqual([target('gw-mac'), target('gw-desktop#pc_box'), target('gw-desktop')], [['gw-desktop', 'pc_mac'], ['gw-desktop', 'pc_box'], ['gw-desktop', '']]);
    // It starts on the computer the list shows, when that is only one.
    const starts = (...ids) => { c.setGatewayFilter(ids); return c.newChatView(); };
    const here = ctx.API;
    ctx.API = desktop.origin;
    assert.deepEqual([starts('gw-mac'), starts('gw-desktop#pc_box'), starts('gw-mac', 'gw-desktop#pc_box'), starts('gw-desktop')], ['gw-mac', 'gw-desktop#pc_box', 'gw-desktop', 'gw-desktop']);
    ctx.API = here;
    c.setGatewayFilter(['gw-mac']);
    asked.length = 0;
    assert.deepEqual(ids(await load({ limit: 20 })), ['gw-desktop::used-it', 'gw-mac::mac-chat']);
    assert.ok(asked.some(([host, path, only]) => host === 'desktop' && path === 'catalog' && only === 'pc_mac') && asked.every(([host, , only]) => host === 'mac' ? only === null : only === 'pc_mac'), JSON.stringify(asked));
    asked.length = 0;
    await c.searchMobileGatewaySessions('x');
    await c.loadMobileGatewayPinnedSessions({ verifiedGatewayId: 'gw-desktop' });
    assert.ok(asked.length >= 3 && asked.every(([host, , only]) => host === 'mac' ? only === null : only === 'pc_mac'), `search or pins showed other chats: ${JSON.stringify(asked)}`);
    c.setGatewayFilter(['gw-desktop#pc_box']);
    assert.deepEqual(Array.from(c.filterGatewayEntries(), e => [e.gatewayId, Array.from(e.computers)]), [['gw-desktop', ['pc_box']]]);
    assert.deepEqual(ids(await load({ limit: 20 })), ['gw-desktop::used-it']);
    // A gateway that ignores the question answers with every chat. None of them is shown.
    old = true;
    assert.deepEqual(ids(await load({ limit: 20 })), []);
    assert.equal((await c.searchMobileGatewaySessions('x')).length + (await c.loadMobileGatewayPinnedSessions({ verifiedGatewayId: 'gw-desktop' })).length, 0);
    old = false;
    // The gateway itself chosen too: all of its chats, once.
    c.setGatewayFilter(['gw-desktop', 'gw-desktop#pc_box']);
    assert.deepEqual(Array.from(c.filterGatewayEntries(), e => [e.gatewayId, e.computers]), [['gw-desktop', undefined]]);
    // Removed there, or turned off: gone here with the next answer, and a filter for it shows everything again.
    c.setGatewayFilter(['gw-desktop#pc_box']);
    computers = [];
    await load({ limit: 20 });
    assert.equal(c.loadGatewayViews().length, 2);
    assert.equal(c.getGatewayFilter().mode, 'all');
    // Only what a computer calls itself counts once it said so, and two are never taken for one.
    const matched = async (list) => { computers = list; c.setGatewayFilter(['gw-mac', 'gw-desktop']); await load({ limit: 20 }); return Array.from(c.loadGatewayViews().find(v => v.gatewayId === 'gw-mac').uses, u => u.computer); };
    assert.deepEqual(await matched([{ id: 'pc1', name: mac.name, host: 'other' }, { id: 'pc2', name: 'Studio', host: mac.name }]), ['pc2']);
    assert.deepEqual(await matched([{ id: 'pc1', name: 'A', host: mac.name }, { id: 'pc2', name: 'B', host: mac.name }]), []);
    assert.deepEqual(await matched([{ id: 'pc1', name: mac.name }]), ['pc1'], 'an older program is known by the name it was given');
    // Chosen before its gateway ever said which computers it has: found without choosing that gateway.
    c.forgetGateway('gw-desktop');
    c.upsertGateway({ ...desktop, status: 'online' }, { token: 'desktop-token' });
    c.setGatewayFilter(['gw-mac']);
    await load({ limit: 20 });
    for (let i = 0; i < 20 && c.filterGatewayEntries().length < 2; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(ids(await load({ limit: 20 })), ['gw-desktop::used-it', 'gw-mac::mac-chat']);
    // The same when that gateway answers under a new id the first time it is asked.
    c.forgetGateway('gw-desktop');
    c.upsertGateway({ ...desktop, gatewayId: 'gw-old', status: 'online' }, { token: 'desktop-token' });
    c.setGatewayFilter(['gw-mac']);
    await load({ limit: 20 });
    for (let i = 0; i < 20 && c.filterGatewayEntries().length < 2; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(ids(await load({ limit: 20 })), ['gw-desktop::used-it', 'gw-mac::mac-chat']);
    // The gateway gets a new id: its computers and the choice stay.
    computers = [{ id: 'pc_box', name: 'Render box', host: 'box', online: true }];
    c.setGatewayFilter(['gw-mac', 'gw-desktop']);
    await load({ limit: 20 });
    c.setGatewayFilter(['gw-desktop#pc_box']);
    c.upsertGateway({ ...desktop, gatewayId: 'gw-new', status: 'online' }, { token: 'desktop-token' });
    assert.deepEqual([c.getGatewayFilter().mode, Array.from(c.getGatewayFilter().gatewayIds)], ['selected', ['gw-new#pc_box']]);
    c.upsertGateway({ ...desktop, status: 'online' }, { token: 'desktop-token' });
    computers = [];
    c.setGatewayFilter(['gw-mac', 'gw-desktop']);
    await load({ limit: 20 });
    ctx.fetch = normalFetch;
  }

  c.updateGatewayStatus(desktop.gatewayId, { status: 'offline' });
  await assert.rejects(() => c.gatewayFetchJson(desktop.gatewayId, '/api/mobile/gateway/catalog'), (error) => error.code === 'GATEWAY_OFFLINE');
  c.updateGatewayStatus(desktop.gatewayId, { status: 'revoked' });
  await assert.rejects(() => c.gatewayFetchJson(desktop.gatewayId, '/api/mobile/gateway/catalog'), (error) => error.code === 'GATEWAY_REVOKED');
  assert.equal(c.hasAnyGatewayCredential(), true);

  console.log('[test-mobile-gateway-contract] passed: identity, target isolation, pairing payload, replay/fingerprint contract, restart recovery, status fail-closed, filters, and immutable bindings');
}

run().catch((error) => {
  console.error('[test-mobile-gateway-contract] failed:', error);
  process.exitCode = 1;
});
