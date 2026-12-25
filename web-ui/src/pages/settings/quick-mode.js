// Quick mode popover: search rigor and thinking effort.
import { api } from '../../api.js';
import { addProcessEntry } from './missions.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _withSettingsCache } from './settings-cache.js';

export let quickSearchRigor = 'verified';
let quickThinkingEffort = 'standard';

function applySearchSettingsSummary(s) {
  const el = document.getElementById('r-failed');
  if (el) el.textContent = s.preferred_provider || 'tavily';
  const providerEl = document.getElementById('settings-provider');
  if (providerEl) providerEl.value = s.preferred_provider || 'tavily';
  const rigorEl = document.getElementById('settings-search-rigor');
  if (rigorEl) rigorEl.value = s.search_rigor || 'verified';
  quickSearchRigor = s.search_rigor || 'verified';
  updateQuickModeUI();
}

export async function loadSearchSettingsSummary() {
  const cached = _withSettingsCache({
    key: 'settings-search-summary',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.searchSummary,
    fetcher: () => api('/api/settings/search'),
  });
  if (cached.value) {
    applySearchSettingsSummary(cached.value);
    if (!cached.refreshPromise) return;
  }
  if (cached.refreshPromise) {
    cached.refreshPromise.then((s) => {
      if (s) applySearchSettingsSummary(s);
    }).catch(() => {});
    if (!cached.value) {
      try {
        const latest = await cached.refreshPromise;
        if (latest) applySearchSettingsSummary(latest);
      } catch {}
    }
  }
}

export function updateQuickModeUI() {
  const lbl = document.getElementById('quick-mode-label');
  if (lbl) lbl.textContent = (quickSearchRigor || 'verified').replace(/^./, c => c.toUpperCase());
  ['fast', 'verified', 'strict'].forEach(v => {
    const el = document.getElementById(`rigor-${v}`);
    if (el) el.classList.toggle('active', quickSearchRigor === v);
  });
  ['standard', 'extended'].forEach(v => {
    const el = document.getElementById(`think-${v}`);
    if (el) el.classList.toggle('active', quickThinkingEffort === v);
  });
}

function toggleQuickModePopover() {
  const pop = document.getElementById('quick-mode-popover');
  if (!pop) return;
  const nextOpen = !pop.classList.contains('open');
  pop.classList.toggle('open', nextOpen);
  if (nextOpen) {
    pop.classList.remove('clamp-left');
    requestAnimationFrame(() => {
      const rect = pop.getBoundingClientRect();
      if (rect.left < 8) pop.classList.add('clamp-left');
      const after = pop.getBoundingClientRect();
      if (after.top < 8) {
        pop.style.bottom = 'auto';
        pop.style.top = '34px';
      } else {
        pop.style.top = '';
        pop.style.bottom = '34px';
      }
    });
  }
  updateQuickModeUI();
}

async function setQuickSearchRigor(level) {
  quickSearchRigor = level;
  updateQuickModeUI();
  try {
    const s = await api('/api/settings/search');
    const payload = {
      preferred_provider: s.preferred_provider || 'tavily',
      search_rigor: level,
      tinyfish_api_key: s.tinyfish_api_key || '',
      tavily_api_key: s.tavily_api_key || '',
      google_api_key: s.google_api_key || '',
      google_cx: s.google_cx || '',
      brave_api_key: s.brave_api_key || '',
    };
    await api('/api/settings/search', { method: 'POST', body: JSON.stringify(payload) });
    addProcessEntry('info', `Search rigor set to ${level}.`);
    await loadSearchSettingsSummary();
  } catch (err) {
    addProcessEntry('error', `Failed to set search rigor: ${err.message}`);
  }
}

function setQuickThinkingEffort(level) {
  quickThinkingEffort = level === 'extended' ? 'extended' : 'standard';
  localStorage.setItem('prometheus_quick_thinking_effort', quickThinkingEffort);
  updateQuickModeUI();
  addProcessEntry('info', `Thinking effort set to ${quickThinkingEffort} (UI preference).`);
}
window.loadSearchSettingsSummary = loadSearchSettingsSummary;
window.setQuickSearchRigor = setQuickSearchRigor;
window.setQuickThinkingEffort = setQuickThinkingEffort;
window.toggleQuickModePopover = toggleQuickModePopover;
window.updateQuickModeUI = updateQuickModeUI;

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignQuickSearchRigor(value) { return (quickSearchRigor = value); }
