// Agents tab: list, form, model, instructions and run history.
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { isCredentialedModelProviderId } from '../../components/model-provider-credentials.js';
import { normalizeAgentVoiceProfile } from '../../components/agent-voice-picker.js';
import { effortOptions, validEffort, PERSISTENT_NOTE } from '../../reasoning-capabilities.js';
import { addProcessEntry } from './missions.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _withSettingsCache } from './settings-cache.js';
import { buildProviderPayload, refreshOpenAIModels } from './provider-models.js';
import { loadAgentHeartbeat } from './heartbeat.js';
import { getSelectOptionValues, uniqueStrings } from './provider-catalog.js';

let _settingsAgentsLoadedSelection = '';

function ensureAgentMdEditor() {
  if (window.agentMdEditor || typeof CodeMirror === 'undefined') return;
  const wrap = document.getElementById('agent-md-editor-wrap');
  if (!wrap) return;
  window.agentMdEditor = CodeMirror(wrap, {
    value: '',
    mode: 'markdown',
    lineNumbers: true,
    lineWrapping: true,
    tabSize: 2,
    indentWithTabs: false,
    theme: 'default',
  });
  window.agentMdEditor.setSize('100%', 240);
  // Refresh after paint so layout is correct when panel was hidden at init time
  setTimeout(() => { if (window.agentMdEditor) window.agentMdEditor.refresh(); }, 200);
}

function getAgentVoiceFromForm() {
  return normalizeAgentVoiceProfile({
    provider: document.getElementById('agent-edit-voice-provider')?.value,
    voice: document.getElementById('agent-edit-voice-voice')?.value,
    speed: document.getElementById('agent-edit-voice-speed')?.value,
  });
}

async function loadAgentVoiceOptions(preserveSelected = false) {
  const providerEl = document.getElementById('agent-edit-voice-provider');
  const voiceEl = document.getElementById('agent-edit-voice-voice');
  const statusEl = document.getElementById('agent-voice-status');
  if (!providerEl || !voiceEl) return;
  const provider = String(providerEl.value || '').trim();
  const previous = preserveSelected ? String(voiceEl.value || voiceEl.dataset.current || '').trim() : '';
  if (!provider) {
    voiceEl.disabled = true;
    voiceEl.innerHTML = '<option value="">use provider default</option>';
    if (statusEl) statusEl.textContent = 'Using the global voice settings for this agent.';
    return;
  }
  voiceEl.disabled = false;
  voiceEl.innerHTML = '<option value="">Loading...</option>';
  const fallbacks = {
    openai_realtime: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'],
    openai: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'],
    xai: ['eve', 'ara', 'rex', 'sal', 'leo'],
    browser: ['default'],
  };
  let voices = fallbacks[provider] || [];
  const options = Array.from(new Set([...voices, previous].filter(Boolean)));
  voiceEl.innerHTML = `<option value="">provider default</option>${options.map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('')}`;
  if (previous && options.includes(previous)) voiceEl.value = previous;
  if (statusEl) statusEl.textContent = provider === 'xai'
    ? 'xAI voice uses realtime audio. Image/video summaries can still use the configured vision fallback.'
    : '';
}

function setAgentVoiceForm(voice) {
  const profile = normalizeAgentVoiceProfile(voice || {});
  const providerEl = document.getElementById('agent-edit-voice-provider');
  const voiceEl = document.getElementById('agent-edit-voice-voice');
  const speedEl = document.getElementById('agent-edit-voice-speed');
  if (providerEl) providerEl.value = profile.provider || '';
  if (voiceEl) {
    voiceEl.dataset.current = profile.voice || '';
    voiceEl.innerHTML = profile.voice
      ? `<option value="${escHtml(profile.voice)}">${escHtml(profile.voice)}</option>`
      : '<option value="">use provider default</option>';
    voiceEl.value = profile.voice || '';
  }
  if (speedEl) speedEl.value = Number.isFinite(Number(profile.speed)) ? String(profile.speed) : '1';
  loadAgentVoiceOptions(true).catch(() => {});
}

