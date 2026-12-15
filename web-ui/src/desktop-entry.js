import './legacy-desktop-bootstrap.js';
import './context-review-entry.js';
import { checkSessionDetailed, mountLoginScreen, getAccount, getPersistedAccount } from './auth/account.js';
import { installMobileSettingsReturnBridge, normalizeRequestedSettingsTab } from './settings-return.js';
import { finishPanelMotion } from './features/shell/panel-motion.js';
import { installDesktopUiRefresh } from './features/shell/desktop-ui-refresh.js';

installMobileSettingsReturnBridge(window);

const ACCOUNT_MONITOR_INTERVAL_MS = 2 * 60 * 1000;
let accountMonitorId = null;

const mobileSurface = document.body.classList.contains('pm-mobile-active')
  && !window.__PROM_CREATIVE_RENDER_CONTEXT?.enabled;

if (mobileSurface) {
  // Mixed-version distribution fallback: PR 2's gateway normally serves the
  // lightweight mobile document, but an old package missing mobile.html can
  // still recover through index.html without eagerly evaluating desktop code.
  window.__PROM_DESKTOP_MODULES_READY = Promise.resolve([]);
  window.__PROM_MOBILE_ROUTER_READY = import('./mobile/mobile-router.js').catch((error) => {
    console.error('[mobile] router import failed:', error);
    throw error;
  });
} else {
  window.__PROM_MOBILE_ROUTER_READY = Promise.resolve(null);
  window.__PROM_DESKTOP_MODULES_READY = Promise.all([
    import('./state.js'),
    import('./api.js'),
    import('./features/usage/banked-reset.js'),
    import('./utils.js'),
    import('./ws.js'),
    import('./app.js'),
  ]);
  if (!document.documentElement.classList.contains('mobile-settings-handoff')) {
    installDesktopChatDocks();
  }
}

function installDesktopChatDocks() {
  // Protected access cards in desktop/web chat (metadata polling only).
  window.__PROM_DESKTOP_MODULES_READY
    .then(() => import('./features/secure-access/secure-access-desktop-dock.js'))
    .catch(() => {});
  // Live connected agents (Codex): agent switcher + request cards. Renders
  // nothing unless the user turned an agent on in Settings > Agents & imports.
  window.__PROM_DESKTOP_MODULES_READY
    .then(() => import('./chat/external-agent-desktop.js'))
    .catch(() => {});
  // Reload keys and pick up a newer web UI after a pull/restart (the desktop
  // app has no menu accelerators and no service worker). Headless creative
  // render windows must never reload themselves.
  if (!window.__PROM_CREATIVE_RENDER_CONTEXT?.enabled) installDesktopUiRefresh(window);
}

// Mobile Settings intentionally crosses into the canonical desktop document.
// Open the requested settings tab after the desktop modules have initialized.
try {
  const settingsParams = new URLSearchParams(window.location.search || '');
  if (!mobileSurface && settingsParams.get('settings') === '1') {
    // Old handoff URLs may still carry a section alias (settingsTab=saved-access).
    const requestedSettingsTab = normalizeRequestedSettingsTab(settingsParams.get('settingsTab'));
    // The inline desktop shim is already available and reveals the canonical
    // settings surface before its lazy module finishes loading. Do not wait on
    // the unrelated desktop bundle: one failed import must not strand a mobile
    // settings handoff on the underlying chat page.
    if (typeof window.openSettings === 'function') {
      Promise.resolve(window.openSettings(requestedSettingsTab || undefined))
        .catch((error) => console.warn('[settings] desktop handoff failed:', error));
    }
  }
} catch {}

