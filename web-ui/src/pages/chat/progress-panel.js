// Plan and progress panel.
import { escHtml } from '../../utils.js';
import { getSessionStreamState, isSessionThinking } from './stream/stream-state.js';

function toggleProgressPanel() {
  const card = document.getElementById('progress-card');
  if (!card) return;
  card.classList.toggle('collapsed');
}

export function normalizeProgressStatus(rawStatus) {
  const status = String(rawStatus || 'pending');
  if (status === 'done' || status === 'failed' || status === 'in_progress' || status === 'skipped') return status;
  return 'pending';
}

export function renderChecklistItemsHTML(items, options = {}) {
  const maxText = Number(options.maxText || 120);
  const safeItems = Array.isArray(items) ? items : [];
  return safeItems.map((item, idx) => {
    const statusRaw = normalizeProgressStatus(item?.status);
    const status = statusRaw === 'skipped' ? 'done' : statusRaw;
    const rawText = String(item?.text || '').trim() || `Step ${idx + 1}`;
    const safeText = escHtml(rawText.slice(0, maxText));
    const number = idx + 1;
    let dotInner = `<span>${number}</span>`;
    if (status === 'done') dotInner = '<span>&#10003;</span>';
    if (status === 'failed') dotInner = '<span>&times;</span>';
    if (status === 'in_progress') dotInner = `<span>${number}</span><span class="progress-spinner"></span>`;
    return `
      <div class="progress-item ${status}">
        <div class="progress-step-dot">${dotInner}</div>
        <div class="progress-step-text">${safeText}</div>
      </div>
    `;
  }).join('');
}

export function getRuntimePlanItems(progressState) {
  const declared = normalizeDeclaredRuntimeProgressState(progressState);
  return Array.isArray(declared.items)
    ? declared.items.filter((item) => item && String(item.text || '').trim())
    : [];
}

export function normalizeDeclaredRuntimeProgressState(progressState) {
  const source = String(progressState?.source || 'none').trim().toLowerCase();
  if (source !== 'declared') return { source: 'none', activeIndex: -1, items: [] };
  return {
    source: 'declared',
    activeIndex: Number(progressState?.activeIndex ?? -1),
    items: Array.isArray(progressState?.items) ? progressState.items : [],
  };
}

const compactPlans = new WeakSet();
export function syncDesktopPlanSlot() {
  paintPlan(document.getElementById('desktop-plan-slot'), window.activeChatSessionId);
  paintPlan(document.querySelector('.side-chat-pane .desktop-plan-card'), window.activeSideChatId);
}
window.syncDesktopPlanSlot = syncDesktopPlanSlot;

function paintPlan(slot, id) {
  if (!slot) return;
  const stream = id && isSessionThinking(id) && !window.backgroundAgentDetailId && getSessionStreamState(id);
  const progress = stream?.runtimeProgressState;
  const items = getRuntimePlanItems(progress);
  const compact = stream && compactPlans.has(stream);
  const html = items.length ? renderInlineRuntimePlanHtml(progress, compact) : '';
  if (slot._planHtml === html && slot._planStream === stream) return;
  const focused = slot.contains(document.activeElement);
  slot._planHtml = html;
  slot._planStream = stream;
  slot.innerHTML = html;
  slot.hidden = !html;
  const toggle = slot.querySelector('button');
  if (!toggle) return;
  toggle.onclick = () => {
    if (compact) compactPlans.delete(stream);
    else compactPlans.add(stream);
    syncDesktopPlanSlot();
  };
  if (focused) toggle.focus({ preventScroll: true });
}

