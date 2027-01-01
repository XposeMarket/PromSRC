import { taskHeaderIndicator } from '../features/tasks/task-header-indicator.js';
import { mergeTaskHistory, syncTaskFilters } from '../features/tasks/task-filters.js';
import { renderContentReview } from '../components/ContentReview.js';
import { sendsChat } from '../features/chat/composer-keys.js';

import { turnHost, mountTurn, retainTurn } from '../features/tasks/task-turn-view.js';
import { renderTaskEvidence, rememberTaskTools } from '../features/tasks/task-detail-render.js';
import { preserveRequestCards } from '../features/tasks/preserve-request-cards.js';

/**
 * TasksPage.js — F3d Extract
 *
 * Background Tasks (Kanban) page + Error Response Panel.
 *
 * BGT Functions: bgtNormalizeStatus, refreshBgTasks, renderBgTasks,
 *   bgtCardHTML, openBgtPanel, closeBgtPanel, bgtRefreshOpenPanel,
 *   bgtPauseResume, bgtSendReply, bgtChatSend, bgtDeleteTask,
 *   toggleEvidenceBus, loadEvidenceBusEntries, appendEvidenceBusEntry,
 *   updateManagerStatusBar
 *
 * Error Response Functions: _getOrCreateErrorBackdrop, showErrorResponsePanel,
 *   selectErrorOption, closeErrorResponse, submitErrorResponse,
 *   handleErrorResponseWsEvent (+ patchWebSocketForErrorResponse IIFE)
 *
 * Dependencies: api() from api.js, escHtml/showToast/showConfirm/bgtToast from utils.js
 */

import { api, ENDPOINTS } from '../api.js';
import { remoteComputerCard } from '../features/approvals/remote-computer-card.js';
import { goalFeed, goalCard, placeGoalColumns } from '../features/tasks/task-goals.js';
import { renderProviderLogo } from '../components/provider-logo.js';
import { buildTeamReplyPayload } from '../needs-you-team-reply.js';
import { escHtml, showToast, showConfirm, bgtToast, renderMd } from '../utils.js';
import { wsEventBus } from '../ws.js';
import { nyRelTime, isNeedsYouTask, needsYouCount, needsYouEntries, needsYouTaskIds } from '../needs-you-view-model.js';
import { buildTaskCard, cleanTaskTitle, detailSections, formatDuration as formatTaskDuration, isTerminalStatus, taskChatSessionId } from '../features/tasks/task-card-view-model.js';
import { installProcessRunCardHandlers, loadRecentProcessRuns, renderProcessRunsHTML } from '../components/ProcessRunCard.js';
import { installCodingWorkspaceHandlers, loadCodingWorkspace, renderCodingWorkspacePanel } from '../components/CodingWorkspacePanel.js';


// ─── Shared helpers (moved from ChatPage.js — used by bgtCardHTML) ──────────

function normalizeProgressStatus(rawStatus) {
  const status = String(rawStatus || 'pending');
  if (status === 'done' || status === 'failed' || status === 'in_progress' || status === 'skipped') return status;
  return 'pending';
}

function getTaskProgressItems(task) {
  // Priority 1: task.plan[] — the authoritative persisted plan (set by declare_plan + mutated by step_complete).
  // This is stable and only changes via explicit step_complete calls, so the UI never flickers.
  const plan = Array.isArray(task?.plan) ? task.plan : [];
  if (plan.length > 0) {
    const currentIndex = Number.isFinite(Number(task?.currentStepIndex)) ? Number(task.currentStepIndex) : -1;
    const taskStatus = String(task?.status || '').toLowerCase();
    return plan.map((step, idx) => {
      const raw = String(step?.status || 'pending').toLowerCase();
      let status = 'pending';
      if (raw === 'done' || raw === 'skipped') status = 'done';
      else if (raw === 'failed') status = 'failed';
      else if (taskStatus === 'running' && idx === currentIndex) status = 'in_progress';
      else if (raw === 'running' && (taskStatus === 'running' || taskStatus === 'queued')) status = 'in_progress';
      else if ((taskStatus === 'failed' || taskStatus === 'stalled' || taskStatus === 'needs_assistance') && idx === currentIndex) status = 'failed';
      const suffix = raw === 'skipped' ? ' (skipped)' : '';
      return {
        id: `task_${String(task?.id || 'x')}_${idx + 1}`,
        text: `${String(step?.description || `Step ${idx + 1}`)}${suffix}`,
        status,
      };
    });
  }

  // Priority 2: runtimeProgress — for interactive sessions that called declare_plan
  // but have no persistent task.plan[] (e.g. direct chat sessions).
  const runtimeItems = Array.isArray(task?.runtimeProgress?.items) ? task.runtimeProgress.items : [];
  if (runtimeItems.length > 0) {
    return runtimeItems.map((item, idx) => ({
      id: String(item?.id || `runtime_${idx + 1}`),
      text: String(item?.text || `Step ${idx + 1}`),
      status: normalizeProgressStatus(item?.status),
    }));
  }

  return [];
}

window.getTaskProgressItems = getTaskProgressItems;
window.normalizeProgressStatus = normalizeProgressStatus;

// ---------------------------------------------------------------------------
// BACKGROUND TASKS KANBAN SYSTEM
// ---------------------------------------------------------------------------

let bgtTasks = [];           // all task records from server
let bgtManagedThreads = [];  // Prometheus peer-session supervision records
let bgtNeedsYouItems = [];
let bgtDecisions = [];
function applyInbox(r) {
  bgtNeedsYouItems = Array.isArray(r.items) ? r.items : [];
  bgtDecisions = Array.isArray(r.decisions) ? r.decisions : [];
}
let bgtOriginalApprovalRenderer = null;
let bgtNeedsYouAction = '';
let bgtOpenTaskId = null;    // currently open panel task id
window.bgtOpenTaskId = null;
let bgtOpenPanelStale = false; // open panel missed task events while Tasks was off screen
let bgtEditMode = false;
let bgtDraggedTaskId = null;
let bgtDragClickSuppressUntil = 0;
let bgtRecentProcessRuns = [];
let bgtCodingWorkspace = null;
let bgtSearchQuery = '';
// Finished history is windowed by the gateway (src/gateway/tasks/bg-task-list-window.ts):
// every unfinished task comes back, plus the newest bgtFinishedWindow finished ones and
// exact finished totals. Search text is sent along so it still covers all history.
const BGT_FINISHED_PAGE = 200;
const BGT_FINISHED_SEARCH_WINDOW = 500;
const BGT_FINISHED_STATUSES = new Set(['complete', 'completed', 'done', 'succeeded', 'failed', 'cancelled']);
let bgtFinishedWindow = BGT_FINISHED_PAGE;
let bgtListMeta = null;            // finished totals from the gateway; null = older gateway (full list)
let bgtServerQuery = '';           // search text the current list was fetched with
let bgtSearchRefreshTimer = null;
const bgtExpandedColumns = new Set();

const BGT_HIDDEN_KEY = 'prom_hidden_tasks';

function bgtGetHidden() {
  try { return new Set(JSON.parse(localStorage.getItem(BGT_HIDDEN_KEY) || '[]')); } catch { return new Set(); }
}

function bgtSaveHidden(set) {
  localStorage.setItem(BGT_HIDDEN_KEY, JSON.stringify([...set]));
}

function bgtSearchMatches(query, ...values) {
  const normalizedQuery = String(query || '').trim().toLowerCase();
  if (!normalizedQuery) return true;
  return values.some((value) => String(value || '').toLowerCase().includes(normalizedQuery));
}

function bgtTaskMatchesSearch(task, query) {
  const planText = Array.isArray(task?.plan)
    ? task.plan.map((step) => step?.description || '').join(' ')
    : '';
  return bgtSearchMatches(query, task?.title, task?.description, task?.channel, task?.brainJob, task?.brainDate, planText);
}

function bgtBrainTaskLabel(task) {
  const job = String(task?.brainJob || '').trim().toLowerCase();
  if (job === 'thought') return 'Brain Thought';
  if (job === 'dream_cleanup') return 'Brain Dream Cleanup';
  if (job === 'dream') return 'Brain Dream';
  return '';
}

function bgtIsBrainTask(task) {
  return Boolean(bgtBrainTaskLabel(task))
    || /^brain_(?:thought|dream)(?:_|$)/i.test(String(task?.sessionId || ''));
}

function bgtManagedThreadMatchesSearch(record, query) {
  return bgtSearchMatches(
    query,
    record?.targetTitle,
    record?.targetSessionId,
    record?.objective,
    record?.finalSummary,
    record?.lastStatusSummary,
  );
}

function updateBgtSearchUI(matchCount = null) {
  const input = document.getElementById('bgt-search');
  const clear = document.getElementById('bgt-search-clear');
  const results = document.getElementById('bgt-search-results');
  if (input && input.value !== bgtSearchQuery) input.value = bgtSearchQuery;
  if (clear) clear.style.visibility = bgtSearchQuery ? 'visible' : 'hidden';
  if (results) results.textContent = bgtSearchQuery && matchCount !== null ? `${matchCount} match${matchCount === 1 ? '' : 'es'}` : '';
}

function bgtHandleSearchInput(value) {
  bgtSearchQuery = String(value || '');
  renderBgTasks();
  bgtScheduleServerSearch();
}

function bgtClearSearch() {
  bgtSearchQuery = '';
  updateBgtSearchUI();
  renderBgTasks();
  bgtScheduleServerSearch();
}

// Re-fetch with the search text when the gateway holds finished history that is not loaded,
// or when the loaded list was itself a search result. Debounced so typing stays local.
function bgtScheduleServerSearch() {
  if (bgtSearchRefreshTimer) clearTimeout(bgtSearchRefreshTimer);
  bgtSearchRefreshTimer = null;
  const next = bgtSearchQuery.trim().toLowerCase();
  if (next === bgtServerQuery) return;
  if (!bgtServerQuery && !bgtListMeta?.hasMoreFinished) return;
  bgtSearchRefreshTimer = setTimeout(() => {
    bgtSearchRefreshTimer = null;
    refreshBgTasks();
  }, 300);
}

function bgtLoadOlderTasks(columnKey) {
  bgtFinishedWindow = Math.min(2000, bgtFinishedWindow + BGT_FINISHED_PAGE);
  if (columnKey) bgtExpandedColumns.add(columnKey);
  refreshBgTasks();
}

function bgtToggleColumnMore(columnKey) {
  if (bgtExpandedColumns.has(columnKey)) bgtExpandedColumns.delete(columnKey);
  else bgtExpandedColumns.add(columnKey);
  renderBgTasks();
}

// Finished rows per board column that exist on the gateway but are not loaded yet.
function bgtUnloadedFinishedByColumn() {
  if (!bgtListMeta?.finishedCounts || bgtServerQuery) return null;
  const remaining = {};
  for (const [status, count] of Object.entries(bgtListMeta.finishedCounts)) {
    const key = bgtNormalizeStatus(status);
    remaining[key] = (remaining[key] || 0) + (Number(count) || 0);
  }
  for (const task of bgtTasks) {
    const status = String(task?.status || '').trim().toLowerCase();
    if (!BGT_FINISHED_STATUSES.has(status)) continue;
    const key = bgtNormalizeStatus(status);
    remaining[key] = (remaining[key] || 0) - 1;
  }
  for (const key of Object.keys(remaining)) remaining[key] = Math.max(0, remaining[key]);
  return remaining;
}

function installBgtSearch() {
  const input = document.getElementById('bgt-search');
  const clear = document.getElementById('bgt-search-clear');
  if (!input || input.dataset.bgtSearchBound === 'true') return;
  input.dataset.bgtSearchBound = 'true';
  input.addEventListener('input', () => bgtHandleSearchInput(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && input.value) bgtClearSearch();
  });
  if (clear) clear.addEventListener('click', bgtClearSearch);
  updateBgtSearchUI();
}

function updateBgtHeartbeatLabel() {
  const label = document.getElementById('bgt-heartbeat-label');
  if (!label) return;
  const cache = window.heartbeatSettingsCache || {};
  const enabled = cache.enabled !== false;
  const mins = Math.max(1, Math.min(1440, Number(cache.interval_minutes || cache.intervalMinutes || 30) || 30));
  label.textContent = enabled ? `• heartbeat: ${mins}min` : '• heartbeat: off';
}

function bgtHideTask(taskId) {
  const hidden = bgtGetHidden();
  hidden.add(taskId);
  bgtSaveHidden(hidden);
  if (bgtOpenTaskId === taskId) closeBgtPanel();
  renderBgTasks();
}

function toggleBgtEditMode() {
  bgtEditMode = !bgtEditMode;
  const btn = document.getElementById('bgt-edit-btn');
  if (btn) {
    btn.textContent = bgtEditMode ? 'Done' : 'Edit';
    btn.style.background = bgtEditMode ? 'var(--brand)' : 'var(--panel)';
    btn.style.color = bgtEditMode ? '#fff' : 'var(--muted)';
    btn.style.borderColor = bgtEditMode ? 'var(--brand)' : 'var(--line)';
  }
  renderBgTasks();
}

