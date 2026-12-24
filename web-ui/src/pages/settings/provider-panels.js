// Provider panels: rendering, account controls and selection.
import { api } from '../../api.js';
import { escHtml, showToast, showConfirm } from '../../utils.js';
import { fetchCredentialedModelProviderIds, filterCredentialedProviderCatalogItems } from '../../components/model-provider-credentials.js';
import { validEffort, supportsFastSpeed } from '../../reasoning-capabilities.js';
import { formatModelDisplayName } from '../../model-display.js';
import { mountProviderAccountsList } from '../../settings/provider-accounts-list.js';
import { renderSettingsIconButton } from './settings-icons.js';
import { _markSettingsCacheBusted } from './settings-cache.js';
import { BUILTIN_PROVIDER_IDS, loadModelSettings, refreshOpenAIModels, refreshProviderModels } from './provider-models.js';
import {
  ensureSelectOption, getKnownProviderIds, getProviderAccountLabelId, getProviderAccountSelectId, getProviderCatalogItem,
  getProviderCatalogItems, getProviderConfigFromCache, getProviderDefaultConfig, getProviderPanelId, getProviderSelectPlaceholder,
  getProviderSettingsFieldId, getProviderStaticModels, getProviderStatusElementId, getSelectedProviderAccount,
  normalizeProviderAccountsForUI, providerSortRank, readProviderFieldElementValue, syncProviderAccountLabel,
  syncXaiAuthModeVisibility, writeProviderFieldElementValue,
} from './provider-catalog.js';
import { renderModelsUsage } from './provider-usage.js';
import { refreshCodexStatus } from './auth-codex.js';
import { refreshXaiStatus } from './auth-xai.js';
import { refreshAnthropicStatus } from './auth-anthropic.js';

export const ACCOUNT_AWARE_PROVIDER_IDS = new Set(['openai', 'xai', 'openai_codex', 'anthropic']);
export let providerCatalogCache = null;
let providerCatalogPromise = null;

function onProviderAccountChange(providerId) {
  syncProviderAccountLabel(providerId);
  const account = getSelectedProviderAccount(providerId);
  if (providerId === 'xai' && account) {
    writeProviderFieldElementValue('xai', 'auth_mode', account.authType === 'oauth' ? 'oauth' : 'api_key');
    writeProviderFieldElementValue('xai', 'api_key', account.api_key || '');
    syncXaiAuthModeVisibility();
    refreshXaiStatus().catch(() => {});
  } else if (providerId === 'openai' && account) {
    const apiKey = document.getElementById('settings-openai-key');
    if (apiKey) apiKey.value = account.api_key || '';
  } else if (providerId === 'openai_codex') {
    refreshCodexStatus().catch(() => {});
  } else if (providerId === 'anthropic') {
    refreshAnthropicStatus().catch(() => {});
  }
}

function addProviderAccount(providerId) {
  const cache = window._llmSettingsCache || { provider: providerId, providers: {} };
  cache.providers = cache.providers || {};
  const cfg = cache.providers[providerId] && typeof cache.providers[providerId] === 'object' ? cache.providers[providerId] : {};
  const accounts = {};
  for (const account of normalizeProviderAccountsForUI(providerId, cfg)) accounts[account.id] = account;
  const id = `${providerId}_${Date.now().toString(36)}`;
  accounts[id] = {
    id,
    label: providerId === 'openai' ? 'New OpenAI API account' : providerId === 'xai' ? 'New xAI account' : providerId === 'anthropic' ? 'New Claude account' : 'New Codex account',
    authType: providerId === 'openai' || providerId === 'xai' ? 'api_key' : providerId === 'anthropic' ? 'setup_token' : 'oauth',
    status: 'disconnected',
  };
  // Opening a new account's setup form must not replace a working default.
  cache.providers[providerId] = { ...cfg, accounts, defaultAccountId: cfg.defaultAccountId || Object.keys(accounts)[0] };
  window._llmSettingsCache = cache;
  renderDynamicProviderPanels();
  hydrateBuiltInProviderAccountControls();
  applyDynamicProviderConfig(providerId, cache.providers[providerId]);
  setVisibleProviderPanel(providerId);
  const select = document.getElementById(getProviderAccountSelectId(providerId));
  if (select) select.value = id;
  onProviderAccountChange(providerId);
}