function installGatewayStatusBanner() {
  const bridge = window.prometheusGateway;
  if (!bridge || typeof bridge.onState !== 'function') return;
  const banner = document.createElement('div');
  banner.id = 'prom-gateway-status-banner';
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  Object.assign(banner.style, {
    display: 'none', position: 'fixed', zIndex: '99999', left: '50%', top: 'calc(var(--window-chrome-height, 0px) + 12px)', transform: 'translateX(-50%)', maxWidth: 'min(560px, calc(100vw - 24px))', padding: '10px 14px', borderRadius: '10px', border: '1px solid var(--prom-border, var(--border))', background: 'var(--prom-surface, var(--panel))', color: 'var(--prom-text, var(--text))', boxShadow: '0 10px 28px color-mix(in srgb, #000 20%, transparent)', fontSize: '13px', lineHeight: '1.4',
  });
  document.body.appendChild(banner);
  let recoveredTimer = null;
  bridge.onState((event = {}) => {
    clearTimeout(recoveredTimer);
    if (event.state === 'restarting') {
      banner.textContent = 'Restarting the local gateway… your workspace stays open.';
      banner.style.display = 'block';
      banner.style.borderColor = 'color-mix(in srgb, var(--prom-warning, #d97706) 55%, var(--prom-border, var(--border)))';
    } else if (event.state === 'degraded') {
      banner.textContent = `The local gateway is unavailable${event.reason ? `: ${event.reason}` : '.'} You can keep this window open and retry shortly.`;
      banner.style.display = 'block';
      banner.style.borderColor = 'color-mix(in srgb, var(--prom-danger, #dc2626) 55%, var(--prom-border, var(--border)))';
    } else if (event.state === 'recovered') {
      banner.textContent = 'Local gateway reconnected.';
      banner.style.display = 'block';
      banner.style.borderColor = 'color-mix(in srgb, var(--prom-success, #16a34a) 55%, var(--prom-border, var(--border)))';
      recoveredTimer = setTimeout(() => { banner.style.display = 'none'; }, 3500);
    }
  });
}

installGatewayStatusBanner();
function installModelConnectionCta() {
  const cta = document.getElementById('connect-model-composer-cta');
  const button = document.getElementById('connect-model-composer-cta-button');
  if (!cta || !button) return;
  const openModelStep = async () => {
    await window.openPrometheusModelConnection?.();
    await refresh();
  };
  button.addEventListener('click', openModelStep);
  const refresh = async () => {
    try {
      const response = await fetch('/api/onboarding/status?surface=electron');
      if (!response.ok) return;
      const status = await response.json();
      // modelConnected also counts real credentials (OAuth / API key), so an
      // install that skipped the onboarding model step is not nagged forever.
      const connected = typeof status?.modelConnected === 'boolean'
        ? status.modelConnected
        : !!status?.record?.model?.firstConnectedAt;
      cta.style.display = connected ? 'none' : 'flex';
    } catch {}
  };
  window.addEventListener('focus', refresh);
  window.addEventListener('prometheus-model-connected', refresh);
  refresh();
}

installModelConnectionCta();



function unlockApp() {
  document.body.classList.remove('auth-pending');
  document.getElementById('prometheus-auth-gate')?.remove();
}

async function bootWithAuth() {
  if (window.__PROM_CREATIVE_RENDER_CONTEXT?.enabled) {
    document.body.classList.add('creative-render-worker');
    unlockApp();
    return;
  }
  if (document.body.classList.contains('pm-mobile-active')) {
    unlockApp();
    return;
  }

  // Accounts are optional (Prometheus is free). Ask the gateway whether the
  // account gate is enabled; when it isn't, skip the login screen entirely.
  // The full login path below is kept for PROMETHEUS_REQUIRE_ACCOUNT=1.
  // On a cold first start the gateway may still be booting; keep asking for
  // a while instead of flashing a login screen at a brand-new user.
  let gate = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    gate = await checkSessionDetailed({ timeoutMs: 4000 }).catch(() => null);
    if (gate && gate.status !== 0 && gate.reason !== 'status_unreachable') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (gate?.authenticated && gate?.accountRequired === false) {
    finishLocalBoot(gate.account);
    return;
  }

  const persistedAccount = getPersistedAccount();
  if (persistedAccount?.subscriptionActive || persistedAccount?.isAdmin) {
    finishAuthenticatedBoot(persistedAccount);
    verifyAccountStillActive().catch((error) => {
      console.warn('[prometheus auth] background verification error:', error);
    });
    return;
  }

  const result = await checkSessionDetailed({ timeoutMs: 3000 });
  const account = result.account || getAccount() || getPersistedAccount();

  if (result.authenticated && (account?.subscriptionActive || account?.isAdmin)) {
    finishAuthenticatedBoot(account);
    verifyAccountStillActive().catch((error) => {
      console.warn('[prometheus auth] background verification error:', error);
    });
    return;
  }

  mountLoginScreen((accountValue) => {
    finishAuthenticatedBoot(accountValue);
  });
}

function updateAccountDisplay(account) {
  const element = document.getElementById('account-email-display');
  if (element) element.textContent = account?.email || '';
}

function stopAccountMonitor() {
  if (accountMonitorId !== null) {
    clearInterval(accountMonitorId);
    accountMonitorId = null;
  }
}

async function verifyAccountStillActive() {
  const result = await checkSessionDetailed({ strict: true, timeoutMs: 15000 });
  if (!result.authenticated && result.definitive) {
    stopAccountMonitor();
    location.reload();
  }
}

