// Settings > Browser rows for the in-app browser's memory use and ad blocking.
// The phone opens this same Settings modal (mobile-router.js openMobileSettings
// hands every settings link to the full document), so one owner serves both.
// Saves go to /api/browser/inapp-settings; the gateway pushes them to the
// desktop app right away.
import { api } from '../../api.js';
import { mountSitePermissionsList } from './site-permissions.js';

const AWAKE_TAB_CHOICES = [2, 4, 6, 8, 10, 15, 20, 30];

const BLOCK_HELP = 'Blocks requests from other sites to a built-in list of well-known ad and tracking servers. A page\'s own site, sign-in providers and payment providers are never blocked. If a site breaks or asks you to turn off your ad blocker, add it to the allowed sites. Agents can allow a single site too.';
const AWAKE_HELP = 'Each in-app tab runs its own browser process. Hidden tabs beyond this number, or unused for 10 minutes, go to sleep: the page is unloaded and reloads when you or an agent opens it again. Pages with unsaved typing or playing audio stay awake. When an agent or task finishes, its tabs close, except one you are looking at.';

function rowsHtml() {
  const options = AWAKE_TAB_CHOICES.map((n) => `<option value="${n}">${n} tabs</option>`).join('');
  return `
    <div class="settings-search-row settings-inapp-adblock-row">
      <label for="settings-inapp-block-ads" class="settings-search-row-label">
        <span class="settings-row-label-stack">
          <span class="settings-inapp-title">Block ads and trackers <span class="settings-help" tabindex="0" aria-label="Ad blocking details" data-settings-help="${BLOCK_HELP}">?</span></span>
          <span id="settings-inapp-adblock-status" class="settings-row-hint" aria-live="polite"></span>
        </span>
      </label>
      <label class="settings-profile-toggle" title="Block ads and trackers in the in-app browser">
        <input id="settings-inapp-block-ads" type="checkbox" checked>
        <span class="settings-profile-toggle-track" aria-hidden="true"><span class="settings-profile-toggle-thumb"></span></span>
      </label>
    </div>
    <div class="settings-search-row settings-inapp-allow-row">
      <label for="settings-inapp-ad-allow" class="settings-search-row-label">
        <span class="settings-row-label-stack">
          <span>Sites allowed to show ads</span>
          <span id="settings-inapp-allow-status" class="settings-row-hint" aria-live="polite"></span>
        </span>
      </label>
      <input id="settings-inapp-ad-allow" class="settings-row-input" type="text" placeholder="example.com, another-site.com" spellcheck="false" autocomplete="off" aria-label="Sites allowed to show ads, separated by commas">
    </div>
    <div class="settings-search-row settings-inapp-awake-row">
      <label for="settings-inapp-awake-tabs" class="settings-search-row-label">
        <span class="settings-row-label-stack">
          <span class="settings-inapp-title">Tabs kept awake per chat <span class="settings-help" tabindex="0" aria-label="Sleeping tabs details" data-settings-help="${AWAKE_HELP}">?</span></span>
          <span id="settings-inapp-memory-status" class="settings-row-hint" aria-live="polite"></span>
        </span>
      </label>
      <select id="settings-inapp-awake-tabs" class="settings-row-select" aria-label="Tabs kept awake per chat">${options}</select>
    </div>
    <div class="settings-search-row settings-inapp-permissions-row">
      <div class="settings-search-row-label">
        <span class="settings-row-label-stack">
          <span class="settings-inapp-title">Site permissions <span class="settings-help" tabindex="0" aria-label="Site permission details" data-settings-help="${PERMISSIONS_HELP}">?</span></span>
          <span class="settings-row-hint">Sites ask before using your camera, microphone, location, notifications or clipboard. Remove an answer to be asked again.</span>
        </span>
      </div>
      <div id="settings-inapp-site-permissions" class="settings-site-permissions"></div>
    </div>`;
}