// --- Columns config ---------------------------------------------------------
const BGT_COLUMNS = [
  { key: 'running',          label: 'In Progress' },
  { key: 'queued',           label: 'Queued' },
  { key: 'paused',           label: 'Paused' },
  { key: 'stalled',          label: 'Stalled' },
  { key: 'needs_assistance', label: 'Needs You' },
  { key: 'complete',         label: 'Completed' },
  { key: 'failed',           label: 'Failed' },
  { key: 'cancelled',        label: 'Stopped' },
];

const STATUS_ICON = {
  running: '●',
  queued: '◷',
  paused: '‖',
  stalled: '▲',
  needs_assistance: '⚠️',
  awaiting_user_input: '⚠️',
  waiting_subagent: '◷',
  complete: '✓',
  completed: '✓',
  done: '✓',
  failed: '✕',
};

function bgtNormalizeStatus(rawStatus) {
  const status = String(rawStatus || '').trim().toLowerCase();
  if (status === 'interrupted') return 'stalled';
  if (status === 'cancelled') return 'failed';
  if (status === 'awaiting_user_input') return 'needs_assistance';
  if (status === 'waiting_subagent' || status === 'in_progress') return 'running';
  if (status === 'completed' || status === 'done') return 'complete';
  return status;
}

function bgtNormalizeManagedThreadStatus(rawStatus) {
  const status = String(rawStatus || '').trim().toLowerCase();
  if (status === 'active') return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'complete') return 'complete';
  if (status === 'blocked') return 'stalled';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'stalled';
}

function bgtGetTask(taskId) {
  return bgtTasks.find(t => String(t.id) === String(taskId));
}

function bgtActionForDrop(task, targetStatus) {
  if (!task || !targetStatus || task.sourceKind === 'planned_chat') return null;
  if (bgtIsBrainTask(task)) return null;
  const rawStatus = String(task.status || '').trim().toLowerCase();
  const displayStatus = bgtNormalizeStatus(rawStatus);
  if (displayStatus === targetStatus) return { type: 'noop' };

  if (targetStatus === 'paused') {
    if (rawStatus === 'complete' || rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'failed') return null;
    return { type: 'pause', endpoint: `/api/bg-tasks/${encodeURIComponent(task.id)}/pause`, label: 'Task paused' };
  }

  if (targetStatus === 'running' || targetStatus === 'queued') {
    if (rawStatus === 'failed') {
      return { type: 'restart', endpoint: `/api/bg-tasks/${encodeURIComponent(task.id)}/restart`, label: 'Task restarted' };
    }
    if (['paused', 'queued', 'stalled', 'needs_assistance', 'awaiting_user_input', 'running'].includes(rawStatus)) {
      if (rawStatus === 'running') return { type: 'noop' };
      return { type: 'resume', endpoint: `/api/bg-tasks/${encodeURIComponent(task.id)}/resume`, label: 'Task resumed' };
    }
    return null;
  }

  return null;
}

function bgtSetDropActive(targetStatus, active) {
  document.querySelectorAll(`[data-bgt-drop-status="${targetStatus}"]`).forEach((el) => {
    el.style.outline = active ? '2px solid var(--brand)' : '';
    el.style.outlineOffset = active ? '3px' : '';
    el.style.background = active ? 'rgba(90,145,255,0.06)' : '';
  });
}

function bgtHandleCardDragStart(e, taskId) {
  bgtDraggedTaskId = taskId;
  bgtDragClickSuppressUntil = Date.now() + 600;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', taskId);
  }
  const card = e.currentTarget;
  if (card) {
    card.style.opacity = '0.65';
    card.style.transform = 'scale(0.98)';
  }
}

function bgtHandleCardDragEnd(e) {
  bgtDraggedTaskId = null;
  document.querySelectorAll('[data-bgt-drop-status]').forEach((el) => bgtSetDropActive(el.dataset.bgtDropStatus, false));
  const card = e.currentTarget;
  if (card) {
    card.style.opacity = '';
    card.style.transform = '';
  }
}

function bgtOpenCardFromClick(e, taskId) {
  if (e?.target?.closest?.('button, a, textarea, input, summary')) return;
  if (Date.now() < bgtDragClickSuppressUntil) {
    if (e) e.stopPropagation();
    return;
  }
  openBgtPanel(taskId);
}

function bgtHandleColumnDragOver(e, targetStatus) {
  if (!bgtDraggedTaskId) return;
  const task = bgtGetTask(bgtDraggedTaskId);
  if (!bgtActionForDrop(task, targetStatus)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
}

function bgtHandleColumnDragEnter(e, targetStatus) {
  if (!bgtDraggedTaskId) return;
  const task = bgtGetTask(bgtDraggedTaskId);
  if (!bgtActionForDrop(task, targetStatus)) return;
  e.preventDefault();
  bgtSetDropActive(targetStatus, true);
}

function bgtHandleColumnDragLeave(e, targetStatus) {
  const current = e.currentTarget;
  if (current && e.relatedTarget && current.contains(e.relatedTarget)) return;
  bgtSetDropActive(targetStatus, false);
}

async function bgtMoveTaskToStatus(taskId, targetStatus) {
  const task = bgtGetTask(taskId);
  const action = bgtActionForDrop(task, targetStatus);
  bgtSetDropActive(targetStatus, false);
  bgtDraggedTaskId = null;

  if (!task || !action) {
    bgtToast('Task not moved', 'That column does not have a matching task action');
    await refreshBgTasks();
    return;
  }
  if (action.type === 'noop') {
    bgtToast('No change', 'Task is already there');
    return;
  }

  try {
    const result = await api(action.endpoint, { method: 'POST' });
    if (!result?.success) {
      bgtToast('Task not moved', result?.error || 'Could not update task');
    } else {
      bgtToast(action.label, 'Updated from the board');
    }
  } catch (err) {
    bgtToast('Task not moved', err?.message || 'Could not update task');
  }
  await refreshBgTasks();
  if (bgtOpenTaskId === taskId) await bgtRefreshOpenPanel();
}

async function bgtHandleColumnDrop(e, targetStatus) {
  e.preventDefault();
  const taskId = (e.dataTransfer && e.dataTransfer.getData('text/plain')) || bgtDraggedTaskId;
  if (!taskId) return;
  await bgtMoveTaskToStatus(taskId, targetStatus);
}

// --- Needs you: video approvals, team escalation replies, live refresh ---------

function renderVideoApprovalCard(item) {
  const p = item.payload || {};
  const id = escHtml(String(p.id || item.id || ''));
  const usd = Number(p.quotedUsd || 0).toFixed(2);
  return `<div class="chat-approval-card chat-approval-card-low"><div class="chat-approval-title">Paid video run: ~$${escHtml(usd)}</div><div class="chat-approval-body">${escHtml(String(p.summary || 'Approve the quoted cost to start generating.'))}</div>${renderContentReview(p)}<div class="chat-approval-actions"><button class="chat-approval-btn" onclick="bgtVideoApprovalDismiss('${id}')">Dismiss</button><button class="chat-approval-btn chat-approval-approve" onclick="bgtVideoApprovalApprove('${id}')">Approve</button></div></div>`;
}

function renderTeamEscalationCard(item) {
  const p = item.payload || {};
  const id = escHtml(String(item.id || ''));
  const teamId = escHtml(String(p.teamId || ''));
  const summary = escHtml(String(p.content || p.message || p.reason || 'Team needs your input.'));
  return `<div class="chat-approval-card chat-approval-card-low"><div class="bgt-ny-message" role="button" tabindex="0" title="Show full message" onclick="this.classList.toggle('is-expanded')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.classList.toggle('is-expanded')}">${summary}</div><form class="bgt-team-reply" onsubmit="event.preventDefault();bgtTeamEscalationReply('${id}', this)"><input type="text" name="reply" placeholder="Reply to the team…" autocomplete="off" aria-label="Reply to the team" /><div class="chat-approval-actions"><button type="submit" class="chat-approval-btn chat-approval-approve">Send reply</button>${teamId ? `<button type="button" class="chat-approval-btn" onclick="window.openTeamBoard&&window.openTeamBoard('${teamId}')">Open team</button>` : ''}</div></form></div>`;
}

async function bgtVideoApprovalApprove(approvalId) {
  try {
    await api(`/api/video-approvals/${encodeURIComponent(approvalId)}/approve`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 120000 });
    bgtToast('Video run approved', 'Generation started.');
  } catch (err) {
    bgtToast('Could not approve', String(err?.message || err));
  }
  await refreshNeedsYouNow();
}

async function bgtVideoApprovalDismiss(approvalId) {
  try {
    await api(`/api/video-approvals/${encodeURIComponent(approvalId)}/dismiss`, { method: 'POST', body: JSON.stringify({}), timeoutMs: 8000 });
  } catch (err) {
    bgtToast('Could not dismiss', String(err?.message || err));
  }
  await refreshNeedsYouNow();
}

async function bgtTeamEscalationReply(itemId, form) {
  const item = bgtNeedsYouItems.find((entry) => String(entry.id || '') === String(itemId));
  const p = (item && item.payload) || {};
  const text = String(form?.elements?.reply?.value || '');
  let body;
  try {
    body = buildTeamReplyPayload({ text, memberId: p.memberId, memberLabel: p.memberLabel || p.teamName });
  } catch (err) {
    bgtToast('Reply not sent', String(err?.message || err));
    return;
  }
  const teamId = String(p.teamId || '');
  if (!teamId) { bgtToast('Reply not sent', 'This escalation has no team id.'); return; }
  try {
    await api(`/api/teams/${encodeURIComponent(teamId)}/chat`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 120000 });
    bgtToast('Reply sent', `Posted to ${p.teamName || 'the team'}.`);
    if (form?.elements?.reply) form.elements.reply.value = '';
  } catch (err) {
    bgtToast('Reply failed', String(err?.message || err));
  }
  await refreshNeedsYouNow();
}

let bgtNeedsYouRefreshTimer = null;
let bgtNeedsYouPollTimer = null;
let bgtNeedsYouSubscribed = false;

async function refreshNeedsYouNow() {
  try {
    const r = await api('/api/needs-you?history=1', { timeoutMs: 8000 });
    if (r?.success) {
      applyInbox(r);
      renderBgTasks();
    }
  } catch (err) {
    console.error('[BGT] needs-you refresh error:', err);
  }
}

/** Debounced (300ms) re-fetch used by server pushes and manual actions. */
function scheduleNeedsYouRefresh() {
  clearTimeout(bgtNeedsYouRefreshTimer);
  bgtNeedsYouRefreshTimer = setTimeout(() => { bgtNeedsYouRefreshTimer = null; refreshNeedsYouNow(); }, 300);
}

window.bgtVideoApprovalApprove = bgtVideoApprovalApprove;
window.bgtVideoApprovalDismiss = bgtVideoApprovalDismiss;
window.bgtTeamEscalationReply = bgtTeamEscalationReply;

function startNeedsYouLive() {
  if (!bgtNeedsYouSubscribed) {
    bgtNeedsYouSubscribed = true;
    wsEventBus.on('needs_you_changed', () => scheduleNeedsYouRefresh());
  }
  if (!bgtNeedsYouPollTimer) {
    // Fallback while the Tasks page is visible; ws push covers the normal case.
    bgtNeedsYouPollTimer = setInterval(() => {
      if (document.hidden) return;
      // The board stays in the DOM after leaving Tasks; poll only while it is on screen.
      if (!document.getElementById('bgt-board')?.getClientRects().length) return;
      refreshNeedsYouNow();
    }, 20000);
  }
}

// --- Fetch & Render ----------------------------------------------------------
let bgtListRevision = 0;
let bgtGoals = [];
const bgtLateGoalColumns = new Set();
let bgtListLoaded = false;
const refreshGoals = goalFeed(api, rows => {
  if (rows) bgtGoals = rows;
  const warning = document.getElementById('bgt-goal-warning');
  if (warning) warning.hidden = !!rows;
  if (bgtListLoaded && window.currentMode === 'bgtasks') renderBgTasks();
});
wsEventBus.on('main_chat_goal_updated', () => {
  if (window.currentMode === 'bgtasks') void refreshGoals();
});

