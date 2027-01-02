import { ICONS, escapeHtml, renderMobileHeader, wireHeaderActions } from './mobile-shell.js';
import { mobileGatewayFetch, loadGatewayStatus, loadVoiceStatus } from './mobile-api.js';
import { prettifyModelName } from './mobile-model-badge.js';
import { effortOptions, reasoningCapability, supportsFastSpeed, validEffort, PERSISTENT_NOTE } from '../reasoning-capabilities.js';
import { ensureMobileSettingsStyles } from './mobile-style-owners.js';
import { mountAgentsImports } from '../settings/agents-imports.js';
import { mountVoiceProviderSettings } from '../voice/voice-provider-settings.js';
import { renderContextSelection, wireContextSelection } from '../context-selection.js';
import { readRunGateFields, runGateFieldsHtml, runGateStatusText } from '../components/run-gate-editor.js';


// Fallback model lists when /api/extensions/catalog is unavailable.
// Keep xAI order aligned with the xAI extension staticModels catalog.
const BUILTIN_STATIC_MODELS = {
  openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna','gpt-5.5','gpt-5.4-pro','gpt-5.4','gpt-5.4-mini','gpt-5.4-nano','gpt-5-pro','gpt-5','gpt-5-mini','gpt-5-nano','gpt-5-chat-latest','gpt-4.1','gpt-4.1-mini','gpt-4o','gpt-4o-mini','o4-mini','o3','o1'],
  openai_codex: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna','gpt-5.5','gpt-5.4-codex','gpt-5.4-codex-mini','gpt-5.4','gpt-5.4-mini','gpt-5.3-codex','gpt-5.3-codex-spark','gpt-5.3','gpt-5.2-codex','gpt-5.2','gpt-5.1-codex-max','gpt-5.1-codex-mini','gpt-5.1-codex','gpt-5.1'],
  anthropic: ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1','claude-fable-5','claude-opus-5-6','claude-opus-5-5','claude-opus-5','claude-opus-4-8','claude-opus-4-7','claude-opus-4-6','claude-sonnet-5-6','claude-sonnet-5-5','claude-sonnet-5','claude-sonnet-4-6','claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
  perplexity: ['sonar-pro','sonar','sonar-reasoning-pro','sonar-reasoning','sonar-deep-research'],
  gemini: ['gemini-2.5-pro','gemini-2.5-flash','gemini-2.5-flash-lite','gemini-2.0-flash','gemini-1.5-pro','gemini-1.5-flash'],
  xai: ['grok-4.7','grok-4.6','grok-4.5','grok-composer-2.5-fast','grok-4.3','grok-4.3-latest','grok-latest','grok-4.20-0309-reasoning','grok-4.20-0309-non-reasoning','grok-4.20-multi-agent-0309','grok-4.20-multi-agent'],
};

let _providerCatalogCache = null;

async function loadProviderCatalog(force = false) {
  if (_providerCatalogCache && !force) return _providerCatalogCache;
  try {
    const data = await mobileGatewayFetch('/api/extensions/catalog?kind=provider');
    _providerCatalogCache = Array.isArray(data?.items) ? data.items : [];
  } catch {
    _providerCatalogCache = _providerCatalogCache || [];
  }
  return _providerCatalogCache;
}

function modelsForProvider(provider, currentModel = '') {
  const id = String(provider || '').trim();
  const item = (_providerCatalogCache || []).find((p) => p && p.id === id) || null;
  const out = [];
  const push = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      const model = String((entry && entry.name) || entry || '').trim();
      if (model && !out.includes(model)) out.push(model);
    }
  };
  // Prefer extension catalog order (source of truth), then builtin fallback.
  push(item && item.runtime && item.runtime.options && item.runtime.options.staticModels);
  // Fill builtin gaps next to their builtin neighbour instead of appending, so
  // a stale catalog never drops a newly added model to the bottom of the list.
  const builtin = Array.isArray(BUILTIN_STATIC_MODELS[id]) ? BUILTIN_STATIC_MODELS[id] : [];
  builtin.forEach((raw, idx) => {
    const model = String(raw || '').trim();
    if (!model || out.includes(model)) return;
    let at = -1;
    for (let j = idx - 1; j >= 0 && at < 0; j--) at = out.indexOf(String(builtin[j] || '').trim());
    if (at >= 0) { out.splice(at + 1, 0, model); return; }
    let next = -1;
    for (let j = idx + 1; j < builtin.length && next < 0; j++) next = out.indexOf(String(builtin[j] || '').trim());
    if (next >= 0) out.splice(next, 0, model); else out.push(model);
  });
  const selected = String(currentModel || '').trim();
  if (selected && !out.includes(selected)) out.unshift(selected);
  return out;
}


const SECTIONS = [
  { id: 'system', title: 'System', icon: 'gear', desc: 'Theme-independent runtime and automatic chat settling.' },
  { id: 'heartbeat', title: 'Heartbeat', icon: 'clock', desc: 'Background heartbeat cadence and instructions.' },
  { id: 'search', title: 'Search', icon: 'target', desc: 'Preferred web search provider.' },
  { id: 'credentials', title: 'Credentials', icon: 'gear', desc: 'Search keys, vault status, and audit log.' },
  { id: 'security', title: 'Security', icon: 'check', desc: 'Workspace, file access lists, and Chrome sign-ins.' },
  { id: 'models', title: 'Models', icon: 'brain', desc: 'LLM providers, defaults, and compaction.' },
  { id: 'brain', title: 'Brain', icon: 'brain', desc: 'Review memory, skills, and workflow changes.' },
  { id: 'voice', title: 'Voice', icon: 'mic', desc: 'Voice providers, defaults, and listening mode.' },
  { id: 'agents', title: 'Agents', icon: 'robot', desc: 'Agent list and model defaults.' },
  { id: 'imports', title: 'Agents & imports', icon: 'upload', desc: 'Copy chats and MCP config from coding agents on this computer.' },
  { id: 'channels', title: 'Channels', icon: 'send', desc: 'Telegram, Discord, and WhatsApp connections.' },
  { id: 'integrations', title: 'Integrations', icon: 'paperclip', desc: 'Webhooks and MCP servers.' },
];

const SECTION_IDS = new Set(SECTIONS.map(s => s.id));

function status(text, tone = 'muted') {
  return `<div class="pm-settings-status ${tone}">${escapeHtml(text || '')}</div>`;
}

function card(title, body, iconName = 'gear', extra = '') {
  return `<article class="pm-card pm-settings-card ${extra}">
    <div class="pm-card-head">${ICONS[iconName] || ''} ${escapeHtml(title)}</div>
    ${body}
  </article>`;
}

function field(label, inputHtml, help = '') {
  return `<label class="pm-settings-field"><span>${escapeHtml(label)}</span>${inputHtml}${help ? `<em>${escapeHtml(help)}</em>` : ''}</label>`;
}

function select(id, options, value) {
  return `<select class="pm-input pm-select" id="${escapeHtml(id)}">${options.map(opt => {
    const v = typeof opt === 'string' ? opt : opt.value;
    const label = typeof opt === 'string' ? opt : opt.label;
    return `<option value="${escapeHtml(v)}" ${String(v) === String(value) ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('')}</select>`;
}

function modelOptions(provider, models) {
  return (models || []).map((model) => ({ value: model, label: prettifyModelName(model, provider) }));
}

function input(id, value = '', attrs = '') {
  return `<input class="pm-input" id="${escapeHtml(id)}" value="${escapeHtml(value || '')}" ${attrs} />`;
}

function textarea(id, value = '', attrs = '') {
  return `<textarea class="pm-textarea" id="${escapeHtml(id)}" ${attrs}>${escapeHtml(value || '')}</textarea>`;
}

function toggleRow(id, label, checked, help = '') {
  return `<div class="pm-settings-toggle-row">
    <div><strong>${escapeHtml(label)}</strong>${help ? `<span>${escapeHtml(help)}</span>` : ''}</div>
    <button class="pm-toggle ${checked ? 'on' : ''}" id="${escapeHtml(id)}" data-toggle-bool="${escapeHtml(id)}" aria-label="${escapeHtml(label)}" aria-pressed="${checked ? 'true' : 'false'}"></button>
  </div>`;
}

function boolValue(page, id) {
  return page.querySelector(`#${CSS.escape(id)}`)?.classList.contains('on') === true;
}

function val(page, id) {
  return String(page.querySelector(`#${CSS.escape(id)}`)?.value || '').trim();
}