const PERMISSIONS_HELP = 'A page in the in-app browser that asks for your camera, microphone, location, notifications, clipboard or MIDI waits for your answer: a bar above the page, or a card in the chat that opened it (also on your phone). No answer within 10 minutes means blocked. Agents cannot answer for you. Always allow and Block are remembered per site; Allow this time is not.';

function setText(root, selector, text) {
  const el = root.querySelector(selector);
  if (el) el.textContent = text || '';
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** One status line from the desktop app's live numbers ('' when it is not running). */
export function inAppBrowserLiveText(live) {
  if (!live) return '';
  const awake = Number(live.awakeTabs || 0);
  const asleep = Number(live.asleepTabs || 0);
  return `Now: ${plural(awake, 'tab')} awake, ${asleep} asleep.`;
}

function render(root, data, note = '') {
  const settings = data?.settings || {};
  const live = data?.live || null;
  const toggle = root.querySelector('#settings-inapp-block-ads');
  const allow = root.querySelector('#settings-inapp-ad-allow');
  const select = root.querySelector('#settings-inapp-awake-tabs');
  const blockAds = settings.blockAds !== false;
  if (toggle) toggle.checked = blockAds;
  if (allow) {
    if (document.activeElement !== allow) allow.value = (settings.adAllowSites || []).join(', ');
    allow.disabled = !blockAds;
  }
  if (select) {
    const value = String(settings.maxLiveTabsPerChat || 6);
    if (![...select.options].some((o) => o.value === value)) select.insertAdjacentHTML('beforeend', `<option value="${Number(value)}">${Number(value)} tabs</option>`);
    select.value = value;
  }
  const blocked = Number(live?.adBlocking?.blockedRequests || 0);
  setText(root, '#settings-inapp-adblock-status', blockAds
    ? (live ? `${plural(blocked, 'request')} blocked since the app started.` : 'Fewer background processes and faster pages.')
    : '');
  const sites = (settings.adAllowSites || []).length;
  setText(root, '#settings-inapp-allow-status', note || (blockAds ? (sites ? `${plural(sites, 'site')} allowed.` : 'Separate sites with commas.') : 'Ads are allowed everywhere while blocking is off.'));
  setText(root, '#settings-inapp-memory-status', inAppBrowserLiveText(live));
}

async function refresh(root) {
  try {
    // api() adds the paired-device token; raw fetch fails with 401 through the funnel/phone.
    render(root, await api('/api/browser/inapp-settings', { dedupe: false }));
  } catch (error) {
    setText(root, '#settings-inapp-memory-status', `Could not read these settings: ${error?.message || error}`);
  }
}

async function save(root, patch) {
  try {
    const data = await api('/api/browser/inapp-settings', { method: 'POST', body: JSON.stringify(patch) });
    if (data?.success === false) throw new Error(data?.error || 'Save failed');
    render(root, data, 'Saved.');
  } catch (error) {
    setText(root, '#settings-inapp-allow-status', `Could not save: ${error?.message || error}`);
    await refresh(root);
  }
}

function sitesFromText(text) {
  return String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

export async function mountInAppBrowserSettings(root) {
  if (!root) return;
  if (root.dataset.mounted !== '1') {
    root.dataset.mounted = '1';
    root.innerHTML = rowsHtml();
    root.querySelector('#settings-inapp-block-ads')?.addEventListener('change', (event) => {
      void save(root, { blockAds: event.target.checked === true });
    });
    root.querySelector('#settings-inapp-ad-allow')?.addEventListener('change', (event) => {
      void save(root, { adAllowSites: sitesFromText(event.target.value) });
    });
    root.querySelector('#settings-inapp-awake-tabs')?.addEventListener('change', (event) => {
      void save(root, { maxLiveTabsPerChat: Number(event.target.value) });
    });
  }
  await Promise.all([refresh(root), mountSitePermissionsList(root.querySelector('#settings-inapp-site-permissions'))]);
}