function startAccountMonitor() {
  stopAccountMonitor();
  accountMonitorId = window.setInterval(() => {
    verifyAccountStillActive().catch((error) => {
      console.warn('[prometheus auth] account monitor error:', error);
    });
  }, ACCOUNT_MONITOR_INTERVAL_MS);
}

function requestOnboardingCheck() {
  if (window.__PROM_CREATIVE_RENDER_CONTEXT?.enabled) return;
  // app.js may still be loading; it picks the flag up when it initializes.
  window.__promOnboardingBootRequested = true;
  if (typeof window.startPrometheusOnboardingOnBoot === 'function') window.startPrometheusOnboardingOnBoot();
}

function finishLocalBoot(account) {
  document.body.classList.add('prom-local-mode');
  updateAccountDisplay(account?.email ? account : { email: 'Not signed in (local mode)' });
  unlockApp();
  requestOnboardingCheck();
}

function finishAuthenticatedBoot(account) {
  updateAccountDisplay(account);
  unlockApp();
  if (window.__PROM_CREATIVE_RENDER_CONTEXT?.enabled) return;
  startAccountMonitor();
  requestOnboardingCheck();
}

bootWithAuth().catch((error) => {
  console.error('[prometheus auth]', error);
  const fallbackAccount = getPersistedAccount();
  if (fallbackAccount?.subscriptionActive || fallbackAccount?.isAdmin) {
    finishAuthenticatedBoot(fallbackAccount);
    return;
  }
  mountLoginScreen((account) => {
    finishAuthenticatedBoot(account);
  });
});

window.addEventListener('beforeunload', stopAccountMonitor);

window.prometheusLogout = async function prometheusLogout() {
  try {
    const { logout } = await import('./auth/account.js');
    await logout();
  } catch (error) {
    console.warn('[prometheus] logout error:', error);
  }
  location.reload();
};

window.refreshAccountDisplay = function refreshAccountDisplay() {
  fetch('/api/account/status')
    .then((response) => response.json())
    .then((data) => {
      const element = document.getElementById('account-email-display');
      if (element && data.email) element.textContent = data.email;
    })
    .catch(() => {});
};

// Right panel resize handler (drag left edge to widen).
(() => {
  const handle = document.getElementById('rp-resize');
  const rightPanel = document.getElementById('right-panel');
  if (!handle || !rightPanel) return;

  let startX;
  let startWidth;
  let previousTransition;

  function onMove(event) {
    const delta = startX - event.clientX;
    const viewportWidth = Math.max(0, window.innerWidth || document.documentElement.clientWidth || 0);
    const canvasActive = rightPanel.classList.contains('canvas-open');
    const minimumWidth = canvasActive ? 620 : 280;
    const maximumRatio = canvasActive ? 0.68 : 0.52;
    const ratioMaximumWidth = viewportWidth ? Math.floor(viewportWidth * maximumRatio) : 900;
    const canvasMaximumWidth = canvasActive && typeof window.getCanvasPanelMaximumWidth === 'function'
      ? Number(window.getCanvasPanelMaximumWidth())
      : Number.POSITIVE_INFINITY;
    const maximumWidth = Math.max(minimumWidth, Math.min(ratioMaximumWidth, canvasMaximumWidth));
    const nextWidth = Math.max(minimumWidth, Math.min(maximumWidth, startWidth + delta));
    rightPanel.style.width = `${nextWidth}px`;
    rightPanel.style.removeProperty('min-width');
    rightPanel.style.removeProperty('max-width');
    window._syncPageViewPositions?.();
    window.queueNativeBrowserSurfaceSync?.({ force: true });
  }

  function onUp() {
    handle.classList.remove('dragging');
    if (previousTransition) rightPanel.style.transition = previousTransition;
    else rightPanel.style.removeProperty('transition');
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    // The drag owned the width; now let the layout settle (a hidden chat column
    // makes the panel fill the workspace).
    window._syncPageViewPositions?.();
    window.queueNativeBrowserSurfaceSync?.({ force: true });
  }

  handle.addEventListener('mousedown', (event) => {
    const widthLockMessage = typeof window.getCanvasWidthLockMessage === 'function'
      ? window.getCanvasWidthLockMessage()
      : '';
    if (widthLockMessage) {
      window.showToast?.(widthLockMessage, 'info');
      event.preventDefault();
      return;
    }
    // Land an in-flight open/close slide before the drag takes over the width.
    finishPanelMotion(rightPanel);
    startX = event.clientX;
    startWidth = rightPanel.offsetWidth;
    previousTransition = rightPanel.style.transition;
    rightPanel.style.transition = 'none';
    handle.classList.add('dragging');
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    event.preventDefault();
  });
})();
