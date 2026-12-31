// Goal pill, plans, elapsed time and goal actions.
import { escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { pmHaptic } from '../mobile-model-badge.js';
import { mobileGatewayFetch } from '../mobile-api.js';
import { presentChatError, presentGoalAction } from '../../chat-error-presentation.js';
import { wsEventBus } from '../../ws.js';
import { __pmChat, _readMobileLastGoalSession, _rememberMobileLastGoalSession, _writeMobileGoalCache } from './state.js';
import { _mobileMainPlanState, _renderMobileMainPlanDock, _syncMobileRuntimePillPair } from './renderer-bridge.js';

function _mobileGoalTimestampMs(value) {
  const ms = Number(value) || Date.parse(String(value));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function _mobileGoalElapsedMs(goal) {
  const start = _mobileGoalTimestampMs(goal?.createdAt || goal?.created_at || goal?.startedAt);
  if (!start) return 0;
  const now = Date.now();
  const paused = ['paused', 'restarting'].includes(goal.status);
  const ended = paused || ['completed', 'done', 'failed', 'blocked', 'cleared'].includes(goal.status);
  const end = ended ? _mobileGoalTimestampMs(goal.completedAt || goal.failedAt || goal.blockedAt || goal.updatedAt) || now : now;
  const pause = paused && _mobileGoalTimestampMs(goal.pauseStartedAt || goal.pause_started_at);
  const ms = Number(goal.pausedMs || goal.paused_ms);
  return Math.max(0, end - start - (Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0) - (pause ? Math.max(0, now - pause) : 0));
}

import { _formatMobileWorkDuration } from './messages/work-timer.js';
export function _formatMobileGoalElapsed(ms) { return _formatMobileWorkDuration(ms); }

function _mobileGoalStatusLabel(status) {
  const value = String(status || 'active').toLowerCase();
  if (value === 'done' || value === 'completed') return 'Completed goal';
  if (value === 'paused') return 'Paused goal';
  if (value === 'restarting') return 'Applying changes';
  if (value === 'blocked') return 'Blocked goal';
  if (value === 'failed') return 'Failed goal';
  return 'Pursuing goal';
}

export function _mobileGoalStepStatus(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'done' || value === 'failed' || value === 'in_progress' || value === 'skipped') return value;
  return 'pending';
}

function _renderMobileGoalStepList(steps = []) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  return safeSteps.map((step, idx) => {
    const status = _mobileGoalStepStatus(step?.status);
    const label = status === 'done' || status === 'skipped' ? '&#10003;' : (status === 'failed' ? '&times;' : String(idx + 1));
    return `<div class="pm-mobile-goal-step ${escapeHtml(status)}">
      <span>${label}</span>
      <p>${escapeHtml(String(step?.text || `Step ${idx + 1}`).slice(0, 180))}</p>
    </div>`;
  }).join('');
}

function _renderMobileGoalDiagnostics(goal) {
  const rows = [
    ['Quality', goal?.lastQualityGrade || ''],
    ['Open issues', Array.isArray(goal?.lastUnresolvedIssues) ? goal.lastUnresolvedIssues.join(' | ') : ''],
    ['Missing', Array.isArray(goal?.lastMissingAcceptanceCriteria) ? goal.lastMissingAcceptanceCriteria.join(' | ') : ''],
    ['Verification', Array.isArray(goal?.lastVerificationGaps) ? goal.lastVerificationGaps.join(' | ') : ''],
  ].filter(([, value]) => String(value || '').trim());
  if (!rows.length) return '';
  return `<div class="pm-mobile-goal-diagnostics">
    ${rows.map(([label, value]) => `<div><strong>${escapeHtml(label)}</strong><span>${escapeHtml(String(value).slice(0, 520))}</span></div>`).join('')}
  </div>`;
}