function renderProviderAccountControls(provider) {
  if (!ACCOUNT_AWARE_PROVIDER_IDS.has(provider.id)) return '';
  const cfg = getProviderConfigFromCache(provider.id);
  const accounts = normalizeProviderAccountsForUI(provider.id, cfg);
  const selected = String(cfg.defaultAccountId || accounts[0]?.id || 'default');
  const options = accounts.map(account => `<option value="${escHtml(account.id)}"${account.id === selected ? ' selected' : ''}>${escHtml(account.label || account.id)}</option>`).join('');
  const hint = provider.id === 'openai_codex' ? 'Connect a new account before it can become the default.' : 'Takes effect when you save Settings.';
  return `<div class="settings-provider-account-panel" style="margin:10px 0 12px">
    <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:8px;align-items:end">
      <label style="display:block;font-size:12px;color:var(--muted)" title="${hint}">Account<select id="${getProviderAccountSelectId(provider.id)}" class="settings-input" onchange="onProviderAccountChange('${provider.id}')" style="margin-top:6px;font-size:13px">${options}</select></label>
      <label style="display:block;font-size:12px;color:var(--muted)">Name<input id="${getProviderAccountLabelId(provider.id)}" class="settings-input" value="${escHtml(accounts.find(a => a.id === selected)?.label || selected)}" placeholder="Account name" style="margin-top:6px;font-size:13px" /></label>
      ${renderSettingsIconButton('plus', 'Add account', `onclick="addProviderAccount('${provider.id}')" style="margin-bottom:4px"`)}
    </div>
  </div>`;
}

export function applyDynamicProviderConfig(providerId, providerConfig) {
  const provider = getProviderCatalogItem(providerId);
  const fields = Array.isArray(provider?.setup?.fields) ? provider.setup.fields : [];
  if (!fields.length) return;
  const merged = {
    ...getProviderDefaultConfig(providerId),
    ...((providerConfig && typeof providerConfig === 'object') ? providerConfig : {}),
  };
  if (ACCOUNT_AWARE_PROVIDER_IDS.has(providerId)) {
    const accounts = normalizeProviderAccountsForUI(providerId, providerConfig || {});
    const selected = String(providerConfig?.defaultAccountId || accounts[0]?.id || '').trim();
    const select = document.getElementById(getProviderAccountSelectId(providerId));
    if (select && selected) select.value = selected;
    const account = accounts.find(item => item.id === selected) || accounts[0];
    if (account) {
      if (providerId === 'xai') {
        merged.auth_mode = account.authType === 'oauth' ? 'oauth' : 'api_key';
        if (account.api_key) merged.api_key = account.api_key;
      } else if (providerId === 'openai' && account.api_key) {
        merged.api_key = account.api_key;
      }
      syncProviderAccountLabel(providerId);
    }
  }
  for (const field of fields) {
    const control = document.getElementById(getProviderSettingsFieldId(providerId, field.key));
    if (!control) continue;
    if (field.key === 'model' && control.tagName === 'SELECT') ensureSelectOption(control, merged[field.key]);
    writeProviderFieldElementValue(providerId, field.key, merged[field.key]);
  }
  if (providerId === 'xai') syncXaiAuthModeVisibility();
}