function renderInlineRuntimePlanHtml(progressState, compact = false) {
  const items = getRuntimePlanItems(progressState);
  if (!items.length) return '';
  const done = items.filter(item => ['done', 'skipped'].includes(normalizeProgressStatus(item.status))).length;
  const active = items.findIndex(item => normalizeProgressStatus(item.status) === 'in_progress');
  const next = items.findIndex(item => !['done', 'skipped'].includes(normalizeProgressStatus(item.status)));
  const index = active >= 0 ? active : next;
  const current = items[index];
  return `<div class="inline-runtime-plan" aria-live="polite">
    <button type="button" class="inline-runtime-plan-head" aria-expanded="${!compact}">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="var(--t-accent,var(--brand))" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1 3l2 2 3-4M10 3h7M1 9l2 2 3-4M10 9h7M1 15l2 2 3-4M10 15h7"/></svg>Plan
      ${compact && current ? `<span class="plan-current">${active >= 0 ? '<i class="progress-spinner" aria-hidden="true"></i>' : ''}${escHtml(current.text)}</span>` : ''}
      <span class="plan-position">${done === items.length ? 'Complete' : `Step ${index + 1} of ${items.length}`}</span>
    </button>
    ${compact ? '' : `<div class="inline-runtime-plan-list">${renderChecklistItemsHTML(items, { maxText: 160 })}</div>`}
  </div>`;
}

function getTaskProgressItems(task) {
  const runtimeItems = Array.isArray(task?.runtimeProgress?.items) ? task.runtimeProgress.items : [];
  if (runtimeItems.length > 0) {
    return runtimeItems.map((item, idx) => ({
      id: String(item?.id || `runtime_${idx + 1}`),
      text: String(item?.text || `Step ${idx + 1}`),
      status: normalizeProgressStatus(item?.status),
    }));
  }

  const plan = Array.isArray(task?.plan) ? task.plan : [];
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

export function renderProgressPanel() {
  syncDesktopPlanSlot();
  const list = document.getElementById('progress-list');
  const empty = document.getElementById('progress-empty');
  if (!list || !empty) return;
  const declaredProgress = normalizeDeclaredRuntimeProgressState(window.runtimeProgressState);
  const items = declaredProgress.items;

  if (!items.length) {
    empty.style.display = 'block';
    list.style.display = 'none';
    list.innerHTML = '';
    return;
  }

  empty.style.display = 'none';
  list.style.display = 'flex';

  // ── Diff-patch: update existing DOM nodes in-place so CSS transitions survive ──
  // Only rebuild from scratch when the item count changes.
  const existingItems = list.querySelectorAll('.progress-item');

  if (existingItems.length !== items.length) {
    // Count mismatch — full rebuild (new plan declared or step appended)
    list.innerHTML = renderChecklistItemsHTML(items, { maxText: 120 });
    return;
  }

  // Same count: patch each item in-place
  items.forEach((item, idx) => {
    const el = existingItems[idx];
    if (!el) return;

    const statusRaw = normalizeProgressStatus(item?.status);
    const status = statusRaw === 'skipped' ? 'done' : statusRaw;
    const prevStatus = el.dataset.status || '';

    // Only touch the DOM if something changed
    if (prevStatus === status) return;

    // Update class
    el.className = `progress-item ${status}`;
    el.dataset.status = status;

    // Update dot
    const dot = el.querySelector('.progress-step-dot');
    if (dot) {
      const number = idx + 1;
      if (status === 'done') {
        dot.innerHTML = '<span>&#10003;</span>';
      } else if (status === 'failed') {
        dot.innerHTML = '<span>&times;</span>';
      } else if (status === 'in_progress') {
        dot.innerHTML = `<span>${number}</span><span class="progress-spinner"></span>`;
      } else {
        dot.innerHTML = `<span>${number}</span>`;
      }
    }

    // Update text color via class (already handled by class change above),
    // but also re-apply strikethrough for done
    const textEl = el.querySelector('.progress-step-text');
    if (textEl && status === 'done' && prevStatus !== 'done') {
      // Flash a brief highlight before strikethrough settles
      textEl.style.transition = 'color 0.3s ease, text-decoration 0.3s ease';
    }
  });
}
window.toggleProgressPanel = toggleProgressPanel;
window.normalizeProgressStatus = normalizeProgressStatus;
window.renderChecklistItemsHTML = renderChecklistItemsHTML;
window.getTaskProgressItems = getTaskProgressItems;
window.renderProgressPanel = renderProgressPanel;
