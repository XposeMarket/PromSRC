// Main-chat goal strip: status, elapsed time, turn plans and goal actions.
import { api } from '../../api.js';
import { escHtml, showToast } from '../../utils.js';
import { normalizeProgressStatus, renderChecklistItemsHTML } from './progress-panel.js';

function getActiveMainChatGoal() {
  const sess = (Array.isArray(window.chatSessions) ? window.chatSessions : []).find(s => s.id === window.activeChatSessionId);
  return sess?.mainChatGoal || null;
}

let mainGoalElapsedTimer = null;
let mainGoalDetailsOpen = false;

function mainGoalTimestampMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function mainGoalStartedAtMs(goal) {
  return mainGoalTimestampMs(goal?.createdAt || goal?.created_at || goal?.startedAt);
}

function mainGoalPauseStartedAtMs(goal) {
  return mainGoalTimestampMs(goal?.pauseStartedAt || goal?.pause_started_at);
}

function mainGoalPausedMs(goal) {
  const value = Number(goal?.pausedMs || goal?.paused_ms);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function mainGoalFinishedAtMs(goal) {
  return mainGoalTimestampMs(goal?.completedAt || goal?.failedAt || goal?.blockedAt || goal?.updatedAt);
}

function mainGoalElapsedMs(goal) {
  const startedAt = mainGoalStartedAtMs(goal);
  if (!startedAt) return 0;
  const status = String(goal?.status || 'active');
  if (status === 'paused' || status === 'restarting') {
    const pausedMs = mainGoalPausedMs(goal);
    const pauseStartedAt = mainGoalPauseStartedAtMs(goal);
    const totalPausedMs = pauseStartedAt ? pausedMs + Math.max(0, Date.now() - pauseStartedAt) : pausedMs;
    const endAt = (mainGoalFinishedAtMs(goal) || Date.now()) - totalPausedMs;
    return Math.max(0, endAt - startedAt);
  }
  if (['completed', 'done', 'failed', 'blocked', 'cleared'].includes(status)) {
    const endedAt = mainGoalFinishedAtMs(goal) || Date.now();
    return Math.max(0, endedAt - startedAt - mainGoalPausedMs(goal));
  }
  return Math.max(0, Date.now() - startedAt - mainGoalPausedMs(goal));
}

export function formatGoalElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function mainGoalStatusLabel(status) {
  const value = String(status || 'active').toLowerCase();
  if (value === 'done' || value === 'completed') return 'Completed goal';
  if (value === 'paused') return 'Paused goal';
  if (value === 'restarting') return 'Applying changes';
  if (value === 'blocked') return 'Blocked goal';
  if (value === 'failed') return 'Failed goal';
  return 'Pursuing goal';
}

function mainGoalTurnPlans(goal) {
  return Array.isArray(goal?.turnPlans) ? goal.turnPlans : [];
}

function renderMainGoalDiagnostics(goal) {
  const rows = [
    ['Quality', goal?.lastQualityGrade || ''],
    ['Open issues', Array.isArray(goal?.lastUnresolvedIssues) ? goal.lastUnresolvedIssues.join(' | ') : ''],
    ['Missing criteria', Array.isArray(goal?.lastMissingAcceptanceCriteria) ? goal.lastMissingAcceptanceCriteria.join(' | ') : ''],
    ['Verification gaps', Array.isArray(goal?.lastVerificationGaps) ? goal.lastVerificationGaps.join(' | ') : ''],
  ].filter(([, value]) => String(value || '').trim());
  if (!rows.length) return '';
  return `<div class="main-goal-diagnostics">
    ${rows.map(([label, value]) => `<div><strong>${escHtml(label)}</strong><span>${escHtml(String(value).slice(0, 700))}</span></div>`).join('')}
  </div>`;
}

function renderMainGoalTurnPlans(goal) {
  const plans = mainGoalTurnPlans(goal);
  if (!plans.length) {
    return '<div class="main-goal-plan-empty">No turn plan has been declared yet.</div>';
  }
  const total = plans.length;
  return `<div class="main-goal-turn-plans">
    ${plans.map((plan, index) => {
      const steps = Array.isArray(plan?.steps) ? plan.steps : [];
      const complete = steps.filter((step) => ['done', 'skipped'].includes(normalizeProgressStatus(step?.status))).length;
      const title = `Turn ${index + 1}/${total}`;
      const status = String(plan?.status || 'planned');
      const judge = String(plan?.judgeReason || '').trim();
      return `<section class="main-goal-turn-plan" data-plan-status="${escHtml(status)}">
        <div class="main-goal-turn-head">
          <strong>${escHtml(title)}</strong>
          <span>${escHtml(status)} · ${escHtml(String(complete))}/${escHtml(String(steps.length))}</span>
        </div>
        <div class="main-goal-turn-steps">
          ${steps.length ? renderChecklistItemsHTML(steps, { maxText: 170 }) : '<div class="main-goal-plan-empty">This turn has no tracked steps.</div>'}
        </div>
        ${judge ? `<div class="main-goal-turn-judge">${escHtml(judge.slice(0, 700))}</div>` : ''}
      </section>`;
    }).join('')}
  </div>`;
}

function updateMainGoalElapsedLabel() {
  const goal = getActiveMainChatGoal();
  const label = document.querySelector('[data-main-goal-elapsed]');
  if (!label || !goal || goal.status === 'cleared') return;
  label.textContent = formatGoalElapsed(mainGoalElapsedMs(goal));
}

function syncMainGoalElapsedTimer() {
  const goal = getActiveMainChatGoal();
  const shouldTick = !document.hidden && !window.__promSidePaneSuspended && !!document.querySelector('[data-main-goal-elapsed]') && !!goal && String(goal.status || '') === 'active' && mainGoalStartedAtMs(goal) > 0;
  if (!shouldTick) {
    if (mainGoalElapsedTimer) clearInterval(mainGoalElapsedTimer);
    mainGoalElapsedTimer = null;
    return;
  }
  updateMainGoalElapsedLabel();
  if (!mainGoalElapsedTimer) mainGoalElapsedTimer = setInterval(updateMainGoalElapsedLabel, 1000);
}

document.addEventListener('visibilitychange', syncMainGoalElapsedTimer);
window.addEventListener('prometheus:pane-activity', syncMainGoalElapsedTimer);

function toggleMainGoalDetails() {
  mainGoalDetailsOpen = !mainGoalDetailsOpen;
  renderMainGoalStrip();
}

export function renderMainGoalStrip() {
  const strip = document.getElementById('main-goal-strip');
  if (!strip) return;
  const chatView = document.getElementById('chat-view');
  const goal = getActiveMainChatGoal();
  if (!goal || ['cleared', 'done', 'completed'].includes(String(goal.status || '').toLowerCase())) {
    strip.style.display = 'none';
    strip.innerHTML = '';
    chatView?.classList.remove('has-main-goal');
    syncMainGoalElapsedTimer();
    return;
  }
  const status = String(goal.status || 'active');
  const isActive = status === 'active';
  const canResume = ['paused', 'blocked', 'failed'].includes(status);
  const reason = goal.blockedReason || goal.pausedReason || goal.failureReason || goal.lastReason || '';
  const deniedActions = Array.isArray(goal.deniedActions) ? goal.deniedActions : [];
  const latestDenial = deniedActions[deniedActions.length - 1] || null;
  const plans = mainGoalTurnPlans(goal);
  // Only state that is not already obvious from the strip itself. Status is the
  // dot, elapsed time sits next to the title; "Autonomous"/"Hard policy" were
  // constant boilerplate on every goal.
  const turns = Number(goal.turnsUsed || 0);
  const policyMeta = [
    turns ? `${turns} turn${turns === 1 ? '' : 's'}` : '',
    deniedActions.length ? `${deniedActions.length} denied` : '',
    isActive ? '' : reason,
  ].filter(Boolean).join(' · ');
  const judgeReprompt = String(goal.nextStepDirective || goal.lastJudgeDirective || goal.lastReason || '').trim();
  const expanded = mainGoalDetailsOpen === true;
  const goalIcon = (paths) => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const goalButton = (action, label, paths) => `<button class="main-goal-action" type="button" onclick="event.stopPropagation(); mainGoalAction('${action}')" title="${label}" aria-label="${label}">${goalIcon(paths)}</button>`;
  strip.style.display = 'flex';
  strip.setAttribute('data-status', status);
  strip.classList.toggle('is-expanded', expanded);
  chatView?.classList.add('has-main-goal');
  strip.innerHTML = `
    <div class="main-goal-row">
      <button type="button" class="main-goal-main" onclick="toggleMainGoalDetails()" aria-expanded="${expanded ? 'true' : 'false'}" title="${escHtml(mainGoalStatusLabel(status))} · show details">
        <span class="main-goal-dot" aria-hidden="true"></span>
        <span class="main-goal-title">${escHtml(goal.goal || 'Untitled goal')}</span>
        <span class="main-goal-elapsed" data-main-goal-elapsed>${escHtml(formatGoalElapsed(mainGoalElapsedMs(goal)))}</span>
        ${policyMeta ? `<span class="main-goal-meta">${escHtml(policyMeta)}</span>` : ''}
        <span class="main-goal-chevron" aria-hidden="true">${goalIcon('<polyline points="6 9 12 15 18 9"/>')}</span>
      </button>
      <div class="main-goal-actions">
        ${isActive ? goalButton('pause', 'Pause goal', '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>') : ''}
        ${canResume ? goalButton('resume', 'Resume goal', '<polygon points="7 4 19 12 7 20 7 4"/>') : ''}
        ${goalButton('status', 'Refresh status', '<path d="M20 11a8 8 0 0 0-14.9-4L3 10m0-4v4h4M4 13a8 8 0 0 0 14.9 4L21 14m0 4v-4h-4"/>')}
        ${goalButton('revise', 'Revise goal', '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>')}
        ${status !== 'done' ? goalButton('done', 'Mark done', '<polyline points="20 6 9 17 4 12"/>') : ''}
        ${goalButton('clear', 'Clear goal', '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>')}
      </div>
    </div>
    ${latestDenial ? `<div class="main-goal-denial">${escHtml(`Denied: ${latestDenial.category || 'policy'} - ${latestDenial.reason || 'Blocked by hard policy.'}`)}</div>` : ''}
    ${expanded ? `
      <div class="main-goal-details">
        ${judgeReprompt ? `<div><strong>Next step</strong><span>${escHtml(judgeReprompt)}</span></div>` : ''}
        ${!isActive && reason ? `<div><strong>Reason</strong><span>${escHtml(reason)}</span></div>` : ''}
        ${renderMainGoalDiagnostics(goal)}
        ${renderMainGoalTurnPlans(goal)}
      </div>
    ` : ''}
  `;
  syncMainGoalElapsedTimer();
}

async function mainGoalAction(action) {
  const sid = String(window.activeChatSessionId || '').trim();
  if (!sid) return;
  try {
    const body = {};
    if (action === 'pause') {
      const reason = window.prompt?.('Pause reason (optional)', '') || '';
      if (reason.trim()) body.text = reason.trim();
    } else if (action === 'done') {
      const note = window.prompt?.('Completion note (optional)', '') || '';
      if (note.trim()) body.text = note.trim();
    } else if (action === 'clear') {
      const ok = window.confirm?.('Clear and archive this goal?') ?? true;
      if (!ok) return;
      const note = window.prompt?.('Archive note (optional)', '') || '';
      if (note.trim()) body.text = note.trim();
    } else if (action === 'revise') {
      const current = getActiveMainChatGoal();
      const goal = window.prompt?.('Revise goal', current?.goal || '') || '';
      if (!goal.trim()) return;
      body.goal = goal.trim();
    }
    const result = await api(`/api/sessions/${encodeURIComponent(sid)}/main-goal/${encodeURIComponent(action)}`, { method: 'POST', body });
    const sess = window.chatSessions.find(s => s.id === sid);
    if (sess) sess.mainChatGoal = result?.goal || null;
    renderMainGoalStrip();
    if (action === 'status' && result?.message) showToast('Goal status', result.message.slice(0, 240), 'info');
    if (action !== 'status') showToast('Goal updated', result?.message || action, 'success');
  } catch (err) {
    showToast('Goal action failed', err?.message || String(err), 'error');
  }
}
window.renderMainGoalStrip = renderMainGoalStrip;
window.toggleMainGoalDetails = toggleMainGoalDetails;
window.mainGoalAction = mainGoalAction;