export function collectDynamicProviderConfig(providerId, activeProviderId) {
  const provider = getProviderCatalogItem(providerId);
  const fields = Array.isArray(provider?.setup?.fields) ? provider.setup.fields : [];
  if (!fields.length) return null;

  const defaults = getProviderDefaultConfig(providerId);
  const savedProviders = window._llmSettingsCache?.providers && typeof window._llmSettingsCache.providers === 'object'
    ? window._llmSettingsCache.providers
    : {};
  const savedConfig = savedProviders[providerId] && typeof savedProviders[providerId] === 'object'
    ? savedProviders[providerId]
    : null;
  const hasSavedConfig = !!(savedConfig && Object.keys(savedConfig).length);

  let hasNonDefaultValue = false;
  for (const field of fields) {
    const rawValue = readProviderFieldElementValue(providerId, field.key);
    if (field.input === 'checkbox') {
      const normalized = !!rawValue;
      const baseline = savedConfig?.[field.key] ?? defaults[field.key] ?? false;
      if (normalized !== !!baseline) hasNonDefaultValue = true;
      continue;
    }
    const normalized = String(rawValue || '').trim();
    const baseline = String(savedConfig?.[field.key] ?? defaults[field.key] ?? '').trim();
    if (normalized !== baseline && (normalized || baseline)) hasNonDefaultValue = true;
  }

  const shouldInclude = providerId === activeProviderId || hasSavedConfig || hasNonDefaultValue;
  if (!shouldInclude) return null;

  const config = {};
  for (const field of fields) {
    const rawValue = readProviderFieldElementValue(providerId, field.key);
    if (field.input === 'checkbox') {
      config[field.key] = !!rawValue;
      continue;
    }
    const normalized = String(rawValue || '').trim();
    if (normalized) {
      config[field.key] = normalized;
    } else if (field.secret) {
      config[field.key] = '';
    } else if (Object.prototype.hasOwnProperty.call(defaults, field.key)) {
      config[field.key] = defaults[field.key];
    } else {
      config[field.key] = '';
    }
  }
  return config;
}

function renderProviderField(provider, field) {
  const fieldId = getProviderSettingsFieldId(provider.id, field.key);
  const staticModels = field.key === 'model' ? getProviderStaticModels(provider.id) : [];
  const help = field.help || provider.config?.uiHints?.[field.key]?.help || '';
  const label = escHtml(field.label || field.key);
  const helpHtml = help
    ? `<div style="font-size:11px;color:var(--muted);margin-top:6px;line-height:1.5">${escHtml(help)}</div>`
    : '';
  if (field.key === 'model' && staticModels.length) {
    return `<label style="display:block;font-size:12px;color:var(--muted);margin:10px 0 6px">${label}</label><select id="${fieldId}" class="settings-input" style="font-size:13px">${staticModels.map(model => `<option value="${escHtml(model)}">${escHtml(formatModelDisplayName(model, provider.id))}</option>`).join('')}</select>${helpHtml}`;
  }
  if (field.input === 'textarea') {
    return `<label style="display:block;font-size:12px;color:var(--muted);margin:10px 0 6px">${label}</label><textarea id="${fieldId}" style="width:100%;min-height:90px;border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:10px;padding:8px;font-size:12px;font-family:'IBM Plex Mono',monospace"></textarea>${helpHtml}`;
  }
  if (field.input === 'checkbox') {
    return `<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text);margin-top:10px;cursor:pointer"><input id="${fieldId}" type="checkbox" /><span>${label}</span></label>${helpHtml}`;
  }
  if (field.input === 'select' && Array.isArray(field.options) && field.options.length) {
    return `<label style="display:block;font-size:12px;color:var(--muted);margin:10px 0 6px">${label}</label><select id="${fieldId}" class="settings-input" style="font-size:13px">${field.options.map(option => `<option value="${escHtml(option)}">${escHtml(option || 'Provider Default')}</option>`).join('')}</select>${helpHtml}`;
  }
  const inputType = field.input === 'password' ? 'password' : 'text';
  const placeholder = field.placeholder ? ` placeholder="${escHtml(field.placeholder)}"` : '';
  return `<label style="display:block;font-size:12px;color:var(--muted);margin:10px 0 6px">${label}</label><input id="${fieldId}" type="${inputType}"${placeholder} style="width:100%;border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:10px;padding:8px;font-size:12px;font-family:'IBM Plex Mono',monospace" />${helpHtml}`;
}

