/**
 * SchedulePage.js — F3c Extract
 *
 * Schedule management page: CRUD for cron jobs, pattern parsing, run history.
 * Brain Thought + Brain Dream cards are rendered as built-in system jobs.
 *
 * Editor modal markup lives in web-ui/index.html (#schedule-modal). The Repeat
 * field's mapping and save rules are shared with the mobile editor through
 * components/schedule-repeat.js; the "Runs on" Provider → Model → Reasoning
 * picker comes from components/model-route-choices.js (bindModelRoutePicker).
 *
 * Dependencies: api() from api.js, escHtml/showToast/showConfirm from utils.js
 * Cross-page: openAgentSettings, _updateHeartbeatMdPreview (window.* during migration)
 */

import { api } from '../api.js';
import { escHtml, showToast, showConfirm } from '../utils.js';
import { wsEventBus } from '../ws.js';
import { loadModelRouteChoices, bindModelRoutePicker, formatModelRouteSummary } from '../components/model-route-choices.js';
import { readRunGateFields, runGateFieldsHtml, runGateKey, runGateStatusText } from '../components/run-gate-editor.js';
import {
  SCHEDULE_REPEAT_OPTIONS,
  SCHEDULE_WEEKDAYS,
  scheduleRepeatNeeds,
  scheduleRepeatStateFromJob,
  scheduleRepeatBody,
  scheduleTimezoneHint,
} from '../components/schedule-repeat.js';

// --- STATE ------------------------------------------------------------------

let schedules  = [];
let brainStatus = null;
let brainUsage = null;
let teamsById = {};
let editingScheduleId = null;
let scheduleSkillsCache = [];
let _scheduleSkillIds = [];
let _scheduleContextRefs = [];
let _scheduleCtxRefEditId = null;
const scheduleRunStates = new Map();
let _scheduleRepeatOriginal = null;   // Repeat state the editor opened with (edits only)
let _scheduleEditorTimezone = '';     // the edited job's own timezone (browser zone for new jobs)
let _scheduleRoutePicker = null; // "Runs on" Provider → Model → Reasoning (see _scheduleRoute)
let _scheduleModalLoadToken = 0;
let _scheduleEditSnapshot = null;     // the job as it was when the editor opened (edits only)

const SCHEDULE_OWNER_MAIN = '__main__';
const SCHEDULE_PROMPT_MAX_CHARS = 20000; // matches the /api/schedules limit

function _scheduleLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function _scheduleOwnerValue(job) {
  const teamId = String(job?.team_id || job?.teamId || '').trim();
  if (teamId) return '';
  const assignmentTarget = String(job?.assignment_target || job?.assignmentTarget || '').trim();
  const subagentId = String(job?.subagent_id || job?.subagentId || '').trim();
  if (assignmentTarget === 'main' || job?.deliver_to_main_channel === true || job?.deliverToMainChannel === true || !subagentId) {
    return SCHEDULE_OWNER_MAIN;
  }
  return subagentId;
}

// --- TOGGLE SWITCH RENDERER -------------------------------------------------

function _toggleHtml(enabled, onClickFn, title = '') {
  const isOn = !!enabled;
  return `<div
    onclick="event.stopPropagation(); ${onClickFn}"
    title="${isOn ? 'Enabled — click to disable' : 'Disabled — click to enable'}"
    style="width:34px;height:18px;border-radius:9px;background:${isOn ? '#22c55e' : '#9ca3af'};
           position:relative;cursor:pointer;flex-shrink:0;user-select:none;transition:background .15s">
    <div style="position:absolute;top:2px;left:${isOn ? '18px' : '2px'};width:14px;height:14px;
                background:white;border-radius:7px;box-shadow:0 1px 2px rgba(0,0,0,.25);
                transition:left .15s"></div>
  </div>`;
}

// --- SCHEDULER MANAGEMENT ---------------------------------------------------

// A single scheduler tick can emit several notifications. Each scan also
// resolves run history for every job, so never overlap passive scans.
let scheduleRefreshTimer = null;
let scheduleRefreshPending = false;
let scheduleRefreshCount = 0;
let scheduleRevision = 0;
function queueScheduleRefresh() {
  if (window.currentMode !== 'schedule') return;
  scheduleRefreshPending = true;
  if (scheduleRefreshCount || scheduleRefreshTimer !== null) return;
  scheduleRefreshTimer = setTimeout(() => {
    scheduleRefreshTimer = null;
    scheduleRefreshPending = false;
    if (window.currentMode === 'schedule') void refreshSchedules();
  }, 250);
}

async function refreshSchedules() {
  clearTimeout(scheduleRefreshTimer);
  scheduleRefreshTimer = null;
  scheduleRefreshPending = false;
  const revision = ++scheduleRevision;
  scheduleRefreshCount++;
  try {
    const [schedResult, brainResult, teamsResult, usageResult] = await Promise.all([
      api('/api/schedules'),
      api('/api/brain/status').catch(() => null),
      api('/api/teams').catch(() => null),
      api('/api/brain/usage?days=30&limit=50').catch(() => null),
    ]);
    if (revision !== scheduleRevision) return;
    if (schedResult.success && Array.isArray(schedResult.schedules)) {
      schedules = schedResult.schedules;
    }
    brainStatus = (brainResult?.success) ? brainResult : null;
    brainUsage = (usageResult?.success) ? usageResult : null;
    teamsById = {};
    if (teamsResult?.success && Array.isArray(teamsResult.teams)) {
      for (const team of teamsResult.teams) {
        if (team?.id) teamsById[team.id] = team;
      }
    }
    const scheduleIds = new Set(schedules.map((job) => String(job?.id || '').trim()).filter(Boolean));
    for (const id of scheduleRunStates.keys()) {
      if (!scheduleIds.has(id)) scheduleRunStates.delete(id);
    }
    schedules.forEach((job) => {
      const id = String(job?.id || '').trim();
      if (id) scheduleRunStates.set(id, { loading: true, opening: false, runs: [], selectedRun: null, target: null, reason: '' });
    });
    renderScheduleList();
    await Promise.all(schedules.map((job) => _loadScheduleRunState(job)));
    if (revision === scheduleRevision) renderScheduleList();
  } catch (err) {
    console.error('Failed to load schedules:', err);
  } finally {
    scheduleRefreshCount--;
    if (!scheduleRefreshCount && scheduleRefreshPending) queueScheduleRefresh();
  }
}

function _runTimestamp(run) {
  return Math.max(
    Number(run?.startedAt || 0),
    Number(run?.scheduledAt || 0),
    Number(run?.completedAt || 0),
  );
}

function _selectCurrentOrLastRun(runs) {
  const ordered = runs
    .filter((run) => run && typeof run === 'object')
    .slice()
    .sort((a, b) => _runTimestamp(b) - _runTimestamp(a));
  return ordered.find((run) => String(run.status || '').toLowerCase() === 'running') || ordered[0] || null;
}