function getAgentFromForm() {
  const maxStepsRaw = document.getElementById('agent-edit-max-steps').value;
  const maxSteps = Number(maxStepsRaw);
  const selected = findSelectedAgent();
  const workspaceValue = document.getElementById('agent-edit-workspace').value.trim();
  const isTeamScoped = !!selected?.teamId;
  const agent = {
    id: document.getElementById('agent-edit-id').value.trim(),
    name: document.getElementById('agent-edit-name').value.trim(),
    description: document.getElementById('agent-edit-description').value.trim(),
    model: (function() {
      const prov = (document.getElementById('agent-edit-provider')?.value || '').trim();
      const mdl  = (document.getElementById('agent-edit-model-select')?.value || '').trim();
      if (!prov && !mdl) return '';
      if (!prov) return mdl; // bare model, use global provider
      return mdl ? `${prov}/${mdl}` : ''; // must include model when provider is selected
    })(),
    reasoning_effort: (document.getElementById('agent-edit-reasoning')?.value || '').trim(),
    default: document.getElementById('agent-edit-id').value.trim() === 'main',
  };
  const voice = getAgentVoiceFromForm();
  if (!agent.reasoning_effort) delete agent.reasoning_effort;
  agent.voice = Object.keys(voice).length ? voice : null;
  if (workspaceValue && !isTeamScoped) agent.workspace = workspaceValue;
  if (Number.isFinite(maxSteps) && maxSteps > 0) agent.maxSteps = Math.floor(maxSteps);
  return agent;
}

function setAgentForm(agent) {
  const a = agent || {};
  document.getElementById('agent-edit-id').value = a.id || '';
  document.getElementById('agent-edit-name').value = a.name || '';
  document.getElementById('agent-edit-description').value = a.description || '';
  document.getElementById('agent-edit-workspace').value = a.workspaceDefault || a.teamWorkspacePath || a.workspace || '';
  // Parse "provider/model" back into the two-picker UI
  (function() {
    const raw = String(a.model || '').trim();
    const slashIdx = raw.indexOf('/');
    const hasProv = slashIdx > 0;
    const prov  = hasProv ? raw.slice(0, slashIdx) : '';
    const mdl   = hasProv ? raw.slice(slashIdx + 1) : raw;
    const canUseProvider = !prov || isCredentialedModelProviderId(prov);
    // A legacy/newly-created agent can store a bare model while the gateway
    // has already resolved its provider. Show that resolved provider in the
    // form so reasoning options are available and the next save persists the
    // full provider/model route.
    const effectiveProvider = String(a.effectiveModelProvider || '').trim();
    const selectedProv = canUseProvider ? (prov || (raw && effectiveProvider ? effectiveProvider : '')) : '';
    const selectedModel = canUseProvider ? mdl : '';
    const provSel = document.getElementById('agent-edit-provider');
    const mdlSel  = document.getElementById('agent-edit-model-select');
    if (provSel) provSel.value = selectedProv;
    if (mdlSel) {
      // Ensure the current model is in the list, then select it
      const existing = Array.from(mdlSel.options).map(o => o.value);
      if (selectedModel && !existing.includes(selectedModel)) {
        const opt = document.createElement('option');
        opt.value = selectedModel; opt.textContent = selectedModel;
        mdlSel.appendChild(opt);
      }
      mdlSel.value = selectedModel || '';
    }
    syncAgentReasoningControl(a.reasoning_effort || '');
  })();
  setAgentVoiceForm(a.voice || null);
  document.getElementById('agent-edit-max-steps').value = (a.maxSteps || '') + '';
  const defaultInput = document.getElementById('agent-edit-default');
  if (defaultInput) {
    defaultInput.checked = String(a.id || '') === 'main';
    defaultInput.disabled = true;
    defaultInput.title = String(a.id || '') === 'main'
      ? 'Main agent is always the default.'
      : 'Only the main agent can be the default.';
  }
  const modelStatus = document.getElementById('agent-model-status');
  if (modelStatus) {
    const source = String(a.effectiveModelSource || '').replace(/^agent_model_defaults\./, 'default: ');
    modelStatus.textContent = a.effectiveModel
      ? `Effective model: ${a.effectiveModel}${source ? ` (${source})` : ''}`
      : '';
  }
  // Reset team permission flags before async load
  document.getElementById('agent-edit-src-read-access').checked = false;
  document.getElementById('agent-edit-can-propose').checked = false;
  if (a.id) {
    fetch(`/api/agents/${encodeURIComponent(a.id)}/subagent-config`)
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          document.getElementById('agent-edit-src-read-access').checked = d.src_read_access === true;
          document.getElementById('agent-edit-can-propose').checked = d.can_propose === true;
        }
      })
      .catch(() => {});
  }
}