function _renderMobileGoalPlans(goal) {
  const plans = Array.isArray(goal?.turnPlans) ? goal.turnPlans : [];
  if (!plans.length) return '<div class="pm-mobile-goal-empty">No turn plan has been declared yet.</div>';
  const total = plans.length;
  return `<div class="pm-mobile-goal-plans">
    ${plans.map((plan, index) => {
      const steps = Array.isArray(plan?.steps) ? plan.steps : [];
      const done = steps.filter((step) => ['done', 'skipped'].includes(_mobileGoalStepStatus(step?.status))).length;
      const outcome = String(plan?.judgeReason || '').trim();
      return `<section class="pm-mobile-goal-plan">
        <div class="pm-mobile-goal-plan-head">
          <strong>Turn ${escapeHtml(String(index + 1))}/${escapeHtml(String(total))}</strong>
          <span>${escapeHtml(String(plan?.status || 'planned'))} - ${escapeHtml(String(done))}/${escapeHtml(String(steps.length))}</span>
        </div>
        ${steps.length ? _renderMobileGoalStepList(steps) : '<div class="pm-mobile-goal-empty">This turn has no tracked steps.</div>'}
        ${outcome ? `<div class="pm-mobile-goal-outcome">${escapeHtml(outcome.slice(0, 520))}</div>` : ''}
      </section>`;
    }).join('')}
  </div>`;
}

// The objective can be a whole handoff prompt: start with two lines of it.
function _renderMobileOriginalGoal(sid, goal) {
  const text = String(goal.goal || 'Untitled goal');
  if (text.length <= 90 && !text.includes('\n')) return `<div><strong>Original goal</strong><span>${escapeHtml(text)}</span></div>`;
  const open = __pmChat.goalOriginalOpen === sid;
  return `<div><strong>Original goal</strong><button type="button" class="pm-mobile-goal-original" data-mobile-goal-original aria-expanded="${open}"><span>${escapeHtml(text)}</span><b>${open ? 'Show less' : 'Show all'}</b></button></div>`;
}

function _setMobileSessionGoal(sessionId, goal) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  if (goal && goal.status !== 'cleared') __pmChat.mainChatGoals[sid] = goal;
  else delete __pmChat.mainChatGoals[sid];
  _rememberMobileLastGoalSession(sid, goal);
  _writeMobileGoalCache();
}

export function _rememberMobileSessionGoal(session = {}, fallbackSessionId = '') {
  const sid = String(session?.id || session?.sessionId || fallbackSessionId || '').trim();
  if (!sid) return;
  _setMobileSessionGoal(sid, session?.mainChatGoal || null);
}

export function _getMobileGoalForSession(sessionId = '', options = {}) {
  const sid = String(sessionId || __pmChat.activeSessionId || '').trim();
  const direct = sid ? (__pmChat.mainChatGoals?.[sid] || null) : null;
  if (direct || options.fallbackToLast !== true) return direct;
  const lastSid = _readMobileLastGoalSession();
  return lastSid ? (__pmChat.mainChatGoals?.[lastSid] || null) : null;
}

function _updateMobileGoalElapsedLabels() {
  document.querySelectorAll('[data-pm-goal-elapsed][data-session-id]').forEach((label) => {
    const goal = _getMobileGoalForSession(label.getAttribute('data-session-id'));
    if (!goal || goal.status === 'cleared') return;
    label.textContent = _formatMobileGoalElapsed(_mobileGoalElapsedMs(goal));
  });
}

function _syncMobileGoalTimer() {
  const hasVisibleGoal = !!document.querySelector('[data-pm-goal-elapsed][data-session-id]');
  if (!hasVisibleGoal) {
    if (__pmChat.goalTimer) clearInterval(__pmChat.goalTimer);
    __pmChat.goalTimer = null;
    return;
  }
  _updateMobileGoalElapsedLabels();
  const anyActiveGoal = !!document.querySelector('.pm-mobile-goal-strip[data-status="active"] [data-pm-goal-elapsed][data-session-id]');
  if (anyActiveGoal && !__pmChat.goalTimer) {
    __pmChat.goalTimer = setInterval(_updateMobileGoalElapsedLabels, 1000);
  } else if (!anyActiveGoal && __pmChat.goalTimer) {
    clearInterval(__pmChat.goalTimer);
    __pmChat.goalTimer = null;
  }
}