function renderDynamicProviderPanel(provider) {
  const panelId = getProviderPanelId(provider.id);
  const statusId = getProviderStatusElementId(provider.id);
  const fields = Array.isArray(provider.setup?.fields) ? provider.setup.fields : [];
  const description = provider.description
    ? `<div style="font-size:12px;color:var(--muted);margin-bottom:10px;line-height:1.6">${escHtml(provider.description)}</div>`
    : '';
  const refreshButton = provider.runtime?.options?.supportsLiveModelDiscovery
    ? `${renderSettingsIconButton('refresh', 'Refresh models', `onclick="refreshProviderModels('${provider.id}')"`)}`
    : '';
  const xaiAuthModeField = provider.id === 'xai'
    ? renderProviderField(provider, fields.find(field => field.key === 'auth_mode') || {
        key: 'auth_mode',
        label: 'Auth Mode',
        input: 'select',
        options: ['api_key', 'oauth'],
        help: 'Choose API key billing or Grok account OAuth for the selected account.',
      }).replace('<select ', '<select onchange="syncXaiAuthModeVisibility()" ')
    : '';
  const xaiApiKeyPanel = provider.id === 'xai'
    ? `<div id="xai-api-key-auth-panel">${renderProviderField(provider, fields.find(field => field.key === 'api_key') || {
        key: 'api_key',
        label: 'API Key',
        input: 'password',
        placeholder: 'xai-...',
        help: 'Stored only for the selected xAI account.',
      })}</div>`
    : '';
  const xaiOAuthPanel = provider.id === 'xai'
    ? `<div id="xai-oauth-auth-panel" style="margin:12px 0;padding:10px;border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:10px;background:var(--panel-2)">
        <div style="font-size:12px;font-weight:700;color:var(--text);margin-bottom:4px">Grok account OAuth</div>
        <div style="font-size:11px;color:var(--muted);line-height:1.5;margin-bottom:8px">Connect your Grok/X account for the selected account. xAI still decides whether X Premium, Premium+, or SuperGrok can use each endpoint.</div>
        <div id="xai-oauth-disconnected-state" style="display:block">
          <button class="btn btn-sm" onclick="startXaiOAuth()" style="background:#111827;color:#fff;border:1px solid #111827">Connect xAI OAuth</button>
        </div>
        <div style="display:flex;gap:6px;margin-top:8px">
          <input id="xai-oauth-manual-code" class="settings-input" placeholder="Paste xAI code if the browser cannot reach Prometheus" style="font-size:12px;min-width:0" />
          <button class="btn btn-sm" onclick="submitXaiOAuthCode()" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text);white-space:nowrap">Submit Code</button>
        </div>
        <div id="xai-oauth-connected-state" style="display:none">
          <div id="xai-oauth-account-id" style="font-size:12px;color:var(--success);margin-bottom:8px">xAI OAuth connected</div>
          <button class="btn btn-sm" onclick="disconnectXaiOAuth()" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text)">Disconnect xAI OAuth</button>
        </div>
        <div id="xai-oauth-status" style="font-size:11px;color:var(--muted);margin-top:6px"></div>
      </div>`
    : '';
  const xApiOAuthPanel = provider.id === 'x'
    ? `<div style="margin:12px 0;padding:10px;border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:10px;background:var(--panel-2)">
        <div style="font-size:12px;font-weight:700;color:var(--text);margin-bottom:4px">Official X API OAuth</div>
        <div style="font-size:11px;color:var(--muted);line-height:1.5;margin-bottom:8px">X API/xurl tools require an X Developer app and OAuth 2.0 user context. xAI/Grok OAuth stays separate for models, x_search, TTS, and STT.</div>
        <div style="display:grid;gap:6px;margin-bottom:8px">
          <div style="font-size:11px;color:var(--muted)">App Client ID / Secret are entered in protected entry, never in this form.</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-sm" onclick="saveXApiCredentials()" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text)">Set up X app (protected)</button>
          <button class="btn btn-sm" onclick="startXApiOAuth()" style="background:#111827;color:#fff;border:1px solid #111827">Connect X API OAuth</button>
          <button class="btn btn-sm" onclick="disconnectXApiOAuth()" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text)">Disconnect</button>
        </div>
        <div style="display:flex;gap:6px;margin-top:8px">
          <input id="x-api-manual-code" class="settings-input" placeholder="Paste X OAuth code if callback cannot reach Prometheus" style="font-size:12px;min-width:0" />
          <button class="btn btn-sm" onclick="submitXApiOAuthCode()" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text);white-space:nowrap">Submit Code</button>
        </div>
        <div id="x-api-oauth-account-id" style="font-size:12px;color:var(--success);margin-top:8px"></div>
        <div id="x-api-oauth-status" style="font-size:11px;color:var(--muted);margin-top:6px"></div>
      </div>`
    : '';
  const visibleFields = provider.id === 'xai'
    ? fields.filter(field => field.key !== 'auth_mode' && field.key !== 'api_key')
    : fields;
  return `<div id="${panelId}" style="display:none"><div class="right-section-title" style="margin-bottom:8px">${escHtml(provider.name)}</div>${description}${renderProviderAccountControls(provider)}${xaiAuthModeField}${xaiApiKeyPanel}${xaiOAuthPanel}${xApiOAuthPanel}${visibleFields.map(field => renderProviderField(provider, field)).join('')}<div style="display:flex;gap:8px;margin-top:10px">${refreshButton}<button class="btn btn-sm" onclick="testProviderConnection('${provider.id}')" style="background:transparent;border:1px solid color-mix(in srgb, var(--text) 12%, transparent);color:var(--text)">Test Connection</button></div><div id="${statusId}" style="font-size:11px;color:var(--muted);margin-top:6px"></div></div>`;
}

