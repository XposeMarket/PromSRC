// Credentials tab: search providers, vault status and vault log.
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { setCredentialToggleIcon } from './settings-icons.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _withSettingsCache } from './settings-cache.js';

// --- Credentials Tab ---------------------------------------------------------

// Extra search providers come from GET /api/settings/search `providers` (server registry),
// so new engines show up here without touching this file.
export let extraSearchProviders = [];

function renderExtraSearchRows(s = {}) {
  const host = document.getElementById('cred-extra-search-rows');
  const catalog = Array.isArray(s.providers) ? s.providers : [];
  extraSearchProviders = catalog.filter((p) => !p.builtin && p.field);
  if (host) {
    host.innerHTML = extraSearchProviders.map((p) => {
      const id = `cred-extra-${p.id}`;
      const isUrl = p.kind === 'url';
      const status = p.configured ? '<span class="settings-provider-badge ok">set</span>' : '';
      const link = p.signupUrl ? ` <a href="${escHtml(p.signupUrl)}" target="_blank" rel="noopener" class="settings-provider-link">${isUrl ? 'Setup guide' : 'Get key'}</a>` : '';
      return `<div class="settings-credential-row" data-provider-search="${escHtml(`${p.label} ${p.id} ${p.freeTier || ''} ${p.description || ''}`.toLowerCase())}">
        <label for="${id}" class="settings-credential-label"><span>${escHtml(p.label)} ${isUrl ? 'URL' : 'API key'}</span>${status}<span class="settings-help" tabindex="0" aria-label="${escHtml(p.label)} details" data-settings-help="${escHtml(`${p.description || ''} Free tier: ${p.freeTier || 'n/a'}.`)}">?</span></label>
        <div class="settings-provider-meta">${escHtml(p.freeTier || '')}${link}</div>
        <div class="settings-credential-control">
          <input id="${id}" type="${isUrl ? 'text' : 'password'}" placeholder="${escHtml(p.placeholder || '')}" data-placeholder="${escHtml(p.placeholder || '')}" autocomplete="${isUrl ? 'off' : 'new-password'}" />
          ${isUrl ? '' : `<button id="${id}-visibility-toggle" onclick="toggleCredVis('${id}',this)" title="Show value" aria-label="Show value"></button>`}
        </div>
      </div>`;
    }).join('');
    for (const p of extraSearchProviders) {
      const el = document.getElementById(`cred-extra-${p.id}`);
      if (!el) continue;
      const v = s[p.field] || '';
      el.value = v;
      if (p.kind !== 'url') {
        el.placeholder = v ? '••••••••  (key stored — enter new value to replace)' : (p.placeholder || '');
        setCredentialToggleIcon(document.getElementById(`cred-extra-${p.id}-visibility-toggle`), false);
      }
    }
  }
  // Keep the preferred-provider dropdown in sync with the registry.
  const select = document.getElementById('settings-provider');
  if (select && catalog.length) {
    const current = s.preferred_provider || select.value || 'tavily';
    select.innerHTML = catalog.map((p) => `<option value="${escHtml(p.id)}">${escHtml(p.label)}${p.configured ? '' : ' (no key)'}</option>`).join('');
    select.value = current;
  }
  const filter = document.getElementById('cred-search-filter');
  if (filter?.value) filterSearchProviderRows(filter.value);
}

function filterSearchProviderRows(query = '') {
  const q = String(query || '').trim().toLowerCase();
  const rows = document.querySelectorAll('#settings-panel-search .settings-credentials-panel .settings-credential-row');
  let shown = 0;
  rows.forEach((row) => {
    const hay = row.getAttribute('data-provider-search') || row.textContent.toLowerCase();
    const match = !q || q.split(/\s+/).every((t) => hay.includes(t));
    row.hidden = !match;
    if (match) shown += 1;
  });
  const empty = document.getElementById('cred-search-filter-empty');
  if (empty) empty.hidden = shown > 0;
}

function applyCredentialFields(s = {}) {
  renderExtraSearchRows(s);
  // Server returns '••••••••' if key is set, '' if not
  const setField = (id, val) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = val || '';
    el.placeholder = val ? '••••••••  (key stored — enter new value to replace)' : el.getAttribute('data-placeholder') || '';
  };
  setField('cred-tinyfish-key', s.tinyfish_api_key);
  setField('cred-tavily-key',  s.tavily_api_key);
  setField('cred-google-key',  s.google_api_key);
  setField('cred-brave-key',   s.brave_api_key);
  const cxEl = document.getElementById('cred-google-cx');
  if (cxEl) {
    cxEl.value = s.google_cx || '';
    const labelEl = document.querySelector('label[for="cred-google-cx"]') || cxEl.previousElementSibling;
    if (labelEl?.tagName === 'LABEL') {
      const labelText = labelEl.querySelector('span:first-child');
      if (labelText) labelText.textContent = 'Google CSE ID';
    }
  }
}