async function _resolveScheduleRunState(job) {
  const jobId = String(job?.id || '').trim();
  if (!jobId) return { runs: [], selectedRun: null, target: null, reason: 'Schedule ID is missing.' };

  const logResult = await api(`/api/schedules/${encodeURIComponent(jobId)}/run-log`, { dedupe: false });
  const runs = Array.isArray(logResult?.runs) ? logResult.runs : [];
  const selectedRun = _selectCurrentOrLastRun(runs);
  if (!selectedRun) {
    return { runs, selectedRun: null, target: null, reason: 'No scheduled run has been recorded yet.' };
  }

  const taskId = String(selectedRun.taskId || '').trim();
  // Script and precheck records use synthetic run-log IDs, not task IDs.
  if (!taskId || taskId === `schedule_${jobId}` || taskId.startsWith(`cron_script_${jobId}_`) || taskId.startsWith(`cron_precheck_${jobId}_`)) {
    return { runs, selectedRun, target: null, reason: 'This run did not create a conversation task.' };
  }

  let taskResult;
  try {
    taskResult = await api(`/api/bg-tasks/${encodeURIComponent(taskId)}`, { dedupe: false });
  } catch {
    return { runs, selectedRun, target: null, reason: 'The conversation task for this run is no longer available.' };
  }
  const task = taskResult?.task;
  if (!task) {
    return { runs, selectedRun, target: null, reason: 'The conversation task for this run is no longer available.' };
  }

  const taskScheduleId = String(task.scheduleId || '').trim();
  const taskRunId = String(task.scheduleRunId || '').trim();
  if (taskScheduleId !== jobId || (taskRunId && taskRunId !== String(selectedRun.runId || '').trim())) {
    return { runs, selectedRun, target: null, reason: 'The run/task link could not be verified.' };
  }

  const teamId = String(job.team_id || job.teamId || '').trim();
  if (teamId) {
    return {
      runs,
      selectedRun,
      target: { kind: 'team', teamId, taskId, runId: String(selectedRun.runId || '') },
      reason: '',
    };
  }

  const assignmentTarget = String(job.assignment_target || job.assignmentTarget || '').trim().toLowerCase();
  const subagentId = String(job.subagent_id || job.subagentId || '').trim();
  const isMainConversation = assignmentTarget === 'main'
    || job.deliver_to_main_channel === true
    || job.deliverToMainChannel === true
    || !subagentId;

  // Main-agent scheduled runs write their user-facing output to an automated
  // conversation. The task session is only the scheduler's execution context.
  if (isMainConversation) {
    if (String(selectedRun.status || '').toLowerCase() === 'running') {
      return { runs, selectedRun, target: null, reason: 'The current run has not created its chat yet.' };
    }
    const outputSessionId = String(
      selectedRun.chatSessionId
        || job.last_output_session_id
        || job.lastOutputSessionId
        || '',
    ).trim();
    if (!outputSessionId || /heartbeat_ok/i.test(String(job.last_result || job.lastResult || ''))) {
      return { runs, selectedRun, target: null, reason: 'This run did not create a chat conversation.' };
    }
    try {
      const sessionResult = await api(`/api/sessions/${encodeURIComponent(outputSessionId)}`, { dedupe: false });
      if (!sessionResult?.session || !Array.isArray(sessionResult.session.history) || sessionResult.session.history.length === 0) {
        throw new Error('Session has no conversation history');
      }
    } catch {
      return { runs, selectedRun, target: null, reason: 'This run has no available chat session.' };
    }
    return {
      runs,
      selectedRun,
      target: { kind: 'session', sessionId: outputSessionId, taskId, runId: String(selectedRun.runId || '') },
      reason: '',
    };
  }

  const sessionId = String(task.sessionId || '').trim();
  if (!sessionId) {
    return { runs, selectedRun, target: null, reason: 'This run has no chat session.' };
  }
  try {
    const sessionResult = await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { dedupe: false });
    if (!sessionResult?.session || !Array.isArray(sessionResult.session.history) || sessionResult.session.history.length === 0) {
      throw new Error('Session has no conversation history');
    }
  } catch {
    return { runs, selectedRun, target: null, reason: 'This run has no available chat session.' };
  }

  return {
    runs,
    selectedRun,
    target: { kind: 'session', sessionId, taskId, runId: String(selectedRun.runId || '') },
    reason: '',
  };
}

async function _loadScheduleRunState(job) {
  const jobId = String(job?.id || '').trim();
  if (!jobId) return;
  const prior = scheduleRunStates.get(jobId) || {};
  const pending = { ...prior, loading: true, target: null, reason: '' };
  scheduleRunStates.set(jobId, pending);
  try {
    const resolved = await _resolveScheduleRunState(job);
    if (scheduleRunStates.get(jobId) !== pending) return;
    scheduleRunStates.set(jobId, { ...resolved, loading: false, opening: prior.opening === true });
  } catch (err) {
    if (scheduleRunStates.get(jobId) !== pending) return;
    scheduleRunStates.set(jobId, {
      ...prior,
      loading: false,
      target: null,
      reason: 'Run history is unavailable right now.',
      error: err?.message || 'Run history request failed',
    });
  }
}

function _scheduleChatControlHtml(job) {
  const jobId = String(job?.id || '').trim();
  const state = scheduleRunStates.get(jobId);
  if (!state || state.loading || state.opening) {
    return `<button disabled title="${state?.opening ? 'Opening the latest run chat' : 'Loading the latest run chat'}"
      style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);opacity:.65;
             border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;cursor:wait;white-space:nowrap">
      ${state?.opening ? 'Opening…' : 'Loading…'}
    </button>`;
  }
  if (state.target) {
    return `<button onclick="event.stopPropagation(); openScheduleRunChat('${escHtml(jobId)}')"
      style="border:1px solid color-mix(in srgb,var(--brand,#6c8ebf) 45%,var(--line));
             background:color-mix(in srgb,var(--brand,#6c8ebf) 10%,transparent);color:var(--brand,#6c8ebf);
             border-radius:6px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;white-space:nowrap"
      title="Open the conversation created by the current or last run">Open chat</button>`;
  }
  const reason = state.reason || 'No chat is available for the current or last run.';
  const label = 'No chat session available';
  return `<button disabled title="${escHtml(reason)}"
    style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);opacity:.7;
           border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;cursor:not-allowed;white-space:nowrap">
    ${label}
  </button>`;
}

function renderScheduleList() {
  const list  = document.getElementById('schedule-list');
  const count = document.getElementById('schedule-count');
  if (!list) return;

  const brainUsageCard = brainUsage ? _renderBrainUsage() : '';
  const brainCards = brainStatus ? _renderBrainCards() : '';
  const cronCards  = schedules.map(_renderCronCard).join('');
  const totalCount = schedules.length + (brainStatus ? 2 : 0);

  if (totalCount === 0) {
    list.innerHTML = '<div class="empty-state" style="text-align:center;color:var(--muted);padding:40px 20px">No schedules yet. <strong>+ New Schedule</strong> to get started.</div>';
    if (count) count.textContent = '0 schedules';
    return;
  }

  if (count) count.textContent = `${totalCount} schedule${totalCount !== 1 ? 's' : ''}`;
  list.innerHTML = brainUsageCard + brainCards + cronCards;
}

// --- BRAIN CARDS ------------------------------------------------------------

function _formatBrainUsageTokens(value) {
  const tokens = Math.max(0, Number(value || 0));
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(1)}M`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

function _formatBrainUsageCost(value) {
  const usd = Math.max(0, Number(value || 0)) / 1000000;
  if (usd <= 0) return '$0';
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(5)}`;
}

function _brainUsageJobLabel(job) {
  if (job === 'thought') return 'Thought';
  if (job === 'dream_cleanup') return 'Dream cleanup';
  return 'Dream';
}

function _renderBrainUsage() {
  const summary = brainUsage?.summary || {};
  const records = Array.isArray(brainUsage?.records) ? brainUsage.records : [];
  const byJob = summary.byJob || {};
  const jobRows = ['thought', 'dream', 'dream_cleanup'].map((job) => {
    const value = byJob[job] || {};
    const successfulRuns = Number(value.successfulRuns || 0);
    const failedRuns = Number(value.failedRuns || 0);
    const abortedRuns = Number(value.abortedRuns || 0);
    return `<div style="padding:7px 9px;border:1px solid var(--line);border-radius:7px;background:var(--panel-2);min-width:125px">
      <div style="font-size:10px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.04em">${_brainUsageJobLabel(job)}</div>
      <div style="font-size:13px;font-weight:700;margin-top:2px">${_formatBrainUsageTokens(value.totalTokens)} tokens</div>
      <div style="font-size:10px;color:var(--muted)">${Number(value.runs || 0)} run${Number(value.runs || 0) === 1 ? '' : 's'} · ${successfulRuns} complete · ${failedRuns} failed · ${abortedRuns} aborted · ${_formatBrainUsageCost(value.totalCostMicros)}</div>
    </div>`;
  }).join('');
  const recentRows = records.slice(0, 6).map((record) => {
    const when = record.completedAt ? new Date(record.completedAt).toLocaleString() : '—';
    const outcome = String(record.outcome || 'unknown');
    const error = String(record.error || '').trim();
    const outcomeColor = outcome === 'success' ? '#0d5c2f' : outcome === 'aborted' ? '#7d5700' : '#9b1c1c';
    return `<tr>
      <td style="padding:5px 7px;white-space:nowrap">${escHtml(when)}</td>
      <td style="padding:5px 7px;white-space:nowrap">${escHtml(_brainUsageJobLabel(record.job))}</td>
      <td style="padding:5px 7px;text-align:right;white-space:nowrap">${_formatBrainUsageTokens(record.totalTokens)}</td>
      <td style="padding:5px 7px;text-align:right;white-space:nowrap">${_formatBrainUsageCost(record.totalCostMicros)}</td>
      <td title="${escHtml(error)}" style="padding:5px 7px;color:${outcomeColor};font-weight:700;white-space:nowrap">${escHtml(outcome)}</td>
    </tr>`;
  }).join('');
  const history = recentRows
    ? `<div style="overflow:auto;margin-top:9px"><table style="width:100%;border-collapse:collapse;font-size:10px;color:var(--muted)">
        <thead><tr style="border-bottom:1px solid var(--line);text-align:left"><th style="padding:4px 7px">Completed</th><th style="padding:4px 7px">Job</th><th style="padding:4px 7px;text-align:right">Tokens</th><th style="padding:4px 7px;text-align:right">Cost</th><th style="padding:4px 7px">Status</th></tr></thead>
        <tbody>${recentRows}</tbody>
      </table></div>`
    : `<div style="font-size:11px;color:var(--muted);margin-top:9px">No Brain runs have been recorded yet.</div>`;

  return `<div style="padding:12px;margin-bottom:10px;background:var(--panel);border:1px solid var(--line);border-radius:10px">
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap">
      <div style="font-weight:700;font-size:13px">Brain cost tracker</div>
      <div style="font-size:10px;color:var(--muted)">Last 30 days · estimated pricing</div>
    </div>
    <div style="font-size:11px;color:var(--muted);margin:4px 0 9px">${Number(summary.runs || 0)} runs · ${Number(summary.successfulRuns || 0)} complete · ${Number(summary.failedRuns || 0)} failed · ${Number(summary.abortedRuns || 0)} aborted · ${_formatBrainUsageTokens(summary.totalTokens)} tokens · ${_formatBrainUsageCost(summary.totalCostMicros)} estimated cost</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">${jobRows}</div>
    ${history}
  </div>`;
}