function renderAgentsList() {
  const el = document.getElementById('settings-agents-list');
  if (!el) return;
  const visibleAgents = window.agentsConfigList.filter(a => a.id !== 'main');
  if (!visibleAgents.length) {
    el.innerHTML = '<div style="color:var(--muted)">No subagents found.</div>';
    return;
  }

  // -- Categorise agents ------------------------------------------------------
  const mainAgent = window.agentsConfigList.find(a => a.id === 'main') || null;

  // Build agent lookup by id
  const agentById = {};
  for (const a of window.agentsConfigList) agentById[a.id] = a;

  // Build team groups directly from teamsData (source of truth for team membership).
  // This handles: managers, shared agents across multiple teams, and all edge cases.
  // teamsData is populated by refreshTeams() — load it now if empty.
  const teamsForGrouping = Array.isArray(teamsData) && teamsData.length > 0
    ? teamsData
    : [];

  // Track which agent IDs appear in at least one team (to identify solos)
  const agentIdsInTeams = new Set();

  // Build group entries: { teamId, teamName, teamEmoji, managerId, manager, members[] }
  const teamGroups = new Map();
  for (const t of teamsForGrouping) {
    const memberIds = Array.isArray(t.subagentIds) ? t.subagentIds : [];

    // Find manager — the manager orchestrates the team but is NOT in subagentIds[].
    // Detection order:
    //   1. t.managerId if explicitly set on team object
    //   2. Agent with isTeamManager=true whose teamId matches this team (set by API)
    //   3. Agent with isTeamManager=true whose id ends in '_manager' and name/id loosely matches team
    //   4. Fallback: any agent whose id is exactly '<keyword>_manager' for a keyword in team name/id
    const teamKeyword = t.id.replace(/^team_/, '').replace(/_[a-z0-9]{4,}$/, '').split('_')[0];
    const detectedManagerId = t.managerAgentId || t.managerId ||
      window.agentsConfigList.find(a => a.isTeamManager && a.teamId === t.id)?.id ||
      window.agentsConfigList.find(a => a.isTeamManager && a.id.endsWith('_manager') && a.id.includes(teamKeyword))?.id ||
      window.agentsConfigList.find(a => a.id === `${teamKeyword}_manager`)?.id ||
      null;
    const managerId = detectedManagerId === 'main' ? null : detectedManagerId;

    const allIds = memberIds.filter(id => id !== 'main');
    if (managerId && !allIds.includes(managerId)) allIds.unshift(managerId);
    allIds.forEach(id => agentIdsInTeams.add(id));

    const members = allIds
      .map(id => agentById[id])
      .filter(Boolean);

    // Sort: manager first, then rest
    members.sort((a, b) => {
      const aIsManager = a.isTeamManager || a.id === managerId;
      const bIsManager = b.isTeamManager || b.id === managerId;
      if (aIsManager && !bIsManager) return -1;
      if (!aIsManager && bIsManager) return 1;
      return 0;
    });

    teamGroups.set(t.id, {
      teamId: t.id,
      teamName: t.name || t.id,
      teamEmoji: t.emoji || '\uD83C\uDFE0',
      managerId,
      members,
    });
  }

  // Also sweep agentsConfigList for agents the API tagged with teamId but whose team
  // wasn't in the teams array (edge case — keeps things consistent)
  for (const a of window.agentsConfigList) {
    if (!a.teamId || a.id === mainAgent?.id || agentIdsInTeams.has(a.id)) continue;
    agentIdsInTeams.add(a.id);
    if (!teamGroups.has(a.teamId)) {
      teamGroups.set(a.teamId, {
        teamId: a.teamId,
        teamName: a.teamName || a.teamId,
        teamEmoji: a.teamEmoji || '\uD83C\uDFE0',
        managerId: null,
        members: [],
      });
    }
    teamGroups.get(a.teamId).members.push(a);
  }

  // Solo agents — in agentsConfigList but not in any team and not main
  const soloAgents = window.agentsConfigList.filter(a =>
    a.id !== mainAgent?.id &&
    !agentIdsInTeams.has(a.id) &&
    !a.teamId
  );

  // -- Card renderer ---------------------------------------------------------
  function renderCard(a, indent = false) {
    const selected = a.id === window.selectedAgentId;
    const lastRun = a.lastRun?.finishedAt ? new Date(a.lastRun.finishedAt).toLocaleString() : 'never';
    const heartbeat = a.lastHeartbeatAt ? new Date(a.lastHeartbeatAt).toLocaleString() : 'never';
    const defaultBadge = isMainAgentEntry(a) ? '<span style="font-size:10px;padding:2px 5px;border-radius:999px;background:color-mix(in srgb, var(--brand) 14%, transparent);color:var(--brand);border:1px solid color-mix(in srgb, var(--brand) 30%, transparent)">default</span>' : '';
    const dynamicBadge = a.subagentType === 'dynamic' ? '<span style="font-size:10px;padding:2px 5px;border-radius:999px;background:color-mix(in srgb, #22c55e 12%, transparent);color:#4ade80;border:none">dynamic</span>' : '';
    const managerBadge = a.isTeamManager ? '<span style="font-size:10px;padding:2px 5px;border-radius:999px;background:color-mix(in srgb, #f5b544 12%, transparent);color:#f5c46b;border:none">manager</span>' : '';
    const modelSource = String(a.effectiveModelSource || '').replace(/^agent_model_defaults\./, 'default: ');
    const modelLine = a.effectiveModel
      ? `<div style="margin-top:2px;font-family:'IBM Plex Mono',monospace;font-size:10px;color:var(--muted)">model: ${escHtml(a.effectiveModel)}${modelSource ? ` <span style="font-family:inherit;color:var(--muted)">(${escHtml(modelSource)})</span>` : ''}</div>`
      : '';
    const indentStyle = indent ? 'margin-left:14px;width:calc(100% - 14px)' : 'width:100%';
    const borderColor = selected ? '#bdd3f6' : 'var(--line)';
    const bg = selected ? '#f5f9ff' : 'var(--panel-2,#fff)';
    return `
      <button onclick="selectAgent('${escHtml(a.id)}')" style="text-align:left;border:1px solid ${borderColor};border-radius:9px;padding:8px 10px;background:${bg};cursor:pointer;${indentStyle};box-sizing:border-box">
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
          <span style="font-weight:700;font-size:13px;color:var(--text)">${escHtml(a.name || a.id)}</span>
          ${defaultBadge}${dynamicBadge}${managerBadge}
        </div>
        <div style="margin-top:3px;font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--muted)">${escHtml(a.id)}</div>
        ${modelLine}
        <div style="margin-top:2px;font-size:11px;color:var(--muted)">last run: ${escHtml(lastRun)} &nbsp;·&nbsp; heartbeat: ${escHtml(heartbeat)}</div>
      </button>
    `;
  }

  // -- Section label ----------------------------------------------------------
  function sectionLabel(text) {
    return `<div style="margin-top:14px;margin-bottom:5px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:var(--muted);padding:0 2px">${text}</div>`;
  }

  let html = '';

  // 1. Team sections — one block per team
  for (const [, g] of teamGroups) {
    const count = g.members.length;
    if (count === 0) continue;
    html += sectionLabel(`${g.teamEmoji} ${escHtml(g.teamName)} &nbsp;<span style="font-weight:400;font-size:9px">${count} member${count !== 1 ? 's' : ''}</span>`);
    html += g.members.map(a => renderCard(a)).join('');
  }

  // 2. Solo agents — any agent not main and not in a team
  if (soloAgents.length > 0) {
    html += sectionLabel(`Other Agents (${soloAgents.length})`);
    html += soloAgents.map(a => renderCard(a)).join('');
  }

  el.innerHTML = html;
}

