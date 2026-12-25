// Push notification button and silent subscription repair.
import { pmToast } from '../mobile-feedback.js';
import {
  getDeviceToken, getMobilePushStatus, enableMobileChatPushNotifications, disableMobileChatPushNotifications,
  reconcileMobileChatPushNotifications,
} from '../mobile-api.js';
import { wsEventBus } from '../../ws.js';

/* ---------------- CHAT ---------------- */

export async function _refreshMobileChatPushButton() {
  const btn = document.getElementById('pm-chat-push-btn');
  try {
    const status = await getMobilePushStatus();
    const on = status.browserSupported && status.permission === 'granted' && status.subscribed && status.registered !== false && !status.lastError;
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('title', on ? 'Notifications on' : 'Enable notifications');
      btn.setAttribute('aria-label', on ? 'Disable notifications' : 'Enable notifications');
      btn.style.color = on ? 'var(--pm-orange)' : '';
      btn.dataset.pushState = on ? 'on' : (status.lastError ? 'error' : status.permission || 'off');
      btn.title = status.lastError
        ? `Notifications need repair: ${status.lastError}`
        : (on ? 'Notifications on' : 'Enable notifications');
    }
    const menuItem = document.getElementById('pm-chat-settings-notifications');
    const menuStatus = document.getElementById('pm-chat-settings-notifications-status');
    if (menuItem) {
      menuItem.classList.toggle('is-enabled', on);
      menuItem.setAttribute('aria-pressed', on ? 'true' : 'false');
      menuItem.setAttribute('aria-label', on ? 'Notifications enabled' : 'Enable notifications');
      menuItem.dataset.pushState = on ? 'on' : (status.lastError ? 'error' : status.permission || 'off');
    }
    if (menuStatus) menuStatus.hidden = !on;
  } catch {
    if (btn) btn.dataset.pushState = 'unknown';
  }
}

export async function _toggleMobileChatPushNotifications() {
  const btn = document.getElementById('pm-chat-push-btn');
  if (btn?.dataset.busy === '1') return;
  if (btn) btn.dataset.busy = '1';
  try {
    const browserSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!browserSupported) {
      pmToast('Push is only available from the installed iOS Home Screen app.', 'error');
      return;
    }
    if (Notification.permission !== 'granted') {
      await enableMobileChatPushNotifications();
      pmToast('Notifications on', 'success');
      return;
    }
    const status = await getMobilePushStatus();
    const needsRepair = status.registered === false || !!status.lastError;
    if (status.permission === 'granted' && status.subscribed && !needsRepair) {
      await disableMobileChatPushNotifications();
      pmToast('Notifications off', 'success');
    } else {
      await enableMobileChatPushNotifications();
      pmToast('Notifications on', 'success');
    }
  } catch (err) {
    pmToast(String(err?.message || err || 'Could not update notifications'), 'error');
  } finally {
    if (btn) btn.dataset.busy = '0';
    _refreshMobileChatPushButton().catch(() => {});
  }
}

function _reconcileMobilePushSubscriptionSilently() {
  if (!getDeviceToken()) return;
  reconcileMobileChatPushNotifications({ requestPermission: false, sendTest: false })
    .then(() => _refreshMobileChatPushButton())
    .catch(() => _refreshMobileChatPushButton());
}

if (!window.__pmMobilePushRepairInstalled) {
  window.__pmMobilePushRepairInstalled = true;
  window.addEventListener('pageshow', _reconcileMobilePushSubscriptionSilently);
  window.addEventListener('online', _reconcileMobilePushSubscriptionSilently);
  wsEventBus?.on?.('ws:open', _reconcileMobilePushSubscriptionSilently);
  setTimeout(_reconcileMobilePushSubscriptionSilently, 1200);
}