function arrFromCsv(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

function linesFromValue(value) {
  return String(value || '').split('\n').map(s => s.trim()).filter(Boolean);
}

function setSectionStatus(page, text, tone = 'muted') {
  const el = page.querySelector('#pm-settings-live-status');
  if (!el) return;
  el.className = `pm-settings-status ${tone}`;
  el.textContent = text || '';
}

function wireToggles(page) {
  page.querySelectorAll('[data-toggle-bool]').forEach(btn => {
    btn.addEventListener('click', () => {
      const on = !btn.classList.contains('on');
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  });
}

function providerLabel(id) {
  const labels = {
    openai: 'OpenAI API',
    openai_codex: 'OpenAI OAuth',
    anthropic: 'Anthropic',
    xai: 'xAI / Grok',
    ollama: 'Ollama',
    gemini: 'Gemini',
    perplexity: 'Perplexity',
    elevenlabs: 'ElevenLabs',
  };
  return labels[id] || id.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function normalizeProviders(llm) {
  const providers = llm?.providers && typeof llm.providers === 'object' ? llm.providers : {};
  const ids = Object.keys(providers);
  if (!ids.includes('ollama')) ids.push('ollama');
  if (!ids.includes('openai')) ids.push('openai');
  if (!ids.includes('openai_codex')) ids.push('openai_codex');
  if (!ids.includes('anthropic')) ids.push('anthropic');
  if (!ids.includes('xai')) ids.push('xai');
  return ids;
}

function renderSectionNav(active = '') {
  return `<div class="pm-settings-section-grid">
    ${SECTIONS.map(s => `<button class="pm-settings-section ${s.id === active ? 'active' : ''}" data-settings-section="${s.id}">
      <span>${ICONS[s.icon] || ICONS.gear}</span>
      <strong>${escapeHtml(s.title)}</strong>
      <em>${escapeHtml(s.desc)}</em>
    </button>`).join('')}
  </div>`;
}

export function renderMobileSettingsPage(slot, { section = '', navigate } = {}) {
  ensureMobileSettingsStyles();
  const current = SECTION_IDS.has(section) ? section : '';
  const title = current ? SECTIONS.find(s => s.id === current)?.title || 'Settings' : 'Settings';
  const leftIcon = current ? 'back' : 'menu';
  slot.innerHTML = `
    ${renderMobileHeader({ title, online: true, leftIcon })}
    <main class="pm-body pm-settings-body">
      ${current ? `<div class="pm-settings-topnav"><button class="pm-btn ghost" data-settings-home>${ICONS.back} All settings</button></div>` : ''}
      <div id="pm-settings-content">${current ? `<div class="pm-card">${status('Loading settings...')}</div>` : renderSettingsOverview()}</div>
    </main>
  `;
  wireHeaderActions(slot, {
    onBack: () => navigate?.('#mobile/settings'),
    onSettings: () => navigate?.('#mobile/settings'),
  });
  slot.querySelector('[data-settings-home]')?.addEventListener('click', () => navigate?.('#mobile/settings'));
  slot.querySelectorAll('[data-settings-section]').forEach(btn => {
    btn.addEventListener('click', () => navigate?.(`#mobile/settings/${btn.getAttribute('data-settings-section')}`));
  });
  if (current) loadSection(slot, current, navigate).catch(err => {
    const content = slot.querySelector('#pm-settings-content');
    if (content) content.innerHTML = card('Error', status(err.message || 'Failed to load settings', 'error'), 'gear');
  });
}

function renderSettingsOverview() {
  return `
    ${card('Mobile Settings', `<div class="pm-card-body">Configure the same Settings tabs from desktop, adapted for this paired phone. Shortcuts and Pairing stay desktop-only.</div>`, 'gear', 'pm-card-strong')}
    ${renderSectionNav('')}
  `;
}

async function loadSection(page, section, navigate) {
  const content = page.querySelector('#pm-settings-content');
  if (!content) return;
  if (section === 'system') return renderSystem(content, page);
  if (section === 'brain') return (await import('../settings/brain.js')).mountBrain(content, mobileGatewayFetch);
  if (section === 'models') return renderModels(content, page);
  if (section === 'voice') return renderRealtimeVoiceSettings(content, page, navigate);
  if (section === 'credentials') return renderCredentials(content, page);
  if (section === 'search') return renderSearch(content, page);
  if (section === 'heartbeat') return renderHeartbeat(content, page);
  if (section === 'security') return renderSecurity(content, page);
  if (section === 'agents') return renderAgents(content, page);
  if (section === 'imports') return renderAgentsImports(content, navigate);
  if (section === 'channels') return renderChannels(content, page);
  if (section === 'integrations') return renderIntegrations(content, page);
}

async function renderRealtimeVoiceSettings(content, page, navigate) {
  content.innerHTML = card('Voice settings', '<div id="pm-voice-provider-settings">Loading voice settings…</div>', 'mic', 'pm-card-strong');
  await mountVoiceProviderSettings(content.querySelector('#pm-voice-provider-settings'), {
    request: mobileGatewayFetch,
    mode: 'mobile',
    onChatConnections: () => navigate?.('#mobile/settings/models'),
  });
}

function mobileDateMax() {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
}

function askMobileAutoSettleActivationMode() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.38);display:flex;align-items:center;justify-content:center;padding:16px';
    const box = document.createElement('div');
    box.style.cssText = 'width:min(520px,100%);background:var(--pm-panel,var(--panel));border:1px solid var(--pm-line,var(--line));border-radius:16px;padding:20px;color:var(--pm-text,var(--text));box-shadow:0 12px 42px rgba(0,0,0,.22)';
    box.innerHTML = `
      <div style="font-size:16px;font-weight:800;margin-bottom:9px">When should auto-settle begin?</div>
      <div style="font-size:13px;line-height:1.55;color:var(--pm-muted,var(--muted));margin-bottom:16px">Include chats already older than the selected date, or start the inactivity clock from now for existing chats.</div>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
        <button data-choice="cancel" class="pm-btn ghost" type="button">Cancel</button>
        <button data-choice="start_now" class="pm-btn" type="button">Start from now</button>
        <button data-choice="apply_existing" class="pm-btn primary" type="button">Apply to eligible chats</button>
      </div>`;
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    const finish = (value) => { overlay.remove(); resolve(value); };
    box.querySelectorAll('[data-choice]').forEach((button) => button.addEventListener('click', () => {
      const choice = button.getAttribute('data-choice');
      finish(choice === 'cancel' ? null : choice);
    }));
    overlay.addEventListener('click', (event) => { if (event.target === overlay) finish(null); });
  });
}