function findSelectedAgent() {
  return window.agentsConfigList.find(a => a.id === window.selectedAgentId) || null;
}

function isMainAgentEntry(agent) {
  return String(agent?.id || '') === 'main';
}

function agentFormNew() {
  window.selectedAgentId = '';
  setAgentForm({
    id: '',
    name: '',
    description: '',
    workspace: '',
    model: '',
    maxSteps: '',
    default: false,
  });
  if (window.agentMdEditor) window.agentMdEditor.setValue('');
  const mdPath = document.getElementById('agent-md-path');
  if (mdPath) mdPath.textContent = 'Select or save an agent to load AGENT.md';
  const resultEl = document.getElementById('agent-spawn-result');
  if (resultEl) resultEl.textContent = '';
  renderAgentsList();
}

async function selectAgent(id) {
  if (String(id || '') === 'main') {
    id = window.agentsConfigList.find(a => a.id !== 'main')?.id || '';
    if (!id) {
      window.selectedAgentId = '';
      agentFormNew();
      return;
    }
  }
  const previous = window.selectedAgentId;
  window.selectedAgentId = id;
  const selected = findSelectedAgent();
  setAgentForm(selected);
  const deleteBtn = document.getElementById('agent-delete-btn');
  if (deleteBtn) {
    const isProtected = isMainAgentEntry(selected);
    deleteBtn.disabled = isProtected;
    deleteBtn.title = isProtected ? 'Cannot delete the main agent' : '';
    deleteBtn.style.opacity = isProtected ? '0.4' : '1';
    deleteBtn.style.cursor = isProtected ? 'not-allowed' : 'pointer';
  }
  renderAgentsList();
  if (selected) {
    const shouldReloadSelection = id !== previous || id !== _settingsAgentsLoadedSelection;
    if (shouldReloadSelection) {
      _settingsAgentsLoadedSelection = '';
    }
    await loadAgentDetailsForCurrentSelection(shouldReloadSelection);
  }
}

function updateAgentDeleteProtection(selected) {
  const deleteBtn = document.getElementById('agent-delete-btn');
  if (!deleteBtn) return;
  const isProtected = isMainAgentEntry(selected);
  deleteBtn.disabled = isProtected;
  deleteBtn.title = isProtected ? 'Cannot delete the main agent' : '';
  deleteBtn.style.opacity = isProtected ? '0.4' : '1';
  deleteBtn.style.cursor = isProtected ? 'not-allowed' : 'pointer';
}