function _renderBrainCards() {
  if (!brainStatus) return '';
  return [brainStatus.thought, brainStatus.dream, brainStatus.cleanup].map(job => {
    if (!job) return '';
    const isThought = job.id === 'brain_thought';
    const isCleanup = job.id === 'brain_cleanup';
    const enabled   = job.enabled === true;
    const running   = job.running === true;
    const nextRun   = job.nextRun ? new Date(job.nextRun).toLocaleString() : '—';
    const lastRun   = job.lastRun ? new Date(job.lastRun).toLocaleString() : 'Never';

    const statusLabel = running ? 'running' : (enabled ? 'active' : 'disabled');
    const statusBg    = running ? 'rgba(167,139,250,.15)'
      : enabled ? '#c8f0c4'
      : '#e5e7eb';
    const statusTxt   = running ? '#6d28d9'
      : enabled ? '#0d5c2f'
      : '#374151';
    const outcome = String(job.lastOutcome || 'idle');
    const outcomeLabel = outcome === 'success' ? 'completed' : outcome === 'failed' ? 'failed' : outcome === 'aborted' ? 'aborted' : 'not run';
    const outcomeColor = outcome === 'success' ? '#0d5c2f' : outcome === 'failed' ? '#9b1c1c' : outcome === 'aborted' ? '#7d5700' : 'var(--muted)';

    const type = isThought ? 'thought' : (isCleanup ? 'cleanup' : 'dream');
    const toggleFn = `toggleBrainJob('${type}', ${!enabled})`;
    const runFn = !isCleanup ? `runBrainNow('${type}')` : '';

    const runNote = job.lastError
      ? ` <span style="color:var(--muted)">— ${escHtml(String(job.lastError).slice(0, 220))}</span>`
      : '';
    const outcomeNote = `<div style="font-size:11px;color:${outcomeColor}">Last outcome: <strong>${outcomeLabel}</strong>${runNote}</div>`;
    const extra = `${isThought && job.todayCount !== undefined
      ? `<div style="font-size:11px;color:var(--muted)">Thoughts today: <strong>${job.todayCount}</strong></div>`
      : !isCleanup && job.ranToday !== undefined
        ? `<div style="font-size:11px;color:var(--muted)">Dream ran tonight: <strong>${job.ranToday ? 'yes' : 'not yet'}</strong></div>`
        : ''}${outcomeNote}`;

    return `
      <div style="display:flex;align-items:start;justify-content:space-between;gap:12px;padding:12px;
                  background:var(--panel);border:1px solid var(--line);border-radius:10px">
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap">
            <div style="font-weight:700;font-size:13px">${escHtml(job.name)}</div>
            <span style="font-size:10px;font-weight:700;padding:2px 8px;border-radius:6px;
                         background:${statusBg};color:${statusTxt}">${statusLabel}</span>
            <span style="font-size:10px;padding:2px 7px;border-radius:5px;
                         background:rgba(99,102,241,.12);color:#6366f1;font-weight:600">Built-in</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-bottom:5px">${escHtml(job.description || '')}</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:11px;color:var(--muted);margin-bottom:5px">
            <div><strong>Next:</strong> ${nextRun}</div>
            <div><strong>Last:</strong> ${lastRun}</div>
          </div>
          <div style="font-size:11px;color:var(--muted)">${job.schedule || ''}</div>
          ${extra}
        </div>
        <div style="display:flex;flex-direction:column;align-items:center;gap:8px;flex-shrink:0;padding-top:2px">
          ${_toggleHtml(enabled, toggleFn)}
          ${isCleanup ? '<span style="font-size:10px;color:var(--muted);white-space:nowrap">Runs after Dream</span>' : `<button onclick="event.stopPropagation(); ${runFn}"
            style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);
                   border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;
                   cursor:pointer;white-space:nowrap"
            ${running ? 'disabled title="Already running"' : 'title="Run now"'}>
            Run Now
          </button>`}
        </div>
      </div>`;
  }).join('');
}

// --- CRON JOB CARDS ---------------------------------------------------------