async function renderSystem(content, page) {
  const data = await mobileGatewayFetch('/api/settings/session');
  const settings = data?.session?.autoSettle || {};
  const selected = settings.mode === 'custom' ? 'custom' : String(Number(settings.afterDays) || 0);
  const options = [
    { value: '0', label: 'Never' },
    { value: '7', label: '7 days' },
    { value: '14', label: '14 days' },
    { value: '30', label: '30 days' },
    { value: '90', label: '90 days' },
    { value: 'custom', label: 'Custom' },
  ];
  content.innerHTML = `
    ${card('Auto-settle untouched chats', `
      <div class="pm-card-body">Move untouched conversations to Settled Chats after the selected inactivity period. Nothing is deleted, summarized, marked read, or detached.</div>
      ${field('Inactivity period', select('pm-auto-settle-after', options, selected))}
      <div id="pm-auto-settle-custom-wrap" style="display:${selected === 'custom' ? 'block' : 'none'}">
        ${field('Custom cutoff date', input('pm-auto-settle-custom-date', settings.customDate || '', `type="date" max="${mobileDateMax()}"`), 'Choose a date before today.')}
      </div>
      <div class="pm-card-body">Protected chats—pinned, active, task-owned, scheduled, supervised, project, approval-sensitive, and automated chats—are always skipped.</div>
      <div id="pm-settings-live-status"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="pm-btn" id="pm-preview-auto-settle" type="button">Preview eligible chats</button>
        <button class="pm-btn primary" id="pm-save-auto-settle" type="button">Save auto-settle</button>
      </div>
    `, 'gear', 'pm-card-strong')}
    ${card('Last auto-settle check', `<div class="pm-card-body" id="pm-auto-settle-last-run">${escapeHtml(data?.session?.autoSettleLastRun ? `Completed ${new Date(Number(data.session.autoSettleLastRun.completedAt || 0)).toLocaleString()} · ${Number(data.session.autoSettleLastRun.settled || 0)} settled.` : 'No automatic check has run yet.')}</div>`, 'clock')}
  `;
  const after = page.querySelector('#pm-auto-settle-after');
  const customWrap = page.querySelector('#pm-auto-settle-custom-wrap');
  after?.addEventListener('change', () => { if (customWrap) customWrap.style.display = after.value === 'custom' ? 'block' : 'none'; });
  page.querySelector('#pm-preview-auto-settle')?.addEventListener('click', async () => {
    try {
      setSectionStatus(page, 'Previewing protected-state checks...');
      const result = await mobileGatewayFetch('/api/settings/auto-settle/preview', { method: 'POST', body: JSON.stringify({}) });
      const summary = result?.summary || {};
      setSectionStatus(page, `${Number(summary.wouldSettle || 0)} eligible · ${Number(summary.scanned || 0)} scanned.`, 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-save-auto-settle')?.addEventListener('click', async () => {
    const value = after?.value || '0';
    const autoSettle = { afterDays: value === 'custom' ? 'custom' : Number(value), activationMode: 'start_now' };
    if (value === 'custom') {
      autoSettle.customDate = val(page, 'pm-auto-settle-custom-date');
      if (!autoSettle.customDate) { setSectionStatus(page, 'Choose a custom cutoff date first.', 'error'); return; }
      const localDate = new Date(`${autoSettle.customDate}T00:00:00`);
      autoSettle.customDateOffsetMinutes = Number.isFinite(localDate.getTime()) ? localDate.getTimezoneOffset() : new Date().getTimezoneOffset();
      autoSettle.activationMode = await askMobileAutoSettleActivationMode();
      if (!autoSettle.activationMode) return;
    }
    try {
      await mobileGatewayFetch('/api/settings/session', { method: 'POST', body: JSON.stringify({ autoSettle }) });
      setSectionStatus(page, 'Auto-settle settings saved.', 'ok');
      await renderSystem(content, page);
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

async function renderModels(content, page) {
  const [providerData, sessionData, gateway] = await Promise.all([
    mobileGatewayFetch('/api/settings/provider'),
    mobileGatewayFetch('/api/settings/session').catch(() => null),
    loadGatewayStatus().catch(() => null),
    loadProviderCatalog(),
  ]);
  const llm = providerData?.llm || {};
  const active = llm.provider || 'ollama';
  const providers = normalizeProviders(llm);
  const activeCfg = llm.providers?.[active] || {};
  const session = sessionData?.session || {};
  content.innerHTML = `
    ${card('Runtime', `<div class="pm-settings-kv">
      <span>Current model</span><strong>${escapeHtml(gateway?.currentModel || activeCfg.model || 'Unknown')}</strong>
      <span>Provider</span><strong>${escapeHtml(providerLabel(active))}</strong>
      <span>Status</span><strong>${gateway?.providerOnline ? 'Online' : 'Unknown'}</strong>
    </div>`, 'brain')}
    ${card('Provider', `
      ${field('Active provider', select('pm-set-provider', providers.map(id => ({ value: id, label: providerLabel(id) })), active))}
      <div id="pm-provider-fields">${renderProviderFields(active, activeCfg)}</div>
      <div class="pm-row-buttons">
        <button class="pm-btn" id="pm-refresh-models">${ICONS.refresh} Refresh Models</button>
        <button class="pm-btn" id="pm-test-model">${ICONS.refresh} Test</button>
        <button class="pm-btn primary" id="pm-save-model">${ICONS.check} Save</button>
      </div>
      <div id="pm-settings-live-status"></div>
    `, 'gear', 'pm-card-strong')}
    ${renderContextSelection(session.contextProfile, session.contextBudget, 'mobile-context')}
    ${card('Context Compaction', `
      <div class="pm-card-body">Prometheus uses the selected model's token window automatically. Context is compacted only when token pressure requires it; message count does not define model context.</div>
      ${toggleRow('pm-session-roll', 'Rolling compaction', session.rollingCompactionEnabled !== false, 'Automatically summarize older active context when token pressure requires it.')}
      <a class="pm-btn ghost" href="#mobile/settings/chat">Queue and steer in Chat &amp; composer</a>
      ${toggleRow('pm-session-compact-auto', 'Use selected context window', session.compactionThreshold === 'auto' || session.compactionThreshold == null, 'Automatic sizing reserves output, reasoning and one estimation margin. Turn off to use a manual earlier threshold.')}
      ${field('Manual compaction threshold', input('pm-session-compact', typeof session.compactionThreshold === 'number' ? session.compactionThreshold : 0.7, 'type="number" min="0.4" max="0.95" step="0.01"'))}
      ${toggleRow('pm-bg-compact', 'Background compaction', session.backgroundCompaction === true, 'Prepares the summary early so long chats pause less. Uses tokens even if never needed.')}
      ${field('Start preparing (% of threshold)', input('pm-bg-ratio', Math.round((session.backgroundCompactionRatio ?? 0.75) * 100), 'type="number" min="50" max="95" step="5"'))}

      ${field('Memory flush threshold', input('pm-session-memory', session.memoryFlushThreshold || 0.9, 'type="number" min="0.5" max="0.98" step="0.01"'))}
      ${field('Rolling tool turns', input('pm-session-tool-turns', session.rollingCompactionToolTurns || 4, 'type="number" min="1" max="12"'))}
      <div class="pm-card-body">Summary length is adaptive. Compaction preserves requests, decisions, pending work and recovery references; there is no fixed 900-word cutoff.</div>
      ${field('Compaction model override', input('pm-session-model', session.rollingCompactionModel || '', 'placeholder="Optional"'))}
      <button class="pm-btn primary" id="pm-save-session">${ICONS.check} Save compaction</button>
    `, 'clipboard')}
  `;
  wireToggles(page);
  page.querySelector('#pm-set-provider')?.addEventListener('change', () => {
    const selected = val(page, 'pm-set-provider');
    const cfg = llm.providers?.[selected] || {};
    const fieldsEl = page.querySelector('#pm-provider-fields');
    if (fieldsEl) fieldsEl.innerHTML = renderProviderFields(selected, cfg);
    wireToggles(page);
  });
  page.querySelector('#pm-refresh-models')?.addEventListener('click', async () => {
    setSectionStatus(page, 'Loading models...');
    try {
      const nextLlm = buildProviderPayload(page, llm);
      const provider = nextLlm.provider;
      const r = await mobileGatewayFetch('/api/models/test', { method: 'POST', body: JSON.stringify({ llm: nextLlm }) });
      const models = (r.models || []).map(m => typeof m === 'string' ? m : (m.name || String(m))).filter(Boolean);
      const modelEl = page.querySelector(`#${CSS.escape(modelInputId(provider))}`);
      if (modelEl && models.length && modelEl.tagName === 'SELECT') {
        const current = modelEl.value;
        modelEl.innerHTML = modelOptions(provider, models).map(m => `<option value="${escapeHtml(m.value)}">${escapeHtml(m.label)}</option>`).join('');
        if (current && models.includes(current)) modelEl.value = current;
      }
      setSectionStatus(page, models.length ? `${models.length} model(s) found.` : (r.error || 'No models found.'), models.length ? 'ok' : 'warn');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.addEventListener('change', event => {
    if (event.target.id !== 'pm-model-openai_codex') return;
    const options = page.querySelector('#pm-astra-options');
    if (options) options.hidden = !/^gpt-\d+(?:\.\d+)?-astra(?:-|$)/i.test(event.target.value);
  });
  page.querySelector('#pm-test-model')?.addEventListener('click', async () => {
    setSectionStatus(page, 'Testing provider...');
    try {
      const nextLlm = buildProviderPayload(page, llm);
      const r = await mobileGatewayFetch('/api/models/test', { method: 'POST', body: JSON.stringify({ llm: nextLlm }) });
      setSectionStatus(page, r.success ? `Connected. ${Array.isArray(r.models) ? r.models.length : 0} models returned.` : (r.error || 'Could not connect'), r.success ? 'ok' : 'warn');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-save-model')?.addEventListener('click', async () => {
    setSectionStatus(page, 'Saving model settings...');
    try {
      const nextLlm = buildProviderPayload(page, llm);
      await mobileGatewayFetch('/api/settings/provider', { method: 'POST', body: JSON.stringify({ llm: nextLlm }) });
      setSectionStatus(page, 'Model settings saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  wireContextSelection(page, session.contextProfile, selection => mobileGatewayFetch('/api/settings/context-window', { method: 'POST', body: JSON.stringify(selection) }), () => renderModels(content, page), 'mobile-context');
  page.querySelector('#pm-save-session')?.addEventListener('click', async () => {
    try {
      await mobileGatewayFetch('/api/settings/session', { method: 'POST', body: JSON.stringify({
        rollingCompactionEnabled: boolValue(page, 'pm-session-roll'),
        compactionThreshold: boolValue(page, 'pm-session-compact-auto') ? 'auto' : Number(val(page, 'pm-session-compact')),
        backgroundCompaction: boolValue(page, 'pm-bg-compact'),
        backgroundCompactionRatio: Number(val(page, 'pm-bg-ratio')) / 100,
        compactionThresholdMode: boolValue(page, 'pm-session-compact-auto') ? 'auto' : 'manual',
        memoryFlushThreshold: Number(val(page, 'pm-session-memory')),
        rollingCompactionToolTurns: Number(val(page, 'pm-session-tool-turns')),
        rollingCompactionModel: val(page, 'pm-session-model'),
      }) });
      setSectionStatus(page, 'Compaction settings saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

function buildProviderPayload(page, currentLlm) {
  const provider = val(page, 'pm-set-provider') || currentLlm.provider || 'ollama';
  const providers = { ...(currentLlm.providers || {}) };
  providers[provider] = { ...(providers[provider] || {}) };
  const cfg = providers[provider];
  const model = val(page, modelInputId(provider));
  if (provider === 'openai_codex' && page.querySelector('#pm-astra-concise')) {
    cfg.astra_low_verbosity = boolValue(page, 'pm-astra-concise');
  }
  if (model) cfg.model = model;
  const endpoint = val(page, endpointInputId(provider));
  if (endpoint) cfg.endpoint = endpoint;
  else delete cfg.endpoint;
  const apiKey = val(page, apiKeyInputId(provider));
  if (apiKey) cfg.api_key = apiKey;
  const effort = val(page, effortInputId(provider));
  if (effort && validEffort(provider, cfg.model, effort)) cfg.reasoning_effort = effort;
  else delete cfg.reasoning_effort;
  if (provider === 'anthropic') {
    cfg.resumable_messages = boolValue(page, 'pm-anthropic-resume');
    cfg.extended_thinking = boolValue(page, 'pm-anthropic-thinking');
    const budget = Number(val(page, 'pm-anthropic-budget'));
    if (budget) cfg.thinking_budget = budget;
  }
  const speed = val(page, `pm-speed-${provider}`);
  if (supportsFastSpeed(provider, cfg.model)) cfg.speed = speed === 'fast' ? 'fast' : 'standard';
  else delete cfg.speed;
  delete cfg.fast_mode;
  return { ...currentLlm, provider, providers };
}

function modelInputId(provider) { return `pm-model-${provider}`; }
function endpointInputId(provider) { return `pm-endpoint-${provider}`; }
function apiKeyInputId(provider) { return `pm-key-${provider}`; }
function effortInputId(provider) { return `pm-effort-${provider}`; }

function renderProviderFields(provider, cfg = {}) {
  const modelId = modelInputId(provider);
  const endpointId = endpointInputId(provider);
  const keyId = apiKeyInputId(provider);
  const effortId = effortInputId(provider);
  if (provider === 'ollama') {
    return `
      ${field('Endpoint', input(endpointId, cfg.endpoint || 'http://localhost:11434'))}
      ${field('Active Model', input(modelId, cfg.model || '', 'placeholder="qwen3:4b"'))}
    `;
  }
  if (provider === 'llama_cpp') {
    return `${field('Endpoint', input(endpointId, cfg.endpoint || 'http://localhost:8080'))}${field('Model name', input(modelId, cfg.model || '', 'placeholder="qwen2.5-7b"'))}`;
  }
  if (provider === 'lm_studio') {
    return `${field('Endpoint', input(endpointId, cfg.endpoint || 'http://localhost:1234'))}${field('Model name', input(modelId, cfg.model || '', 'placeholder="qwen2.5-7b-instruct"'))}`;
  }
  if (provider === 'openai') {
    const efforts = effortOptions(provider, cfg.model || 'gpt-5.5').map(v => ({ value: v, label: v || 'provider default' }));
    return `
      ${field('API Key', input(keyId, cfg.api_key || '', 'type="password" placeholder="sk-..."'))}
      ${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'gpt-5.5')), cfg.model || 'gpt-5.5'))}
      ${efforts.length > 1 ? field('Reasoning Effort', select(effortId, efforts, cfg.reasoning_effort || '')) : ''}
      ${supportsFastSpeed(provider, cfg.model || 'gpt-5.5') ? field('Speed', select(`pm-speed-${provider}`, [{value:'standard',label:'Standard'},{value:'fast',label:'Fast'}], cfg.speed || (cfg.fast_mode === true ? 'fast' : 'standard'))) : ''}
    `;
  }
  if (provider === 'openai_codex') {
    const codexEfforts = effortOptions(provider, cfg.model || 'gpt-6.1-sol').map(v => ({ value: v, label: v === 'persistent' ? 'Persistent ∞' : v || 'provider default' }));
    return `
      ${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'gpt-6.1-sol')), cfg.model || 'gpt-6.1-sol'))}
      ${field('Reasoning Effort', select(effortId, codexEfforts, cfg.reasoning_effort || ''))}
      <div id="pm-astra-options" ${/^gpt-\d+(?:\.\d+)?-astra(?:-|$)/i.test(cfg.model) ? '' : 'hidden'}>${toggleRow('pm-astra-concise', 'Low verbosity', cfg.astra_low_verbosity !== false, 'Shorter Astra responses across chats. Reasoning effort stays the same.')}</div>
      ${codexEfforts.some(e => e.value === 'persistent') ? `<small class="ep-cost">Persistent ∞: ${PERSISTENT_NOTE}</small>` : ''}
      ${supportsFastSpeed(provider, cfg.model || 'gpt-6.1-sol') ? field('Speed', select(`pm-speed-${provider}`, [{value:'standard',label:'Standard'},{value:'fast',label:'Fast'}], cfg.speed || (cfg.fast_mode === true ? 'fast' : 'standard'))) : ''}
      <div class="pm-settings-callout">Connect or disconnect the ChatGPT account from Credentials/Auth controls on desktop if OAuth needs renewal.</div>
    `;
  }
  if (provider === 'anthropic') {
    const cap = reasoningCapability(provider, cfg.model || 'claude-sonnet-5');
    const anthropicEfforts = effortOptions(provider, cfg.model || 'claude-sonnet-5').map(v => ({ value: v, label: v || 'provider default' }));
    return `
      ${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'claude-sonnet-5')), cfg.model || 'claude-sonnet-5'))}
      ${anthropicEfforts.length > 1 ? field('Thinking Effort', select(effortId, anthropicEfforts, cfg.reasoning_effort || '')) : ''}
      ${toggleRow('pm-anthropic-resume', 'Continue long replies automatically', cfg.resumable_messages !== false, 'Each continuation is billed separately.')}
      ${toggleRow('pm-anthropic-thinking', 'Extended thinking', cfg.extended_thinking === true)}
      ${supportsFastSpeed(provider, cfg.model || 'claude-sonnet-5') ? field('Speed', select(`pm-speed-${provider}`, [{value:'standard',label:'Standard'},{value:'fast',label:'Fast'}], cfg.speed || (cfg.fast_mode === true ? 'fast' : 'standard'))) : ''}
      ${cap.thinkingMode === 'manual' ? field('Thinking Budget', select('pm-anthropic-budget', ['2048','5000','10000','16000','24000','32000'], String(cfg.thinking_budget || '10000'))) : ''}
    `;
  }
  if (provider === 'perplexity') {
    return `${field('API Key', input(keyId, cfg.api_key || '', 'type="password" placeholder="pplx-..."'))}${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'sonar-pro')), cfg.model || 'sonar-pro'))}${field('Reasoning Effort', select(effortId, ['', 'low', 'medium', 'high'].map(v => ({ value: v, label: v || 'provider default' })), cfg.reasoning_effort || ''))}`;
  }
  if (provider === 'xai') {
    const xaiEffortValues = /^grok-4\.20-multi-agent(?:-|$)/i.test(String(cfg.model || '').trim())
      ? ['', 'low', 'medium', 'high', 'xhigh']
      : ['', 'low', 'medium', 'high'];
    const xaiEfforts = xaiEffortValues.map(v => ({ value: v, label: v === 'xhigh' ? 'extra high' : (v || 'provider default') }));
    return `${field('API Key', input(keyId, cfg.api_key || '', 'type="password" placeholder="xai-..."'))}${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'grok-4.3')), cfg.model || 'grok-4.3'))}${field('Reasoning Effort', select(effortId, xaiEfforts, cfg.reasoning_effort || ''))}${field('Endpoint', input(endpointId, cfg.endpoint || '', 'placeholder="https://api.x.ai/v1"'))}`;
  }
  if (provider === 'gemini') {
    return `${field('API Key', input(keyId, cfg.api_key || '', 'type="password" placeholder="AIza..."'))}${field('Model', select(modelId, modelOptions(provider, modelsForProvider(provider, cfg.model || 'gemini-2.5-pro')), cfg.model || 'gemini-2.5-pro'))}`;
  }
  return `${field('Model', input(modelId, cfg.model || '', 'placeholder="Provider model"'))}${field('Endpoint', input(endpointId, cfg.endpoint || '', 'placeholder="Optional endpoint"'))}`;
}

async function renderCredentials(content, page) {
  const [search, cred, audit] = await Promise.all([
    mobileGatewayFetch('/api/settings/search').catch(() => ({})),
    mobileGatewayFetch('/api/credentials/status').catch(() => ({ keys: [] })),
    mobileGatewayFetch('/api/credentials/audit').catch(() => ({ lines: [] })),
  ]);
  const extras = (Array.isArray(search.providers) ? search.providers : []).filter((p) => !p.builtin && p.field);
  content.innerHTML = `
    ${card('Search Provider Keys', `
      <div class="pm-card-body" style="margin-bottom:10px;">Stored encrypted in the vault. Masked values keep the existing key.</div>
      ${input('pm-cred-filter', '', 'type="search" placeholder="Search providers (e.g. Exa, Google, free)" autocomplete="off" aria-label="Search providers"')}
      ${field('TinyFish API Key', input('pm-cred-tinyfish', search.tinyfish_api_key || '', 'type="password" placeholder="tf-..." autocomplete="new-password"'))}
      ${field('Tavily API Key', input('pm-cred-tavily', search.tavily_api_key || '', 'type="password" placeholder="tvly-..." autocomplete="new-password"'))}
      ${field('Google API Key', input('pm-cred-google', search.google_api_key || '', 'type="password" placeholder="AIza..." autocomplete="new-password"'))}
      ${field('Google CSE ID', input('pm-cred-google-cx', search.google_cx || '', 'placeholder="Custom search engine ID"'), 'Stored for persistence; leave as-is to keep current value.')}
      ${field('Brave API Key', input('pm-cred-brave', search.brave_api_key || '', 'type="password" placeholder="BSA..." autocomplete="new-password"'))}
      ${extras.map((p) => `<div data-provider-search="${escapeHtml(`${p.label} ${p.id} ${p.freeTier || ''} ${p.description || ''}`.toLowerCase())}">${field(
        `${p.label} ${p.kind === 'url' ? 'URL' : 'API Key'}${p.configured ? ' ✓' : ''}`,
        input(`pm-cred-extra-${p.id}`, search[p.field] || '', p.kind === 'url'
          ? `placeholder="${escapeHtml(p.placeholder || '')}" autocomplete="off"`
          : `type="password" placeholder="${escapeHtml(p.placeholder || '')}" autocomplete="new-password"`),
        p.freeTier || '',
      )}${p.signupUrl ? `<a class="pm-settings-link" href="${escapeHtml(p.signupUrl)}" target="_blank" rel="noopener" style="display:inline-block;margin:-4px 0 10px;font-size:12px;">${p.kind === 'url' ? 'Setup guide' : 'Get key'} ↗</a>` : ''}</div>`).join('')}
      <div class="pm-settings-callout" id="pm-cred-filter-empty" hidden>No providers match.</div>
      <button class="pm-btn primary" id="pm-save-creds">${ICONS.check} Save credentials</button>
      <div id="pm-settings-live-status"></div>
    `, 'gear', 'pm-card-strong')}
    ${card('Vault Status', `<div class="pm-settings-list">
      ${(cred.keys || []).map(k => `<div class="pm-settings-row"><span><strong>${escapeHtml(_credentialLabel(k))}</strong><em>${escapeHtml(k)}</em></span><span class="pm-pill active">stored</span></div>`).join('') || '<div class="pm-card-body">No credentials stored yet.</div>'}
    </div>`, 'check')}
    ${card('How Credentials Work', `<div class="pm-card-body">When saved, keys are encrypted with AES-256-GCM and referenced from config as vault entries. If a field shows bullets, a key is already stored.</div>`, 'clipboard')}
    ${card('Recent Vault Access', `<div class="pm-settings-log">${(audit.lines || []).slice(-18).reverse().map(line => `<div>${escapeHtml(line)}</div>`).join('') || '<div>No audit entries yet.</div>'}</div>
      <button class="pm-btn" id="pm-refresh-creds">${ICONS.refresh} Refresh</button>`, 'clipboard')}
  `;
  // Tag the built-in rows so the filter can search them too.
  for (const [id, text] of [['pm-cred-tinyfish', 'tinyfish'], ['pm-cred-tavily', 'tavily free'], ['pm-cred-google', 'google cse free'], ['pm-cred-google-cx', 'google cse id'], ['pm-cred-brave', 'brave']]) {
    const row = page.querySelector(`#${id}`)?.closest('.pm-field, label, div');
    if (row && !row.hasAttribute('data-provider-search')) row.setAttribute('data-provider-search', text);
  }
  page.querySelector('#pm-cred-filter')?.addEventListener('input', (e) => {
    const q = String(e.target.value || '').trim().toLowerCase();
    let shown = 0;
    page.querySelectorAll('[data-provider-search]').forEach((row) => {
      const ok = !q || q.split(/\s+/).every((t) => row.getAttribute('data-provider-search').includes(t));
      row.hidden = !ok;
      if (ok) shown += 1;
    });
    const empty = page.querySelector('#pm-cred-filter-empty');
    if (empty) empty.hidden = shown > 0;
  });
  page.querySelector('#pm-refresh-creds')?.addEventListener('click', () => renderCredentials(content, page));
  page.querySelector('#pm-save-creds')?.addEventListener('click', async () => {
    try {
      await mobileGatewayFetch('/api/settings/search', { method: 'POST', body: JSON.stringify({
        preferred_provider: search.preferred_provider || 'tavily',
        search_rigor: search.search_rigor || 'verified',
        tinyfish_api_key: val(page, 'pm-cred-tinyfish'),
        tavily_api_key: val(page, 'pm-cred-tavily'),
        google_api_key: val(page, 'pm-cred-google'),
        google_cx: val(page, 'pm-cred-google-cx'),
        brave_api_key: val(page, 'pm-cred-brave'),
        ...Object.fromEntries(extras.map((p) => [p.field, val(page, `pm-cred-extra-${p.id}`)])),
      }) });
      setSectionStatus(page, 'Credentials saved.', 'ok');
      await renderCredentials(content, page);
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

function _credentialLabel(key) {
  return ({
    'search.tavily_api_key': 'Tavily API Key',
    'search.tinyfish_api_key': 'TinyFish API Key',
    'search.google_api_key': 'Google API Key',
    'search.google_cx': 'Google CSE ID',
    'search.brave_api_key': 'Brave API Key',
    'llm.openai.api_key': 'OpenAI API Key',
    'hooks.token': 'Webhook Token',
    'channels.telegram.botToken': 'Telegram Token',
    'channels.discord.botToken': 'Discord Token',
  })[key] || key;
}

async function renderSearch(content, page) {
  const s = await mobileGatewayFetch('/api/settings/search');
  content.innerHTML = `
    ${card('Web Search', `
      ${field('Preferred provider', select('pm-search-provider', Array.isArray(s.providers) && s.providers.length
        ? s.providers.map((p) => ({ value: p.id, label: `${p.label}${p.configured ? '' : ' (no key)'}` }))
        : ['tavily', 'tinyfish', 'google', 'brave', 'ddg'], s.preferred_provider || 'tavily'))}
      <div class="pm-settings-callout">API keys are managed in the Credentials tab and stored encrypted.</div>
      <button class="pm-btn primary" id="pm-save-search">${ICONS.check} Save search provider</button>
      <div id="pm-settings-live-status"></div>
    `, 'target', 'pm-card-strong')}
  `;
  page.querySelector('#pm-save-search')?.addEventListener('click', async () => {
    try {
      await mobileGatewayFetch('/api/settings/search', { method: 'POST', body: JSON.stringify({
        preferred_provider: val(page, 'pm-search-provider'),
        search_rigor: s.search_rigor || 'verified',
        tavily_api_key: s.tavily_api_key || '',
        tinyfish_api_key: s.tinyfish_api_key || '',
        google_api_key: s.google_api_key || '',
        google_cx: s.google_cx || '',
        brave_api_key: s.brave_api_key || '',
      }) });
      setSectionStatus(page, 'Search settings saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

async function renderHeartbeat(content, page) {
  const data = await mobileGatewayFetch('/api/settings/heartbeat');
  const hb = data.heartbeat || {};
  content.innerHTML = card('Heartbeat', `
    ${toggleRow('pm-hb-enabled', 'Enabled', hb.enabled !== false, 'Allow Prometheus to wake itself for background work.')}
    ${field('Interval minutes', input('pm-hb-interval', hb.interval_minutes || 30, 'type="number" min="1" max="1440"'))}
    ${field('Model override', input('pm-hb-model', hb.model || '', 'placeholder="Optional"'))}
    ${toggleRow('pm-hb-review', 'Review teams after run', hb.review_teams_after_run === true)}
    ${field('Instructions', textarea('pm-hb-instructions', hb.instructions || '', 'rows="10"'))}
    <div id="pm-hb-gate-wrap" style="margin:6px 0 12px">${runGateFieldsHtml('pm-hb-gate', hb.precheck || null, { status: runGateStatusText({ stats: hb.gate_stats, lastGate: hb.last_gate }) || 'A skipped tick costs no model call.' })}</div>
    <button class="pm-btn primary" id="pm-save-heartbeat">${ICONS.check} Save heartbeat</button>
    <div id="pm-settings-live-status"></div>
  `, 'clock', 'pm-card-strong');
  wireToggles(page);
  page.querySelector('#pm-save-heartbeat')?.addEventListener('click', async () => {
    try {
      const gateRead = readRunGateFields(page, 'pm-hb-gate');
      if (gateRead.error) throw new Error(gateRead.error);
      await mobileGatewayFetch('/api/settings/heartbeat', { method: 'POST', body: JSON.stringify({
        enabled: boolValue(page, 'pm-hb-enabled'),
        interval_minutes: Number(val(page, 'pm-hb-interval')),
        model: val(page, 'pm-hb-model'),
        review_teams_after_run: boolValue(page, 'pm-hb-review'),
        instructions: page.querySelector('#pm-hb-instructions')?.value || '',
        ...(gateRead.gate !== undefined ? { precheck: gateRead.gate } : {}),
      }) });
      setSectionStatus(page, 'Heartbeat settings saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

async function renderSecurity(content, page) {
  const paths = await mobileGatewayFetch('/api/settings/paths').catch(() => ({}));
  const chromeGrant = await mobileGatewayFetch('/api/browser/chrome-signin-sync').catch(() => null);
  const chromeOn = chromeGrant?.enabled === true;
  content.innerHTML = `
    ${card('Chrome sign-ins', `
      <div class="pm-card-body">When on, opening a site copies that site's sign-in from your paired Personal Chrome. Cookie values stay on your computer.</div>
      ${toggleRow('pm-chrome-signin-sync', 'Always use my Chrome sign-ins', chromeOn)}
      <div id="pm-chrome-signin-status" class="pm-settings-status muted">${chromeOn ? 'Opening a site copies its Chrome sign-in.' : ''}</div>
    `, 'check')}
    ${card('File Access', `
      ${field('Workspace Path', input('pm-sec-workspace', paths.workspace_path || '', 'placeholder="%APPDATA%\\\\Prometheus\\\\workspace"'))}
      ${field('Allowed Paths (one per line)', textarea('pm-sec-allowed', (paths.allowed_paths || []).join('\n'), 'rows="6"'))}
      ${field('Blocked Paths (one per line)', textarea('pm-sec-blocked', (paths.blocked_paths || []).join('\n'), 'rows="5"'))}
      <button class="pm-btn primary" id="pm-save-security">${ICONS.check} Save file access</button>
      <div id="pm-settings-live-status"></div>
    `, 'check', 'pm-card-strong')}
  `;
  const chromeToggle = page.querySelector('#pm-chrome-signin-sync');
  chromeToggle?.addEventListener('click', async () => {
    const next = !chromeToggle.classList.contains('on');
    const statusEl = page.querySelector('#pm-chrome-signin-status');
    chromeToggle.disabled = true;
    try {
      const res = await mobileGatewayFetch('/api/browser/chrome-signin-sync', { method: 'POST', body: JSON.stringify({ enabled: next }) });
      const on = res?.enabled === true;
      chromeToggle.classList.toggle('on', on);
      chromeToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (statusEl) statusEl.textContent = on ? 'Opening a site copies its Chrome sign-in.' : '';
    } catch (err) {
      if (statusEl) statusEl.textContent = `Could not save: ${err.message}`;
    } finally {
      chromeToggle.disabled = false;
    }
  });
  page.querySelector('#pm-save-security')?.addEventListener('click', async () => {
    try {
      await mobileGatewayFetch('/api/settings/paths', { method: 'POST', body: JSON.stringify({
        workspace_path: val(page, 'pm-sec-workspace'),
        allowed_paths: linesFromValue(page.querySelector('#pm-sec-allowed')?.value || ''),
        blocked_paths: linesFromValue(page.querySelector('#pm-sec-blocked')?.value || ''),
      }) });
      setSectionStatus(page, 'File access settings saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

// Agents & imports: same module as desktop Settings > General. Reads happen on
// the gateway computer; the phone only displays titles/previews for an opened
// row and keeps nothing.
function renderAgentsImports(content, navigate) {
  content.innerHTML = '<div class="pm-card pm-settings-card pm-agents-imports"></div>';
  mountAgentsImports(content.querySelector('.pm-agents-imports'), {
    surface: 'mobile',
    request: (path, opts = {}) => mobileGatewayFetch(path, opts),
    openPlugins: () => navigate?.('#mobile/plugins'),
  });
}

async function renderMigration(content, page) {
  const data = await mobileGatewayFetch('/api/migration/sources');
  const sources = data.sources || [];
  content.innerHTML = `
    ${card('Sources', `<div class="pm-settings-list">
      ${sources.map((s, i) => `<label class="pm-settings-choice">
        <input type="radio" name="pm-migration-source" value="${escapeHtml(s.id)}" ${i === 0 ? 'checked' : ''}>
        <span><strong>${escapeHtml(s.label || s.kind || 'Source')}</strong><em>${escapeHtml(s.path || '')}</em></span>
      </label>`).join('') || '<div class="pm-card-body">No automatic sources found.</div>'}
    </div>
    ${field('Custom source path', input('pm-migration-custom', '', 'placeholder="Optional folder path"'))}
    <div class="pm-row-buttons">
      <button class="pm-btn" id="pm-preview-migration">${ICONS.refresh} Preview</button>
      <button class="pm-btn primary" id="pm-run-migration">${ICONS.upload} Import</button>
    </div>
    <div id="pm-settings-live-status"></div>`, 'upload', 'pm-card-strong')}
    <div id="pm-migration-preview">${card('Reports', `<div class="pm-settings-log">${(data.reports || []).slice(0, 6).map(r => `<div>${escapeHtml(r.completedAt ? new Date(r.completedAt).toLocaleString() : 'Report')} · ${escapeHtml(r.source || r.sourceKind || '')}</div>`).join('') || '<div>No migration reports yet.</div>'}</div>`, 'clipboard')}</div>
  `;
  let lastPreview = null;
  const options = () => {
    const custom = val(page, 'pm-migration-custom');
    const selected = page.querySelector('[name="pm-migration-source"]:checked')?.value || '';
    return custom ? { sourcePath: custom, sourceKind: 'custom', mode: 'user-data' } : { sourceId: selected, mode: 'user-data' };
  };
  page.querySelector('#pm-preview-migration')?.addEventListener('click', async () => {
    try {
      setSectionStatus(page, 'Building preview...');
      const r = await mobileGatewayFetch('/api/migration/preview', { method: 'POST', body: JSON.stringify(options()) });
      lastPreview = r.report;
      renderMigrationPreview(page, lastPreview);
      setSectionStatus(page, 'Preview ready.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-run-migration')?.addEventListener('click', async () => {
    try {
      if (!lastPreview) {
        const r = await mobileGatewayFetch('/api/migration/preview', { method: 'POST', body: JSON.stringify(options()) });
        lastPreview = r.report;
      }
      const ok = window.confirm('Import selected migration data?');
      if (!ok) return;
      const r = await mobileGatewayFetch('/api/migration/execute', { method: 'POST', body: JSON.stringify(options()) });
      renderMigrationPreview(page, r.report);
      setSectionStatus(page, 'Migration import complete.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

function renderMigrationPreview(page, report) {
  const target = page.querySelector('#pm-migration-preview');
  if (!target) return;
  const items = report?.items || [];
  target.innerHTML = card('Preview', `<div class="pm-settings-log">
    ${items.slice(0, 30).map(i => `<div><strong>${escapeHtml(i.status || '')}</strong> ${escapeHtml(i.label || i.category || '')}<br><em>${escapeHtml(i.reason || i.destination || '')}</em></div>`).join('') || '<div>No importable items in preview.</div>'}
  </div>`, 'clipboard');
}

async function renderAgents(content, page) {
  const [agents, defaults] = await Promise.all([
    mobileGatewayFetch('/api/agents').catch(() => ({ agents: [] })),
    mobileGatewayFetch('/api/settings/agent-model-defaults').catch(() => ({ defaults: {} })),
  ]);
  const list = agents.agents || agents.items || [];
  const defs = defaults.defaults || {};
  const visibleDefaultKeys = [
    'main_chat',
    'proposal_executor_high_risk',
    'proposal_executor_low_risk',
    'coordinator',
    'manager',
    'subagent_planner',
    'subagent_orchestrator',
    'subagent_researcher',
    'subagent_analyst',
    'subagent_builder',
    'subagent_operator',
  ];
  const selected = list.find(a => String(a.id) === String(page._pmSelectedAgentId)) || list.find(a => a.id === 'main') || list[0] || {};
  content.innerHTML = `
    ${card('Model Defaults', `
      ${visibleDefaultKeys.map((k) => field(k.replace(/_/g, ' '), input(`pm-agent-def-${k}`, defs[k] || '', 'placeholder="Provider/model"'))).join('')}
      <button class="pm-btn primary" id="pm-save-agent-defaults">${ICONS.check} Save defaults</button>
      <div id="pm-settings-live-status"></div>
    `, 'brain', 'pm-card-strong')}
    ${card('Configured Agents', `<div class="pm-settings-list">${list.map(a => `<button class="pm-settings-row pm-settings-row-button ${String(a.id) === String(selected.id) ? 'active' : ''}" data-agent-id="${escapeHtml(a.id)}">
      <span><strong>${escapeHtml(a.name || a.id)}</strong><em>${escapeHtml(a.description || a.model || a.status || '')}</em></span>
      <span class="pm-pill ${a.enabled === false ? 'gray' : 'active'}">${a.enabled === false ? 'off' : 'on'}</span>
    </button>`).join('') || '<div class="pm-card-body">No agents found.</div>'}</div>
      <button class="pm-btn" id="pm-new-agent" style="margin-top:10px;">${ICONS.plus} New Agent</button>`, 'robot')}
    ${renderAgentEditor(selected)}
  `;
  page.querySelectorAll('[data-agent-id]').forEach(btn => btn.addEventListener('click', async () => {
    page._pmSelectedAgentId = btn.getAttribute('data-agent-id');
    await renderAgents(content, page);
  }));
  page.querySelector('#pm-new-agent')?.addEventListener('click', () => {
    page._pmSelectedAgentId = '';
    const editor = page.querySelector('#pm-agent-editor');
    if (editor) editor.innerHTML = renderAgentEditor({ id: '', name: '', description: '', workspace: '', maxSteps: 8, default: false }, true);
    wireAgentEditor(page, content);
  });
  wireAgentEditor(page, content, selected);
  page.querySelector('#pm-save-agent-defaults')?.addEventListener('click', async () => {
    try {
      const next = {};
      visibleDefaultKeys.forEach(k => { next[k] = val(page, `pm-agent-def-${k}`); });
      await mobileGatewayFetch('/api/settings/agent-model-defaults', { method: 'POST', body: JSON.stringify(next) });
      setSectionStatus(page, 'Agent defaults saved.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

function renderAgentEditor(agent = {}, isNew = false) {
  return `<div id="pm-agent-editor">${card('Agent Details', `
    ${field('ID', input('pm-agent-id', agent.id || '', `${isNew ? '' : 'readonly'} placeholder="researcher"`))}
    ${field('Name', input('pm-agent-name', agent.name || '', 'placeholder="Scout"'))}
    ${field('Description', textarea('pm-agent-description', agent.description || '', 'rows="3"'))}
    ${field('Workspace', input('pm-agent-workspace', agent.workspace || '', 'placeholder="%APPDATA%\\\\Prometheus\\\\workspace\\\\agents\\\\researcher"'))}
    ${field('Model', input('pm-agent-model', agent.model || '', 'placeholder="provider/model or blank for default"'))}
    ${field('Max Steps', input('pm-agent-max-steps', agent.maxSteps || agent.max_steps || 8, 'type="number" min="1" step="1"'))}
    ${toggleRow('pm-agent-default', 'Default agent', agent.default === true)}
    <div class="pm-row-buttons">
      <button class="pm-btn primary" id="pm-save-agent">${ICONS.check} Save Agent</button>
      ${agent.id && agent.id !== 'main' ? `<button class="pm-btn ghost" id="pm-delete-agent">${ICONS.trash} Delete</button>` : ''}
    </div>
  `, 'robot', 'pm-card-strong')}
  ${agent.id && agent.id !== 'main' ? card('Manual Spawn + Run History', `
    ${field('Task', textarea('pm-agent-task', '', 'rows="3" placeholder="Run a one-off task for this agent..."'))}
    <div class="pm-row-buttons">
      <button class="pm-btn primary" id="pm-run-agent">${ICONS.play} Run Once</button>
      <button class="pm-btn" id="pm-agent-history">${ICONS.refresh} Refresh History</button>
    </div>
    <div id="pm-agent-run-output" class="pm-settings-log" style="margin-top:10px;"></div>
  `, 'play') : ''}</div>`;
}

function wireAgentEditor(page, content) {
  wireToggles(page);
  page.querySelector('#pm-save-agent')?.addEventListener('click', async () => {
    const id = val(page, 'pm-agent-id');
    if (!id) return setSectionStatus(page, 'Agent ID is required.', 'error');
    const agent = {
      id,
      name: val(page, 'pm-agent-name'),
      description: page.querySelector('#pm-agent-description')?.value || '',
      workspace: val(page, 'pm-agent-workspace'),
      model: val(page, 'pm-agent-model'),
      maxSteps: Number(val(page, 'pm-agent-max-steps')) || 8,
      default: boolValue(page, 'pm-agent-default'),
    };
    try {
      const exists = !!page._pmSelectedAgentId;
      await mobileGatewayFetch(exists ? `/api/agents/${encodeURIComponent(id)}` : '/api/agents', {
        method: exists ? 'PUT' : 'POST',
        body: JSON.stringify({ agent }),
      });
      page._pmSelectedAgentId = id;
      setSectionStatus(page, 'Agent saved.', 'ok');
      await renderAgents(content, page);
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-delete-agent')?.addEventListener('click', async () => {
    const id = val(page, 'pm-agent-id');
    if (!id || !window.confirm(`Delete agent "${id}"?`)) return;
    try {
      await mobileGatewayFetch(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 180000 });
      page._pmSelectedAgentId = '';
      await renderAgents(content, page);
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-run-agent')?.addEventListener('click', async () => {
    const id = val(page, 'pm-agent-id');
    const task = String(page.querySelector('#pm-agent-task')?.value || '').trim();
    const out = page.querySelector('#pm-agent-run-output');
    if (!task) return setSectionStatus(page, 'Provide a task first.', 'error');
    if (out) out.innerHTML = '<div>Running...</div>';
    try {
      const r = await mobileGatewayFetch(`/api/agents/${encodeURIComponent(id)}/spawn`, { method: 'POST', body: JSON.stringify({ task }) });
      if (out) out.innerHTML = `<div>${escapeHtml(JSON.stringify(r.result || r, null, 2)).replace(/\n/g, '<br>')}</div>`;
    } catch (err) { if (out) out.innerHTML = `<div>${escapeHtml(err.message)}</div>`; }
  });
  page.querySelector('#pm-agent-history')?.addEventListener('click', async () => {
    const id = val(page, 'pm-agent-id');
    const out = page.querySelector('#pm-agent-run-output');
    try {
      const r = await mobileGatewayFetch(`/api/agents/history?agentId=${encodeURIComponent(id)}&limit=12`);
      if (out) out.innerHTML = (r.history || []).map(row => `<div><strong>${escapeHtml(row.success ? 'success' : 'failed')}</strong> ${escapeHtml(row.trigger || 'manual')}<br><em>${escapeHtml(row.resultPreview || row.error || '')}</em></div>`).join('') || '<div>No runs yet.</div>';
    } catch (err) { if (out) out.innerHTML = `<div>${escapeHtml(err.message)}</div>`; }
  });
}

async function renderChannels(content, page) {
  const s = await mobileGatewayFetch('/api/channels/status');
  const tg = s.telegram || {};
  const dc = s.discord || {};
  const wa = s.whatsapp || {};
  content.innerHTML = `
    ${card('Channel Connection', `
      ${field('Channel', select('pm-channel-select', [
        { value: 'telegram', label: 'Telegram' },
        { value: 'discord', label: 'Discord' },
        { value: 'whatsapp', label: 'WhatsApp' },
      ], 'telegram'))}
      <div id="pm-channel-status-card"></div>
      <div id="pm-channel-form"></div>
      <div class="pm-row-buttons">
        <button class="pm-btn" id="pm-channel-test">${ICONS.refresh} Test</button>
        <button class="pm-btn primary" id="pm-channel-save">${ICONS.check} Save</button>
        <button class="pm-btn" id="pm-channel-send">${ICONS.send} Send Test</button>
      </div>
      <div id="pm-settings-live-status"></div>
    `, 'send', 'pm-card-strong')}
    ${card('Instructions', `<div id="pm-channel-guide" class="pm-card-body"></div>`, 'clipboard')}
  `;
  const renderCurrent = () => renderChannelForm(page, { telegram: tg, discord: dc, whatsapp: wa });
  page.querySelector('#pm-channel-select')?.addEventListener('change', renderCurrent);
  renderCurrent();
  page.querySelector('#pm-channel-save')?.addEventListener('click', async () => {
    const channel = val(page, 'pm-channel-select') || 'telegram';
    try {
      await mobileGatewayFetch('/api/channels/config', { method: 'POST', body: JSON.stringify({ channels: { [channel]: readMobileChannelPayload(page, channel) } }) });
      setSectionStatus(page, `${channel} settings saved.`, 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-channel-test')?.addEventListener('click', async () => {
    const channel = val(page, 'pm-channel-select') || 'telegram';
    try {
      const r = await mobileGatewayFetch(`/api/channels/test/${channel}`, { method: 'POST', body: JSON.stringify(readMobileChannelPayload(page, channel)) });
      setSectionStatus(page, r.success ? `${channel} connection test passed.` : (r.error || `${channel} test failed.`), r.success ? 'ok' : 'error');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-channel-send')?.addEventListener('click', async () => {
    const channel = val(page, 'pm-channel-select') || 'telegram';
    try {
      const r = await mobileGatewayFetch(`/api/channels/send-test/${channel}`, { method: 'POST', body: JSON.stringify(readMobileChannelPayload(page, channel)) });
      setSectionStatus(page, r.success ? `Test message sent via ${channel}.` : (r.error || 'Send test failed.'), r.success ? 'ok' : 'error');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}

function renderChannelForm(page, status) {
  const channel = val(page, 'pm-channel-select') || 'telegram';
  const cfg = status[channel] || {};
  const statusEl = page.querySelector('#pm-channel-status-card');
  const form = page.querySelector('#pm-channel-form');
  const guide = page.querySelector('#pm-channel-guide');
  if (statusEl) statusEl.innerHTML = `<div class="pm-settings-channel">
    <div><strong>${escapeHtml(channel[0].toUpperCase() + channel.slice(1))}</strong><span>${cfg.enabled ? 'Enabled' : 'Disabled'}${cfg.pollProblem ? ` · ${escapeHtml(cfg.pollProblem.summary)}` : cfg.connected ? ' · connected' : ''}</span></div>
    <span class="pm-pill ${cfg.enabled ? 'active' : 'gray'}">${cfg.enabled ? 'on' : 'off'}</span>
  </div>`;
  if (channel === 'telegram' && form) {
    form.innerHTML = `
      ${field('Bot Token', input('pm-ch-token', '', `type="password" placeholder="${cfg.hasToken ? '•••••••• (saved)' : '123456:ABC-DEF1234...'}"`))}
      ${field('Your Telegram User ID(s)', input('pm-ch-userids', (cfg.allowedUserIds || []).join(', '), 'placeholder="123456789, 987654321"'))}
      ${toggleRow('pm-ch-enabled', 'Enable Telegram channel', cfg.enabled === true)}
    `;
    if (guide) guide.innerHTML = 'Create a bot with BotFather, paste the token, add allowed user IDs, then Test, Save, and Send Test.';
  } else if (channel === 'discord' && form) {
    form.innerHTML = `
      ${field('Bot Token', input('pm-ch-token', '', `type="password" placeholder="${cfg.hasToken ? '•••••••• (saved)' : 'Discord bot token'}"`))}
      ${field('Application ID (optional)', input('pm-ch-appid', cfg.applicationId || ''))}
      ${field('Guild ID (optional)', input('pm-ch-guildid', cfg.guildId || ''))}
      ${field('Channel ID (for send-test)', input('pm-ch-channelid', cfg.channelId || ''))}
      ${field('Webhook URL (optional)', input('pm-ch-webhook', '', `type="password" placeholder="${cfg.hasWebhook ? '•••••••• (saved)' : 'https://discord.com/api/webhooks/...'}"`))}
      ${toggleRow('pm-ch-enabled', 'Enable Discord channel', cfg.enabled === true)}
    `;
    if (guide) guide.innerHTML = 'Create an app and bot in Discord Developer Portal, invite it to your server, then Test, Save, and Send Test.';
  } else if (form) {
    form.innerHTML = `
      ${field('Access Token', input('pm-ch-token', '', `type="password" placeholder="${cfg.hasAccessToken ? '•••••••• (saved)' : 'Meta access token'}"`))}
      ${field('Phone Number ID', input('pm-ch-phoneid', cfg.phoneNumberId || ''))}
      ${field('Business Account ID (optional)', input('pm-ch-baid', cfg.businessAccountId || ''))}
      ${field('Webhook Verify Token (optional)', input('pm-ch-verify', '', `type="password" placeholder="${cfg.verifyTokenSet ? '•••••••• (saved)' : 'Verify token'}"`))}
      ${field('Webhook Secret (optional)', input('pm-ch-secret', '', `type="password" placeholder="${cfg.webhookSecretSet ? '•••••••• (saved)' : 'Webhook secret'}"`))}
      ${field('Test Recipient (E.164)', input('pm-ch-recipient', cfg.testRecipient || '', 'placeholder="15551234567"'))}
      ${toggleRow('pm-ch-enabled', 'Enable WhatsApp channel', cfg.enabled === true)}
    `;
    if (guide) guide.innerHTML = 'Copy WhatsApp Cloud API credentials from Meta Developer dashboard, configure optional webhook fields, then Test, Save, and Send Test.';
  }
  wireToggles(page);
}

function readMobileChannelPayload(page, channel) {
  const enabled = boolValue(page, 'pm-ch-enabled');
  if (channel === 'telegram') {
    return { enabled, botToken: val(page, 'pm-ch-token'), allowedUserIds: arrFromCsv(val(page, 'pm-ch-userids')) };
  }
  if (channel === 'discord') {
    return {
      enabled,
      botToken: val(page, 'pm-ch-token'),
      applicationId: val(page, 'pm-ch-appid'),
      guildId: val(page, 'pm-ch-guildid'),
      channelId: val(page, 'pm-ch-channelid'),
      webhookUrl: val(page, 'pm-ch-webhook'),
    };
  }
  return {
    enabled,
    accessToken: val(page, 'pm-ch-token'),
    phoneNumberId: val(page, 'pm-ch-phoneid'),
    businessAccountId: val(page, 'pm-ch-baid'),
    verifyToken: val(page, 'pm-ch-verify'),
    webhookSecret: val(page, 'pm-ch-secret'),
    testRecipient: val(page, 'pm-ch-recipient'),
  };
}

async function renderIntegrations(content, page) {
  const [hooks, mcp, ext] = await Promise.all([
    mobileGatewayFetch('/api/settings/hooks').catch(() => null),
    mobileGatewayFetch('/api/mcp/servers').catch(() => ({ servers: [] })),
    mobileGatewayFetch('/api/extensions/catalog').catch(() => ({ items: [], extensions: [] })),
  ]);
  const servers = mcp.servers || [];
  // A grouped catalog must not prevent the MCP controls from rendering.
  const extensions = [ext.items, ext.extensions, ext.catalog, ext.catalog?.integrations].find(Array.isArray) ?? [];
  content.innerHTML = `
    ${card('Webhooks', `
      ${toggleRow('pm-hooks-enabled', 'Enabled', hooks?.hooks?.enabled || hooks?.enabled || false)}
      ${field('Secret Token', input('pm-hooks-token', hooks?.hooks?.token || hooks?.token || '', 'type="password" placeholder="Paste or generate a secret token"'))}
      ${field('Path', input('pm-hooks-path', hooks?.hooks?.path || hooks?.path || '/hooks/prometheus'))}
      <div class="pm-row-buttons">
        <button class="pm-btn" id="pm-generate-hooks">${ICONS.refresh} Generate</button>
        <button class="pm-btn" id="pm-test-hooks">${ICONS.refresh} Test</button>
        <button class="pm-btn primary" id="pm-save-hooks">${ICONS.check} Save</button>
      </div>
      <div id="pm-settings-live-status"></div>
    `, 'paperclip', 'pm-card-strong')}
    ${card('MCP Servers', `<div class="pm-settings-list">${servers.map((s, i) => `<div class="pm-settings-row">
      <span><strong>${escapeHtml(s.name || s.id)}</strong><em>${escapeHtml(s.status || 'disconnected')} · ${escapeHtml(String(s.toolCount || 0))} tools</em></span>
    </div>${field('Tool timeout (seconds)', input(`pm-mcp-timeout-${i}`, s.toolTimeoutSec ?? 120, 'type="number" min="1" max="3600" required'), 'Progress resets the timer.')}
    ${field('Startup timeout (s)', input(`pm-mcp-startup-${i}`, s.startupTimeoutSec ?? 60, 'type="number" min="5" max="600" required'), 'Stdio retries once with twice this time.')}`).join('') || '<div class="pm-card-body">No MCP servers configured.</div>'}</div>`, 'monitor')}
    ${card('Extensions', `<div class="pm-settings-chip-row">${extensions.slice(0, 20).map(e => `<span class="pm-pill gray">${escapeHtml(e.name || e.id || e.title || 'Extension')}</span>`).join('') || '<span class="pm-card-body">No extensions found.</span>'}</div>`, 'spark')}
  `;
  wireToggles(page);
  servers.forEach((server, i) => {
    function bindTimeout(id, key, fallback) {
      const control = page.querySelector(`#pm-mcp-${id}-${i}`);
      control.addEventListener('change', async () => {
        if (!control.reportValidity()) return;
        control.disabled = true;
        try {
          const value = control.valueAsNumber;
          const result = await mobileGatewayFetch('/api/mcp/servers', { method: 'POST', body: JSON.stringify({ id: server.id, [key]: value }) });
          if (!result.success) throw new Error(result.error || 'Could not save timeout');
          server[key] = value;
          setSectionStatus(page, 'Timeout saved.', 'ok');
        } catch (err) {
          control.value = server[key] ?? fallback;
          setSectionStatus(page, err.message, 'error');
        } finally { control.disabled = false; }
      });
    }
    bindTimeout('timeout', 'toolTimeoutSec', 120);
    bindTimeout('startup', 'startupTimeoutSec', 60);
  });
  page.querySelector('#pm-generate-hooks')?.addEventListener('click', () => {
    const arr = new Uint8Array(24);
    crypto.getRandomValues(arr);
    const token = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    const inp = page.querySelector('#pm-hooks-token');
    if (inp) { inp.value = token; inp.type = 'text'; }
  });
  page.querySelector('#pm-save-hooks')?.addEventListener('click', async () => {
    try {
      await mobileGatewayFetch('/api/settings/hooks', { method: 'POST', body: JSON.stringify({ enabled: boolValue(page, 'pm-hooks-enabled'), token: val(page, 'pm-hooks-token'), path: val(page, 'pm-hooks-path') }) });
      setSectionStatus(page, 'Webhook settings saved. Restart gateway to apply endpoint changes.', 'ok');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
  page.querySelector('#pm-test-hooks')?.addEventListener('click', async () => {
    try {
      const r = await mobileGatewayFetch('/api/settings/hooks/test', { method: 'POST', body: '{}' });
      setSectionStatus(page, r.success ? 'Webhook test sent.' : (r.error || 'Webhook test failed.'), r.success ? 'ok' : 'error');
    } catch (err) { setSectionStatus(page, err.message, 'error'); }
  });
}