async function loadAgentDetailsForCurrentSelection(force = false) {
  if (!window.selectedAgentId) return;
  if (!force && _settingsAgentsLoadedSelection === window.selectedAgentId) return;
  _settingsAgentsLoadedSelection = window.selectedAgentId;

  ensureAgentMdEditor();
  if (window.agentMdEditor) {
    window.agentMdEditor.setValue('');
    window.agentMdEditor.refresh();
  }
  const provEl = document.getElementById('agent-edit-provider');
  if (provEl && provEl.value) loadAgentModelOptions(true).catch(() => {});
  await Promise.all([
    loadSelectedAgentMd().catch(() => {}),
    loadAgentRunHistory().catch(() => {}),
    isSelectedMainAgent() ? Promise.resolve() : loadAgentHeartbeat().catch(() => {}),
  ]);
}

// --- Agent model picker ------------------------------------------------------

function syncAgentReasoningControl(selectedValue) {
  const provider = document.getElementById('agent-edit-provider')?.value?.trim() || '';
  const model = document.getElementById('agent-edit-model-select')?.value?.trim() || '';
  const select = document.getElementById('agent-edit-reasoning');
  if (!select) return;
  const current = selectedValue !== undefined ? String(selectedValue || '') : String(select.value || '');
  const options = provider && model ? effortOptions(provider, model, true) : [''];
  select.innerHTML = options.map((effort) => `<option value="${escHtml(effort)}">${escHtml(effort === 'persistent' ? `Persistent ∞: ${PERSISTENT_NOTE}` : effort || 'provider default')}</option>`).join('');
  select.disabled = !provider || !model || options.length <= 1;
  select.value = current && validEffort(provider, model, current) ? current : '';
}

/**
 * Called when the provider dropdown changes — clears model list and kicks off a fetch.
 */
async function onAgentProviderChange() {
  const provSel = document.getElementById('agent-edit-provider');
  const mdlSel  = document.getElementById('agent-edit-model-select');
  const status  = document.getElementById('agent-model-status');
  if (!provSel || !mdlSel) return;
  const prov = provSel.value;
  if (!prov) {
    mdlSel.innerHTML = '<option value="">— use effective default —</option>';
    if (status) status.textContent = '';
    syncAgentReasoningControl();
    return;
  }
  mdlSel.innerHTML = '<option value="">Loading…</option>';
  if (status) status.textContent = 'Fetching models…';
  await loadAgentModelOptions();
}

/**
 * Fetches models for the currently selected provider and populates the model dropdown.
 * Re-uses the same provider payload + /api/models/test logic as the primary model picker.
 */
async function loadAgentModelOptions(preserveSelected = false) {
  const provSel = document.getElementById('agent-edit-provider');
  const mdlSel  = document.getElementById('agent-edit-model-select');
  const status  = document.getElementById('agent-model-status');
  if (!provSel || !mdlSel) return;

  const provider = provSel.value;
  if (!provider) {
    mdlSel.innerHTML = '<option value="">— use effective default —</option>';
    if (status) status.textContent = '';
    return;
  }

  const prevValue = preserveSelected ? mdlSel.value : '';
  if (status) status.textContent = 'Fetching models…';

  // Static fallback model lists per provider (used when live fetch returns nothing)
  const STATIC_MODEL_FALLBACKS = {
    openai:       ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-pro', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-pro', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat-latest', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini', 'o3', 'o1'],
    openai_codex: ['chatgpt', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-codex', 'gpt-5.4-codex-mini', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.3', 'gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.1-codex', 'gpt-5.1'],
    anthropic:    ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
    perplexity: ['sonar-pro', 'sonar', 'sonar-reasoning-pro', 'sonar-reasoning', 'sonar-deep-research'],
    gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
  };

  try {
    let models = [];

    if (provider === 'openai') {
      // Reuse already-fetched openai model list from settings if available
      models = getSelectOptionValues('settings-openai-model');
      if (!models.length) {
        try { await refreshOpenAIModels(true); } catch {}
        models = getSelectOptionValues('settings-openai-model');
      }
      if (!models.length) models = [...(STATIC_MODEL_FALLBACKS.openai)];
    } else if (provider === 'openai_codex') {
      models = getSelectOptionValues('settings-codex-model');
      if (!models.length) models = [...(STATIC_MODEL_FALLBACKS.openai_codex)];
    } else if (provider === 'anthropic') {
      models = getSelectOptionValues('settings-anthropic-model');
      if (!models.length) models = [...(STATIC_MODEL_FALLBACKS.anthropic)];
    } else if (provider === 'perplexity') {
      models = getSelectOptionValues('settings-perplexity-model');
      if (!models.length) models = [...(STATIC_MODEL_FALLBACKS.perplexity)];
    } else if (provider === 'gemini') {
      models = getSelectOptionValues('settings-gemini-model');
      if (!models.length) models = [...(STATIC_MODEL_FALLBACKS.gemini)];
    } else {
      // ollama / llama_cpp / lm_studio — query the live endpoint
      const llm = buildProviderPayload();
      llm.provider = provider;
      const data = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ llm }) });
      models = (data?.models || []).map(m => typeof m === 'string' ? m : (m.name || String(m)));
    }

    // Merge static defaults so there's always something to pick from
    models = uniqueStrings([...(STATIC_MODEL_FALLBACKS[provider] || []), ...models]);

    if (!models.length) {
      mdlSel.innerHTML = '<option value="">— no models found —</option>';
      if (status) status.textContent = 'No models detected. Is the provider running / configured?';
      return;
    }

    mdlSel.innerHTML = models.map(m => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
    // Restore previously selected value if it's still in the list
    if (prevValue && models.includes(prevValue)) mdlSel.value = prevValue;
    else mdlSel.value = models[0];

    if (status) status.textContent = `${models.length} model(s) available`;
    syncAgentReasoningControl();
  } catch (err) {
    mdlSel.innerHTML = '<option value="">— fetch failed —</option>';
    if (status) status.textContent = `Error: ${err.message}`;
    syncAgentReasoningControl();
  }
}