async function refreshBgTasks({ goals = true } = {}) {
  if (goals && !bgtSearchQuery.trim()) void refreshGoals();
  const revision = ++bgtListRevision;
  startNeedsYouLive();
  if (bgtOpenPanelStale && bgtOpenTaskId) {
    bgtOpenPanelStale = false;
    void bgtRefreshOpenPanel();
  }
  const serverQuery = bgtSearchQuery.trim().toLowerCase();
  const finishedWindow = serverQuery ? Math.max(bgtFinishedWindow, BGT_FINISHED_SEARCH_WINDOW) : bgtFinishedWindow;
  const listUrl = `/api/bg-tasks?finished=${finishedWindow}${serverQuery ? `&q=${encodeURIComponent(serverQuery)}` : ''}`;
  const [tasksResult, threadsResult, needsYouResult] = await Promise.allSettled([
    api(listUrl, { timeoutMs: 8000 }),
    api('/api/thread-supervisions?includeTerminal=true&limit=100', { timeoutMs: 8000 }),
    api('/api/needs-you?history=1', { timeoutMs: 8000 }),
  ]);
  if (revision !== bgtListRevision) return;
  // Clearing the input can reuse the unfiltered list without a new request.
  // Never install an older filtered response during that debounce window.
  const currentQuery = bgtSearchQuery.trim().toLowerCase();
  if (tasksResult.status === 'fulfilled' && tasksResult.value?.success && (!serverQuery || serverQuery === currentQuery)) {
    const value = tasksResult.value;
    bgtTasks = value.tasks || [];
    // Older gateways ignore ?finished and send everything without totals.
    bgtListMeta = typeof value.finishedTotal === 'number' && value.finishedCounts ? value : null;
    bgtServerQuery = bgtListMeta ? serverQuery : '';
    if (!serverQuery && currentQuery) bgtScheduleServerSearch();
  } else if (tasksResult.status === 'rejected') {
    console.error('[BGT] refreshBgTasks error:', tasksResult.reason);
  }
  if (threadsResult.status === 'fulfilled' && threadsResult.value?.success) {
    bgtManagedThreads = threadsResult.value.supervisions || [];
  } else if (threadsResult.status === 'rejected') {
    console.error('[BGT] managed threads refresh error:', threadsResult.reason);
  }
  if (needsYouResult.status === 'fulfilled' && needsYouResult.value?.success) {
    applyInbox(needsYouResult.value);
  } else if (needsYouResult.status === 'rejected') {
    console.error('[BGT] needs-you refresh error:', needsYouResult.reason);
  }
  if (bgtNeedsYouItems.some(item => ['question', 'browser_login', 'tool_approval', 'final_action_approval'].includes(item.kind))) {
    const { prepareTaskQuestionCards, renderTaskOriginalApprovalCard } = await import('./ChatPage.js');
    bgtOriginalApprovalRenderer = renderTaskOriginalApprovalCard;
    prepareTaskQuestionCards(bgtNeedsYouItems);
  }
  if (typeof window.refreshHeartbeatSummary === 'function') window.refreshHeartbeatSummary().catch(() => {});
  bgtListLoaded = true;
  renderBgTasks();
}

function managedThreadStatusStyle(status) {
  const styles = {
    active: ['#eaf2ff', '#0d4faf', 'Working'],
    paused: ['#f5f5f5', '#555', 'Paused'],
    complete: ['#efffea', '#1a6e35', 'Complete'],
    blocked: ['#fff8e1', '#7c4d00', 'Blocked'],
    failed: ['#fff0f0', '#9c1a1a', 'Failed'],
    cancelled: ['#f5f5f5', '#555', 'Stopped'],
  };
  return styles[String(status || '').toLowerCase()] || styles.cancelled;
}

async function openManagedThread(sessionId) {
  if (typeof window.openSession === 'function') await window.openSession(sessionId);
}

async function cancelManagedThread(supervisionId) {
  try {
    await api(`/api/thread-supervisions/${encodeURIComponent(supervisionId)}`, { method: 'DELETE', timeoutMs: 8000 });
    bgtToast('Stopped following thread', 'The Prometheus session itself was not deleted.');
    await refreshBgTasks();
  } catch (err) {
    bgtToast('Could not stop following', String(err?.message || err));
  }
}

async function loadTaskApprovals(taskId) {
  if (!taskId) return [];
  try {
    const data = await api(`/api/approvals?status=pending&taskId=${encodeURIComponent(taskId)}`);
    return Array.isArray(data?.approvals) ? data.approvals : [];
  } catch (err) {
    console.error('[BGT] loadTaskApprovals error:', err);
    return [];
  }
}

function bgtApprovalRiskLevel(score) {
  const n = Number(score || 0);
  if (n >= 7) return 'high';
  if (n >= 4) return 'medium';
  return 'low';
}

function normalizeTaskApproval(input = {}) {
  const approval = input && typeof input === 'object' ? input : {};
  const toolArgs = approval.toolArgs && typeof approval.toolArgs === 'object' ? approval.toolArgs : {};
  const toolName = String(approval.toolName || '').trim();
  const approvalKind = String(approval.approvalKind || '').trim();
  const isDevSource = approvalKind === 'dev_source_edit' || toolName === 'request_dev_source_edit';
  const isDevApply = approvalKind === 'dev_apply_live' || toolName === 'prom_apply_dev_changes';
  const isFinalAction = approvalKind === 'final_action' || toolName === 'request_final_action_approval';
  const isCommand = approvalKind === 'command' || approvalKind === 'elevated_command' || toolName === 'run_command';
  const remote = remoteComputerCard(approval);
  const title = remote ? remote.title : approvalKind === 'elevated_command' ? 'Administrator command'
    : isDevSource ? 'Dev source edit approval'
      : isDevApply ? 'Apply verified dev changes live'
      : isFinalAction ? 'Final action approval'
        : isCommand ? 'Command approval'
          : toolName ? `${toolName.replace(/_/g, ' ')} approval` : 'Approval required';
  return {
    ...approval,
    id: String(approval.id || approval.approvalId || '').trim(),
    toolArgs,
    toolName,
    approvalKind,
    title,
    command: remote ? [remote.detail, ...remote.facts, ...(remote.files.length ? [`Files sent:\n${remote.files.join('\n')}`] : [])].join('\n\n') : String(approval.command || toolArgs.command || '').trim(),
    summary: String(approval.reason || approval.summary || approval.action || '').trim(),
    oneShot: approval.oneShot === true || approvalKind === 'elevated_command' || isDevSource || isDevApply || isFinalAction,
  };
}

function renderTaskApprovalCard(input = {}) {
  if (bgtOriginalApprovalRenderer) return bgtOriginalApprovalRenderer(input);
  const approval = normalizeTaskApproval(input);
  if (!approval.id) return '';
  const riskLevel = bgtApprovalRiskLevel(approval.riskScore);
  const isOneShot = approval.oneShot === true;
  const sourceFiles = Array.isArray(approval.devSourceEdit?.allowedFiles) ? approval.devSourceEdit.allowedFiles : [];
  const sourceDirs = Array.isArray(approval.devSourceEdit?.allowedDirs) ? approval.devSourceEdit.allowedDirs : [];
  const applyFiles = Array.isArray(approval.devApplyLive?.files) ? approval.devApplyLive.files : [];
  const applyEdits = Array.isArray(approval.devApplyLive?.memberIds) ? approval.devApplyLive.memberIds : [];
  const boundary = approval.commandBoundary || null;
  const boundaryScope = String(boundary?.scope || '').trim();
  const boundaryPaths = Array.isArray(boundary?.externalPaths) ? boundary.externalPaths.filter(Boolean) : [];
  const technicalText = approval.command || approval.scopedAction || approval.action || '';
  const approvalId = escHtml(approval.id);
  return `<div class="chat-approval-card chat-approval-card-${riskLevel} chat-approval-card-pending" data-approval-id="${approvalId}">
    <div class="chat-approval-head">
      <div>
        <div class="chat-approval-kicker">Approval needed</div>
        <div class="chat-approval-title">${escHtml(approval.title)}</div>
      </div>
      <div class="chat-approval-badges">
        <span class="chat-approval-status chat-approval-status-pending">pending</span>
        <span class="chat-approval-risk">risk ${escHtml(String(approval.riskScore ?? 0))}</span>
      </div>
    </div>
    ${approval.originLabel ? `<div class="chat-approval-scope"><span>Requested by</span>${escHtml(String(approval.originLabel))}</div>` : ''}
    ${approval.summary ? `<div class="chat-approval-detail">${escHtml(approval.summary)}</div>` : ''}
    ${boundaryScope && boundaryScope !== 'workspace' ? `<div class="chat-approval-scope"><span>Boundary</span>${escHtml(boundaryScope.replace(/_/g, ' '))}${boundary?.reason ? `<br>${escHtml(String(boundary.reason))}` : ''}</div>` : ''}
    ${boundaryPaths.length ? `<div class="chat-approval-scope"><span>External paths</span>${boundaryPaths.slice(0, 8).map((item) => escHtml(String(item))).join('<br>')}</div>` : ''}
    ${sourceFiles.length ? `<div class="chat-approval-scope"><span>Files</span>${sourceFiles.map((file) => escHtml(String(file))).join('<br>')}</div>` : ''}
    ${sourceDirs.length ? `<div class="chat-approval-scope"><span>Workspace docs</span>${sourceDirs.map((dir) => escHtml(String(dir))).join('<br>')}</div>` : ''}
    ${applyEdits.length ? `<div class="chat-approval-scope"><span>Verified edits</span>${escHtml(`${applyEdits.length} edit${applyEdits.length === 1 ? '' : 's'} · one shared restart`)}</div>` : ''}
    ${applyFiles.length ? `<div class="chat-approval-scope"><span>Changed files</span>${applyFiles.map((file) => escHtml(String(file))).join('<br>')}</div>` : ''}
    ${technicalText ? `<details class="chat-approval-technical"${approval.approvalKind === 'remote_computer' ? ' open' : ''}><summary>Technical details</summary><pre class="chat-approval-command">${escHtml(String(technicalText))}</pre></details>` : ''}
    <div class="chat-approval-actions">
      <button class="chat-approval-btn chat-approval-deny" type="button" onclick="bgtResolveApproval('${approvalId}', 'deny')">${approval.approvalKind === 'dev_apply_live' ? 'Keep verified, don’t restart' : 'Reject'}</button>
      <button class="chat-approval-btn chat-approval-approve" type="button" onclick="bgtResolveApproval('${approvalId}', 'approve')">${approval.approvalKind === 'dev_apply_live' ? 'Apply live' : (isOneShot ? 'Approve' : 'Allow once')}</button>
      ${isOneShot ? '' : `<button class="chat-approval-link" type="button" onclick="bgtResolveApproval('${approvalId}', 'approve', 'session')">Allow this session</button>
      <button class="chat-approval-link" type="button" onclick="bgtResolveApproval('${approvalId}', 'approve', 'always')">Always allow</button>`}
    </div>
  </div>`;
}