async function _mobileGoalAction(sessionId, action) {
  const sid = String(sessionId || __pmChat.activeSessionId || '').trim();
  const name = String(action || '').trim().toLowerCase();
  if (!sid || !name) return;
  try { pmHaptic?.(12); } catch {}
  const body = {};
  const promptLabel = { pause: 'Pause reason', done: 'Completion note', clear: 'Archive note' }[name];
  if (promptLabel) {
    if (name === 'clear' && window.confirm?.('Clear and archive this goal?') === false) return;
    const note = window.prompt?.(`${promptLabel} (optional)`, '')?.trim();
    if (note) body.text = note;
  } else if (name === 'revise') {
    const current = _getMobileGoalForSession(sid);
    const goal = window.prompt?.('Revise goal', current?.goal || '') || '';
    if (!goal.trim()) return;
    body.goal = goal.trim();
  }
  try {
    const result = await mobileGatewayFetch(`/api/sessions/${encodeURIComponent(sid)}/main-goal/${encodeURIComponent(name)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    _setMobileSessionGoal(sid, result?.goal || null);
    _refreshVisibleMobileGoalPills(sid);
    try { window.__pmMobileGoalChanged?.(); } catch {}
    pmToast(presentGoalAction(name, result));
  } catch (err) {
    pmToast(presentChatError(err));
  }
}

export function _renderMobileGoalPill(target, sessionId = '', options = {}) {
  if (!target) return;
  let sid = String(sessionId || __pmChat.activeSessionId || '').trim();
  let goal = _getMobileGoalForSession(sid);
  const fallbackToLast = options.fallbackToLast === true || target.dataset.goalFallback === 'last';
  target.dataset.goalFallback = fallbackToLast ? 'last' : '';
  if (!goal && fallbackToLast) {
    const lastSid = _readMobileLastGoalSession();
    const fallbackGoal = lastSid ? _getMobileGoalForSession(lastSid) : null;
    if (fallbackGoal) {
      sid = lastSid;
      goal = fallbackGoal;
    }
  }
  if (!sid || !goal || ['cleared', 'done', 'completed'].includes(String(goal.status || '').toLowerCase())) {
    target.hidden = true;
    target.innerHTML = '';
    delete target.dataset.sessionId;
    delete target.dataset.expanded;
    target.removeAttribute('data-status');
    _syncMobileGoalTimer();
    _syncMobileRuntimePillPair(target);
    return;
  }
  target.dataset.sessionId = sid;
  const expanded = __pmChat.goalDetailsOpen?.[sid] === true;
  const judgeReprompt = String(goal.nextStepDirective || goal.lastJudgeDirective || goal.lastReason || '').trim();
  const status = String(goal.status || 'active');
  const isActive = status === 'active';
  const canResume = ['paused', 'blocked', 'failed'].includes(status);
  target.hidden = false;
  target.setAttribute('data-status', status);
  target.dataset.expanded = expanded ? 'true' : 'false';
  const scrollTop = target.querySelector('.pm-mobile-goal-details')?.scrollTop || 0;
  target.innerHTML = `
    <button type="button" class="pm-mobile-goal-pill" data-mobile-goal-toggle="${escapeHtml(sid)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-label="Toggle goal progress">
      <span class="pm-mobile-goal-pill-icon" aria-hidden="true"></span>
      <span class="pm-mobile-goal-pill-label">${escapeHtml(_mobileGoalStatusLabel(status))}</span>
      <b data-pm-goal-elapsed data-session-id="${escapeHtml(sid)}">${escapeHtml(_formatMobileGoalElapsed(_mobileGoalElapsedMs(goal)))}</b>
      <input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" />
    </button>
    ${expanded ? `
      <div class="pm-mobile-goal-details">
        <div><strong>Turns</strong><span>${escapeHtml(String(Number(goal.turnsUsed || 0)))}</span></div>
        ${_renderMobileOriginalGoal(sid, goal)}
        <div><strong>Last judge reprompt</strong><span>${escapeHtml(judgeReprompt || 'No judge reprompt yet.')}</span></div>
        ${_renderMobileGoalDiagnostics(goal)}
        ${_renderMobileGoalPlans(goal)}
        <div class="pm-mobile-goal-actions">
          ${[isActive && 'Pause', canResume && 'Resume', 'Status', 'Revise', 'Done', 'Clear'].filter(Boolean).map(label => `<button type="button" data-mobile-goal-action="${label.toLowerCase()}">${label}</button>`).join('')}
        </div>
      </div>
    ` : ''}`;
  if (expanded && scrollTop) target.querySelector('.pm-mobile-goal-details').scrollTop = scrollTop;
  target.querySelector('[data-mobile-goal-original]')?.addEventListener('click', (event) => {
    const button = event.currentTarget;
    const open = button.getAttribute('aria-expanded') !== 'true';
    __pmChat.goalOriginalOpen = open ? sid : '';
    button.setAttribute('aria-expanded', String(open));
    button.querySelector('b').textContent = open ? 'Show less' : 'Show all';
    try { window.__pmMobileGoalChanged?.({ sessionId: sid, event: 'details_toggled' }); } catch {}
  });
  target.querySelector('[data-mobile-goal-toggle]')?.addEventListener('click', () => {
    try { pmHaptic?.(12); } catch {}
    __pmChat.goalOriginalOpen = '';
    __pmChat.goalDetailsOpen[sid] = !__pmChat.goalDetailsOpen[sid];
    if (__pmChat.goalDetailsOpen[sid]) {
      const planState = _mobileMainPlanState(sid);
      planState.open = false;
      _renderMobileMainPlanDock(document.getElementById('pm-main-plan-dock'), sid);
    }
    _renderMobileGoalPill(target, sid, { fallbackToLast });
    // The goal card is fixed above the composer. Tell the active chat shell to
    // remeasure it after both opening and closing so the conversation reserves
    // the card's full height instead of being covered by it.
    try { window.__pmMobileGoalChanged?.({ sessionId: sid, event: 'details_toggled' }); } catch {}
  });
  target.querySelectorAll('[data-mobile-goal-action]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _mobileGoalAction(sid, button.getAttribute('data-mobile-goal-action') || '').catch(() => {});
    });
  });
  _syncMobileGoalTimer();
  _syncMobileRuntimePillPair(target);
}

function _refreshVisibleMobileGoalPills(sessionId = '') {
  document.querySelectorAll('.pm-mobile-goal-strip').forEach((target) => {
    const existingSid = String(target.dataset.sessionId || __pmChat.activeSessionId || '').trim();
    const changedSid = String(sessionId || '').trim();
    if (changedSid && existingSid && changedSid !== existingSid) return;
    const sid = String(existingSid || changedSid || __pmChat.activeSessionId || '').trim();
    _renderMobileGoalPill(target, sid, { fallbackToLast: target.dataset.goalFallback === 'last' });
  });
}

if (!window.__pmMobileGoalBridgeInstalled) {
  window.__pmMobileGoalBridgeInstalled = true;
  wsEventBus.on('main_chat_goal_updated', (msg = {}) => {
    const sid = String(msg?.sessionId || '').trim();
    if (!sid) return;
    _setMobileSessionGoal(sid, msg.goal || null);
    _refreshVisibleMobileGoalPills(sid);
    try { window.__pmMobileGoalChanged?.(msg); } catch {}
  });
}