// ---- openAgentSettings: jump to Settings > Agents and select a specific agent ----
function openAgentSettings(agentId) {
  if (!agentId) return;
  // Open settings modal
  const settingsModal = document.getElementById('settings-modal');
  if (settingsModal) settingsModal.style.display = 'flex';
  // Switch to Agents tab
  const agentsTab = document.querySelector('[onclick*="setSettingsTab"]');
  // Try to click the agents tab directly
  const allTabs = document.querySelectorAll('[data-tab], [onclick]');
  for (const t of allTabs) {
    const oc = t.getAttribute('onclick') || '';
    if (oc.includes('setSettingsTab') && oc.includes('agents')) {
      t.click();
      break;
    }
  }
  // Load agents tab and select the agent
  loadAgentsTab().then(() => {
    const agent = window.agentsConfigList.find(a => a.id === agentId);
    if (agent) {
      _settingsAgentsLoadedSelection = '';
      selectAgent(agent.id).catch(() => {});
    }
    // Scroll the agent into view in the list
    setTimeout(() => {
      const btn = document.querySelector(`[onclick*="selectAgent('${agentId}')"]`);
      if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 150);
  });
}

export async function loadAgentsTab() {
  ensureAgentMdEditor();
  // Ensure teams are loaded so renderAgentsList can group agents by team correctly.
  // NOTE: We fetch teams data directly here instead of calling refreshTeams() to
  // avoid triggering renderTeamsCanvas() as a side-effect, which would make the
  // teams-view canvas appear while the Settings modal is open.
  if (!Array.isArray(window.teamsData) || window.teamsData.length === 0) {
    try {
      const _td = await api('/api/teams', { timeoutMs: 5000 });
      window.teamsData = (_td.teams || []);
    } catch {}
  }

  const applyAgentsPayload = (data = {}) => {
    window.agentsConfigList = Array.isArray(data?.agents) ? data.agents : [];
    const visibleDefaultAgent = window.agentsConfigList.find(a => a.id !== 'main' && a.default === true)?.id;
    const requestedDefaultAgent = data?.defaultAgentId && data.defaultAgentId !== 'main'
      ? data.defaultAgentId
      : '';
    const defaultAgentId = requestedDefaultAgent
      || visibleDefaultAgent
      || window.agentsConfigList.find(a => a.id !== 'main')?.id || '';
    if (!window.selectedAgentId || window.selectedAgentId === 'main' || !window.agentsConfigList.some(a => a.id === window.selectedAgentId)) {
      window.selectedAgentId = defaultAgentId;
    }
    renderAgentsList();
    const selected = findSelectedAgent();
    setAgentForm(selected);
    updateAgentDeleteProtection(selected);
    if (selected) {
      loadAgentDetailsForCurrentSelection(selected.id !== _settingsAgentsLoadedSelection);
    } else {
      agentFormNew();
      _settingsAgentsLoadedSelection = '';
    }
  };

  const cached = _withSettingsCache({
    key: 'settings-agents',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.agents,
    fetcher: () => api('/api/agents', { timeoutMs: 8000 }),
  });
  if (cached.value) {
    applyAgentsPayload(cached.value);
    if (cached.refreshPromise) {
      cached.refreshPromise.then((fresh) => { if (fresh) applyAgentsPayload(fresh); }).catch(() => {});
    }
    return;
  }
  try {
    const data = await cached.refreshPromise;
    applyAgentsPayload(data || {});
  } catch (err) {
    addProcessEntry('error', `Failed to load agents: ${err.message}`);
  }
}

async function saveAgentFromForm() {
  const agent = getAgentFromForm();
  if (!agent.id) {
    alert('Agent ID is required');
    return;
  }
  if (!agent.name) {
    alert('Agent name is required');
    return;
  }
  try {
    const exists = window.agentsConfigList.some(a => a.id === agent.id);
    const endpoint = exists ? `/api/agents/${encodeURIComponent(agent.id)}` : '/api/agents';
    const method = exists ? 'PUT' : 'POST';
    const data = await api(endpoint, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent }),
    });
    if (!data?.success) throw new Error(data?.error || 'save failed');
    window.selectedAgentId = data?.agent?.id || agent.id;
    // Persist team permission flags to workspace config.json
    const srcReadAccess = document.getElementById('agent-edit-src-read-access')?.checked === true;
    const canPropose = document.getElementById('agent-edit-can-propose')?.checked === true;
    await fetch(`/api/agents/${encodeURIComponent(window.selectedAgentId)}/subagent-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ src_read_access: srcReadAccess, can_propose: canPropose }),
    }).catch(() => {});
    addProcessEntry('info', `Agent "${window.selectedAgentId}" saved.`);
    await loadAgentsTab();
  } catch (err) {
    alert(`Failed to save agent: ${err.message}`);
  }
}

async function deleteSelectedAgent() {
  if (!window.selectedAgentId) return;
  // Guard: main agent is protected
  const current = window.agentsConfigList.find(a => a.id === window.selectedAgentId);
  if (isMainAgentEntry(current)) {
    alert('The main agent cannot be deleted.');
    return;
  }
  if (!confirm(`Delete agent "${window.selectedAgentId}"?`)) return;
  try {
    await api(`/api/agents/${encodeURIComponent(window.selectedAgentId)}`, { method: 'DELETE' });
    addProcessEntry('info', `Agent "${window.selectedAgentId}" deleted.`);
    window.selectedAgentId = '';
    await loadAgentsTab();
  } catch (err) {
    alert(`Failed to delete agent: ${err.message}`);
  }
}

function isSelectedAgentTeamMember() {
  const a = findSelectedAgent();
  return !!(a?.isTeamMember);
}

function isSelectedMainAgent() {
  const a = findSelectedAgent();
  return String(a?.id || '') === 'main';
}

function applyAgentEditorLayout() {
  const isMain = isSelectedMainAgent();
  const promptCard = document.getElementById('agent-prompt-card');
  const heartbeatCard = document.getElementById('agent-heartbeat-card');
  const titleEl = document.getElementById('agent-md-editor-title');
  const saveBtn = document.getElementById('agent-md-save-btn');
  const noteEl = document.getElementById('agent-md-team-note');
  const badgeEl = document.getElementById('agent-md-team-badge');

  // Show heartbeat card for non-main subagents; hide for main agent
  if (heartbeatCard) heartbeatCard.style.display = isMain ? 'none' : '';
  if (promptCard) promptCard.style.order = '1';

  if (isMain) {
    if (promptCard) promptCard.style.display = 'none';
    if (titleEl) titleEl.textContent = 'AGENT.md (CodeMirror)';
    if (saveBtn) saveBtn.textContent = 'Save AGENT.md';
    if (noteEl) noteEl.style.display = 'none';
    if (badgeEl) badgeEl.style.display = 'none';
  } else {
    if (promptCard) promptCard.style.display = '';
    if (titleEl) titleEl.textContent = 'AGENT.md (CodeMirror)';
    if (saveBtn) saveBtn.textContent = 'Save AGENT.md';
    if (noteEl) {
      noteEl.style.display = 'block';
      noteEl.innerHTML = 'This subagent identity and operating prompt comes from <strong>AGENT.md</strong>. Recurring work is configured from Scheduled Tasks by assigning this subagent.';
    }
    if (badgeEl) badgeEl.style.display = 'inline-flex';
  }
}

async function loadSelectedAgentMd() {
  ensureAgentMdEditor();
  if (!window.selectedAgentId || !window.agentMdEditor) return;

  applyAgentEditorLayout();

  if (isSelectedMainAgent()) {
    window.agentMdEditor.setValue('');
    const pathEl = document.getElementById('agent-md-path');
    if (pathEl) pathEl.textContent = '';
    return;
  }

  const endpoint = 'agent-md';
  const label = 'AGENT.md (CodeMirror)';
  const saveLabel = 'Save AGENT.md';

  // Update UI labels
  const titleEl = document.getElementById('agent-md-editor-title');
  const badgeEl = document.getElementById('agent-md-team-badge');
  const noteEl = document.getElementById('agent-md-team-note');
  const saveBtn = document.getElementById('agent-md-save-btn');
  if (titleEl) titleEl.textContent = label;
  if (badgeEl) badgeEl.style.display = 'inline-flex';
  if (noteEl) noteEl.style.display = 'block';
  if (saveBtn) saveBtn.textContent = saveLabel;

  try {
    const data = await api(`/api/agents/${encodeURIComponent(window.selectedAgentId)}/${endpoint}`);
    window.agentMdEditor.setValue(data?.content || '');
    const pathEl = document.getElementById('agent-md-path');
    if (pathEl) pathEl.textContent = data?.path || '';
  } catch (err) {
    addProcessEntry('error', `Failed to load ${endpoint}: ${err.message}`);
  }
}

async function saveSelectedAgentMd() {
  if (!window.selectedAgentId || !window.agentMdEditor) return;
  if (isSelectedMainAgent()) return;
  const endpoint = 'agent-md';
  const label = 'AGENT.md';
  try {
    const content = window.agentMdEditor.getValue();
    await api(`/api/agents/${encodeURIComponent(window.selectedAgentId)}/${endpoint}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    addProcessEntry('final', `Saved ${label} for "${window.selectedAgentId}".`);
  } catch (err) {
    alert(`Failed to save ${label}: ${err.message}`);
  }
}