function _renderCronCard(job) {
  if (job.team_id) return _renderTeamScheduleCard(job);

  const enabled    = job.enabled !== false;
  const running    = job.status === 'running';
  const isPaused   = job.status === 'paused';
  const isQueued   = job.status === 'queued';
  const isDisabled = !enabled;

  const statusLabel = running ? 'running' : isDisabled ? 'disabled' : isPaused ? 'paused' : isQueued ? 'queued' : 'active';
  const statusBg    = running ? 'rgba(167,139,250,.15)' : isDisabled ? '#e5e7eb' : isPaused ? '#fff4d6' : isQueued ? '#fde68a' : '#c8f0c4';
  const statusTxt   = running ? '#6d28d9' : isDisabled ? '#374151' : isPaused ? '#7d5700' : isQueued ? '#78350f' : '#0d5c2f';

  const ownerValue = _scheduleOwnerValue(job);
  const subagentId = ownerValue === SCHEDULE_OWNER_MAIN ? '' : ownerValue;
  const nextRun    = _formatNextRun(job);
  const lastRun    = _formatMaybeDate(job.last_run || job.lastRun);
  const scheduleText = _formatScheduleSummary(job);

  return `
    <div style="display:flex;align-items:start;justify-content:space-between;gap:12px;padding:12px;
                background:var(--panel);border:1px solid var(--line);border-radius:10px;cursor:pointer"
         onclick="editSchedule('${job.id}')">
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <div style="font-weight:700;font-size:13px">${escHtml(job.name || 'Untitled')}</div>
          <span style="font-size:10px;font-weight:700;padding:2px 8px;border-radius:6px;
                       background:${statusBg};color:${statusTxt}">${statusLabel}</span>
        </div>
        <div style="font-size:12px;color:var(--muted);line-height:1.45;margin-bottom:6px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">
          ${job.kind === 'script' ? 'Runs a script on this schedule.' : escHtml(String(job.prompt || '').slice(0, 240))}
        </div>
        <div style="font-size:11px;color:var(--muted);font-weight:600;margin-bottom:5px">${escHtml(scheduleText)}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:11px;color:var(--muted);margin-bottom:6px">
          <div><strong>Next:</strong> ${nextRun}</div>
          <div><strong>Last:</strong> ${lastRun}</div>
        </div>
        ${_scheduleHealthHtml(job)}
        <div style="font-size:11px;color:var(--muted);display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px">
          <strong>Assigned to:</strong>
          ${ownerValue === SCHEDULE_OWNER_MAIN
            ? `<span style="display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);
                       background:var(--panel-2);color:var(--text);border-radius:999px;padding:2px 9px;
                       font-size:10px;font-weight:700;white-space:nowrap">Main agent</span>`
            : subagentId
            ? `<button onclick="event.stopPropagation(); (window.openScheduleOwnerAgent ? openScheduleOwnerAgent('${subagentId}') : openAgentSettings('${subagentId}'))"
                 title="Open in Subagents"
                 style="display:inline-flex;align-items:center;gap:4px;border:1px solid var(--brand,#6c8ebf);
                        background:color-mix(in srgb,var(--brand,#6c8ebf) 10%,transparent);
                        color:var(--brand,#6c8ebf);border-radius:999px;padding:2px 9px;font-size:10px;
                        font-weight:700;cursor:pointer;font-family:monospace;white-space:nowrap">
                 🤖 ${escHtml(subagentId)}</button>`
            : `<span style="font-size:10px;color:var(--muted);font-style:italic">No owner selected</span>`
          }
          ${job.model ? `<strong style="margin-left:6px">Runs on:</strong>
            <span title="${escHtml([job.model, job.reasoning_effort].filter(Boolean).join(' · '))}" style="display:inline-flex;align-items:center;border:1px solid var(--line);background:var(--panel-2);color:var(--text);
                   border-radius:999px;padding:2px 9px;font-size:10px;font-weight:700;white-space:nowrap">${escHtml(formatModelRouteSummary(job.model, job.reasoning_effort) || job.model)}</span>` : ''}
        </div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:center;gap:8px;flex-shrink:0;padding-top:2px">
        ${_toggleHtml(enabled, `toggleJobEnabled('${job.id}', ${!enabled})`)}
        ${_scheduleChatControlHtml(job)}
        <button onclick="event.stopPropagation(); runScheduleNow('${job.id}')"
          style="border:1px solid ${isQueued ? '#f59e0b' : 'var(--line)'};background:${isQueued ? '#fef3c7' : 'var(--panel-2)'};color:${isQueued ? '#78350f' : 'var(--muted)'};
                 border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;
                 cursor:${isQueued ? 'not-allowed' : 'pointer'};opacity:${isQueued ? '.85' : '1'};white-space:nowrap"
          ${isQueued ? 'disabled' : ''} title="${isQueued ? 'Already waiting for this agent' : 'Run now'}">${isQueued ? 'Queued' : 'Run Now'}</button>
        <button onclick="event.stopPropagation(); deleteSchedule('${job.id}')"
          style="border:1px solid #ff6b6b;background:#ffe0e0;color:#8b0000;
                 border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;
                 cursor:pointer;white-space:nowrap"
          title="Delete">Delete</button>
      </div>
    </div>`;
}

function _formatMaybeDate(value) {
  return value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never';
}

// Paused/disabled jobs do not run, so a stale stored next_run must not be shown.
function _formatNextRun(job) {
  const enabled = job.enabled !== false;
  if (!enabled || job.status === 'paused' || job.status === 'disabled') return 'Paused';
  return _formatMaybeDate(job.next_run || job.nextRun);
}

// Health strip: last error, consecutive failures, pause reason, queue reason.
function _scheduleHealthHtml(job) {
  const parts = [];
  const errs = Number(job.consecutive_errors || 0);
  const lastError = String(job.last_error || '').trim();
  const pausedReason = String(job.paused_reason || '').trim();
  const queueReason = String(job.queue_reason || '').trim();
  if (queueReason && job.status === 'queued') {
    return `<div style="font-size:11px;line-height:1.45;color:#78350f;background:#fef3c7;
                border:1px solid #f59e0b;border-radius:7px;padding:5px 8px;margin-bottom:6px;min-width:0">
        <div><strong>Queued:</strong> ${escHtml(queueReason)}</div></div>`;
  }
  if (pausedReason && pausedReason !== 'manual' && (job.status === 'paused' || job.status === 'disabled' || job.enabled === false)) {
    parts.push(`<div><strong>Paused:</strong> ${escHtml(pausedReason.replace(/_/g, ' '))}</div>`);
  }
  if (lastError) {
    parts.push(`<div title="${escHtml(lastError)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
      <strong>Last error${errs > 1 ? ` (${errs} in a row)` : ''}:</strong> ${escHtml(lastError.slice(0, 140))}</div>`);
  }
  if (!parts.length) return '';
  return `<div style="font-size:11px;line-height:1.45;color:#9b1c1c;background:rgba(239,68,68,.08);
              border:1px solid rgba(239,68,68,.25);border-radius:7px;padding:5px 8px;margin-bottom:6px;min-width:0">
      ${parts.join('')}</div>`;
}

function _formatScheduleSummary(job) {
  const cron = String(job.cron || job.schedule || '').trim();
  const runAt = job.run_at || job.runAt;
  if (runAt) return `One-time run at ${_formatMaybeDate(runAt)}`;
  const tz = job.timezone || job.tz || _scheduleLocalTimezoneLabel();
  const parts = cron.split(/\s+/);
  if (parts.length >= 5) {
    const [minute, hour, dom, month, dow] = parts;
    const time = /^(\d+)$/.test(hour) && /^(\d+)$/.test(minute)
      ? `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
      : '';
    const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayList = (spec) => String(spec).split(',').map((d) => {
      const r = d.split('-').map((n) => DAY_NAMES[Number(n) % 7] || n);
      return r.join('–');
    }).join(', ');
    const fmt12 = (h, m) => {
      const hh = Number(h); const mm = String(m).padStart(2, '0');
      return `${((hh + 11) % 12) + 1}:${mm} ${hh < 12 ? 'AM' : 'PM'}`;
    };
    if (minute === '*' && hour === '*') return `Every minute (${tz})`;
    if (/^\d+$/.test(minute) && hour === '*' && dom === '*' && dow === '*' && minute !== '0') return `Hourly at :${minute.padStart(2, '0')} (${tz})`;
    if (/^\d+$/.test(minute) && /^\*\/\d+$/.test(hour)) return `Every ${hour.slice(2)} hours at :${minute.padStart(2, '0')} (${tz})`;
    if (time && dom === '*' && month === '*' && dow === '0,6') return `Weekends at ${fmt12(hour, minute)} (${tz})`;
    if (time && dom === '*' && month === '*' && /^[\d,\-]+$/.test(dow) && dow !== '1-5') return `${dayList(dow)} at ${fmt12(hour, minute)} (${tz})`;
    if (time && /^\d+$/.test(dom) && month === '*' && dow === '*') return `Monthly on day ${dom} at ${fmt12(hour, minute)} (${tz})`;
    if (/^\d+$/.test(minute) && /^\d+(,\d+)+$/.test(hour) && dom === '*' && month === '*' && dow === '*') {
      return `Daily at ${hour.split(',').map((h) => fmt12(h, minute)).join(', ')} (${tz})`;
    }
    if (minute === '0' && hour === '*') return `Every hour (${tz})`;
    if (/^\*\/\d+$/.test(minute) && hour === '*') return `Every ${minute.slice(2)} minutes (${tz})`;
    if (time && dom === '*' && month === '*' && dow === '*') return `Every day at ${time} (${tz})`;
    if (time && dom === '*' && month === '*' && dow === '1-5') return `Weekdays at ${time} (${tz})`;
    if (time && dom === '*' && month === '*' && dow !== '*') return `Weekly at ${time} (${tz})`;
    if (time && month === '*' && dow === '*') return `Monthly at ${time} (${tz})`;
  }
  return cron ? `${cron} (${tz})` : 'Manual schedule';
}

function _scheduleLocalTimezoneLabel() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time'; } catch { return 'local time'; }
}

function _openScheduledTeam(teamId) {
  if (typeof window.setMode === 'function') window.setMode('teams');
  setTimeout(() => {
    if (typeof window.openTeamBoard === 'function') window.openTeamBoard(teamId);
  }, 120);
}

