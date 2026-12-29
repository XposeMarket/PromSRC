// Background agents in the desktop chat timeline: one row per spawn or follow-up.
import { escHtml } from '../../../utils.js';
import { agentModelLabel, renderProviderLogo } from '../../../components/provider-logo.js';
import { findBackgroundAgentWork, resolveBackgroundAgentIdentity } from '../../../background-agent-work.js';
import { agentDurationLabel, agentSpawnFromEntry, agentSpawnState } from '../../../features/chat/core/background-agent-spawn.js';
import { loadSourceRuns, sourceRunSnapshot } from '../sources/source-panel.js';
import { openBackgroundAgentDetail } from './detail.js';
import { ensureBackgroundSpawnDockMap } from './lanes.js';

// Trace group IDs repeat across panes. Each mounted row owns its bounded display data.
function rowSpawn(row) {
  try { return JSON.parse(row?.dataset.agentSpawn || 'null'); } catch { return null; }
}
let syncQueued = false;
let ticker = null;

function rowRecords({ rootId, executionId }) {
  const run = (id) => sourceRunSnapshot.records.find((record) => record.id === id) || null;
  return {
    lane: ensureBackgroundSpawnDockMap().get(rootId) || null,
    work: rootId ? findBackgroundAgentWork(rootId) : null,
    run: executionId ? run(executionId) : null,
    root: rootId ? run(rootId) : null,
  };
}

function rowHtml(rowId, spawn) {
  const records = rowRecords(spawn);
  const { lane, work, run, root } = records;
  const pick = (key) => run?.[key] || lane?.[key] || work?.[key] || root?.[key] || '';
  const state = agentSpawnState(spawn, records);
  const provider = pick('providerId') || spawn.provider;
  const model = pick('model') || spawn.model;
  const name = spawn.rootId
    ? resolveBackgroundAgentIdentity(spawn.rootId, { existingName: root?.agentName || lane?.agentName || work?.agentName }).name
    : 'Agent';
  const label = state.label || (spawn.streaming && !spawn.executionId ? 'Starting' : '');
  const title = [agentModelLabel({ providerId: provider, model, reasoningEffort: pick('reasoningEffort') || spawn.reasoningEffort }), spawn.prompt.slice(0, 400)];
  return `<div class="live-turn-tool-group live-turn-agent-group" data-agent-spawn="${escHtml(JSON.stringify(spawn))}" data-agent-state="${state.key}" data-live-trace-group="${escHtml(rowId)}">
    <button type="button" class="live-turn-tool-summary live-turn-agent-row" onclick="openAgentRow(this)" title="${escHtml(title.filter(Boolean).join('\n'))}"${lane || work || run || root ? '' : ' disabled'}>
      <span class="live-turn-tool-icon" aria-hidden="true">${renderProviderLogo(provider, model, 'live-turn-agent-logo')}</span>
      <strong>${escHtml(name)}</strong>
      <span class="live-turn-agent-prompt">- ${escHtml(spawn.prompt.slice(0, 220))}</span>
      <span class="live-turn-tool-chevron" aria-hidden="true">â€º</span>
      <em>${escHtml([label, agentDurationLabel(state.ms)].filter(Boolean).join(' '))}</em>
    </button>
  </div>`;
}

export function renderAgentRow(group, { streaming = false } = {}) {
  const spawn = { ...agentSpawnFromEntry(group.entries[group.entries.length - 1]), streaming };
  spawn.prompt = spawn.prompt.slice(0, 400);
  scheduleAgentRowSync();
  return rowHtml(group.id, spawn);
}

function patchNode(current, next) {
  for (const { name } of [...current.attributes]) if (!next.hasAttribute(name)) current.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (current.getAttribute(name) !== value) current.setAttribute(name, value);
}

// Update a row in place: a ticking clock must not drop keyboard focus or a click.
export function patchAgentRow(current, next) {
  const button = current.firstElementChild;
  const nextButton = next.firstElementChild;
  patchNode(current, next);
  patchNode(button, nextButton);
  [...nextButton.children].forEach((child, index) => {
    if (button.children[index].innerHTML !== child.innerHTML) button.children[index].innerHTML = child.innerHTML;
  });
  return true;
}

export function syncAgentRows() {
  if (document.hidden) return;
  const sid = window.activeChatSessionId;
  let running = false;
  let ask = false;
  document.querySelectorAll('.live-turn-agent-group:is([data-agent-state="running"], [data-agent-state="unknown"])').forEach((row) => {
    const spawn = rowSpawn(row);
    if (!spawn) return;
    const template = document.createElement('template');
    template.innerHTML = rowHtml(row.dataset.liveTraceGroup, spawn);
    patchAgentRow(row, template.content.firstElementChild);
    if (row.dataset.agentState === 'running') running = true;
    // No live stream to hear the end from, or a chat the gateway was not asked about yet.
    if (spawn.executionId && ['running', 'unknown'].includes(row.dataset.agentState)
      && (sourceRunSnapshot.sid !== sid || !ensureBackgroundSpawnDockMap().has(spawn.rootId))) ask = true;
  });
  if (running && !ticker) ticker = setInterval(syncAgentRows, 1000);
  else if (!running && ticker) { clearInterval(ticker); ticker = null; }
  if (ask) void loadSourceRuns(sid);
}

export function scheduleAgentRowSync() {
  if (syncQueued) return;
  syncQueued = true;
  setTimeout(() => { syncQueued = false; syncAgentRows(); }, 0);
}

window.openAgentRow = (button) => {
  const spawn = rowSpawn(button.parentElement);
  if (!spawn) return;
  const { lane, work, run, root } = rowRecords(spawn);
  openBackgroundAgentDetail(spawn.rootId, (lane || work || run || root)?.sessionId || window.activeChatSessionId);
};
document.addEventListener('visibilitychange', scheduleAgentRowSync);
