// Session, compaction and context budget settings.
import { renderContextSelection, wireContextSelection } from '../../context-selection.js';
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { applyGoalRoutingToForm } from './goal-routing.js';

export async function loadSessionCompactionSettings() {
  window._settingsSessionLoadedToUI = false;
  try {
    const data = await api('/api/settings/session');
    const s = data?.session || {};
    const enabledEl = document.getElementById('settings-rolling-compaction-enabled');
    const countEl = document.getElementById('settings-rolling-compaction-count');
    const toolsEl = document.getElementById('settings-rolling-compaction-tools');
    const wordsEl = document.getElementById('settings-rolling-compaction-words');
    const modelEl = document.getElementById('settings-rolling-compaction-model');

    if (enabledEl) enabledEl.checked = s.rollingCompactionEnabled !== false;
    if (countEl) countEl.value = String(Number(s.rollingCompactionMessageCount) || 20);
    if (toolsEl) toolsEl.value = String(Number(s.rollingCompactionToolTurns) || 5);
    if (wordsEl) wordsEl.value = String(Number(s.rollingCompactionSummaryMaxWords) || 900);
    if (modelEl) modelEl.value = String(s.rollingCompactionModel || '');
    await applyGoalRoutingToForm('compactor', s?.mainChatGoals?.compactionModel || '', s?.mainChatGoals?.compactionReasoning || '');
    await applyGoalRoutingToForm('verifier', s?.mainChatGoals?.verifierModel || '', s?.mainChatGoals?.verifierReasoning || '');
    const goalCheckEl = document.getElementById('goal-verifier-enabled');
    if (goalCheckEl) goalCheckEl.checked = s?.mainChatGoals?.completionVerificationEnabled !== false;
    window._contextSelection = s.contextProfile ? { profile: s.contextProfile, budget: s.contextBudget || {}, backgroundCompaction: s.backgroundCompaction === true, backgroundCompactionRatio: s.backgroundCompactionRatio ?? 0.75 } : null;
    const contextWrap = document.getElementById('settings-context-budget-summary');
    if (contextWrap) {
      contextWrap.innerHTML = renderContextSelection(s.contextProfile, s.contextBudget, 'desktop-context');
      wireContextSelection(contextWrap, s.contextProfile, selection => api('/api/settings/context-window', { method: 'POST', body: JSON.stringify(selection) }), loadSessionCompactionSettings, 'desktop-context');
    }
    const legacyWords = document.getElementById('settings-rolling-compaction-words');
    if (legacyWords) { legacyWords.disabled = true; legacyWords.title = 'Legacy setting ignored. Summary length is adaptive to thread complexity and capacity.'; }
    window._settingsSessionLoadedToUI = true;
  } catch (e) {
    window._settingsSessionLoadedToUI = false;
    console.warn('loadSessionCompactionSettings error:', e);
  }
}

function formatTokenCount(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return 'unknown';
  if (value >= 1000000) return `${(value / 1000000).toFixed(value >= 10000000 ? 0 : 1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(Math.round(value));
}

function renderContextBudgetSummary(profile, budget) {
  const wrap = document.getElementById('settings-context-budget-summary');
  if (!wrap) return;
  const p = profile || {};
  const b = budget || {};
  wrap.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px">
      <div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:8px;background:var(--panel-2,#fff)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:800">Primary model</div>
        <div style="font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--text);overflow-wrap:anywhere;margin-top:3px">${escHtml(p.providerId || 'provider')}/${escHtml(p.model || 'model')}</div>
      </div>
      <div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:8px;background:var(--panel-2,#fff)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:800">Context window</div>
        <div style="font-size:13px;font-weight:800;color:var(--text);margin-top:3px">${escHtml(formatTokenCount(p.contextWindowTokens))} tokens</div>
      </div>
      <div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:8px;background:var(--panel-2,#fff)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:800">Compaction trigger</div>
        <div style="font-size:13px;font-weight:800;color:var(--text);margin-top:3px">${escHtml(formatTokenCount(b.compactionTriggerTokens))} input tokens</div>
      </div>
      <div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:8px;background:var(--panel-2,#fff)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:800">Tool budget</div>
        <div style="font-size:13px;font-weight:800;color:var(--text);margin-top:3px">${escHtml(formatTokenCount(b.toolContextBudgetTokens))} tokens</div>
      </div>
    </div>
  `;
}
window.loadSessionCompactionSettings = loadSessionCompactionSettings;