function _renderTeamScheduleCard(job) {
  const enabled    = job.enabled !== false;
  const running    = job.status === 'running';
  const isPaused   = job.status === 'paused';
  const isQueued   = job.status === 'queued';
  const isDisabled = !enabled;
  const teamId     = String(job.team_id || '').trim();
  const team       = teamsById[teamId] || null;
  const teamName   = team?.name || teamId || 'Team';
  const memberCount = Array.isArray(team?.subagentIds) ? team.subagentIds.length : null;
  const purpose = String(team?.purpose || team?.mission || team?.teamContext || team?.description || job.prompt || '').trim();
  const statusLabel = running ? 'running' : isDisabled ? 'disabled' : isPaused ? 'paused' : isQueued ? 'queued' : 'active';
  const statusBg    = running ? 'rgba(20,184,166,.16)' : isDisabled ? '#e5e7eb' : isPaused ? '#fff4d6' : isQueued ? '#fde68a' : '#d9f7ed';
  const statusTxt   = running ? '#0f766e' : isDisabled ? '#374151' : isPaused ? '#7d5700' : isQueued ? '#78350f' : '#066046';
  const scheduleText = _formatScheduleSummary(job);
  const nextRun = _formatNextRun(job);
  const lastRun = _formatMaybeDate(job.last_run || job.lastRun);

  return `
    <div style="display:flex;align-items:start;justify-content:space-between;gap:12px;padding:14px;
                background:var(--panel);border:1px solid var(--line);border-radius:10px;cursor:pointer"
         onclick="editSchedule('${job.id}')">
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <div style="font-weight:800;font-size:13px">${escHtml(job.name || 'Team schedule')}</div>
          <span style="font-size:10px;font-weight:800;padding:2px 8px;border-radius:6px;
                       background:${statusBg};color:${statusTxt}">${statusLabel}</span>
          <span style="font-size:10px;padding:2px 7px;border-radius:5px;
                       background:rgba(20,184,166,.14);color:#0f766e;font-weight:800">Team Run</span>
          ${memberCount !== null ? `<span style="font-size:10px;color:var(--muted);font-weight:700">${memberCount} member${memberCount === 1 ? '' : 's'}</span>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:7px">
          <button onclick="event.stopPropagation(); _openScheduledTeam('${escHtml(teamId)}')"
             title="Open team board"
             style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(20,184,166,.35);
                    background:rgba(20,184,166,.10);color:#0f766e;border-radius:999px;padding:3px 10px;
                    font-size:11px;font-weight:800;cursor:pointer;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
             TEAM ${escHtml(teamName)}</button>
          <span style="font-size:11px;color:var(--muted);font-weight:700">${escHtml(scheduleText)}</span>
        </div>
        <div style="font-size:12px;color:var(--muted);line-height:1.45;margin-bottom:8px">
          Manager wakes first, reads the team goal and memory, then dispatches the right agents for this run.
          ${purpose ? `<span style="display:block;margin-top:3px">${escHtml(purpose.slice(0, 110))}${purpose.length > 110 ? '...' : ''}</span>` : ''}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:11px;color:var(--muted);margin-bottom:5px">
          <div><strong>Next:</strong> ${nextRun}</div>
          <div><strong>Last:</strong> ${lastRun}</div>
        </div>
        ${_scheduleHealthHtml(job)}
        <div style="font-size:10px;color:var(--muted);font-family:monospace">team_id: ${escHtml(teamId)}</div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:center;gap:8px;flex-shrink:0;padding-top:2px">
        ${_toggleHtml(enabled, `toggleJobEnabled('${job.id}', ${!enabled})`)}
        ${_scheduleChatControlHtml(job)}
        <button onclick="event.stopPropagation(); runScheduleNow('${job.id}')"
          style="border:1px solid ${isQueued ? '#f59e0b' : 'rgba(20,184,166,.35)'};background:${isQueued ? '#fef3c7' : 'rgba(20,184,166,.10)'};color:${isQueued ? '#78350f' : '#0f766e'};
                 border-radius:6px;padding:4px 10px;font-size:11px;font-weight:700;
                  cursor:${isQueued ? 'not-allowed' : 'pointer'};opacity:${isQueued ? '.85' : '1'};white-space:nowrap"
          ${isQueued ? 'disabled' : ''} title="${isQueued ? 'Already waiting' : 'Start team run now'}">${isQueued ? 'Queued' : 'Run Team'}</button>
        <button onclick="event.stopPropagation(); deleteSchedule('${job.id}')"
          style="border:1px solid #ff6b6b;background:#ffe0e0;color:#8b0000;
                 border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;
                 cursor:pointer;white-space:nowrap"
          title="Delete">Delete</button>
      </div>
    </div>`;
}

// --- TOGGLE ACTIONS ---------------------------------------------------------

async function toggleJobEnabled(jobId, enabled) {
  try {
    const result = await api(`/api/schedules/${jobId}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !!enabled }),
    });
    if (result.success) {
      await refreshSchedules();
    } else {
      showToast('Update failed', result.error || 'Failed to update', 'error');
    }
  } catch (err) {
    showToast('Update failed', err.message, 'error');
  }
}

async function toggleBrainJob(type, enabled) {
  try {
    const body = { [`${type}Enabled`]: !!enabled };
    const result = await api('/api/brain/config', {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    if (result.success) {
      await refreshSchedules();
    } else {
      showToast('Update failed', result.error || 'Failed to update', 'error');
    }
  } catch (err) {
    showToast('Update failed', err.message, 'error');
  }
}

async function runBrainNow(type) {
  try {
    const result = await api('/api/brain/run', {
      method: 'POST',
      body: JSON.stringify({ type }),
    });
    if (result.success) {
      showToast(`Brain ${type} triggered`, '', 'success');
      setTimeout(refreshSchedules, 1000);
    } else {
      showToast('Run failed', result.error || 'Failed to trigger', 'error');
    }
  } catch (err) {
    showToast('Run failed', err.message, 'error');
  }
}

// --- REPEAT FIELD (rules live in components/schedule-repeat.js) ---------------

function _readScheduleRepeatState() {
  const val = (id) => String(document.getElementById(id)?.value || '').trim();
  return {
    repeat: val('schedule-occurrence'),
    time: val('schedule-time'),
    day: val('schedule-day'),
    runAtLocal: val('schedule-run-at'),
    pattern: val('schedule-pattern'),
  };
}

function onScheduleOccurrenceChange() {
  const state = _readScheduleRepeatState();
  const needs = scheduleRepeatNeeds(state.repeat);
  const show = (id, visible) => { const el = document.getElementById(id); if (el) el.style.display = visible ? '' : 'none'; };
  show('schedule-time-row', needs.time);
  show('schedule-day', needs.day);
  show('schedule-once-row', needs.once);
  show('schedule-custom-cron-row', needs.custom);
  const hint = document.getElementById('schedule-tz-hint');
  if (hint) {
    const pausedNote = 'To run only when you press Run Now, pause the schedule.';
    hint.textContent = [scheduleTimezoneHint(state, _scheduleEditorTimezone), editingScheduleId ? '' : pausedNote].filter(Boolean).join(' ');
  }
}

// --- CONTEXT + SKILLS -------------------------------------------------------

function _normalizeScheduleContextRef(raw) {
  const title = String(raw?.title || '').trim();
  const content = String(raw?.content || '').trim();
  if (!title || !content) return null;
  const now = Date.now();
  return {
    id: String(raw?.id || `ref_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`).trim(),
    title,
    content,
    createdAt: Number(raw?.createdAt || raw?.created_at || now) || now,
    updatedAt: Number(raw?.updatedAt || raw?.updated_at || now) || now,
  };
}

function _setScheduleAttachmentsFromJob(job) {
  _scheduleSkillIds = Array.isArray(job?.skillIds)
    ? Array.from(new Set(job.skillIds.map(id => String(id || '').trim()).filter(Boolean)))
    : [];
  const refs = Array.isArray(job?.context_refs)
    ? job.context_refs
    : (Array.isArray(job?.contextReferences) ? job.contextReferences : []);
  _scheduleContextRefs = refs.map(_normalizeScheduleContextRef).filter(Boolean);
  _scheduleCtxRefEditId = null;
}

function _renderScheduleSkills() {
  const chips = document.getElementById('schedule-skill-chips');
  const select = document.getElementById('schedule-skill-select');
  if (!chips || !select) return;
  // Ids go in data attributes with one delegated listener, never into inline JavaScript.
  if (!chips.dataset.wired) {
    chips.dataset.wired = '1';
    chips.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('[data-schedule-skill-remove]');
      if (btn) removeScheduleSkill(btn.getAttribute('data-schedule-skill-remove'));
    });
  }
  const byId = new Map(scheduleSkillsCache.map(skill => [String(skill.id || '').trim(), skill]));
  chips.innerHTML = _scheduleSkillIds.length
    ? _scheduleSkillIds.map((id) => {
        const skill = byId.get(id) || {};
        const label = skill.name && skill.name !== id ? `${skill.name} (${id})` : id;
        return `<span style="display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--panel-2);border-radius:999px;padding:4px 9px;font-size:11px;font-weight:700;max-width:100%">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(label)}</span>
          <button type="button" data-schedule-skill-remove="${escHtml(id)}" aria-label="Remove ${escHtml(label)}" style="border:0;background:none;color:var(--muted);cursor:pointer;font-weight:900;padding:0;line-height:1">&times;</button>
        </span>`;
      }).join('')
    : '<span style="font-size:11px;color:var(--muted)">No skills attached.</span>';
  const available = scheduleSkillsCache.filter(skill => skill?.id && !_scheduleSkillIds.includes(String(skill.id)));
  select.innerHTML = '<option value="">Add a skill…</option>' + available.map(skill => {
    const id = String(skill.id || '');
    const label = skill.name && skill.name !== id ? `${skill.name} (${id})` : id;
    return `<option value="${escHtml(id)}">${escHtml(label)}</option>`;
  }).join('');
}