async function runSelectedAgentOnce() {
  if (!window.selectedAgentId) return;
  const task = (document.getElementById('agent-spawn-task').value || '').trim();
  if (!task) {
    alert('Provide a task first.');
    return;
  }
  const out = document.getElementById('agent-spawn-result');
  if (out) out.textContent = 'Running...';
  try {
    const data = await api(`/api/agents/${encodeURIComponent(window.selectedAgentId)}/spawn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task }),
    });
    const result = data?.result || {};
    if (out) {
      const head = result.success ? `Success (${result.durationMs || 0}ms)` : `Failed: ${result.error || 'unknown error'}`;
      out.textContent = `${head}\n\n${String(result.result || '').slice(0, 2500)}`;
    }
    await loadAgentsTab();
  } catch (err) {
    if (out) out.textContent = `Run failed: ${err.message}`;
  }
}

async function loadAgentRunHistory() {
  const el = document.getElementById('agent-run-history');
  if (!el) return;
  if (!window.selectedAgentId) { el.innerHTML = ''; return; }
  try {
    const data = await api(`/api/agents/history?agentId=${encodeURIComponent(window.selectedAgentId)}&limit=12`);
    const rows = Array.isArray(data?.history) ? data.history : [];
    if (!rows.length) {
      el.innerHTML = '<div style="color:var(--muted)">No runs yet.</div>';
      return;
    }
    el.innerHTML = rows.map((r) => {
      const color = r.success ? '#1a6e35' : '#9c1a1a';
      const when = new Date(r.finishedAt || r.startedAt || Date.now()).toLocaleString();
      const label = `${r.trigger || 'manual'} • ${r.durationMs || 0}ms`;
      const preview = String(r.resultPreview || r.error || '').slice(0, 140);
      return `<div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:8px;padding:6px 8px">
        <div style="display:flex;justify-content:space-between;gap:8px">
          <span style="font-weight:700;color:${color}">${r.success ? 'success' : 'failed'}</span>
          <span style="font-size:11px;color:var(--muted)">${escHtml(when)}</span>
        </div>
        <div style="font-size:11px;color:var(--muted)">${escHtml(label)}</div>
        <div style="font-size:11px;color:var(--text);margin-top:2px">${escHtml(preview)}</div>
      </div>`;
    }).join('');
  } catch (err) {
    el.innerHTML = `<div style="color:#f87171">Failed to load history: ${escHtml(err.message)}</div>`;
  }
}
window.agentFormNew = agentFormNew;
window.deleteSelectedAgent = deleteSelectedAgent;
window.ensureAgentMdEditor = ensureAgentMdEditor;
window.findSelectedAgent = findSelectedAgent;
window.getAgentFromForm = getAgentFromForm;
window.syncAgentReasoningControl = syncAgentReasoningControl;
window.isSelectedAgentTeamMember = isSelectedAgentTeamMember;
window.loadAgentModelOptions = loadAgentModelOptions;
window.loadAgentVoiceOptions = loadAgentVoiceOptions;
window.loadAgentRunHistory = loadAgentRunHistory;
window.loadAgentsTab = loadAgentsTab;
window.loadSelectedAgentMd = loadSelectedAgentMd;
window.onAgentProviderChange = onAgentProviderChange;
window.openAgentSettings = openAgentSettings;
window.renderAgentsList = renderAgentsList;
window.runSelectedAgentOnce = runSelectedAgentOnce;
window.saveAgentFromForm = saveAgentFromForm;
window.saveSelectedAgentMd = saveSelectedAgentMd;
window.selectAgent = selectAgent;
window.setAgentForm = setAgentForm;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setSettingsAgentsLoadedSelection(value) { return (_settingsAgentsLoadedSelection = value); }