function applyCredentialVaultStatus(data = {}) {
  const el = document.getElementById('cred-vault-status');
  if (!el) return;
  const keys = data.keys || [];
  if (!keys.length) {
    el.innerHTML = '<span style="color:var(--warn)">? No credentials stored yet.</span>';
    return;
  }
  el.innerHTML = keys.map(k => {
    const label = {
      'search.tavily_api_key':  'Tavily API Key',
      'search.tinyfish_api_key': 'TinyFish API Key',
      'search.google_api_key':  'Google API Key',
      'search.google_cx':       'Google CSE ID',
      'search.brave_api_key':   'Brave API Key',
      ...Object.fromEntries(extraSearchProviders.map((p) => [`search.${p.field}`, `${p.label} API Key`])),
      'llm.openai.api_key':     'OpenAI API Key',
      'hooks.token':            'Webhook Token',
      'channels.telegram.botToken': 'Telegram Token',
      'channels.discord.botToken':  'Discord Token',
    }[k] || k;
    return `<div style="display:flex;align-items:center;gap:6px;margin-bottom:5px">
      <span style="color:var(--ok);font-size:13px">&#10003;</span>
      <span style="font-size:12px;color:var(--text)">${label}</span>
      <span style="font-size:10px;color:var(--muted);font-family:monospace">${k}</span>
    </div>`;
  }).join('');
}

function applyCredentialVaultLog(data = {}) {
  const el = document.getElementById('cred-vault-log');
  if (!el) return;
  const lines = (data.lines || []).slice(-18).reverse();
  if (!lines.length) {
    el.textContent = 'No audit entries yet.';
    return;
  }
  el.innerHTML = lines.map(l => {
    const safe = l.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const color = l.includes('SET') ? 'var(--ok)' : l.includes('GET') ? 'var(--brand)' : l.includes('DEL') ? 'var(--err)' : 'var(--muted)';
    return `<div style="color:${color};white-space:nowrap">${safe}</div>`;
  }).join('');
}

function loadCredentialsTab() {
  loadCredFields().catch(() => {});
}

export async function loadCredFields() {
  window._settingsCredentialsLoadedToUI = false;
  const cached = _withSettingsCache({
    key: 'settings-credentials-fields',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.credentialsFields,
    fetcher: () => api('/api/settings/search'),
  });
  if (cached.value) {
    applyCredentialFields(cached.value);
    window._settingsCredentialsLoadedToUI = true;
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => {
      if (!fresh) return;
      applyCredentialFields(fresh);
    }).catch((e) => {
      console.warn('loadCredFields:', e);
    });
    return;
  }
  try {
    const s = await cached.refreshPromise;
    if (s) {
      applyCredentialFields(s);
      window._settingsCredentialsLoadedToUI = true;
    } else {
      window._settingsCredentialsLoadedToUI = false;
    }
  } catch(e) {
    window._settingsCredentialsLoadedToUI = false;
    console.warn('loadCredFields:', e);
  }
}

async function loadCredVaultStatus() {
  const cached = _withSettingsCache({
    key: 'settings-credentials-vault-status',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.credentialsVaultStatus,
    fetcher: () => api('/api/credentials/status'),
  });
  if (cached.value) {
    applyCredentialVaultStatus(cached.value);
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => applyCredentialVaultStatus(fresh || {})).catch(() => {});
    return;
  }
  try {
    const data = await cached.refreshPromise;
    applyCredentialVaultStatus(data || {});
  } catch(e) {
    const el = document.getElementById('cred-vault-status');
    if (el) el.innerHTML = `<span style="color:var(--err);font-size:12px">Could not load vault status: ${e.message}</span>`;
  }
}

async function loadCredVaultLog() {
  const cached = _withSettingsCache({
    key: 'settings-credentials-vault-log',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.credentialsVaultLog,
    fetcher: () => api('/api/credentials/audit'),
  });
  if (cached.value) {
    applyCredentialVaultLog(cached.value);
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => applyCredentialVaultLog(fresh || {})).catch(() => {});
    return;
  }
  try {
    const data = await cached.refreshPromise;
    applyCredentialVaultLog(data || {});
  } catch(e) {
    const el = document.getElementById('cred-vault-log');
    if (el) el.textContent = 'Could not load audit log.';
  }
}

function toggleCredVis(inputId, btn) {
  const el = document.getElementById(inputId);
  if (!el) return;
  const rehideTimerId = Number(btn?.dataset?.rehideTimerId || 0);
  if (rehideTimerId) {
    clearTimeout(rehideTimerId);
    delete btn.dataset.rehideTimerId;
  }
  if (el.type === 'password') {
    el.type = 'text';
    setCredentialToggleIcon(btn, true);
    // Auto-rehide after 8s
    const timerId = window.setTimeout(() => {
      el.type = 'password';
      setCredentialToggleIcon(btn, false);
      delete btn.dataset.rehideTimerId;
    }, 8000);
    if (btn) btn.dataset.rehideTimerId = String(timerId);
  } else {
    el.type = 'password';
    setCredentialToggleIcon(btn, false);
  }
}
window.loadCredFields = loadCredFields;
window.loadCredVaultLog = loadCredVaultLog;
window.loadCredVaultStatus = loadCredVaultStatus;
window.loadCredentialsTab = loadCredentialsTab;
window.toggleCredVis = toggleCredVis;
window.filterSearchProviderRows = filterSearchProviderRows;