function addScheduleSkill() {
  const select = document.getElementById('schedule-skill-select');
  const skillId = String(select?.value || '').trim();
  if (!skillId || _scheduleSkillIds.includes(skillId)) return;
  _scheduleSkillIds.push(skillId);
  if (select) select.value = '';
  _renderScheduleSkills();
}

function removeScheduleSkill(skillId) {
  const id = String(skillId || '').trim();
  _scheduleSkillIds = _scheduleSkillIds.filter(existing => existing !== id);
  _renderScheduleSkills();
}

async function reloadScheduleSkills() {
  try {
    const data = await api('/api/skills?refresh=1');
    scheduleSkillsCache = Array.isArray(data?.skills) ? data.skills : [];
    _renderScheduleSkills();
  } catch (err) {
    showToast('Skills unavailable', err.message || 'Could not load skills', 'warning');
  }
}

function _renderScheduleContextRefs() {
  const list = document.getElementById('schedule-context-ref-list');
  if (!list) return;
  if (!list.dataset.wired) {
    list.dataset.wired = '1';
    list.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('[data-schedule-ctx-ref]');
      if (btn) openScheduleCtxRefModal(btn.getAttribute('data-schedule-ctx-ref'));
    });
  }
  if (!_scheduleContextRefs.length) {
    list.innerHTML = '<div style="font-size:11px;color:var(--muted);border:1px dashed var(--line);border-radius:8px;padding:9px 10px">No context references attached.</div>';
    return;
  }
  list.innerHTML = _scheduleContextRefs.map((ref) => `
    <button type="button" data-schedule-ctx-ref="${escHtml(ref.id)}" style="text-align:left;border:1px solid var(--line);background:var(--panel-2);border-radius:8px;padding:9px 10px;cursor:pointer;color:var(--text)">
      <div style="font-size:12px;font-weight:800;margin-bottom:3px">${escHtml(ref.title)}</div>
      <div style="font-size:11px;color:var(--muted);line-height:1.45;white-space:pre-wrap">${escHtml(ref.content.slice(0, 220))}${ref.content.length > 220 ? '...' : ''}</div>
    </button>
  `).join('');
}

function saveScheduleCtxRef() {
  const titleInput = document.getElementById('schedule-ctx-title');
  const contentInput = document.getElementById('schedule-ctx-content');
  const title = String(titleInput?.value || '').trim();
  const content = String(contentInput?.value || '').trim();
  if (!title || !content) {
    showToast('Reference required', 'Add a title and content for the context card.', 'warning');
    return;
  }
  const ref = _normalizeScheduleContextRef({ title, content });
  if (!ref) return;
  _scheduleContextRefs.push(ref);
  if (titleInput) titleInput.value = '';
  if (contentInput) contentInput.value = '';
  _renderScheduleContextRefs();
}

function openScheduleCtxRefModal(refId) {
  const ref = _scheduleContextRefs.find(item => item.id === refId);
  if (!ref) return;
  _scheduleCtxRefEditId = ref.id;
  document.getElementById('schedule-ctx-modal-title').value = ref.title;
  document.getElementById('schedule-ctx-modal-content').value = ref.content;
  document.getElementById('schedule-ctx-modal').style.display = 'flex';
}

function closeScheduleCtxRefModal() {
  _scheduleCtxRefEditId = null;
  const modal = document.getElementById('schedule-ctx-modal');
  if (modal) modal.style.display = 'none';
}

function updateScheduleCtxRef() {
  if (!_scheduleCtxRefEditId) return;
  const idx = _scheduleContextRefs.findIndex(ref => ref.id === _scheduleCtxRefEditId);
  if (idx < 0) return;
  const title = String(document.getElementById('schedule-ctx-modal-title')?.value || '').trim();
  const content = String(document.getElementById('schedule-ctx-modal-content')?.value || '').trim();
  if (!title || !content) {
    showToast('Reference required', 'Context references need a title and content.', 'warning');
    return;
  }
  _scheduleContextRefs[idx] = {
    ..._scheduleContextRefs[idx],
    title,
    content,
    updatedAt: Date.now(),
  };
  closeScheduleCtxRefModal();
  _renderScheduleContextRefs();
}

function deleteScheduleCtxRef() {
  if (!_scheduleCtxRefEditId) return;
  _scheduleContextRefs = _scheduleContextRefs.filter(ref => ref.id !== _scheduleCtxRefEditId);
  closeScheduleCtxRefModal();
  _renderScheduleContextRefs();
}

// --- MODAL: LOAD DATA -------------------------------------------------------

async function _loadScheduleModalData() {
  const token = ++_scheduleModalLoadToken;
  const [agentsResult, skillsResult, modelChoices] = await Promise.all([
    api('/api/agents').catch(() => null),
    api('/api/skills').catch(() => ({ skills: [] })),
    loadModelRouteChoices().catch(() => null), // null = unknown, so a saved provider is not shown as disconnected
  ]);
  // The modal may have been closed or reopened for another job while loading.
  if (token !== _scheduleModalLoadToken) return;

  const sel = document.getElementById('schedule-subagent');
  if (sel) {
    // Keep what the picker shows now (set from the job when the editor opened, or changed by the user).
    const keep = sel.value || SCHEDULE_OWNER_MAIN;
    sel.innerHTML = '<option value="__main__">Main agent (Prometheus)</option>';
    window._agentsCache = window._agentsCache || {};
    for (const a of (Array.isArray(agentsResult?.agents) ? agentsResult.agents : [])) {
      window._agentsCache[a.id] = a.name || a.id;
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = a.name ? `${a.name} (${a.id})` : a.id;
      sel.appendChild(opt);
    }
    const sid = keep;
    if (sid) {
      if (![...sel.options].some(o => o.value === sid)) sel.add(new Option(`${sid} (not found)`, sid));
      sel.value = sid;
      if (typeof window._updateHeartbeatMdPreview === 'function') window._updateHeartbeatMdPreview(sid);
    }
  }

  scheduleSkillsCache = Array.isArray(skillsResult?.skills) ? skillsResult.skills : [];
  if (Array.isArray(modelChoices)) _scheduleRoute().setChoices(modelChoices); // keeps the current selection
  _renderScheduleSkills();
  _renderScheduleContextRefs();
}

// --- MODAL: FIELDS ------------------------------------------------------------

function _scheduleModelDefaultLabel() {
  const owner = document.getElementById('schedule-subagent')?.value || SCHEDULE_OWNER_MAIN;
  return owner === SCHEDULE_OWNER_MAIN ? 'Same as main chat' : "Agent's own model";
}

/** The "Runs on" picker, bound once (the modal DOM is reused for every job). */
function _scheduleRoute() {
  if (!_scheduleRoutePicker) {
    const el = (id) => document.getElementById(id);
    _scheduleRoutePicker = bindModelRoutePicker(
      { provider: el('schedule-provider'), model: el('schedule-model'), reasoning: el('schedule-reasoning'), detail: [el('schedule-model-wrap'), el('schedule-reasoning-wrap')] },
      { defaultLabel: _scheduleModelDefaultLabel() },
    );
  }
  return _scheduleRoutePicker;
}

function onScheduleOwnerChange() {
  _scheduleRoute().setDefaultLabel(_scheduleModelDefaultLabel());
}

function updateSchedulePromptCount() {
  const el = document.getElementById('schedule-prompt-count');
  const len = String(document.getElementById('schedule-prompt')?.value || '').length;
  if (!el) return;
  el.textContent = len ? `${len.toLocaleString()} / ${SCHEDULE_PROMPT_MAX_CHARS.toLocaleString()} characters` : '';
  el.style.color = len > SCHEDULE_PROMPT_MAX_CHARS ? '#dc2626' : '';
}

function _ensureScheduleRepeatOptions() {
  const occ = document.getElementById('schedule-occurrence');
  if (occ && !occ.options.length) {
    occ.innerHTML = SCHEDULE_REPEAT_OPTIONS.map(([value, label]) => `<option value="${escHtml(value)}">${escHtml(label)}</option>`).join('');
  }
  const day = document.getElementById('schedule-day');
  if (day && !day.options.length) {
    day.innerHTML = SCHEDULE_WEEKDAYS.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
  }
}