export function renderProviderSelectors() {
  const providers = getProviderCatalogItems();
  if (!providers.length) return;
  const providerOptionsHtml = providers.map(provider => `<option value="${escHtml(provider.id)}">${escHtml(provider.name)}</option>`).join('');
  const primarySelect = document.getElementById('settings-llm-provider');
  if (primarySelect) {
    const current = primarySelect.value;
    primarySelect.innerHTML = providerOptionsHtml;
    if (current && providers.some(provider => provider.id === current)) primarySelect.value = current;
  }
  const sharedSelects = [
    document.getElementById('agent-edit-provider'),
    ...document.querySelectorAll('select[id^="amd-"][id$="-prov"]'),
    ...document.querySelectorAll('select[id^="brain-"][id$="-prov"]'),
    ...document.querySelectorAll('select[id^="goal-"][id$="-prov"]'),
  ].filter(Boolean);
  const credentialedProviders = filterCredentialedProviderCatalogItems(providers);
  sharedSelects.forEach((select) => {
    const current = select.value;
    const placeholder = getProviderSelectPlaceholder(select.id);
    const providerOptions = credentialedProviders.map(provider => (
      `<option value="${escHtml(provider.id)}">${escHtml(provider.name)}</option>`
    )).join('');
    const emptyState = credentialedProviders.length
      ? ''
      : '<option value="" disabled>No connected model providers</option>';
    // A saved choice whose provider is no longer connected stays selected (shown
    // as unavailable on the page) so saving never silently erases it.
    const keepSaved = current && !credentialedProviders.some(provider => provider.id === current)
      ? `<option value="${escHtml(current)}">${escHtml(providers.find(provider => provider.id === current)?.name || current)} (not connected)</option>`
      : '';
    select.innerHTML = `<option value="">- ${escHtml(placeholder)} -</option>${providerOptions}${keepSaved}${emptyState}`;
    if (current) select.value = current;
  });
}

