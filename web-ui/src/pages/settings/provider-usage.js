// Usage and limits per provider on the Models tab.
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { renderProviderUsageCard } from '../../components/provider-usage-card.js';
import { refreshModelsPage } from '../../settings/models-page.js';
import { getProviderConfigFromCache } from './provider-catalog.js';

// ─── Models tab: per-provider usage & limits ──────────────────────────────────
const MODELS_USAGE_LABELS = {
  ollama: 'Ollama (local)', llama_cpp: 'llama.cpp (local)', lm_studio: 'LM Studio (local)',
  openai: 'OpenAI', openai_codex: 'OpenAI · ChatGPT / Codex', anthropic: 'Anthropic · Claude',
  perplexity: 'Perplexity', gemini: 'Google · Gemini', xai: 'xAI · Grok',
};
const MODELS_USAGE_LOCAL = new Set(['ollama', 'llama_cpp', 'lm_studio']);

// Collect the distinct providers in active use: the main chat provider plus any
// provider explicitly assigned to an agent-model-default or brain-system slot.
function collectInUseProviders() {
  const ids = [];
  const seen = new Set();
  const push = (raw) => {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  };
  // The left connection editor is intentionally excluded: browsing a provider
  // there must not make usage/routing UI treat it as the active main model.
  const main = document.getElementById('amd-main-chat-prov');
  if (main && main.value) push(main.value);
  else push(window._llmSettingsCache?.provider);
  document.querySelectorAll('select[id^="amd-"][id$="-prov"]').forEach(s => { if (s.value) push(s.value); });
  document.querySelectorAll('select[id^="brain-"][id$="-prov"]').forEach(s => { if (s.value) push(s.value); });
  document.querySelectorAll('select[id^="goal-"][id$="-prov"]').forEach(s => { if (s.value) push(s.value); });
  return ids;
}

let modelsUsageRequest = null;
export function renderModelsUsage() {
  if (!modelsUsageRequest) modelsUsageRequest = refreshModelsUsage().finally(() => { modelsUsageRequest = null; });
  return modelsUsageRequest;
}
async function refreshModelsUsage() {
  const wrap = document.getElementById('settings-models-usage');
  const grid = document.getElementById('settings-models-usage-grid'); if (!wrap || !grid) return;
  (await import('../../components/billing-sync.js')).mountBillingSync(grid);

  const freshness = document.getElementById('settings-usage-freshness');
  if (!grid.hasChildNodes() && !grid.dataset.usageLoaded) {
    wrap.style.display = '';
    grid.innerHTML = `<div class="hub-empty">Loading…</div>`;
  }

  // A failed request (gateway restarting, timeout, flaky phone network) is not
  // the same as "no saved credentials". Retry once, then say it failed instead
  // of marking every provider as NO CREDS.
  const byId = {};
  let loaded = false;
  for (let attempt = 0; attempt < 2 && !loaded; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 1500));
    try {
      const r = await api('/api/usage/limits', { timeoutMs: 30000 });
      if (r && r.success !== false && Array.isArray(r.providers)) {
        r.providers.forEach(p => {
          if (!byId[p.provider]) byId[p.provider] = [];
          byId[p.provider].push(p);
        });
        loaded = true;
      }
    } catch { /* retried below, then shown as a load error */ }
  }
  if (!loaded) {
    if (grid.dataset.usageLoaded && grid.hasChildNodes()) {
      if (freshness) freshness.textContent = 'Last known';
      return;
    }
    wrap.style.display = '';
    grid.innerHTML = `<div class="usage-provider-card">
      <div class="usage-provider-head">
        <span class="usage-provider-name">Usage unavailable</span>
        <span class="usage-provider-badge">not loaded</span>
      </div>
      <div class="usage-provider-note">Couldn't load usage right now. Your connections are unaffected.</div>
      <button type="button" class="btn-secondary usage-retry-btn" data-usage-retry>Retry</button>
    </div>`;
    grid.querySelector('[data-usage-retry]')?.addEventListener('click', () => renderModelsUsage());
    return;
  }

  // A connected account may be used by a per-chat model route even when it
  // is absent from the global main/agent defaults shown in this form.
  if (freshness) freshness.textContent = '';
  window._modelsUsageById = byId;
  refreshModelsPage();
  const inUse = collectInUseProviders().filter(id => !MODELS_USAGE_LOCAL.has(id));
  const visibleIds = [...new Set([...inUse, ...Object.keys(byId)])];
  grid.dataset.usageLoaded = 'true';
  if (!visibleIds.length) { wrap.style.display = 'none'; grid.replaceChildren(); return; }
  wrap.style.display = '';

  const mainId = (document.getElementById('amd-main-chat-prov') || {}).value || window._llmSettingsCache?.provider || '';
  const mainAccountId = String(window._llmSettingsCache?.accountId || getProviderConfigFromCache(mainId)?.defaultAccountId || '').trim();
  const cards = visibleIds.flatMap(id => {
    const isPrimary = id === mainId;
    const entries = byId[id] || [];
    if (entries.length) {
      return entries.map(data => {
        const html = renderProviderUsageCard(data);
        const isPrimaryAccount = isPrimary && (!data.account_id || data.account_id === mainAccountId);
        return isPrimaryAccount ? html.replace('usage-provider-card"', 'usage-provider-card is-primary"') : html;
      });
    }
    // Assigned but no saved credentials → minimal informational card.
    return `<div class="usage-provider-card${isPrimary ? ' is-primary' : ''}">
      <div class="usage-provider-head">
        <span class="usage-provider-name">${escHtml(MODELS_USAGE_LABELS[id] || id)}</span>
        <span class="usage-provider-badge">no creds</span>
      </div>
      <div class="usage-provider-note">Assigned to an agent but no saved API key / token — connect it above to track usage.</div>
    </div>`;
  });
  const html = cards.join('');
  if (grid._renderedUsage !== html || !grid.querySelector('.usage-provider-card')) {
    grid.innerHTML = html;
    grid._renderedUsage = html;
  }
}
window.renderModelsUsage = renderModelsUsage;