/** Fill every field for a job (or a blank new schedule when job is null). */
function _fillScheduleModal(job) {
  _ensureScheduleRepeatOptions();
  const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value; };
  const show = (id, visible) => { const el = document.getElementById(id); if (el) el.style.display = visible ? '' : 'none'; };
  const isScript = job?.kind === 'script';
  const teamId = String(job?.team_id || '').trim();
  _scheduleEditorTimezone = String(job?.timezone || '').trim() || _scheduleLocalTimezone();

  set('schedule-name', job?.name || '');
  const repeat = scheduleRepeatStateFromJob(job);
  _scheduleRepeatOriginal = job ? repeat : null;
  set('schedule-occurrence', repeat.repeat);
  set('schedule-time', repeat.time);
  set('schedule-day', repeat.day);
  set('schedule-run-at', repeat.runAtLocal);
  set('schedule-pattern', repeat.pattern);
  show('schedule-pattern-preview', false);

  const prompt = document.getElementById('schedule-prompt');
  if (prompt) {
    prompt.value = job?.prompt || '';
    prompt.disabled = isScript;
    prompt.placeholder = isScript
      ? 'This job runs a script, not a prompt. Ask Prom to change its command.'
      : 'What should happen each time this runs?';
  }
  updateSchedulePromptCount();

  // Team runs are owned by the team (its manager picks the agents and models).
  // Select the job's owner now, not when the agent list arrives, so an early Save cannot reassign it.
  const owner = document.getElementById('schedule-subagent');
  if (owner) {
    owner.style.display = teamId ? 'none' : '';
    const ownerValue = (job && _scheduleOwnerValue(job)) || SCHEDULE_OWNER_MAIN;
    if (![...owner.options].some((o) => o.value === ownerValue)) owner.add(new Option(window._agentsCache?.[ownerValue] || ownerValue, ownerValue));
    owner.value = ownerValue;
  }
  const teamOwner = document.getElementById('schedule-team-owner');
  if (teamOwner) {
    teamOwner.style.display = teamId ? '' : 'none';
    teamOwner.textContent = teamId ? `Team run: ${teamsById[teamId]?.name || teamId}. The team manager picks who works on it.` : '';
  }
  show('schedule-model-field', !teamId && !isScript);
  _scheduleRoute().setDefaultLabel(_scheduleModelDefaultLabel());
  _scheduleRoute().set(job?.model || '', job?.reasoning_effort || '');
  // Run gate: script jobs never call a model, so they have none.
  const gateField = document.getElementById('schedule-gate-field');
  if (gateField) {
    gateField.innerHTML = isScript ? '' : runGateFieldsHtml('schedule-gate', job?.precheck || null, {
      labelClass: 'schedule-label', hintClass: 'schedule-hint',
      status: runGateStatusText({ stats: job?.gate_stats }) || 'A skipped tick costs no model call.',
    });
  }
  onScheduleOccurrenceChange();
}

// --- MODAL: CREATE / EDIT ---------------------------------------------------

function _openScheduleModal(job) {
  editingScheduleId = job ? job.id : null;
  document.getElementById('schedule-modal-title').textContent = job ? 'Edit Schedule' : 'New Schedule';
  document.getElementById('schedule-save-btn').textContent = job ? 'Save Changes' : 'Create Schedule';
  _setScheduleAttachmentsFromJob(job);
  _fillScheduleModal(job);
  _scheduleEditSnapshot = job ? {
    id: job.id,
    kind: job.kind === 'script' ? 'script' : 'agent',
    team_id: String(job.team_id || '').trim(),
    name: String(job.name || ''),
    prompt: String(job.prompt || ''),
    owner: _scheduleOwnerValue(job) || SCHEDULE_OWNER_MAIN,
    model: String(job.model || ''),
    // As the picker shows it (a level the model no longer offers reads as Default, as it runs).
    reasoning: _scheduleRoute().reasoning(),
    skillsKey: _scheduleSkillsKey(),
    refsKey: _scheduleRefsKey(),
    gateKey: runGateKey(readRunGateFields(document.getElementById('schedule-gate-field'), 'schedule-gate').gate),
  } : null;
  _renderScheduleSkills();
  _renderScheduleContextRefs();
  document.getElementById('schedule-modal').style.display = 'flex';
  const form = document.querySelector('#schedule-modal .schedule-modal-form');
  if (form) form.scrollTop = 0; // do not reopen at the previous job's scroll position
  _loadScheduleModalData();
}

function openScheduleCreateModal() {
  _openScheduleModal(null);
}

function editSchedule(jobId) {
  const job = schedules.find(j => j.id === jobId);
  if (job) _openScheduleModal(job);
}

function closeScheduleModal() {
  document.getElementById('schedule-modal').style.display = 'none';
  closeScheduleCtxRefModal();
  editingScheduleId = null;
  _scheduleRepeatOriginal = null;
  _scheduleEditSnapshot = null;
  _scheduleModalLoadToken++;
}

const _scheduleSkillsKey = () => JSON.stringify(_scheduleSkillIds);
const _scheduleRefsKey = () => JSON.stringify(_scheduleContextRefs.map((ref) => [ref.id, ref.title, ref.content]));

// --- PATTERN CHECK ----------------------------------------------------------

async function parseSchedulePattern() {
  const pattern  = document.getElementById('schedule-pattern').value.trim();
  const preview = document.getElementById('schedule-pattern-preview');
  const showPreview = (text, ok) => {
    preview.textContent = text;
    preview.style.display = 'block';
    preview.style.color = ok ? 'var(--muted)' : '#dc2626';
  };
  if (!pattern) {
    showPreview('Enter a cron expression like "0 9 * * 1-5" or plain English like "weekdays at 9am".', false);
    return;
  }
  try {
    const result = await api('/api/schedules/parse', {
      method: 'POST',
      body: JSON.stringify({ text: pattern, timezone: _scheduleEditorTimezone || _scheduleLocalTimezone() }),
    });
    if (result.success) showPreview(`✓ ${result.preview || result.human_text || 'Valid pattern'}${result.cron ? ` (${result.cron})` : ''}`, true);
    else showPreview(`✗ ${result.error || 'Invalid pattern'}`, false);
  } catch (err) {
    showPreview(`✗ ${_scheduleErrorText(err) || 'Check failed'}`, false);
  }
}

// --- SAVE / DELETE ----------------------------------------------------------

function _scheduleErrorText(err) {
  return String(err?.message || err || '').replace(/^API \d+:\s*/, '');
}