export function renderDynamicProviderPanels() {
  const host = document.getElementById('prov-fields-dynamic');
  if (!host) return;
  const dynamicProviders = getProviderCatalogItems().filter(provider => !BUILTIN_PROVIDER_IDS.includes(provider.id));
  host.innerHTML = dynamicProviders.map(provider => renderDynamicProviderPanel(provider)).join('');
}

function setVisibleProviderPanel(providerId) {
  const provider = String(providerId || '').trim();
  const select = document.getElementById('settings-llm-provider');
  if (select && provider) select.value = provider;
  getKnownProviderIds().forEach(id => {
    const el = document.getElementById(getProviderPanelId(id));
    if (el) el.style.display = id === provider ? 'block' : 'none';
  });
}

export function syncProviderStateSummary(providerOverride) {
  const provider = String(providerOverride || document.getElementById('settings-llm-provider')?.value || '').trim();
  const modelIds = {
    ollama: 'settings-primary-model',
    llama_cpp: 'settings-llamacpp-model',
    lm_studio: 'settings-lmstudio-model',
    openai: 'settings-openai-model',
    openai_codex: 'settings-codex-model',
    anthropic: 'settings-anthropic-model',
    perplexity: 'settings-perplexity-model',
    gemini: 'settings-gemini-model',
  };
  const effortIds = {
    openai: 'settings-openai-effort',
    openai_codex: 'settings-codex-effort',
    anthropic: 'settings-anthropic-effort',
    perplexity: 'settings-perplexity-effort',
  };
  const model = String(document.getElementById(modelIds[provider])?.value || '').trim();
  const rawEffort = String(document.getElementById(effortIds[provider])?.value || '').trim();
  const speed = String(document.getElementById(
    provider === 'openai_codex' ? 'settings-codex-speed' : 'settings-' + provider + '-speed'
  )?.value || 'standard').trim();
  const effort = rawEffort && validEffort(provider, model, rawEffort) ? rawEffort : '';
  const modelEl = document.getElementById('settings-provider-state-model');
  const reasoningEl = document.getElementById('settings-provider-state-reasoning');
  const speedEl = document.getElementById('settings-provider-state-speed');
  if (modelEl) modelEl.textContent = model ? formatModelDisplayName(model, provider) : 'Provider default';
  if (reasoningEl) reasoningEl.textContent = effort || 'Provider default';
  if (speedEl) speedEl.textContent = speed === 'fast' && supportsFastSpeed(provider, model) ? 'Fast' : 'Standard';
}

export function hydrateBuiltInProviderAccountControls() {
  for (const providerId of ['openai', 'openai_codex', 'anthropic']) {
    const panel = document.getElementById(getProviderPanelId(providerId));
    if (!panel) continue;
    panel.querySelector('.settings-provider-account-panel')?.remove();
    const provider = getProviderCatalogItem(providerId) || { id: providerId, name: providerId };
    const wrapper = document.createElement('div');
    wrapper.innerHTML = renderProviderAccountControls(provider);
    const control = wrapper.firstElementChild;
    if (!control) continue;
    const anchor = panel.querySelector('.right-section-title');
    if (anchor?.nextSibling) panel.insertBefore(control, anchor.nextSibling);
    else panel.insertBefore(control, panel.firstChild);
  }
}

// Shared provider-grouped accounts list (desktop + mobile). The list is the
// add/rename/default/remove surface; the provider panel below it keeps the
// connect/test/disconnect controls for the selected account.
function ensureProviderAccountsContainer() {
  const panel = document.getElementById('settings-panel-models');
  if (!panel) return null;
  panel.classList.add('spa-enabled');
  let host = document.getElementById('settings-provider-accounts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'settings-provider-accounts';
    // The accounts list lives in the hidden Models store; the Manage sheet borrows it.
    const store = document.getElementById('settings-models-store') || panel;
    const usage = document.getElementById('settings-models-usage');
    if (usage?.parentElement === store) store.insertBefore(host, usage.nextSibling);
    else store.insertBefore(host, store.firstChild);
  }
  return host;
}