function renderBgTasks() {
  const board = document.getElementById('bgt-board');
  if (!board) return;

  installBgtSearch();
  const hidden = bgtGetHidden();
  const searchQuery = bgtSearchQuery.trim().toLowerCase();
  const visibleTasks = bgtTasks.filter(t => !hidden.has(t.id) && bgtTaskMatchesSearch(t, searchQuery));
  const plannedSessions = new Set(visibleTasks.filter(t => t.sourceKind === 'planned_chat' && t.status === 'running').map(t => t.sessionId));
  const visibleManagedThreads = bgtManagedThreads.filter(record => !plannedSessions.has(record.targetSessionId) && bgtManagedThreadMatchesSearch(record, searchQuery));

  updateBgtHeartbeatLabel();
  const goals = bgtGoals.filter(g => !searchQuery || `goal ${g.state} ${g.title} ${g.chat} ${g.summary}`.toLowerCase().includes(searchQuery));
  const decisions = bgtDecisions.filter(d => `${d.title} ${d.label}`.toLowerCase().includes(searchQuery));
  updateBgtSearchUI(visibleTasks.length + visibleManagedThreads.length + goals.length + decisions.length);


  // Only render non-empty columns
  const nyTaskIds = needsYouTaskIds(bgtNeedsYouItems);
  const byStatus = {};
  for (const col of BGT_COLUMNS) byStatus[col.key] = [];
  for (const entry of needsYouEntries(bgtNeedsYouItems)) byStatus.needs_assistance.push({ type: 'ny_entry', entry });
  for (const t of visibleTasks) {
    if (t.sourceKind === 'planned_chat' && bgtNeedsYouItems.some(item => item.sessionId === t.sessionId) && t.status === 'awaiting_user_input') continue;
    const normalizedStatus = isNeedsYouTask(t, nyTaskIds) ? 'needs_assistance' : bgtNormalizeStatus(t.status);
    if (byStatus[normalizedStatus]) byStatus[normalizedStatus].push({ type: 'task', task: t });
    else if (byStatus['stalled']) byStatus['stalled'].push({ type: 'task', task: t });
  }
  for (const record of visibleManagedThreads) {
    const normalizedStatus = bgtNormalizeManagedThreadStatus(record.status);
    if (byStatus[normalizedStatus]) byStatus[normalizedStatus].push({ type: 'managed_thread', record });
    else if (byStatus['stalled']) byStatus['stalled'].push({ type: 'managed_thread', record });
  }
  // After the tasks, so a late goal refresh never pushes them down.
  for (const goal of goals) byStatus[goal.status].push({ type: 'goal', goal });

  const unloadedFinished = bgtUnloadedFinishedByColumn();
  for (const key of ['complete', 'failed']) {
    byStatus[key] = mergeTaskHistory(byStatus[key], decisions.filter(d => d.bucket === key));
  }
  const restoreRequestCards = preserveRequestCards(board, needsYouEntries(bgtNeedsYouItems));
  const shownColumns = [...board.querySelectorAll('[data-bgt-drop-status]')].map(el => el.dataset.bgtDropStatus);
  board.innerHTML = '';
  // Needs You is the leftmost column whenever something is waiting on the user.
  const nyCol = BGT_COLUMNS.find((c) => c.key === 'needs_assistance');
  const orderedCols = placeGoalColumns(byStatus.needs_assistance.length
    ? [nyCol, ...BGT_COLUMNS.filter((c) => c.key !== 'needs_assistance')]
    : BGT_COLUMNS, key => byStatus[key], shownColumns, bgtLateGoalColumns);
  const lateColumns = document.createElement('div');
  lateColumns.className = 'bgt-late-cols';
  for (const col of orderedCols) {
    const items = byStatus[col.key];
    const olderCount = unloadedFinished?.[col.key] || 0;
    const expanded = bgtExpandedColumns.has(col.key);
    if (items.length === 0 && !olderCount && (col.key === 'complete' || col.key === 'failed' || col.key === 'stalled' || col.key === 'needs_assistance' || col.key === 'cancelled')) continue;
    const colEl = document.createElement('div');
    colEl.className = 'bgt-col';
    colEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:var(--text)">${col.label}${taskHeaderIndicator(col.key, items.length)}</span>
      </div>
      <div class="bgt-col-cards" data-bgt-drop-status="${col.key}" ondragover="bgtHandleColumnDragOver(event,'${col.key}')" ondragenter="bgtHandleColumnDragEnter(event,'${col.key}')" ondragleave="bgtHandleColumnDragLeave(event,'${col.key}')" ondrop="bgtHandleColumnDrop(event,'${col.key}')" style="display:flex;flex-direction:column;gap:8px;min-height:60px;border-radius:12px;transition:outline 0.15s,background 0.15s">
        ${items.slice(0,5).map(item => bgtColumnItemHTML(item, col)).join('')}
        ${items.length > 5 ? `
        <div id="bgt-more-${col.key}" style="display:${expanded ? 'flex' : 'none'};flex-direction:column;gap:8px;">${expanded ? items.slice(5).map(item => bgtColumnItemHTML(item, col)).join('') : ''}</div>
        <button onclick="event.stopPropagation();bgtToggleColumnMore('${col.key}')" style="border:1px solid color-mix(in srgb, var(--text) 12%, transparent);background:var(--panel-2);color:var(--muted);border-radius:8px;padding:5px;font-size:11px;font-weight:600;cursor:pointer;text-align:center">${expanded ? '▲ show less' : `▼ +${items.length - 5} more`}</button>` : ''}
        ${olderCount > 0 && (expanded || items.length <= 5) ? `
        <button onclick="event.stopPropagation();bgtLoadOlderTasks('${col.key}')" style="border:1px dashed color-mix(in srgb, var(--text) 18%, transparent);background:transparent;color:var(--muted);border-radius:8px;padding:5px;font-size:11px;font-weight:600;cursor:pointer;text-align:center">↓ Load older (${olderCount} more on the gateway)</button>` : ''}
      </div>
    `;
    (bgtLateGoalColumns.has(col.key) ? lateColumns : board).appendChild(colEl);
    if (items.length === 0 && !olderCount) {
      // Empty placeholder
      colEl.querySelector('.bgt-col-cards').innerHTML = `<div style="text-align:center;padding:20px 8px;color:var(--muted);font-size:11px;border:1.5px dashed var(--line);border-radius:10px">No ${col.label.toLowerCase()} tasks</div>`;
    }
  }

  if (lateColumns.childElementCount) board.appendChild(lateColumns);

  // If no tasks at all
  restoreRequestCards();
  syncTaskFilters(board, byStatus, unloadedFinished);
  bindPlannedResumeButtons(board);
  board.querySelectorAll('[data-planned-chat-session]').forEach(button => {
    button.onclick = event => bgtOpenOriginChat(event, button.dataset.plannedChatSession);
  });
  board.querySelectorAll('[data-goal-chat]').forEach(button => {
    button.onclick = event => bgtOpenOriginChat(event, button.dataset.goalChat);
  });
  const visibleItemCount = goals.length + decisions.length + visibleTasks.length + visibleManagedThreads.length + needsYouEntries(bgtNeedsYouItems).length;
  if (visibleItemCount === 0 && !Object.values(unloadedFinished || {}).some(n => n > 0)) {
    if (searchQuery) {
      board.innerHTML = `<div style="text-align:center;padding:60px 24px;color:var(--muted);font-size:13px;flex:1">
        <div style="font-size:28px;margin-bottom:12px">No matches</div>
        <div style="font-weight:700;margin-bottom:4px">Nothing matches “${escHtml(bgtSearchQuery.trim())}”</div>
        <div style="font-size:12px">Try a different search term.</div>
      </div>`;
      return;
    }
    board.innerHTML = `<div style="text-align:center;padding:60px 24px;color:var(--muted);font-size:13px;flex:1">
      <div style="font-size:36px;margin-bottom:12px">Tasks</div>
      <div style="font-weight:700;margin-bottom:4px">No background tasks yet</div>
      <div style="font-size:12px">Ask Prom to do something in the background and it'll appear here.</div>
    </div>`;
  }
}

function bgtManagedThreadCardHTML(record, col) {
  const [bg, color, label] = managedThreadStatusStyle(record.status);
  const targetSessionId = String(record.targetSessionId || '').trim();
  const title = String(record.targetTitle || targetSessionId || 'Managed thread').trim();
  const objective = String(record.objective || record.finalSummary || record.lastStatusSummary || '').trim();
  const updatedAt = Number(record.updatedAt || record.lastStatusEventAt || record.createdAt || 0);
  const mins = updatedAt > 0 ? Math.round((Date.now() - updatedAt) / 60000) : 0;
  const timeAgo = mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`;
  const rawStatus = String(record.status || '').trim().toLowerCase();

  return `
  <div role="button" tabindex="0" onclick="openManagedThread('${escHtml(targetSessionId)}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openManagedThread('${escHtml(targetSessionId)}')}" data-bgt-managed-thread-id="${escHtml(record.id)}" style="
    background:var(--panel);border:1.5px solid var(--line);border-radius:12px;padding:12px 14px;
    cursor:pointer;transition:border-color 0.15s,box-shadow 0.15s;
  " onmouseover="this.style.borderColor='var(--brand)'" onmouseout="this.style.borderColor='var(--line)'">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:6px">
      <div style="min-width:0;flex:1">
        <div style="font-size:10px;color:var(--brand);font-weight:800;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:4px">Managed thread</div>
        <div style="font-size:13px;font-weight:700;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(title)}</div>
      </div>
      <span style="font-size:9px;background:${bg};color:${color};border-radius:999px;padding:2px 7px;font-weight:800;flex-shrink:0">${label}</span>
    </div>
    <div style="font-size:10px;color:var(--muted);line-height:1.4;min-height:28px">${escHtml(objective.slice(0, 120) || 'Prometheus is following this chat thread.')}${objective.length > 120 ? '…' : ''}</div>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
      <span style="font-size:10px;color:var(--muted)">Chat thread · ${timeAgo}</span>
      ${rawStatus === 'active' ? `<button onclick="event.stopPropagation();cancelManagedThread('${escHtml(record.id)}')" style="border:0;background:none;color:var(--muted);font-size:10px;cursor:pointer;padding:2px">Stop following</button>` : `<span style="font-size:10px;color:var(--brand);font-weight:700">Open thread</span>`}
    </div>
  </div>`;
}

function bgtColumnItemHTML(item, col) {
  if (item.type === 'goal') return goalCard(item.goal, escHtml);
  if (item.decision) {
    const { title, label, resolvedAt } = item.decision;
    return `<article class="bgt-ny-entry" data-decision><div class="bgt-ny-entry-head">
      <span class="bgt-ny-entry-title">${escHtml(title)}</span><strong>${escHtml(label)}</strong>
    </div><time class="bgt-ny-summary" title="${escHtml(new Date(resolvedAt).toLocaleString())}">${nyRelTime(resolvedAt)}</time></article>`;
  }
  if (item.type === 'managed_thread') return bgtManagedThreadCardHTML(item.record, col);
  if (item.type === 'ny_entry') return bgtNeedsYouEntryHTML(item.entry);
  return bgtCardHTML(item.task, col);
}

// Needs You entry (approval, question, escalation, video run) in the task-card shell.
function bgtNeedsYouEntryHTML(entry) {
  const item = entry.item || {};
  const payload = item.payload || {};
  const origin = String(entry.sessionId || '');
  let body;
  if (entry.kind === 'final_action_approval' || entry.kind === 'tool_approval') {
    body = renderTaskApprovalCard({ ...payload, sourceSessionId: origin });
  } else if (entry.kind === 'question' || entry.kind === 'browser_login') {
    body = typeof window.renderInlinePrometheusQuestion === 'function' ? window.renderInlinePrometheusQuestion(payload) : '';
  } else if (entry.kind === 'video_approval') {
    body = renderVideoApprovalCard(item);
  } else if (entry.kind === 'team_escalation') {
    body = renderTeamEscalationCard(item);
  } else {
    body = `<p class="bgt-ny-summary">${escHtml(entry.summary || '')}</p>`;
  }
  return `<article class="bgt-ny-entry" data-kind="${escHtml(String(entry.kind || ''))}" data-ny-entry="${escHtml(String(entry.id || ''))}">
    <div class="bgt-ny-entry-head">
      <span class="bgt-ny-entry-title">${escHtml(entry.title || entry.kindLabel || '')}</span>
      <span class="bgt-ny-entry-kind">${escHtml(entry.kindLabel || '')}</span>
      ${origin ? `<button type="button" class="bgt-icon-btn" title="Open origin chat" aria-label="Open origin chat" onclick="bgtOpenOriginChat(event,'${escHtml(origin)}')">Chat</button>` : ''}
    </div>
    ${body}
  </article>`;
}

// Option B live run card (shared semantics: features/tasks/task-card-view-model.js).
function bgtCardHTML(t, col) {
  const card = buildTaskCard(t);
  const id = escHtml(String(t.id || ''));
  const isBrainTask = bgtIsBrainTask(t);
  const brainLabel = bgtBrainTaskLabel(t);
  const draggable = !isBrainTask && !card.planned;
  const compactDone = card.status === 'complete' && bgtOpenTaskId !== t.id;
  const segments = card.progress.total
    ? `<div class="bgt-lr-progress"><div class="bgt-lr-bar">${card.progress.items.map(item => `<span class="bgt-lr-seg is-${item.state}"></span>`).join('')}</div><span class="bgt-lr-count">${card.progress.done}/${card.progress.total}</span></div>` : '';
  return `
  <div class="bgt-lr-card tone-${card.tone}${compactDone ? ' is-compact' : ''}${bgtOpenTaskId === t.id ? ' is-open' : ''}${card.planned ? ' bgt-planned-chat' : ''}" onclick="bgtOpenCardFromClick(event,'${id}')" draggable="${draggable ? 'true' : 'false'}" ${draggable ? `ondragstart="bgtHandleCardDragStart(event,'${id}')" ondragend="bgtHandleCardDragEnd(event)"` : ''} data-bgt-id="${id}" data-task-kind="${escHtml(card.kind)}">
    <div class="bgt-lr-head">
      <span class="bgt-lr-avatar kind-${escHtml(card.kind)}${card.avatar.logoKey ? ' has-logo' : ''}" data-provider="${escHtml(card.avatar.logoKey)}"${card.avatar.model ? ` title="${escHtml(card.avatar.model)}"` : ''} aria-hidden="true">${card.avatar.logoKey ? renderProviderLogo(card.avatar.providerId, card.avatar.model, 'bgt-lr-logo') : escHtml(card.initials)}</span>
      <div class="bgt-lr-who">
        <div class="bgt-lr-actor">${escHtml(brainLabel || card.actor)}${brainLabel && t.brainDate ? ` · ${escHtml(String(t.brainDate))}` : ''}</div>
        <div class="bgt-lr-sub">${escHtml(card.sub)}</div>
      </div>
      ${bgtEditMode && !card.planned ? `<button onclick="event.stopPropagation(); bgtHideTask('${id}')" title="Hide task" class="bgt-lr-hide">🗑</button>` : ''}
    </div>
    <div class="bgt-lr-title">${escHtml(card.title)}</div>
    ${compactDone ? '' : `${segments}
    ${!card.terminal && card.progress.currentText ? `<div class="bgt-lr-step"><span>›</span> ${escHtml(card.progress.currentText.slice(0, 120))}</div>` : ''}
    ${card.tool ? `<div class="bgt-lr-now">now: <code>${escHtml(card.tool)}</code></div>` : ''}
    ${card.stalledFor ? `<div class="bgt-lr-stall">No progress for ${escHtml(card.stalledFor)}. Probably stuck.</div>` : ''}
    ${card.attention ? `<div class="bgt-lr-attn tone-${card.tone}" title="${escHtml(card.attention)}"><strong>Prometheus:</strong> ${escHtml(card.attention)}</div>` : ''}`}
    ${card.planned ? `<div class="bgt-lr-actions">${t.supportedActions?.includes('resume') ? `<button class="bgt-icon-btn" style="width:auto;padding:5px 10px" data-planned-resume="${escHtml(t.id)}">Resume</button>` : ''}<button class="bgt-icon-btn" style="width:auto;height:auto;padding:5px 10px;white-space:nowrap" data-planned-chat-session="${escHtml(taskChatSessionId(t))}">Open chat</button></div>` : ''}
  </div>`;
}

function bgtProgressListHTML(progress) {
  if (!progress.total) return '<div class="progress-empty">No plan steps recorded yet.</div>';
  return `<ol class="bgt-lr-steps">${progress.items.map((item, idx) => `<li class="is-${item.state}"><span class="bgt-lr-step-dot">${item.state === 'done' ? '✓' : item.state === 'failed' ? '!' : idx + 1}</span><span class="bgt-lr-step-text">${escHtml(item.text.slice(0, 200))}</span>${item.durationMs != null ? `<span class="bgt-lr-step-time">${escHtml(formatTaskDuration(item.durationMs))}</span>` : ''}</li>`).join('')}</ol>`;
}

let bgtPanelTab = 'overview';
function bgtSetPanelTab(tab) {
  bgtPanelTab = ['overview', 'activity', 'evidence'].includes(tab) ? tab : 'overview';
  const body = document.getElementById('bgt-panel-body');
  if (!body) return;
  body.querySelectorAll('[data-bgt-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.bgtTab === bgtPanelTab));
  body.querySelectorAll('[data-bgt-pane]').forEach(pane => { pane.style.display = pane.dataset.bgtPane === bgtPanelTab ? '' : 'none'; });
  const legacy = document.getElementById('bgt-chat-bar');
  if (legacy) legacy.hidden = bgtPanelTab === 'activity';
  if (bgtPanelTab === 'activity') mountTurn(body, api, renderMd, false, async () => (await import('./chat/stream/live-trace.js')).renderLiveTurnTrace);
}

function bgtTabsHTML() {
  return `<div class="bgt-lr-tabs">${['overview', 'activity', 'evidence'].map(key => `<button type="button" data-bgt-tab="${key}" class="${bgtPanelTab === key ? 'active' : ''}" onclick="bgtSetPanelTab('${key}')">${key[0].toUpperCase()}${key.slice(1)}</button>`).join('')}</div>`;
}

function bgtOverviewTopHTML(view) {
  return `
    ${view.attention ? `<div class="bgt-lr-attn-box tone-${view.card.tone}"><div class="bgt-lr-label">What Prometheus needs</div><div>${escHtml(view.attention)}</div></div>` : ''}`;
}

function bgtStartedFromHTML(view) {
  if (!view.startedFrom) return '';
  return `<div class="bgt-lr-origin-wrap"><div class="bgt-lr-label">Started from</div><div class="bgt-lr-origin">${escHtml(view.startedFrom.slice(0, 4000))}</div>${view.rawInstructions ? `<details class="bgt-lr-raw"><summary>Show full agent instructions</summary><pre>${escHtml(view.rawInstructions)}</pre></details>` : ''}</div>`;
}

function bindPlannedResumeButtons(root) {
  root.querySelectorAll('[data-planned-resume]').forEach(button => {
    button.onclick = async event => {
      event.preventDefault(); event.stopPropagation(); button.disabled = true;
      try {
        const result = await api(`/api/bg-tasks/${encodeURIComponent(button.dataset.plannedResume)}/resume`, { method: 'POST' });
        if (!result?.success) throw new Error(result?.error || 'Could not resume task');
        button.textContent = 'Resuming…';
      } catch (error) { button.disabled = false; button.textContent = 'Retry resume'; button.title = error.message; }
    };
  });
}
function bgtRenderPlannedPanel(task, body) {
  const restoreTurn = retainTurn(body);
  const restoreTools = rememberTaskTools(body);
  const view = detailSections(task);
  body.innerHTML = `
    ${bgtTabsHTML()}
    <div data-bgt-pane="overview" style="display:flex;flex-direction:column;gap:14px">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <span class="bgt-lr-pill tone-${view.card.tone}">${escHtml(view.card.statusLabel)}</span>
        <span style="font-size:11px;color:var(--muted)">${escHtml(view.card.actor)} · ${escHtml(view.card.sub)}</span>
      </div>
      ${bgtOverviewTopHTML(view)}
      ${bgtStartedFromHTML(view)}
      <div><div class="bgt-lr-label">Progress</div>${bgtProgressListHTML(view.progress)}</div>
    </div>
    <div data-bgt-pane="activity">${turnHost(task)}</div>
    <div data-bgt-pane="evidence">${renderTaskEvidence(view.evidence, renderMd, t => new Date(t).toLocaleString())}</div>
    <div class="bgt-lr-actions">${task.supportedActions?.includes('resume') ? `<button class="bgt-icon-btn" style="width:auto;padding:6px 12px" data-planned-resume="${escHtml(task.id)}">Resume</button>` : ''}<button class="bgt-icon-btn" style="width:auto;height:auto;padding:6px 12px" data-planned-chat-session="${escHtml(taskChatSessionId(task))}">Open chat</button></div>`;
  bindPlannedResumeButtons(body);
  body.querySelectorAll('[data-planned-chat-session]').forEach(button => {
    button.onclick = event => bgtOpenOriginChat(event, button.dataset.plannedChatSession);
  });
  restoreTurn();
  restoreTools();
  bgtSetPanelTab(bgtPanelTab);
}

// --- Side Panel --------------------------------------------------------------
async function openBgtPanel(taskId) {
  if (bgtOpenTaskId !== taskId) bgtPanelTab = 'overview';
  bgtOpenTaskId = taskId;
  window.bgtOpenTaskId = taskId;
  const panel = document.getElementById('bgt-panel');
  if (panel) panel.style.display = 'flex';
  // Clear chat input when switching tasks
  const chatInput = document.getElementById('bgt-chat-input');
  if (chatInput) { chatInput.value = ''; chatInput.disabled = false; chatInput.style.opacity = ''; }
  await bgtRefreshOpenPanel();
  // Highlight the card
  renderBgTasks();
}

function closeBgtPanel() {
  bgtOpenTaskId = null;
  window.bgtOpenTaskId = null;
  const panel = document.getElementById('bgt-panel');
  if (panel) panel.style.display = 'none';
  renderBgTasks();
}

async function bgtRefreshOpenPanel() {
  if (!bgtOpenTaskId) return;
  let task;
  try {
    const data = await api(`/api/bg-tasks/${bgtOpenTaskId}`);
    if (data.success) task = data.task;
    if (task && task.id !== bgtOpenTaskId) return;
  } catch {}
  if (!task) { task = bgtTasks.find(t => t.id === bgtOpenTaskId); }
  if (!task) return;
  // Composer is available for every non-terminal task (running included); planned chats route to their chat.
  const isPlannedTask = task.sourceKind === 'planned_chat' || String(task.id || '').startsWith('chat-plan:');
  const chatRow = document.getElementById('bgt-chat-bar');
  if (chatRow) chatRow.style.display = isPlannedTask || ['complete', 'completed', 'done', 'cancelled'].includes(String(task.status || '').trim().toLowerCase()) ? 'none' : '';
  if (isPlannedTask) {
    const listed = bgtTasks.find(t => t.id === task.id) || {};
    const merged = { ...listed, ...task, sourceKind: 'planned_chat' };
    const plannedTitle = document.getElementById('bgt-panel-title');
    if (plannedTitle) plannedTitle.textContent = cleanTaskTitle(merged);
    const plannedPause = document.getElementById('bgt-panel-pause');
    if (plannedPause) plannedPause.style.display = 'none';
    const plannedBody = document.getElementById('bgt-panel-body');
    if (plannedBody) bgtRenderPlannedPanel(merged, plannedBody);
    return;
  }
  const pendingApprovals = await loadTaskApprovals(task.id);
  try {
    const runs = await loadRecentProcessRuns(12);
    const linked = runs.filter((run) => String(run.taskId || '') === String(task.id));
    bgtRecentProcessRuns = linked.length > 0 ? linked : runs.slice(0, 5);
  } catch {
    bgtRecentProcessRuns = [];
  }
  try {
    bgtCodingWorkspace = await loadCodingWorkspace(String(task.agentWorkspace || '').trim(), String(task.sessionId || '').trim());
  } catch {
    bgtCodingWorkspace = null;
  }

  if (task.id !== bgtOpenTaskId) return;
  const titleEl = document.getElementById('bgt-panel-title');
  if (titleEl) titleEl.textContent = cleanTaskTitle(task) || 'Task Details';
  const lrView = detailSections({ ...(bgtTasks.find(t => t.id === task.id) || {}), ...task });

  const pauseBtn = document.getElementById('bgt-panel-pause');
  if (pauseBtn) {
    if (bgtIsBrainTask(task)) {
      pauseBtn.style.display = 'none';
    } else if (task.status === 'running') {
      pauseBtn.textContent = 'Pause';
      pauseBtn.style.display = '';
    } else if (['paused', 'queued', 'stalled', 'needs_assistance', 'awaiting_user_input'].includes(task.status)) {
      pauseBtn.textContent = 'Resume';
      pauseBtn.style.display = '';
    } else if (task.status === 'failed') {
      pauseBtn.textContent = 'Restart';
      pauseBtn.style.display = '';
    } else {
      pauseBtn.style.display = 'none';
    }
  }

  const body = document.getElementById('bgt-panel-body');
  if (!body) return;

  // Preserve collapse state before re-render
  const wsBodyEl = document.getElementById('coding-workspace-body');
  const prBodyEl = document.getElementById('process-runs-body');
  const wsExpanded = wsBodyEl ? wsBodyEl.style.display !== 'none' : false;
  const prExpanded = prBodyEl ? prBodyEl.style.display !== 'none' : false;

  const plan = task.plan || [];
  const journal = task.journal || [];
  const progressItems = getTaskProgressItems(task);
  const stepsDone = progressItems.filter(s => s.status === 'done' || s.status === 'skipped').length;
  const totalSteps = progressItems.length > 0 ? progressItems.length : plan.length;
  const lastTool = task.lastToolCall || '—';
  const lastToolAt = task.lastToolCallAt ? new Date(task.lastToolCallAt).toLocaleTimeString() : '—';
  const channel = task.channel === 'telegram' ? 'Telegram' : 'Web UI';
  const startedAt = task.startedAt ? new Date(task.startedAt).toLocaleString() : '—';
  const displayStatus = bgtNormalizeStatus(task.status);
  const brainLabel = bgtBrainTaskLabel(task);
  const statusColor = { running:'#0d4faf', queued:'#7c4d00', paused:'#555', stalled:'#9c1a1a', needs_assistance:'#6d2d9e', complete:'#1a6e35', failed:'#9c1a1a' };
  const sc = statusColor[displayStatus] || '#555';

  const stepsHTML = renderChecklistItemsHTML(progressItems, { maxText: 200 });


  // Build assistance block outside template literal to avoid backtick nesting issues
  let assistanceHTML = '';
  const taskStatusNorm = String(task.status || '').trim().toLowerCase();
  const pauseAnalysisHtml = task.pauseAnalysis?.message
    ? `<div style="margin-top:10px;background:color-mix(in srgb, var(--text) 4%, transparent);border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:10px;padding:10px 12px;color:#c4b5fd">
        <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:#c4b5fd;margin-bottom:6px">AI Recovery Plan</div>
        <div style="font-size:12px;line-height:1.6">${renderMd(task.pauseAnalysis.message)}</div>
      </div>`
    : '';
  const recoveryTurns = Array.isArray(task.recoveryConversation)
    ? task.recoveryConversation.filter(turn => turn).slice(-16)
    : [];
  const canChatWithTask = ['needs_assistance', 'paused', 'stalled', 'awaiting_user_input', 'failed'].includes(taskStatusNorm);
  const recoveryConversationHtml = (recoveryTurns.length > 0 || canChatWithTask)
    ? `<div style="border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:10px;background:color-mix(in srgb, var(--text) 4%, transparent);overflow:hidden">
        <div style="padding:8px 12px;font-size:11px;font-weight:800;color:#c4b5fd;border-bottom:1px solid #f0e7ff">Task Chat & Recovery Trail</div>
        <div style="display:flex;flex-direction:column;gap:8px;padding:10px 12px">
          ${recoveryTurns.length > 0 ? recoveryTurns.map((turn) => {
            const isUser = turn.role === 'user';
            const bg = isUser ? '#efe5ff' : '#f8f5ff';
            const color = isUser ? '#4c1d95' : '#3d1a6e';
            const source = String(turn.source || '');
            const label = source === 'team_manager'
              ? 'Manager Response to Proposal Executor'
              : source === 'pause_analysis'
                ? 'Pause Analysis'
                : isUser ? 'You' : 'Prometheus';
            const body = isUser ? escHtml(turn.content || '') : renderMd(turn.content || '');
            return `<div style="align-self:${isUser ? 'flex-end' : 'flex-start'};max-width:92%;background:${bg};border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:10px;padding:8px 10px;color:${color};font-size:12px;line-height:1.55">
              <div style="font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;opacity:0.7;margin-bottom:4px">${label}</div>
              <div>${body}</div>
            </div>`;
          }).join('') : '<div style="color:var(--muted);font-size:12px">No recovery messages yet.</div>'}
	          ${canChatWithTask ? `<div style="display:flex;gap:8px;border-top:1px solid #f0e7ff;padding-top:10px">
            <textarea id="task-reply-input" rows="2" placeholder="Type your reply - the agent will see this and continue..." style="flex:1;resize:none;border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:8px;padding:8px;font-size:12px;font-family:inherit;background:color-mix(in srgb, var(--text) 4%, transparent);color:var(--text)"></textarea>
            <button id="task-reply-send" data-taskid="${escHtml(task.id)}" style="background:#7c3aed;color:#fff;border:none;border-radius:8px;padding:8px 14px;font-size:12px;font-weight:700;cursor:pointer;align-self:flex-end">Send</button>
	          </div>` : ''}
        </div>
      </div>`
    : '';
  console.log('[BGT panel] task.status =', JSON.stringify(task.status), 'norm =', taskStatusNorm);
  if (pendingApprovals.length === 0 && (taskStatusNorm === 'needs_assistance' || taskStatusNorm === 'paused' || taskStatusNorm === 'stalled' || taskStatusNorm === 'failed' || taskStatusNorm === 'awaiting_user_input')) {
    const isFailedTask = taskStatusNorm === 'failed';
    const lastPause = [...journal].reverse().find(e => isFailedTask ? e.type === 'error' : (e.type === 'pause' || e.type === 'error'));
    const lastStatusPush = [...journal].reverse().find(e => e.type === 'status_push' && e.content);
    const pauseMsg = escHtml((lastPause?.content || (isFailedTask ? task.finalSummary : '') || lastStatusPush?.content || (isFailedTask ? 'Task failed.' : 'Task paused and waiting for input.')).replace(/^Task paused for assistance:\s*/i, ''));
    const pauseDetail = lastPause?.detail ? escHtml(lastPause.detail.slice(0, 300)) : '';
    const clarificationMsg = task.pendingClarificationQuestion
      ? '<div style="font-size:11px;color:#c4b5fd;margin-top:6px"><strong>Pending question:</strong> ' + escHtml(task.pendingClarificationQuestion) + '</div>'
      : '';
    assistanceHTML = '<div style="background:color-mix(in srgb, #a78bfa 12%, transparent);border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:10px;padding:12px 14px;font-size:12px;line-height:1.6;color:#c4b5fd">'
      + '<div style="font-weight:800;margin-bottom:6px">' + (isFailedTask ? '❌ Task failed' : '⚠️ Task needs your input') + '</div>'
      + '<div style="color:#c4b5fd;margin-bottom:' + (pauseDetail ? '6px' : '0') + '">' + pauseMsg + '</div>'
      + (pauseDetail ? '<div style="font-size:11px;color:#c4b5fd;opacity:0.8;margin-bottom:4px">' + pauseDetail + '</div>' : '')
      + clarificationMsg
      + pauseAnalysisHtml
      + '</div>';
  }

  const restoreTurn = retainTurn(body);
  const restoreTools = rememberTaskTools(body);
  const approvalHTML = pendingApprovals.length > 0
    ? `<div class="chat-live-approvals">${pendingApprovals.map(renderTaskApprovalCard).join('')}</div>`
    : '';

  body.innerHTML = `
    ${bgtTabsHTML()}
    <div data-bgt-pane="overview" style="display:flex;flex-direction:column;gap:14px">
    <!-- Status row -->
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <span style="font-size:11px;background:var(--line);border-radius:999px;padding:2px 10px;font-weight:700;color:${sc}">${STATUS_ICON[displayStatus] || '●'} ${displayStatus.replace(/_/g,' ')}</span>
      <span style="font-size:11px;color:var(--muted)">${channel}</span>
      <span style="font-size:11px;color:var(--muted)">Started ${startedAt}</span>
    </div>

    ${brainLabel ? `<div style="background:color-mix(in srgb, #a78bfa 12%, transparent);border:1px solid color-mix(in srgb, #a78bfa 25%, transparent);border-radius:10px;padding:9px 12px;font-size:11px;color:#c4b5fd;line-height:1.5">
      <strong>${escHtml(brainLabel)}</strong>${task.brainDate ? ` · ${escHtml(String(task.brainDate))}` : ''}${task.brainRunId ? `<br><span style="opacity:.78">Run ${escHtml(String(task.brainRunId))}</span>` : ''}${task.brainArtifact ? `<br><span style="opacity:.78">Primary artifact: ${escHtml(String(task.brainArtifact))}</span>` : ''}
    </div>` : ''}

	    <!-- Attention: why it stopped / what it needs (top of Overview) -->
	    ${assistanceHTML || bgtOverviewTopHTML(lrView)}

    <!-- Result pinned when done -->
    ${task.finalSummary ? `<div class="bgt-lr-result tone-${lrView.card.tone}">
      <div class="bgt-lr-label">Result</div>
      ${renderMd(task.finalSummary)}
    </div>` : ''}

    ${bgtStartedFromHTML(lrView)}

		    <!-- Approval cards -->
		    ${approvalHTML}

        <!-- Completed/read-only recovery trail -->
        ${!assistanceHTML && !approvalHTML ? recoveryConversationHtml : ''}

		    <!-- Stats row -->
    <div style="display:flex;gap:12px;flex-wrap:wrap">
      <div style="flex:1;min-width:100px;background:var(--panel-2);border-radius:10px;padding:10px 12px">
        <div style="font-size:10px;color:var(--muted);text-transform:uppercase;font-weight:700;margin-bottom:2px">Progress</div>
        <div style="font-size:18px;font-weight:800">${stepsDone}<span style="font-size:12px;color:var(--muted)">/${totalSteps}</span></div>
        <div style="font-size:10px;color:var(--muted)">steps done</div>
      </div>
      <div style="flex:1;min-width:100px;background:var(--panel-2);border-radius:10px;padding:10px 12px">
        <div style="font-size:10px;color:var(--muted);text-transform:uppercase;font-weight:700;margin-bottom:2px">Last Tool</div>
        <div style="font-size:12px;font-weight:700;word-break:break-all">${escHtml(lastTool.slice(0,30))}</div>
        <div style="font-size:10px;color:var(--muted)">${lastToolAt}</div>
      </div>
    </div>

    <!-- Progress checklist (with per-step durations when known) -->
    <div>
      <div class="bgt-lr-label">Progress</div>
      ${bgtProgressListHTML(lrView.progress)}
    </div>

    <!-- Coding workspace -->
    <div id="coding-workspace-section">
      <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin-bottom:6px;display:flex;align-items:center;gap:8px;cursor:pointer" onclick="toggleCodingWorkspace()">
        <span>Coding Workspace</span>
        <span id="coding-workspace-toggle" style="margin-left:auto;font-size:10px">▼ show</span>
      </div>
      <div id="coding-workspace-body" style="display:none">${renderCodingWorkspacePanel(bgtCodingWorkspace)}</div>
    </div>

    <!-- Manager/Worker status indicator (only shown when manager is active) -->
    ${task.managerEnabled ? `<div id="manager-status-bar" style="background:color-mix(in srgb, var(--brand) 14%, transparent);border:1px solid color-mix(in srgb, var(--brand) 30%, transparent);border-radius:10px;padding:8px 12px;font-size:11px;font-weight:700;color:var(--brand);display:flex;align-items:center;gap:8px">
      <span id="manager-status-icon">⚙️</span>
      <span id="manager-status-text">Manager/Worker mode active</span>
      ${task.executorProvider ? `<span style="font-weight:400;color:#555;margin-left:auto">Worker: ${escHtml(task.executorProvider)}</span>` : ''}
    </div>` : ''}

    <!-- Supervised command runs -->
    <div id="process-runs-section">
      <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin-bottom:6px;display:flex;align-items:center;gap:8px;cursor:pointer" onclick="toggleCommandRuns()">
        <span>Command Runs</span>
        <span id="process-runs-count" style="font-weight:400;opacity:0.6">${bgtRecentProcessRuns.length ? `${bgtRecentProcessRuns.length} recent` : ''}</span>
        <span id="process-runs-toggle" style="margin-left:auto;font-size:10px">▼ show</span>
      </div>
      <div id="process-runs-body" class="process-runs-list" style="display:none">${renderProcessRunsHTML(bgtRecentProcessRuns)}</div>
    </div>

    </div>

    <!-- Activity shows only the public projection. -->
    <div data-bgt-pane="activity" style="display:flex;flex-direction:column;gap:14px">
      ${turnHost(task)}
    </div>

    <!-- Evidence tab -->
    <div data-bgt-pane="evidence" style="display:flex;flex-direction:column;gap:14px">
    <!-- Evidence Bus panel (collapsible) -->
    <div id="evidence-bus-section">
      <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin-bottom:6px;display:flex;align-items:center;gap:8px;cursor:pointer" onclick="toggleEvidenceBus()">
        <span>Evidence Bus</span>
        <span id="evidence-bus-count" style="font-weight:400;opacity:0.6"></span>
        <span id="evidence-bus-toggle" style="margin-left:auto;font-size:10px">▼ show</span>
      </div>
      <div id="evidence-bus-body" style="display:none"></div>
    </div>

    ${lrView.artifacts.length ? `<div><div class="bgt-lr-label">Artifacts</div><ul style="margin:0;padding-left:18px;font-size:12px">${lrView.artifacts.map(a => `<li>${escHtml(String(a?.path || a?.name || a || '').slice(0, 240))}</li>`).join('')}</ul></div>` : ''}
    </div>

    <!-- Finished-task actions -->
    ${(displayStatus === 'complete' || displayStatus === 'failed') ? `
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button onclick="bgtCreateSkillProposal('${escHtml(task.id)}')" style="border:1px solid color-mix(in srgb, var(--text) 12%, transparent);background:var(--panel);color:var(--text);border-radius:8px;padding:6px 14px;font-size:12px;font-weight:700;cursor:pointer">Draft Skill</button>
      <button onclick="bgtDeleteTask('${escHtml(task.id)}')" style="border:none;background:color-mix(in srgb, #ef4444 12%, transparent);color:#f87171;border-radius:8px;padding:6px 14px;font-size:12px;font-weight:700;cursor:pointer">Remove</button>
    </div>` : ''}
  `;

  restoreTurn();
  restoreTools();
  bgtSetPanelTab(bgtPanelTab);
  // Restore collapse state for coding workspace and command runs
  const wsBodyNew = document.getElementById('coding-workspace-body');
  const wsToggleNew = document.getElementById('coding-workspace-toggle');
  if (wsBodyNew && wsExpanded) {
    wsBodyNew.style.display = 'block';
    if (wsToggleNew) wsToggleNew.textContent = '▲ hide';
  }
  const prBodyNew = document.getElementById('process-runs-body');
  const prToggleNew = document.getElementById('process-runs-toggle');
  if (prBodyNew && prExpanded) {
    prBodyNew.style.display = 'block';
    if (prToggleNew) prToggleNew.textContent = '▲ hide';
  }

  // Auto-expand evidence bus for cron tasks (they always write notes) or if entries already exist
  if (task.scheduleId) {
    const busBody = document.getElementById('evidence-bus-body');
    const busToggle = document.getElementById('evidence-bus-toggle');
    if (busBody && busBody.style.display === 'none') {
      busBody.style.display = 'block';
      if (busToggle) busToggle.textContent = '▲ hide';
      loadEvidenceBusEntries(task.id);
    }
  }

  // Wire up the reply send button via JS (avoids inline onclick escaping issues)
  const sendBtn = document.getElementById('task-reply-send');
  if (sendBtn) {
    sendBtn.addEventListener('click', () => bgtSendReply(sendBtn.dataset.taskid));
  }

  // Also allow Enter (without Shift) in the textarea to send
  const replyInput = document.getElementById('task-reply-input');
  if (replyInput) {
    replyInput.addEventListener('keydown', (e) => {
      if (sendsChat(e)) {
        e.preventDefault();
        bgtSendReply(sendBtn ? sendBtn.dataset.taskid : bgtOpenTaskId);
      }
    });
  }
}

// --- Actions -----------------------------------------------------------------
async function bgtPauseResume() {
  if (!bgtOpenTaskId) return;
  const task = bgtTasks.find(t => t.id === bgtOpenTaskId);
  if (!task) return;
  if (bgtIsBrainTask(task)) return;
  if (task.status === 'running') {
    // Pause
    try { await api(`/api/bg-tasks/${bgtOpenTaskId}/pause`, { method: 'POST' }); } catch {}
  } else if (['paused', 'queued', 'stalled', 'needs_assistance', 'awaiting_user_input'].includes(task.status)) {
    // Resume
    try { await api(`/api/bg-tasks/${bgtOpenTaskId}/resume`, { method: 'POST' }); } catch {}
  } else if (task.status === 'failed') {
    // Restart failed task with previous-run context
    try { await api(`/api/bg-tasks/${bgtOpenTaskId}/restart`, { method: 'POST' }); } catch {}
  }
  await refreshBgTasks();
  await bgtRefreshOpenPanel();
}

async function bgtCreateSkillProposal(taskId) {
  if (!taskId) return;
  try {
    const result = await api(ENDPOINTS.bgTaskSkillProposal(taskId), { method: 'POST' });
    if (!result?.success) {
      bgtToast('Skill draft failed', result?.error || 'Could not create draft skill');
      return;
    }
    bgtToast('Skill draft created', result.path || 'Draft saved');
    await bgtRefreshOpenPanel();
  } catch (err) {
    bgtToast('Skill draft failed', err?.message || 'Could not create draft skill');
  }
}

function bgtOpenOriginChat(e, sessionId) {
  if (e) e.preventDefault();
  if (!sessionId) return;
  if (typeof window.openSession === 'function') window.openSession(sessionId);
}

async function bgtNeedsYouReply(itemId) {
  const item = bgtNeedsYouItems.find((entry) => String(entry.id) === String(itemId));
  if (!item) return;
  bgtOpenOriginChat(null, item.sessionId);
}

async function bgtResolveApproval(approvalId, action, grantScope = '') {
  if (!approvalId || !action) return;
  const endpoint = action === 'approve'
    ? `/api/approvals/${approvalId}/approve`
    : `/api/approvals/${approvalId}/deny`;
  try {
    const result = await api(endpoint, { method: 'POST', body: JSON.stringify(grantScope ? { grantScope } : {}) });
    if (!result?.success) {
      showToast(result?.error || 'Could not resolve approval');
      return;
    }
    bgtToast(action === 'approve' ? 'Approval granted' : 'Approval rejected', grantScope ? `Permission: ${grantScope}` : 'Task updated');
    await refreshBgTasks();
    await bgtRefreshOpenPanel();
  } catch (err) {
    console.error('[BGT] resolve approval error:', err);
    showToast(err?.message || 'Could not resolve approval');
  }
}

async function bgtSendReply(taskId) {
  const input = document.getElementById('task-reply-input');
  if (!input) return;
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  input.disabled = true;
  try {
    const result = await api(`/api/bg-tasks/${taskId}/message`, { method: 'POST', body: JSON.stringify({ message }) });
    if (result.success) {
      bgtToast(result.steered ? 'Task steered live' : result.resumed ? 'Guidance sent; task resumed' : 'Guidance queued', result.message || 'No new task was created');
      // Refresh the panel after a short delay to show the journal update
      setTimeout(() => bgtRefreshOpenPanel(), 800);
    } else {
      alert('Failed to send: ' + (result.error || 'unknown error'));
    }
  } catch (e) {
    alert('Error sending message: ' + e.message);
  } finally {
    input.disabled = false;
    input.focus();
  }
}

async function bgtChatSend() {
  const input = document.getElementById('bgt-chat-input');
  if (!input || !bgtOpenTaskId) return;
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  input.disabled = true;
  input.style.opacity = '0.5';
  try {
    const result = await api(`/api/bg-tasks/${bgtOpenTaskId}/message`, { method: 'POST', body: JSON.stringify({ message }) });
    if (result.success) {
      bgtToast(result.steered ? 'Task steered live' : result.resumed ? 'Guidance sent; task resumed' : 'Guidance queued', result.message || 'No new task was created');
      // Show optimistic sent indicator in journal area
      const body = document.getElementById('bgt-panel-body');
      if (body) {
        const sentDiv = document.createElement('div');
        sentDiv.style.cssText = 'background:var(--brand);color:#fff;border-radius:8px;padding:6px 10px;font-size:12px;align-self:flex-end;max-width:80%;word-break:break-word;opacity:0.85';
        sentDiv.textContent = '\u2192 ' + message;
        body.appendChild(sentDiv);
        body.scrollTop = body.scrollHeight;
      }
      // Refresh panel after short delay to show journal update
      setTimeout(() => bgtRefreshOpenPanel(), 1000);
    } else {
      alert('Failed to send: ' + (result.error || 'unknown error'));
    }
  } catch (e) {
    alert('Error: ' + e.message);
  } finally {
    input.disabled = false;
    input.style.opacity = '';
    input.focus();
  }
}

async function bgtDeleteTask(taskId, status) {
  const isActive = status && status !== 'complete' && status !== 'failed';
  const msg = isActive
    ? 'This task is still active. Remove it from the board anyway?'
    : 'Remove this task from the board?';
  const confirmed = await new Promise(r => showConfirm(msg, () => r(true), () => r(false), {
    title: 'Remove Task',
    confirmText: 'Remove',
    danger: isActive,
  }));
  if (!confirmed) return;
  try { await api(`/api/bg-tasks/${taskId}`, { method: 'DELETE' }); } catch {}
  if (bgtOpenTaskId === taskId) closeBgtPanel();
  await refreshBgTasks();
}

// --- Toast notification -------------------------------------------------------
// -- Evidence Bus UI helpers ------------------------------------------------------------------

function toggleCodingWorkspace() {
  const body = document.getElementById('coding-workspace-body');
  const toggle = document.getElementById('coding-workspace-toggle');
  if (!body) return;
  const isHidden = body.style.display === 'none';
  body.style.display = isHidden ? 'block' : 'none';
  if (toggle) toggle.textContent = isHidden ? '▲ hide' : '▼ show';
}

function toggleCommandRuns() {
  const body = document.getElementById('process-runs-body');
  const toggle = document.getElementById('process-runs-toggle');
  if (!body) return;
  const isHidden = body.style.display === 'none';
  body.style.display = isHidden ? 'block' : 'none';
  if (toggle) toggle.textContent = isHidden ? '▲ hide' : '▼ show';
}

function toggleEvidenceBus() {
  const body = document.getElementById('evidence-bus-body');
  const toggle = document.getElementById('evidence-bus-toggle');
  if (!body) return;
  const isHidden = body.style.display === 'none';
  body.style.display = isHidden ? 'block' : 'none';
  if (toggle) toggle.textContent = isHidden ? '\u25b2 hide' : '\u25bc show';
  // Load entries when first opened
  if (isHidden && bgtOpenTaskId) loadEvidenceBusEntries(bgtOpenTaskId);
}

async function loadEvidenceBusEntries(taskId) {
  try {
    const data = await fetch(`/api/bg-tasks/${taskId}/evidence`).then(r => r.json());
    const entries = data.entries || [];
    const count = document.getElementById('evidence-bus-count');
    if (count) count.textContent = `(${entries.length} entries)`;
    const body = document.getElementById('evidence-bus-body');
    if (!body) return;
    if (entries.length === 0) {
      body.innerHTML = '<div style="color:var(--muted);font-size:11px;padding:6px">No evidence yet.</div>';
      return;
    }
    body.innerHTML = renderTaskEvidence(entries, renderMd, t => new Date(t).toLocaleString());
    // Update entry count
    if (count) count.textContent = `(${entries.length} entries)`;
  } catch (err) {
    console.error('loadEvidenceBusEntries error:', err);
  }
}

function appendEvidenceBusEntry(entry) {
  // Update count
  const count = document.getElementById('evidence-bus-count');
  if (count) {
    const cur = parseInt(count.textContent.replace(/\D/g,'')) || 0;
    count.textContent = `(${cur + 1} entries)`;
  }
  // If bus body is visible, reload
  const body = document.getElementById('evidence-bus-body');
  if (body && body.style.display !== 'none' && bgtOpenTaskId) {
    loadEvidenceBusEntries(bgtOpenTaskId);
  }
}

function updateManagerStatusBar(text, color) {
  const bar = document.getElementById('manager-status-bar');
  const icon = document.getElementById('manager-status-icon');
  const textEl = document.getElementById('manager-status-text');
  if (!bar) return;
  if (color) bar.style.color = color;
  if (icon) {
    // Pick icon based on content
    if (text.startsWith('🧭')) icon.textContent = '🧭';
    else if (text.startsWith('⚙')) icon.textContent = '⚙️';
    else if (text.startsWith('✅') || text.startsWith('\u2713')) icon.textContent = '✅';
    else if (text.startsWith('🔁') || text.startsWith('\u21ba')) icon.textContent = '🔁';
    else icon.textContent = '⚙️';
  }
  if (textEl) textEl.textContent = text;
}

// bgtToast — imported from utils.js


// ─── Error Response Panel ──────────────────────────────────────

let _errTaskId = null;
let _errTemplate = null;
let _errSelectedAction = null;
let _errCategory = null;
let _errBackdrop = null;

function _getOrCreateErrorBackdrop() {
  if (_errBackdrop) return _errBackdrop;
  _errBackdrop = document.createElement('div');
  _errBackdrop.id = 'error-response-backdrop';
  _errBackdrop.style.cssText = 'position:fixed;inset:0;background:rgba(10,20,40,0.45);z-index:9997;display:none';
  _errBackdrop.addEventListener('click', closeErrorResponse);
  document.body.appendChild(_errBackdrop);
  return _errBackdrop;
}

function showErrorResponsePanel(taskId, category, errorMessage, errorDetail, template) {
  _errTaskId = taskId;
  _errTemplate = template;
  _errSelectedAction = null;
  _errCategory = category;

  // Title & description
  const titleEl = document.getElementById('error-response-title');
  const descEl = document.getElementById('error-response-desc');
  if (titleEl) titleEl.textContent = template?.title || ('\u26a0\ufe0f ' + (category || 'Error').toUpperCase());
  if (descEl) descEl.textContent = template?.description || errorMessage || 'The task needs your help to continue.';

  // Render options
  const optionsEl = document.getElementById('error-response-options');
  if (optionsEl) {
    optionsEl.innerHTML = '';
    const options = template?.options || [
      { id: 'retry_now', label: '\u27f3 Retry Now', icon: '\u27f3' },
      { id: 'skip', label: '\u229a Skip Step', icon: '\u229a' },
      { id: 'cancel', label: '\u2715 Cancel Task', icon: '\u2715', danger: true },
    ];
    options.forEach(opt => {
      const btn = document.createElement('button');
      btn.className = 'error-option-btn' + (opt.danger ? ' danger' : '');
      btn.dataset.actionId = opt.id;
      btn.innerHTML = `<strong>${escHtml(opt.icon || '')} ${escHtml(opt.label)}</strong>${opt.description ? `<br><span style="font-weight:400;opacity:0.75">${escHtml(opt.description)}</span>` : ''}`;
      btn.addEventListener('click', () => selectErrorOption(opt));
      optionsEl.appendChild(btn);
    });
  }

  // Clear inputs
  const inputsEl = document.getElementById('error-response-inputs');
  if (inputsEl) {
    inputsEl.innerHTML = '';
    inputsEl.classList.remove('visible');
  }

  // Reset submit button
  const submitBtn = document.getElementById('error-response-submit-btn');
  if (submitBtn) submitBtn.disabled = true;

  // Show backdrop + panel
  const backdrop = _getOrCreateErrorBackdrop();
  backdrop.style.display = 'block';
  const panel = document.getElementById('error-response-panel');
  if (panel) panel.classList.add('visible');

  // Notification toast
  bgtToast('\u26a0\ufe0f Task needs help', (template?.title || category || 'Error') + ' — see panel');
}

function selectErrorOption(opt) {
  _errSelectedAction = opt.id;

  // Highlight selected
  document.querySelectorAll('.error-option-btn').forEach(b => b.classList.remove('selected'));
  const btn = document.querySelector(`.error-option-btn[data-action-id="${opt.id}"]`);
  if (btn) btn.classList.add('selected');

  // Show input fields if this option requires them
  const inputsEl = document.getElementById('error-response-inputs');
  if (inputsEl) {
    inputsEl.innerHTML = '';
    inputsEl.classList.remove('visible');

    const triggerInputs = opt.triggerInputs || [];
    const allFields = _errTemplate?.requiredInputs || [];
    const fieldsToShow = triggerInputs.length > 0
      ? allFields.filter(f => triggerInputs.includes(f.id))
      : [];

    if (fieldsToShow.length > 0) {
      fieldsToShow.forEach(field => {
        const wrap = document.createElement('div');
        wrap.className = 'input-field';
        const label = document.createElement('label');
        label.textContent = field.label;
        label.setAttribute('for', 'err-input-' + field.id);
        const input = document.createElement('input');
        input.id = 'err-input-' + field.id;
        input.type = field.type || 'text';
        input.placeholder = field.placeholder || '';
        input.dataset.fieldId = field.id;
        if (field.validation === 'digits_only') {
          input.inputMode = 'numeric';
          input.pattern = '[0-9]*';
          input.maxLength = 8;
        }
        wrap.appendChild(label);
        wrap.appendChild(input);
        inputsEl.appendChild(wrap);
      });
      inputsEl.classList.add('visible');
      // Focus first input
      const firstInput = inputsEl.querySelector('input');
      if (firstInput) setTimeout(() => firstInput.focus(), 80);
    }
  }

  // Enable submit unless it's cancel (which submits immediately)
  const submitBtn = document.getElementById('error-response-submit-btn');
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = opt.danger ? 'Cancel Task' : 'Continue';
  }
}

function closeErrorResponse() {
  _errTaskId = null;
  _errTemplate = null;
  _errSelectedAction = null;
  _errCategory = null;

  const backdrop = document.getElementById('error-response-backdrop');
  if (backdrop) backdrop.style.display = 'none';
  const panel = document.getElementById('error-response-panel');
  if (panel) panel.classList.remove('visible');
}

async function submitErrorResponse() {
  if (!_errTaskId || !_errSelectedAction) return;

  const action = _errSelectedAction;
  const category = _errCategory;

  // Collect input values
  const inputs = {};
  document.querySelectorAll('#error-response-inputs input[data-field-id]').forEach(el => {
    if (el.value.trim()) inputs[el.dataset.fieldId] = el.value.trim();
  });

  // Validate required fields for credential action
  if (action === 'credentials') {
    if (!inputs.email) {
      const emailEl = document.getElementById('err-input-email');
      if (emailEl) { emailEl.style.borderColor = 'var(--err)'; emailEl.focus(); }
      return;
    }
    if (!inputs.password) {
      const pwEl = document.getElementById('err-input-password');
      if (pwEl) { pwEl.style.borderColor = 'var(--err)'; pwEl.focus(); }
      return;
    }
  }

  if (action === 'verification_code') {
    if (!inputs.code) {
      const codeEl = document.getElementById('err-input-code');
      if (codeEl) { codeEl.style.borderColor = 'var(--err)'; codeEl.focus(); }
      return;
    }
  }

  // Disable submit to prevent double-send
  const submitBtn = document.getElementById('error-response-submit-btn');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Sending…'; }

  try {
    const resp = await fetch(`/api/bg-tasks/${_errTaskId}/error-response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, category, inputs }),
    });
    const data = await resp.json();
    if (data.success) {
      closeErrorResponse();
      if (data.resumed) {
        bgtToast('\u2705 Task resuming', 'Agent is continuing with your response');
        // Refresh the kanban board to show updated status
        if (typeof refreshBgTasks === 'function') setTimeout(refreshBgTasks, 800);
      } else {
        bgtToast('Task cancelled', 'Task has been stopped');
        if (typeof refreshBgTasks === 'function') setTimeout(refreshBgTasks, 400);
      }
    } else {
      bgtToast('\u274c Error', data.error || 'Failed to submit response');
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Continue'; }
    }
  } catch (err) {
    console.error('[ErrorResponse] Submit failed:', err);
    bgtToast('\u274c Network error', 'Could not submit response');
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Continue'; }
  }
}

// Hook into the existing WebSocket message handler
// We extend the onmessage handler after the page loads
(function patchWebSocketForErrorResponse() {
  function applyPatch() {
    // Find the ws variable — it’s declared in a closure, so we intercept via MutationObserver
    // Alternative: override addEventListener on WebSocket prototype to intercept messages
    const _origOnMessage = WebSocket.prototype.__defineGetter__
      ? null
      : null; // not needed — use event listener approach below

    // We hook into the document-level custom event that server-v2’s WS handler
    // already dispatches. If that’s not available, we’ll patch the WS directly.
    document.addEventListener('ws:message', handleErrorResponseWsEvent);

    // Also directly patch any open WebSocket connections by overriding WebSocket prototype
    const _OrigWS = window.WebSocket;
    window.WebSocket = function(...args) {
      const ws = new _OrigWS(...args);
      const _origAddEventListener = ws.addEventListener.bind(ws);
      ws.addEventListener = function(type, listener, ...rest) {
        if (type === 'message') {
          const wrappedListener = function(e) {
            try {
              const msg = JSON.parse(e.data);
              if (msg.type === 'task_error_requires_response') {
                handleErrorResponseWsEvent({ detail: msg });
              }
            } catch {}
            return listener.call(this, e);
          };
          return _origAddEventListener('message', wrappedListener, ...rest);
        }
        return _origAddEventListener(type, listener, ...rest);
      };
      // Also patch onmessage setter
      let _onmsgHandler = null;
      Object.defineProperty(ws, 'onmessage', {
        get: () => _onmsgHandler,
        set: (fn) => {
          _onmsgHandler = fn;
          _origAddEventListener('message', (e) => {
            try {
              const msg = JSON.parse(e.data);
              if (msg.type === 'task_error_requires_response') {
                handleErrorResponseWsEvent({ detail: msg });
              }
            } catch {}
            if (_onmsgHandler) _onmsgHandler.call(ws, e);
          });
        },
        configurable: true,
      });
      return ws;
    };
    // Copy static properties
    Object.assign(window.WebSocket, _OrigWS);
    window.WebSocket.prototype = _OrigWS.prototype;
    window.WebSocket.CONNECTING = _OrigWS.CONNECTING;
    window.WebSocket.OPEN = _OrigWS.OPEN;
    window.WebSocket.CLOSING = _OrigWS.CLOSING;
    window.WebSocket.CLOSED = _OrigWS.CLOSED;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyPatch);
  } else {
    applyPatch();
  }
})();

function handleErrorResponseWsEvent(e) {
  const msg = e.detail || e;
  if (!msg || msg.type !== 'task_error_requires_response') return;
  showErrorResponsePanel(
    msg.taskId,
    msg.errorCategory,
    msg.errorMessage,
    msg.errorDetail,
    msg.template,
  );
}



// ─── Expose on window for HTML onclick handlers ────────────────
window.refreshBgTasks = refreshBgTasks;
window.openManagedThread = openManagedThread;
window.cancelManagedThread = cancelManagedThread;
window.toggleBgtEditMode = toggleBgtEditMode;
window.bgtHideTask = bgtHideTask;
window.bgtOpenCardFromClick = bgtOpenCardFromClick;
window.bgtHandleCardDragStart = bgtHandleCardDragStart;
window.bgtHandleCardDragEnd = bgtHandleCardDragEnd;
window.bgtHandleColumnDragOver = bgtHandleColumnDragOver;
window.bgtHandleColumnDragEnter = bgtHandleColumnDragEnter;
window.bgtHandleColumnDragLeave = bgtHandleColumnDragLeave;
window.bgtHandleColumnDrop = bgtHandleColumnDrop;
window.bgtLoadOlderTasks = bgtLoadOlderTasks;
window.bgtToggleColumnMore = bgtToggleColumnMore;
window.openBgtPanel = openBgtPanel;
window.bgtSetPanelTab = bgtSetPanelTab;
window.closeBgtPanel = closeBgtPanel;
window.bgtRefreshOpenPanel = bgtRefreshOpenPanel;
window.bgtPauseResume = bgtPauseResume;
window.bgtCreateSkillProposal = bgtCreateSkillProposal;
window.bgtResolveApproval = bgtResolveApproval;
window.bgtOpenOriginChat = bgtOpenOriginChat;
window.bgtNeedsYouReply = bgtNeedsYouReply;
window.bgtSendReply = bgtSendReply;
window.bgtChatSend = bgtChatSend;
window.bgtDeleteTask = bgtDeleteTask;
window.toggleEvidenceBus = toggleEvidenceBus;
window.toggleCodingWorkspace = toggleCodingWorkspace;
window.toggleCommandRuns = toggleCommandRuns;
window.loadEvidenceBusEntries = loadEvidenceBusEntries;
window.appendEvidenceBusEntry = appendEvidenceBusEntry;
window.updateManagerStatusBar = updateManagerStatusBar;
window.bgtNormalizeStatus = bgtNormalizeStatus;
window.showErrorResponsePanel = showErrorResponsePanel;
window.selectErrorOption = selectErrorOption;
window.closeErrorResponse = closeErrorResponse;
window.submitErrorResponse = submitErrorResponse;
window.handleErrorResponseWsEvent = handleErrorResponseWsEvent;
// bgtToast already on window via utils.js import

// ─── WS Event Handlers (F5) ────────────────────────────────────
// Task events arrive several times a second while agents work (tool calls, steps,
// planned-chat updates). Each board refresh is three gateway reads plus a full
// board render, so event-driven refreshes coalesce into one per 400 ms and never
// overlap. The open task panel refreshes only while Tasks is on screen and catches
// up when the user comes back (refreshBgTasks runs on entering the view).
const BGT_EVENT_REFRESH_DELAY_MS = 400;
let bgtEventRefreshTimer = 0;
let bgtEventRefreshInFlight = false;
let bgtEventRefreshAgain = false;

function scheduleBgTasksRefreshFromEvent() {
  if (window.currentMode !== 'bgtasks' || bgtEventRefreshTimer) return;
  if (bgtEventRefreshInFlight) { bgtEventRefreshAgain = true; return; }
  bgtEventRefreshTimer = setTimeout(async () => {
    bgtEventRefreshTimer = 0;
    if (window.currentMode !== 'bgtasks') return;
    bgtEventRefreshInFlight = true;
    try {
      await refreshBgTasks({ goals: false });
    } catch (err) {
      console.error('[BGT] event refresh error:', err);
    } finally {
      bgtEventRefreshInFlight = false;
      if (bgtEventRefreshAgain) {
        bgtEventRefreshAgain = false;
        scheduleBgTasksRefreshFromEvent();
      }
    }
  }, BGT_EVENT_REFRESH_DELAY_MS);
}

function refreshOpenBgtPanelFromEvent(taskId) {
  if (!window.bgtOpenTaskId || taskId !== window.bgtOpenTaskId) return;
  if (window.currentMode === 'bgtasks') bgtRefreshOpenPanel();
  else bgtOpenPanelStale = true;
}

const _taskEvents = ['planned_chat_updated','task_running','task_complete','task_paused','task_failed',
  'task_needs_assistance','task_step_done','task_tool_call','task_heartbeat_resumed'];

_taskEvents.forEach(evt => {
  wsEventBus.on(evt, (msg) => {
    scheduleBgTasksRefreshFromEvent();
    refreshOpenBgtPanelFromEvent(msg?.taskId);
    if (evt === 'task_complete') {
      bgtToast('\u2713 Task complete', msg.summary ? msg.summary.slice(0,120) : '');
      // Backend task_done.automatedSession is the single source of truth for cron/scheduled auto sessions.
    } else if (evt === 'task_failed') {
      bgtToast('\u2715 Task failed', String(msg?.error?.message || msg?.error || '').slice(0, 120));
    } else if (evt === 'task_needs_assistance') {
      bgtToast('Task paused', msg.reason ? String(msg.reason).slice(0, 120) : 'Needs assistance');
    }
  });
});

wsEventBus.on('task_panel_update', (msg) => {
  refreshOpenBgtPanelFromEvent(msg?.taskId);
});
wsEventBus.on('managed_thread_update', () => {
  scheduleBgTasksRefreshFromEvent();
});
wsEventBus.on('managed_thread_turn_complete', () => {
  scheduleBgTasksRefreshFromEvent();
});
['approval_created', 'approval_approved', 'approval_denied'].forEach((eventName) => {
  wsEventBus.on(eventName, (msg) => {
    if (window.currentMode === 'bgtasks') refreshBgTasks();
    if (window.bgtOpenTaskId && (!msg.taskId || msg.taskId === window.bgtOpenTaskId)) bgtRefreshOpenPanel();
  });
});
wsEventBus.on('task_manager_briefing', (msg) => {
  if (window.bgtOpenTaskId === msg.taskId) updateManagerStatusBar(`\uD83E\uDDED Manager briefing step ${(msg.stepIndex||0)+1}...`, '#7c4d00');
});
wsEventBus.on('task_worker_start', (msg) => {
  if (window.bgtOpenTaskId === msg.taskId) {
    const prov = msg.provider && msg.provider !== 'primary' ? ` (${escHtml(String(msg.provider))})` : '';
    updateManagerStatusBar(`\u2699\uFE0F Worker executing step ${(msg.stepIndex||0)+1}${prov}...`, '#0d4faf');
  }
});
wsEventBus.on('task_manager_verifying', (msg) => {
  if (window.bgtOpenTaskId === msg.taskId) updateManagerStatusBar(`\u2705 Manager verifying step ${(msg.stepIndex||0)+1}...`, '#1a6e35');
});
wsEventBus.on('task_brief_retry', (msg) => {
  if (window.bgtOpenTaskId === msg.taskId) updateManagerStatusBar(`\uD83D\uDD01 Manager retrying (attempt ${msg.attempt||1})...`, '#9c1a1a');
});
wsEventBus.on('task_evidence_update', (msg) => {
  if (window.bgtOpenTaskId === msg.taskId && msg.entry) appendEvidenceBusEntry(msg.entry);
});
wsEventBus.on('cron_task_spawned', (msg) => {
  bgtToast('\uD83D\uDD50 Scheduled job running', `"${msg.jobName}" started as background task`);
  if (window.currentMode === 'bgtasks') refreshBgTasks();
});

window.refreshProcessRunsPanel = async function refreshProcessRunsPanel() {
  if (window.bgtOpenTaskId) {
    await bgtRefreshOpenPanel();
    return;
  }
  const body = document.getElementById('process-runs-body');
  if (!body) return;
  try {
    const runs = await loadRecentProcessRuns(8);
    body.innerHTML = renderProcessRunsHTML(runs);
  } catch {}
};

installProcessRunCardHandlers(document);
installCodingWorkspaceHandlers(document);
wsEventBus.on('process_run_started', () => window.refreshProcessRunsPanel?.());
// ProcessRunCard appends live chunks itself. Re-fetching and replacing the
// entire task/process panel for every terminal chunk makes noisy commands
// compete with typing and WebSocket delivery on the browser main thread.
wsEventBus.on('process_run_exited', () => window.refreshProcessRunsPanel?.());
wsEventBus.on('skill_proposal_created', (msg) => {
  bgtToast('Skill draft created', msg?.title || 'Draft saved');
  if (window.bgtOpenTaskId === msg?.taskId) bgtRefreshOpenPanel();
});