async function saveSchedule() {
  // Bound to the job captured when the editor opened: a refresh that drops it from the list must
  // not turn Save into a create (the route answers 404 if it was deleted).
  const job = _scheduleEditSnapshot;
  const isScript = job?.kind === 'script';
  const currentTeamId = job?.team_id || '';
  const name = document.getElementById('schedule-name').value.trim();
  const prompt = document.getElementById('schedule-prompt').value;
  const ownerValue = document.getElementById('schedule-subagent').value.trim() || SCHEDULE_OWNER_MAIN;
  const model = _scheduleRoute().route();
  const reasoning = _scheduleRoute().reasoning();
  // Textarea values always use \n line breaks, so compare without CRLF differences.
  const promptChanged = !job || prompt !== job.prompt.replace(/\r\n?/g, '\n');

  if (!name) { showToast('Name required', 'Give this schedule a name.', 'warning'); return; }
  if (!isScript && promptChanged && !prompt.trim()) { showToast('Prompt required', 'Say what should happen when it runs.', 'warning'); return; }
  if (!isScript && promptChanged && prompt.length > SCHEDULE_PROMPT_MAX_CHARS) {
    showToast('Prompt too long', `The limit is ${SCHEDULE_PROMPT_MAX_CHARS.toLocaleString()} characters.`, 'warning');
    return;
  }
  const repeat = scheduleRepeatBody(_readScheduleRepeatState(), { original: _scheduleRepeatOriginal });
  if (!repeat.ok) { showToast('Check the schedule', repeat.error, 'warning'); return; }
  const gateRead = isScript ? { gate: undefined } : readRunGateFields(document.getElementById('schedule-gate-field'), 'schedule-gate');
  if (gateRead.error) { showToast('Check the run gate', gateRead.error, 'warning'); return; }

  // An edit sends only what changed since the editor opened, so untouched text is never rewritten
  // and an editor left open cannot undo a change made somewhere else in the meantime.
  const body = { confirm: true, delivery_channel: 'web', ...repeat.fields };
  // Only a changed schedule carries a timezone, and it is the job's own zone,
  // so editing from a browser in another zone never moves the job's run time.
  if (Object.keys(repeat.fields).length) body.timezone = _scheduleEditorTimezone || _scheduleLocalTimezone();
  if (!job || name !== job.name.trim()) body.name = name; // compare trimmed on both sides
  if (!isScript && promptChanged) body.prompt = prompt;
  if (!currentTeamId && (!job || ownerValue !== job.owner)) body.subagent_id = ownerValue === SCHEDULE_OWNER_MAIN ? '' : ownerValue;
  if (!currentTeamId && !isScript && (job ? model !== job.model : model)) body.model = model;
  if (!currentTeamId && !isScript && (job ? reasoning !== job.reasoning : reasoning)) body.reasoning_effort = reasoning;
  if (!job || _scheduleSkillsKey() !== job.skillsKey) body.skillIds = _scheduleSkillIds;
  if (!job || _scheduleRefsKey() !== job.refsKey) body.context_refs = _scheduleContextRefs;
  if (gateRead.gate !== undefined && (job ? runGateKey(gateRead.gate) !== job.gateKey : gateRead.gate)) body.precheck = gateRead.gate; // null = Always
  if (job && Object.keys(body).length === 2) { closeScheduleModal(); return; } // nothing changed

  const btn = document.getElementById('schedule-save-btn');
  if (btn) btn.disabled = true;
  try {
    const result = await api(job ? `/api/schedules/${encodeURIComponent(job.id)}` : '/api/schedules', {
      method: job ? 'PUT' : 'POST',
      body: JSON.stringify(body),
    });
    if (result.success) {
      closeScheduleModal();
      await refreshSchedules();
    } else {
      showToast('Save failed', result.error || 'Unknown error', 'error');
    }
  } catch (err) {
    showToast('Save failed', _scheduleErrorText(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteSchedule(jobId) {
  if (!await new Promise(r => showConfirm(
    'Delete this schedule? This cannot be undone.',
    () => r(true), () => r(false),
    { title: 'Delete Schedule', confirmText: 'Delete', danger: true }
  ))) return;

  try {
    const result = await api(`/api/schedules/${jobId}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirm: true }),
    });
    if (result.success) {
      await refreshSchedules();
    } else {
      showToast('Delete failed', result.error || 'Failed to delete', 'error');
    }
  } catch (err) {
    showToast('Delete failed', err.message, 'error');
  }
}

async function runScheduleNow(jobId) {
  try {
    const job = schedules.find(j => j.id === jobId);
    const result = await api(`/api/schedules/${jobId}/run`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (result.success) {
      await refreshSchedules();
      if (result.queued) {
        showToast('Schedule queued', result.queueReason || job?.name || '', 'success');
      } else if (result.status === 'running') {
        showToast('Schedule running now', job?.name || '', 'success');
      } else {
        showToast('Run requested', job?.name || '', 'success');
      }
      // The scheduler acknowledges before the run task is necessarily persisted.
      // Re-check once the task/run-log write has had a chance to complete.
      setTimeout(async () => {
        if (!job) return;
        await _loadScheduleRunState(job);
        if (window.currentMode === 'schedule') renderScheduleList();
      }, 800);
    } else {
      showToast('Run failed', result.error || 'Failed to run', 'error');
    }
  } catch (err) {
    showToast('Run failed', err.message, 'error');
  }
}

async function _openScheduleTeamChat(teamId) {
  if (typeof window.setMode === 'function') window.setMode('teams');
  await new Promise((resolve) => setTimeout(resolve, 120));
  if (typeof window.openTeamBoard !== 'function' || typeof window.switchTeamTab !== 'function') {
    throw new Error('Team chat navigation is unavailable in this view.');
  }
  await window.openTeamBoard(teamId);
  window.switchTeamTab('chat', teamId);
}

async function openScheduleRunChat(jobId) {
  const job = schedules.find((item) => String(item?.id || '') === String(jobId || ''));
  if (!job) return;

  const current = scheduleRunStates.get(String(jobId)) || {};
  if (current.opening) return;
  scheduleRunStates.set(String(jobId), { ...current, loading: true, opening: true, target: null });
  renderScheduleList();

  try {
    // Re-resolve at click time so a newly-started run cannot accidentally open
    // the previous run's conversation.
    const resolved = await _resolveScheduleRunState(job);
    scheduleRunStates.set(String(jobId), { ...resolved, loading: false, opening: true });
    if (!resolved.target) {
      throw new Error(resolved.reason || 'No chat is available for this run.');
    }

    if (resolved.target.kind === 'team') {
      await _openScheduleTeamChat(resolved.target.teamId);
      return;
    }

    const sessionId = resolved.target.sessionId;
    if (typeof window.openTerminalSession === 'function') {
      await window.openTerminalSession(sessionId, 'web');
    } else if (typeof window.openSession === 'function') {
      await window.openSession(sessionId);
    } else {
      throw new Error('Chat navigation is unavailable in this view.');
    }
    if (String(window.activeChatSessionId || '') !== sessionId) {
      throw new Error('The run chat could not be opened.');
    }
  } catch (err) {
    showToast('Chat unavailable', err?.message || 'Could not open the run chat', 'warning');
  } finally {
    const latest = scheduleRunStates.get(String(jobId)) || {};
    scheduleRunStates.set(String(jobId), { ...latest, loading: false, opening: false });
    renderScheduleList();
  }
}

// ─── Expose on window for HTML onclick handlers ────────────────
window.refreshSchedules        = refreshSchedules;
window.renderScheduleList      = renderScheduleList;
window.openScheduleCreateModal = openScheduleCreateModal;
window.editSchedule            = editSchedule;
window.closeScheduleModal      = closeScheduleModal;
window.parseSchedulePattern    = parseSchedulePattern;
window.saveSchedule            = saveSchedule;
window.deleteSchedule          = deleteSchedule;
window.toggleJobEnabled        = toggleJobEnabled;
window.toggleBrainJob          = toggleBrainJob;
window.runBrainNow             = runBrainNow;
window.runScheduleNow          = runScheduleNow;
window.openScheduleRunChat     = openScheduleRunChat;
window.onScheduleOccurrenceChange = onScheduleOccurrenceChange;
window.onScheduleOwnerChange   = onScheduleOwnerChange;
window.updateSchedulePromptCount = updateSchedulePromptCount;
window.addScheduleSkill        = addScheduleSkill;
window.removeScheduleSkill     = removeScheduleSkill;
window.reloadScheduleSkills    = reloadScheduleSkills;
window.saveScheduleCtxRef      = saveScheduleCtxRef;
window.openScheduleCtxRefModal = openScheduleCtxRefModal;
window.closeScheduleCtxRefModal = closeScheduleCtxRefModal;
window.updateScheduleCtxRef    = updateScheduleCtxRef;
window.deleteScheduleCtxRef    = deleteScheduleCtxRef;
window._openScheduledTeam      = _openScheduledTeam;

// ─── WS Event Handlers ─────────────────────────────────────────
wsEventBus.on('jobs_update', (msg) => {
  window.allJobs = msg.jobs;
  if (typeof window.updateStats === 'function') window.updateStats([]);
  if (window.selectedJobId && typeof window.refreshJobDetail === 'function') window.refreshJobDetail(window.selectedJobId);
});
wsEventBus.on('job_created', (msg) => {
  if (typeof window.log === 'function') window.log(`Job created: ${msg.jobId}`, 'info');
});
wsEventBus.on('tasks_update', () => {
  queueScheduleRefresh();
});
wsEventBus.on('task_running', (msg) => {
  queueScheduleRefresh();
  const eventSessionId = String(msg.sessionId || '').trim();
  const activeSessionId = String(window.activeChatSessionId || '').trim();
  if (eventSessionId && eventSessionId === activeSessionId && typeof window.addProcessEntry === 'function') {
    window.addProcessEntry('info', `Task running: ${msg.jobName}`, { actor: 'Background Task' });
  }
});
wsEventBus.on('task_done', (msg) => {
  queueScheduleRefresh();
  if (msg.automatedSession && !msg.isOk) {
    if (typeof window.upsertAutomatedSession === 'function') window.upsertAutomatedSession(msg.automatedSession);
    if (typeof window.bgtToast === 'function') window.bgtToast('🕐 Scheduled task done', `"${msg.jobName}" — results in sidebar`);
    if (typeof window.addProcessEntry === 'function') window.addProcessEntry('info', `Task "${msg.jobName}" completed — check sidebar for results`);
  } else if (msg.isOk) {
    if (typeof window.addProcessEntry === 'function') window.addProcessEntry('info', `Task "${msg.jobName}" — OK (nothing to report)`);
  }
});
wsEventBus.on('brain_thought_done', () => {
  queueScheduleRefresh();
});
wsEventBus.on('brain_dream_done', () => {
  queueScheduleRefresh();
});
wsEventBus.on('brain_dream_cleanup_done', () => {
  queueScheduleRefresh();
});