async function reloadProviderAccountSettings() {
  _markSettingsCacheBusted('settings-models');
  await loadModelSettings();
}

function manageProviderAccount(providerId, accountId) {
  const providerSelect = document.getElementById('settings-llm-provider');
  if (providerSelect) providerSelect.value = providerId;
  onProviderChange();
  const accountSelect = document.getElementById(getProviderAccountSelectId(providerId));
  if (accountSelect && accountId) {
    accountSelect.value = accountId;
    onProviderAccountChange(providerId);
  }
  document.getElementById(getProviderPanelId(providerId))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Account ids as last loaded from the gateway. Rows added locally with
// "+ Add account" are drafts until saved, so the list can mark them and the
// rename/remove routes are never called for ids the server doesn't know.
let savedProviderAccountIds = null;
export function rememberSavedProviderAccountIds(llm) {
  const ids = {};
  for (const providerId of ACCOUNT_AWARE_PROVIDER_IDS) {
    const cfg = llm?.providers?.[providerId];
    ids[providerId] = normalizeProviderAccountsForUI(providerId, cfg || {}).map((account) => String(account.id));
  }
  savedProviderAccountIds = ids;
}

export function renderProviderAccountsList() {
  const host = ensureProviderAccountsContainer();
  if (!host) return;
  mountProviderAccountsList(host, {
    api,
    showToast,
    showConfirm,
    getCache: () => window._llmSettingsCache,
    getSavedAccountIds: () => savedProviderAccountIds,
    normalizeAccounts: normalizeProviderAccountsForUI,
    onReload: reloadProviderAccountSettings,
    onManage: manageProviderAccount,
    onAdd: (providerId) => {
      addProviderAccount(providerId);
      renderProviderAccountsList();
      document.getElementById(getProviderPanelId(providerId))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  });
}

export async function ensureProviderCatalogUIReady() {
  if (providerCatalogCache) return providerCatalogCache;
  if (!providerCatalogPromise) {
    providerCatalogPromise = Promise.all([
      api('/api/extensions/catalog?kind=provider'),
      fetchCredentialedModelProviderIds(),
    ])
      .then(([data]) => {
        const items = Array.isArray(data?.items) ? [...data.items] : [];
        items.sort((a, b) => {
          const rankDiff = providerSortRank(a.id) - providerSortRank(b.id);
          if (rankDiff !== 0) return rankDiff;
          return String(a.name || a.id).localeCompare(String(b.name || b.id));
        });
        providerCatalogCache = items;
        renderProviderSelectors();
        renderDynamicProviderPanels();
        hydrateBuiltInProviderAccountControls();
        return items;
      })
      .catch((err) => {
        console.warn('Failed to load provider catalog:', err);
        providerCatalogCache = BUILTIN_PROVIDER_IDS.map(id => ({ id, name: id, setup: {}, runtime: {}, config: {} }));
        renderProviderSelectors();
        renderDynamicProviderPanels();
        hydrateBuiltInProviderAccountControls();
        return providerCatalogCache;
      });
  }
  return providerCatalogPromise;
}

export function onProviderChange() {
  const provider = document.getElementById('settings-llm-provider').value;
  setVisibleProviderPanel(provider);
  syncProviderStateSummary(provider);
  if (provider === 'openai') {
    refreshOpenAIModels(true).catch(() => {});
  } else if (provider === 'anthropic') {
    refreshAnthropicStatus().catch(() => {});
  } else if (provider !== 'openai_codex') {
    refreshProviderModels(provider).catch(() => {});
  }
  if (typeof renderModelsUsage === 'function') renderModelsUsage();
}
window.onProviderChange = onProviderChange;
window.addProviderAccount = addProviderAccount;
window.onProviderAccountChange = onProviderAccountChange;
