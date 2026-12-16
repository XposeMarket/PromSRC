// Schedule route owner. Loaded only when its route or a shared dependent feature is requested.
import { ICONS, escapeHtml, renderMobileHeader, wireHeaderActions } from './mobile-shell.js';
import { pmHaptic } from './mobile-model-badge.js';
import { pmToast } from './mobile-feedback.js';
import { api } from '../api.js';
import {
  deleteMobileSchedule,
  getCachedMobilePageData,
  loadMobileSchedules,
  loadMobileSubagents,
  runScheduleNow,
  toggleSchedule,
  updateMobileSchedule,
} from './mobile-api.js';
import { bindModelRoutePicker, formatModelRouteSummary, loadModelRouteChoices } from '../components/model-route-choices.js';
import { ensureMobileStyleOwner } from './mobile-style-owners.js';
import { readRunGateFields, runGateFieldsHtml, runGateKey, runGateStatusText } from '../components/run-gate-editor.js';
import {
  SCHEDULE_REPEAT_OPTIONS,
  SCHEDULE_WEEKDAYS,
  scheduleRepeatBody,
  scheduleRepeatNeeds,
  scheduleRepeatStateFromJob,
  scheduleTimezoneHint,
} from '../components/schedule-repeat.js';

/* ---------------- SCHEDULE ---------------- */
function _mobileScheduleStatusLabel(s) {
  const status = String(s?.status || '').toLowerCase();
  if (status === 'running') return 'RUNNING';
  if (status === 'queued') return 'QUEUED';
  if (status === 'paused' || status === 'disabled' || s?.enabled === false) return 'PAUSED';
  return 'ACTIVE';
}

import { scheduleTiming, lastOutcome } from '../components/schedule-timing.js';
function scheduleCardHtml(s) {
  const timing = s.raw ? scheduleTiming(s.raw) : '';
  const outcome = lastOutcome(s.raw || {});
  const statusLabel = _mobileScheduleStatusLabel(s);
  const statusClass = statusLabel.toLowerCase();
  const isQueued = s.status === 'queued';
  const queueReason = isQueued ? String(s.queueReason || '').trim() : '';
  const sessionId = String(s.sessionId || '').trim();
  const next = statusLabel !== 'PAUSED' && s.enabled !== false && s.next && s.next !== '—'
    ? `<div class="pm-schedule-meta-item">${ICONS.clock}<span><small>Next</small><b>${escapeHtml(s.next)}</b></span></div>`
    : '';
  const last = s.last && s.last !== '—'
    ? `<div class="pm-schedule-meta-item">${ICONS.clock}<span><small>Last${outcome ? ` · ${outcome}` : ''}</small><b>${escapeHtml(s.last)}</b></span></div>`
    : '';
  const footLeft = s.assignedTo ? `Assigned to ${s.assignedTo}` : (s.footLeft || '');
  const model = String(s.raw?.model || '').trim();
  const footRight = s.footRight || (model ? `Runs on ${formatModelRouteSummary(model, s.raw?.reasoning_effort) || model}` : '');
  const description = s.description || (s.raw?.kind === 'script' ? 'Runs a script on this schedule.' : '');
  return `
    <article class="pm-schedule-card ${sessionId ? 'pm-schedule-card-linked' : ''}" data-id="${escapeHtml(s.id)}" data-session-id="${escapeHtml(sessionId)}" data-linked-chat="${sessionId ? 'true' : 'false'}" role="button" tabindex="0" aria-label="${escapeHtml(s.name || 'Schedule')}${sessionId ? ': open scheduled task chat' : ': no chat session available'}">
      <div class="pm-schedule-card-kicker">
        <span class="pm-schedule-state ${statusClass}">${statusLabel}</span>
        ${s.builtin ? '<span class="pm-schedule-kind">BUILT-IN</span>' : ''}
        ${sessionId ? `<span class="pm-schedule-linked-label">${ICONS.chat} CHAT</span>` : '<span class="pm-schedule-no-chat-label">NO CHAT SESSION AVAILABLE</span>'}
      </div>
      <div class="pm-schedule-head">
        <span class="pm-emoji" aria-hidden="true">${escapeHtml(s.emoji || '⏰')}</span>
        <h3>${escapeHtml(s.name)}</h3>
        <button class="pm-toggle ${s.enabled ? 'on' : ''}" data-toggle aria-label="${s.enabled ? 'Pause' : 'Resume'} schedule"></button>
      </div>
      ${timing ? `<p class="pm-schedule-timing">${escapeHtml(timing)}</p>` : ''}
      ${description ? `<p class="pm-schedule-desc">${escapeHtml(description)}</p>` : ''}
      ${queueReason ? `<p class="pm-schedule-queue-reason">${escapeHtml(queueReason)}</p>` : ''}
      ${next || last ? `<div class="pm-schedule-meta">${next}${last}</div>` : ''}
      <div class="pm-schedule-foot">
        <span class="pm-schedule-foot-copy">
          ${footLeft ? `<strong>${escapeHtml(footLeft)}</strong>` : ''}
          ${footRight ? `<small>${escapeHtml(footRight)}</small>` : ''}
        </span>
        <button class="pm-run-btn" data-run${isQueued ? ' disabled title="Already waiting for this agent"' : ''}>${isQueued ? 'Queued' : 'Run Now'}</button>
      </div>
    </article>
  `;
}

/* ---------------- SCHEDULE EDITOR (create + edit) ----------------
 * Same fields and save rules as the desktop modal; the Repeat rules live in
 * components/schedule-repeat.js, the Runs on picker in model-route-choices.js and
 * the styles in styles/mobile-schedule.css (route-owned, 'schedule'). */
const MOBILE_SCHEDULE_OWNER_MAIN = '__main__';
const MOBILE_SCHEDULE_PROMPT_MAX = 20000; // matches the /api/schedules limit

function _mobileScheduleLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function _mobileScheduleOwnerValue(raw) {
  const subagentId = String(raw?.subagent_id || raw?.subagentId || '').trim();
  if (String(raw?.assignment_target || '') === 'main' || raw?.deliver_to_main_channel === true || !subagentId) {
    return MOBILE_SCHEDULE_OWNER_MAIN;
  }
  return subagentId;
}

const _mobileModelDefaultLabel = (owner) => (owner === MOBILE_SCHEDULE_OWNER_MAIN ? 'Same as main chat' : "Agent's own model");

/** Installed skills as { id, name } for the skill picker. */
async function _loadMobileSkillChoices() {
  const r = await api('/api/skills', { timeoutMs: 8000 }).catch(() => null);
  return (Array.isArray(r?.skills) ? r.skills : [])
    .map((s) => ({ id: String(s?.id || '').trim(), name: String(s?.name || s?.id || '').trim() }))
    .filter((s) => s.id);
}

function _mobileScheduleEditorHtml(item, { agents = [] } = {}) {
  const raw = item?.raw || {};
  const isScript = raw.kind === 'script';
  const teamId = String(raw.team_id || '').trim();
  const owner = _mobileScheduleOwnerValue(raw);
  const repeat = scheduleRepeatStateFromJob(item ? raw : null);
  const opt = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  const agentOptions = [opt(MOBILE_SCHEDULE_OWNER_MAIN, 'Main agent (Prometheus)', owner === MOBILE_SCHEDULE_OWNER_MAIN)]
    .concat(agents.map((a) => opt(a.id, a.name || a.id, a.id === owner)));
  if (owner !== MOBILE_SCHEDULE_OWNER_MAIN && !agents.some((a) => a.id === owner)) agentOptions.push(opt(owner, `${owner} (not found)`, true));
  const timezone = String(raw.timezone || '').trim() || _mobileScheduleLocalTimezone();
  return `
    <section class="pm-schedule-editor" data-schedule-editor="${escapeHtml(item?.id || '')}" data-timezone="${escapeHtml(timezone)}">
      <label><span class="pm-schedule-label">Name</span><input type="text" data-field="name" maxlength="100" value="${escapeHtml(item?.name || '')}" placeholder="e.g., Morning market brief"></label>
      <div class="pm-schedule-field">
        <label><span class="pm-schedule-label">Repeat</span>
          <select data-field="repeat">${SCHEDULE_REPEAT_OPTIONS.map(([value, label]) => opt(value, label, value === repeat.repeat)).join('')}</select>
        </label>
        <div class="pm-schedule-inline" data-repeat-time-wrap>
          <select data-field="day" data-repeat-day aria-label="Day of the week">${SCHEDULE_WEEKDAYS.map(([value, label]) => opt(value, label, value === repeat.day)).join('')}</select>
          <input type="time" data-field="time" value="${escapeHtml(repeat.time)}" aria-label="Time of day">
        </div>
        <input type="datetime-local" data-field="runAt" data-repeat-once-wrap value="${escapeHtml(repeat.runAtLocal)}" aria-label="Run date and time">
        <input type="text" data-field="pattern" data-repeat-custom-wrap value="${escapeHtml(repeat.pattern)}" placeholder="0 9 * * 1-5  or  weekdays at 9am" autocapitalize="off" autocorrect="off" spellcheck="false">
        <p class="pm-schedule-hint" data-repeat-hint></p>
      </div>
      ${teamId
        ? `<div class="pm-schedule-field"><span class="pm-schedule-label">Assigned to</span><p class="pm-schedule-hint">Team run: ${escapeHtml(teamId)}. The team manager picks who works on it.</p></div>`
        : `<label><span class="pm-schedule-label">Assigned to</span><select data-field="owner">${agentOptions.join('')}</select></label>`}
      ${teamId || isScript ? '' : `
      <div class="pm-schedule-field pm-schedule-route">
        <span class="pm-schedule-label">Runs on</span>
        <label><small>Provider</small><select data-field="provider"></select></label>
        <div class="pm-schedule-inline" data-route-detail>
          <label><small>Model</small><select data-field="model"></select></label>
          <label><small>Reasoning</small><select data-field="reasoning"></select></label>
        </div>
        <span class="pm-schedule-hint">Only this job switches model. It still gets your memory, files and tools.</span>
      </div>`}
      <label class="pm-schedule-prompt-field"><span class="pm-schedule-label">Prompt <small data-prompt-count></small></span>
        <textarea data-field="prompt"${isScript ? ' disabled' : ''} placeholder="${isScript ? 'This job runs a script, not a prompt. Ask Prom to change its command.' : 'What should happen each time this runs?'}">${escapeHtml(item?.prompt || '')}</textarea>
      </label>
      ${isScript ? '' : `<div class="pm-schedule-field">${runGateFieldsHtml('pm-schedule-gate', raw.precheck || null, { labelClass: 'pm-schedule-label', hintClass: 'pm-schedule-hint', status: runGateStatusText({ stats: raw.gate_stats }) || 'A skipped tick costs no model call.' })}</div>`}
      <div class="pm-schedule-field">
        <span class="pm-schedule-label">Skills <small>Loaded at the start of every run</small></span>
        <div class="pm-schedule-chips" data-skill-chips></div>
        <select data-field="addSkill" aria-label="Add a skill"></select>
      </div>
      <div class="pm-schedule-field">
        <span class="pm-schedule-label">Context references <small>Notes the job reads every run</small></span>
        <div class="pm-schedule-refs" data-ref-list></div>
        <button type="button" class="pm-run-btn pm-schedule-ref-add" data-ref-add>Add reference</button>
      </div>
      <div class="pm-schedule-editor-actions">
        <button type="button" class="pm-run-btn" data-schedule-close>Cancel</button>
        <button type="button" class="pm-run-btn primary" data-schedule-save>${item ? 'Save Changes' : 'Create Schedule'}</button>
      </div>
    </section>
  `;
}

function _wireMobileScheduleEditor(editor, { item, navigate, skills = [], modelChoices = [] } = {}) {
  if (!editor) return;
  const raw = item?.raw || {};
  const isScript = raw.kind === 'script';
  const teamId = String(raw.team_id || '').trim();
  const timezone = editor.getAttribute('data-timezone') || _mobileScheduleLocalTimezone();
  const originalRepeat = item ? scheduleRepeatStateFromJob(raw) : null;
  const q = (selector) => editor.querySelector(selector);
  const field = (name) => q(`[data-field="${name}"]`);
  const value = (name) => String(field(name)?.value || '').trim();
  const show = (el, visible) => { if (el) el.style.display = visible ? '' : 'none'; };
  // Provider → Model → Reasoning; Model and Reasoning hide while Provider is on the default.
  const route = bindModelRoutePicker(
    { provider: field('provider'), model: field('model'), reasoning: field('reasoning'), detail: [q('[data-route-detail]')] },
    { route: raw.model || '', effort: raw.reasoning_effort || '', groups: modelChoices, defaultLabel: _mobileModelDefaultLabel(_mobileScheduleOwnerValue(raw)) },
  );
  let skillIds = Array.isArray(item?.skillIds) ? [...item.skillIds] : [];
  let refs = (Array.isArray(item?.contextRefs) ? item.contextRefs : [])
    .map((ref) => ({ ...ref, title: String(ref?.title || ''), content: String(ref?.content || '') }));
  const refsKey = (list) => JSON.stringify(list.map((ref) => [ref.id || '', String(ref.title).trim(), String(ref.content).trim()]));
  // The job as it opened: an edit sends only fields that differ from this (see collectPayload).
  const snapshot = item ? {
    name: String(raw.name ?? item.name ?? '').trim(),
    prompt: String(raw.prompt ?? item.prompt ?? ''),
    owner: _mobileScheduleOwnerValue(raw),
    model: String(raw.model || ''),
    // As the picker shows it (a level the model no longer offers reads as Default, as it runs).
    reasoning: route.reasoning(),
    skills: JSON.stringify(skillIds),
    refs: refsKey(refs),
    gate: runGateKey(readRunGateFields(editor, 'pm-schedule-gate').gate),
  } : null;

  const readRepeat = () => ({ repeat: value('repeat'), time: value('time'), day: value('day'), runAtLocal: value('runAt'), pattern: value('pattern') });
  const syncRepeat = () => {
    const state = readRepeat();
    const needs = scheduleRepeatNeeds(state.repeat);
    show(q('[data-repeat-time-wrap]'), needs.time);
    show(q('[data-repeat-day]'), needs.day);
    show(q('[data-repeat-once-wrap]'), needs.once);
    show(q('[data-repeat-custom-wrap]'), needs.custom);
    const hint = q('[data-repeat-hint]');
    if (hint) {
      hint.textContent = [scheduleTimezoneHint(state, timezone), item ? '' : 'To run only when you press Run Now, pause the schedule.'].filter(Boolean).join(' ');
    }
  };
  const syncPromptCount = () => {
    const el = q('[data-prompt-count]');
    const len = String(field('prompt')?.value || '').length;
    if (!el) return;
    el.textContent = len ? `${len.toLocaleString()} / ${MOBILE_SCHEDULE_PROMPT_MAX.toLocaleString()}` : '';
    el.classList.toggle('over', len > MOBILE_SCHEDULE_PROMPT_MAX);
  };
  const skillName = (id) => skills.find((s) => s.id === id)?.name || id;
  const renderSkills = () => {
    const chips = q('[data-skill-chips]');
    if (chips) {
      chips.innerHTML = skillIds.length
        ? skillIds.map((id) => `<span class="pm-schedule-chip"><span>${escapeHtml(skillName(id))}</span><button type="button" data-skill-remove="${escapeHtml(id)}" aria-label="Remove ${escapeHtml(skillName(id))}">&times;</button></span>`).join('')
        : '<span class="pm-schedule-hint">No skills attached.</span>';
    }
    const select = field('addSkill');
    if (select) {
      select.innerHTML = '<option value="">Add a skill…</option>' + skills
        .filter((s) => !skillIds.includes(s.id))
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name || s.id)}</option>`).join('');
    }
  };
  const renderRefs = () => {
    const list = q('[data-ref-list]');
    if (!list) return;
    list.innerHTML = refs.length
      ? refs.map((ref, i) => `
        <div class="pm-schedule-ref" data-ref-index="${i}">
          <input type="text" data-ref-title maxlength="160" value="${escapeHtml(ref.title)}" placeholder="Title" aria-label="Reference title">
          <textarea data-ref-content rows="3" maxlength="12000" placeholder="What the job should know" aria-label="Reference text">${escapeHtml(ref.content)}</textarea>
          <button type="button" class="pm-schedule-ref-remove" data-ref-remove>Remove</button>
        </div>`).join('')
      : '<span class="pm-schedule-hint">No context references attached.</span>';
  };

  // Set the prompt from JS: HTML parsing drops a leading newline inside <textarea>.
  if (snapshot && field('prompt')) field('prompt').value = snapshot.prompt;
  field('repeat')?.addEventListener('change', syncRepeat);
  field('prompt')?.addEventListener('input', syncPromptCount);
  field('owner')?.addEventListener('change', () => route.setDefaultLabel(_mobileModelDefaultLabel(value('owner'))));
  field('addSkill')?.addEventListener('change', (event) => {
    const id = String(event.target.value || '').trim();
    if (id && !skillIds.includes(id)) skillIds.push(id);
    renderSkills();
  });
  q('[data-skill-chips]')?.addEventListener('click', (event) => {
    const id = event.target?.closest?.('[data-skill-remove]')?.getAttribute('data-skill-remove');
    if (!id) return;
    skillIds = skillIds.filter((existing) => existing !== id);
    renderSkills();
  });
  const refList = q('[data-ref-list]');
  refList?.addEventListener('input', (event) => {
    const row = event.target?.closest?.('[data-ref-index]');
    const ref = row ? refs[Number(row.getAttribute('data-ref-index'))] : null;
    if (!ref) return;
    if (event.target.matches('[data-ref-title]')) ref.title = event.target.value;
    if (event.target.matches('[data-ref-content]')) ref.content = event.target.value;
  });
  refList?.addEventListener('click', (event) => {
    const row = event.target?.closest?.('[data-ref-remove]')?.closest('[data-ref-index]');
    if (!row) return;
    refs.splice(Number(row.getAttribute('data-ref-index')), 1);
    renderRefs();
  });
  q('[data-ref-add]')?.addEventListener('click', () => {
    refs.push({ title: '', content: '' });
    renderRefs();
    refList?.querySelector('.pm-schedule-ref:last-child [data-ref-title]')?.focus();
  });
  q('[data-schedule-close]')?.addEventListener('click', () => navigate?.('#mobile/schedule'));

  const collectPayload = () => {
    const name = value('name');
    const prompt = String(field('prompt')?.value || '');
    // Textarea values always use \n line breaks, so compare without CRLF differences.
    const promptChanged = !snapshot || prompt !== snapshot.prompt.replace(/\r\n?/g, '\n');
    if (!name) throw new Error('Give this schedule a name.');
    if (!isScript && promptChanged && !prompt.trim()) throw new Error('Say what should happen when it runs.');
    if (!isScript && promptChanged && prompt.length > MOBILE_SCHEDULE_PROMPT_MAX) throw new Error(`The prompt limit is ${MOBILE_SCHEDULE_PROMPT_MAX.toLocaleString()} characters.`);
    const repeat = scheduleRepeatBody(readRepeat(), { original: originalRepeat });
    if (!repeat.ok) throw new Error(repeat.error);
    const contextRefs = refs
      .map((ref) => ({ ...ref, title: ref.title.trim(), content: ref.content.trim() }))
      .filter((ref) => ref.title || ref.content);
    if (contextRefs.some((ref) => !ref.title || !ref.content)) throw new Error('Each context reference needs a title and some text.');
    const gateRead = isScript ? { gate: undefined } : readRunGateFields(editor, 'pm-schedule-gate');
    if (gateRead.error) throw new Error(gateRead.error);
    const owner = value('owner') || MOBILE_SCHEDULE_OWNER_MAIN;
    const model = route.route();
    const reasoning = route.reasoning();
    // An edit sends only what changed since the editor opened, so untouched text is never rewritten
    // and an editor left open cannot undo a change made somewhere else in the meantime.
    const body = { confirm: true, delivery_channel: 'web', ...repeat.fields };
    // A changed schedule keeps the job's own timezone; an unchanged one sends none.
    if (Object.keys(repeat.fields).length) body.timezone = timezone;
    if (!snapshot || name !== snapshot.name) body.name = name;
    if (!isScript && promptChanged) body.prompt = prompt;
    if (!teamId && (!snapshot || owner !== snapshot.owner)) body.subagent_id = owner === MOBILE_SCHEDULE_OWNER_MAIN ? '' : owner;
    if (!teamId && !isScript && (snapshot ? model !== snapshot.model : model)) body.model = model;
    if (!teamId && !isScript && (snapshot ? reasoning !== snapshot.reasoning : reasoning)) body.reasoning_effort = reasoning;
    if (!snapshot || JSON.stringify(skillIds) !== snapshot.skills) body.skillIds = skillIds;
    if (!snapshot || refsKey(contextRefs) !== snapshot.refs) body.context_refs = contextRefs;
    if (gateRead.gate !== undefined && (snapshot ? runGateKey(gateRead.gate) !== snapshot.gate : gateRead.gate)) body.precheck = gateRead.gate; // null = Always
    return body;
  };

  q('[data-schedule-save]')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const payload = collectPayload();
      if (item && Object.keys(payload).length === 2) { navigate?.('#mobile/schedule'); return; } // nothing changed
      const result = await updateMobileSchedule(item, payload); // item null = create
      if (!result || result.success === false) throw new Error(result?.error || 'Save failed');
      pmToast(item ? 'Schedule saved' : 'Schedule created', 'success');
      navigate?.('#mobile/schedule');
    } catch (err) {
      pmToast(String(err?.message || 'Save failed').replace(/^API \d+:\s*/, ''), 'error');
      btn.disabled = false;
      btn.textContent = prev;
    }
  });

  syncRepeat();
  syncPromptCount();
  renderSkills();
  renderRefs();
}

export async function renderScheduleEditorPage(page, { scheduleId, navigate, create = false } = {}) {
  try { page.__pmScheduleCleanup?.(); } catch {}
  ensureMobileStyleOwner('schedule');
  _closeMobileScheduleActionPopover();
  const header = renderMobileHeader({ title: create ? 'New Schedule' : 'Edit Schedule', online: true, leftIcon: 'back' });
  page.innerHTML = `
    ${header}
    <div class="pm-body pm-schedule-editor-page" id="pm-schedule-editor-body">
      <div class="pm-card" style="text-align:center;color:var(--pm-muted);">Loading schedule…</div>
    </div>
  `;
  wireHeaderActions(page, { onBack: () => navigate?.('#mobile/schedule') });

  const body = page.querySelector('#pm-schedule-editor-body');
  const empty = (title, text) => `<div class="pm-empty"><div class="pm-empty-icon">${ICONS.calendar}</div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(text)}</p></div>`;
  // Agents, skills and models only fill pickers; a failure there must not block editing.
  const [itemsResult, agents, skills, modelChoices] = await Promise.all([
    create ? Promise.resolve([]) : loadMobileSchedules({ force: true }).then((v) => v, (err) => err),
    loadMobileSubagents().catch(() => []),
    _loadMobileSkillChoices(),
    loadModelRouteChoices().catch(() => null), // null = unknown, so a saved provider is not shown as disconnected
  ]);
  if (!page.isConnected || !body.isConnected) return;
  if (itemsResult instanceof Error) {
    body.innerHTML = empty('Couldn’t load schedule', itemsResult.message || 'Network error');
    return;
  }
  const item = create ? null : itemsResult.find((candidate) => String(candidate?.id || '') === String(scheduleId || ''));
  if (!create && !item) {
    body.innerHTML = empty('Schedule not found', 'This schedule isn’t available right now.');
    return;
  }
  if (item && item.kind !== 'cron') {
    body.innerHTML = empty('This schedule cannot be edited', 'Built-in schedules can be toggled or run from the schedule card.');
    return;
  }
  const agentList = (Array.isArray(agents) ? agents : []).filter((a) => a?.id);
  body.innerHTML = _mobileScheduleEditorHtml(item, { agents: agentList });
  _wireMobileScheduleEditor(body.querySelector('[data-schedule-editor]'), { item, navigate, skills, modelChoices });
}

function _closeMobileScheduleActionPopover() {
  const popover = document.getElementById('pm-schedule-action-popover');
  try { popover?._pmScheduleCleanup?.(); } catch {}
  document.getElementById('pm-schedule-action-popover-overlay')?.remove();
  popover?.remove();
  document.body?.classList.remove('pm-mobile-overlay-open');
  document.documentElement?.classList.remove('pm-schedule-context-open');
}

function _openMobileScheduleActionPopover({ item, card, body, page, navigate }) {
  if (!item || !card) return;
  _closeMobileScheduleActionPopover();

  const overlay = document.createElement('button');
  overlay.type = 'button';
  overlay.id = 'pm-schedule-action-popover-overlay';
  overlay.className = 'pm-schedule-action-popover-overlay';
  overlay.setAttribute('aria-label', 'Close schedule actions');

  const popover = document.createElement('div');
  popover.id = 'pm-schedule-action-popover';
  popover.className = 'pm-schedule-action-popover';
  popover.setAttribute('role', 'menu');
  popover.setAttribute('aria-label', `${item.name || 'Schedule'} actions`);
  const isPaused = item.enabled === false || item.status === 'paused' || item.status === 'disabled';
  const actions = [
    item.kind === 'cron' ? { action: 'edit', label: 'Edit', icon: ICONS.compose } : null,
    { action: 'toggle', label: isPaused ? 'Resume' : 'Pause', icon: isPaused ? ICONS.play : ICONS.pause },
    item.kind === 'cron' ? { action: 'delete', label: 'Delete', icon: ICONS.trash, danger: true } : null,
  ].filter(Boolean);
  popover.innerHTML = actions.map((action) => `
    <button type="button" class="pm-schedule-action-row${action.danger ? ' danger' : ''}" data-schedule-action="${action.action}" role="menuitem">
      <span class="pm-schedule-action-icon">${action.icon}</span><span>${action.label}</span>
    </button>
  `).join('');

  overlay.addEventListener('click', () => _closeMobileScheduleActionPopover());
  document.body.append(overlay, popover);
  document.body.classList.add('pm-mobile-overlay-open');
  document.documentElement.classList.add('pm-schedule-context-open');

  const rect = card.getBoundingClientRect();
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
  const width = Math.min(236, Math.max(0, viewportWidth - 32));
  const height = 12 + actions.length * 48;
  const left = Math.max(16, Math.min(viewportWidth - width - 16, rect.left + (rect.width - width) / 2));
  const top = Math.max(14, Math.min(viewportHeight - height - 14, rect.top + (rect.height - height) / 2));
  popover.style.width = `${width}px`;
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;

  const closeOnEscape = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      _closeMobileScheduleActionPopover();
    }
  };
  const closeOnScroll = () => _closeMobileScheduleActionPopover();
  window.addEventListener('keydown', closeOnEscape, true);
  window.addEventListener('scroll', closeOnScroll, true);
  popover._pmScheduleCleanup = () => {
    window.removeEventListener('keydown', closeOnEscape, true);
    window.removeEventListener('scroll', closeOnScroll, true);
  };

  popover.querySelectorAll('[data-schedule-action]').forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const action = button.getAttribute('data-schedule-action');
      pmHaptic?.(10);
      if (action === 'edit') {
        _closeMobileScheduleActionPopover();
        navigate?.(`#mobile/schedule/edit/${encodeURIComponent(item.id)}`);
        return;
      }
      if (action === 'toggle') {
        button.disabled = true;
        _closeMobileScheduleActionPopover();
        try {
          const next = isPaused;
          const result = await toggleSchedule(item, next);
          if (!result || result.success === false) throw new Error(result?.error || 'Update failed');
          pmToast(`${item.name}: ${next ? 'resumed' : 'paused'}`, 'success');
          await renderSchedulePage(page, { revalidate: false, navigate });
        } catch (err) {
          pmToast(err.message || 'Update failed', 'error');
        }
        return;
      }
      if (action === 'delete') {
        _closeMobileScheduleActionPopover();
        if (!window.confirm(`Delete “${item.name || 'this schedule'}”?`)) return;
        try {
          const result = await deleteMobileSchedule(item);
          if (!result || result.success === false) throw new Error(result?.error || 'Delete failed');
          pmToast('Schedule deleted', 'success');
          await renderSchedulePage(page, { revalidate: false, navigate });
        } catch (err) {
          pmToast(err.message || 'Delete failed', 'error');
        }
      }
    });
  });
}

function scheduleSkeletonHtml() {
  const block = `
    <article class="pm-schedule-card" style="opacity:.6">
      <div class="pm-schedule-head">
        <span class="pm-emoji" style="background:rgba(0,0,0,.06);width:24px;height:24px;border-radius:6px;"></span>
        <h3 style="background:rgba(0,0,0,.06);color:transparent;border-radius:6px;height:18px;">loading…</h3>
        <button class="pm-toggle" aria-hidden="true"></button>
      </div>
      <p class="pm-schedule-desc" style="background:rgba(0,0,0,.04);color:transparent;border-radius:6px;height:32px;">.</p>
      <div class="pm-kv-grid"><div class="pm-kv">${ICONS.clock} Next: <b>…</b></div><div class="pm-kv">${ICONS.clock} Last: <b>…</b></div></div>
    </article>`;
  return block.repeat(3);
}

export async function renderSchedulePage(page, { revalidate = true, navigate } = {}) {
  ensureMobileStyleOwner('schedule');

  try { page.__pmScheduleCleanup?.(); } catch {}
  _closeMobileScheduleActionPopover();
  const initialExtras = `
    <span class="pm-spacer"></span>
    <span class="pm-count-pill" id="pm-sched-count">…</span>
    <button class="pm-cta" aria-label="New schedule">${ICONS.plus} New Schedule</button>
  `;
  const header = renderMobileHeader({ title: 'Schedule', online: true, extras: initialExtras });
  page.innerHTML = `
    ${header}
    <div class="pm-body" id="pm-sched-body">${scheduleSkeletonHtml()}</div>
  `;
  wireHeaderActions(page, {});
  page.querySelector('.pm-cta')?.addEventListener('click', () => {
    pmHaptic?.(10);
    navigate?.('#mobile/schedule/new');
  });

  const body = page.querySelector('#pm-sched-body');
  const count = page.querySelector('#pm-sched-count');
  let byId = new Map();

  let longPressTimer = null;
  let longPressCard = null;
  let longPressItem = null;
  let longPressStartX = 0;
  let longPressStartY = 0;
  let longPressFired = false;
  const clearLongPress = () => {
    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = null;
    document.documentElement.classList.remove('pm-schedule-long-press-pending');
  };
  const itemForCard = (card) => byId?.get(card?.getAttribute('data-id')) || null;
  const openScheduleChat = (item) => {
    const sessionId = String(item?.sessionId || '').trim();
    if (!sessionId) {
      pmToast('No chat session available for this schedule.', 'info');
      return;
    }
    navigate?.(`#mobile/chat/${encodeURIComponent(sessionId)}`);
  };
  const onSchedulePointerDown = (event) => {
    const card = event.target?.closest?.('.pm-schedule-card');
    if (!card || !body.contains(card) || event.target?.closest?.('button, input, select, textarea')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    clearLongPress();
    longPressCard = card;
    longPressItem = itemForCard(card);
    if (!longPressItem) {
      longPressCard = null;
      return;
    }
    longPressStartX = Number(event.clientX || 0);
    longPressStartY = Number(event.clientY || 0);
    longPressFired = false;
    document.documentElement.classList.add('pm-schedule-long-press-pending');
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (!longPressCard || !longPressItem) return;
      longPressFired = true;
      pmHaptic?.(18);
      try { navigator.vibrate?.(12); } catch {}
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      document.documentElement.classList.remove('pm-schedule-long-press-pending');
      longPressCard.classList.add('pm-schedule-long-pressed');
      setTimeout(() => longPressCard?.classList.remove('pm-schedule-long-pressed'), 260);
      _openMobileScheduleActionPopover({ item: longPressItem, card: longPressCard, body, page, navigate });
    }, 480);
  };
  const onSchedulePointerMove = (event) => {
    if (!longPressTimer) return;
    if (Math.abs(Number(event.clientX || 0) - longPressStartX) > 10 || Math.abs(Number(event.clientY || 0) - longPressStartY) > 10) {
      clearLongPress();
      longPressCard = null;
      longPressItem = null;
    }
  };
  const onSchedulePointerUp = () => {
    clearLongPress();
  };
  const onScheduleContextMenu = (event) => {
    if (event.target?.closest?.('.pm-schedule-card')) event.preventDefault();
  };
  const onScheduleClick = (event) => {
    const card = event.target?.closest?.('.pm-schedule-card');
    if (!card || !body.contains(card)) return;
    if (event.target?.closest?.('button, input, select, textarea')) return;
    if (longPressFired && longPressCard === card) {
      event.preventDefault();
      event.stopImmediatePropagation();
      longPressFired = false;
      longPressCard = null;
      longPressItem = null;
      return;
    }
    openScheduleChat(itemForCard(card));
  };
  const cleanup = () => {
    clearLongPress();
    longPressCard = null;
    longPressItem = null;
    _closeMobileScheduleActionPopover();
    body.removeEventListener('pointerdown', onSchedulePointerDown);
    body.removeEventListener('pointermove', onSchedulePointerMove);
    body.removeEventListener('pointerup', onSchedulePointerUp);
    body.removeEventListener('pointercancel', onSchedulePointerUp);
    body.removeEventListener('contextmenu', onScheduleContextMenu, true);
    body.removeEventListener('click', onScheduleClick, true);
    if (page.__pmScheduleCleanup === cleanup) page.__pmScheduleCleanup = null;
    if (window.__pmMobileCleanup === cleanup) window.__pmMobileCleanup = null;
  };
  page.__pmScheduleCleanup = cleanup;
  window.__pmMobileCleanup = cleanup;
  body.addEventListener('pointerdown', onSchedulePointerDown);
  body.addEventListener('pointermove', onSchedulePointerMove);
  body.addEventListener('pointerup', onSchedulePointerUp);
  body.addEventListener('pointercancel', onSchedulePointerUp);
  body.addEventListener('contextmenu', onScheduleContextMenu, true);
  body.addEventListener('click', onScheduleClick, true);

  const cachedSchedules = getCachedMobilePageData('schedules', 21_600_000);
  let items = [];
  try {
    items = await loadMobileSchedules();
  } catch (err) {
    console.error('[mobile] schedules load failed', err);
    body.innerHTML = `<div class="pm-empty"><div class="pm-empty-icon">${ICONS.calendar}</div><h2>Couldn’t load schedules</h2><p>${escapeHtml(err.message || 'Network error')}</p></div>`;
    count.textContent = '0 schedules';
    return;
  }

  if (revalidate && Array.isArray(cachedSchedules)) {
    loadMobileSchedules({ force: true }).then((fresh) => {
      if (!page?.isConnected || JSON.stringify(fresh) === JSON.stringify(items)) return;
      renderSchedulePage(page, { revalidate: false, navigate });
    }).catch(() => {});
  }

  if (!items.length) {
    body.innerHTML = `<div class="pm-empty"><div class="pm-empty-icon">${ICONS.calendar}</div><h2>No schedules yet</h2><p>Tap “+ New Schedule” to create your first one.</p></div>`;
    count.textContent = '0 schedules';
    return;
  }

  count.textContent = `${items.length} schedule${items.length === 1 ? '' : 's'}`;
  body.innerHTML = items.map(scheduleCardHtml).join('');

  // Wire toggles + run buttons. Map by id back to the item.
  byId = new Map(items.map(it => [it.id, it]));
  body.querySelectorAll('.pm-schedule-card').forEach(card => {
    const id = card.getAttribute('data-id');
    const item = byId.get(id);
    if (!item) return;

    const toggle = card.querySelector('[data-toggle]');
    if (toggle) {
      toggle.addEventListener('click', async (event) => {
        event.stopPropagation();
        const next = !toggle.classList.contains('on');
        toggle.classList.toggle('on', next);
        toggle.disabled = true;
        try {
          const r = await toggleSchedule(item, next);
          if (!r || r.success === false) throw new Error(r?.error || 'Update failed');
          item.enabled = next;
          toggle.setAttribute('aria-label', `${next ? 'Pause' : 'Resume'} schedule`);
          pmToast(`${item.name}: ${next ? 'enabled' : 'paused'}`, 'success');
        } catch (err) {
          toggle.classList.toggle('on', !next);
          pmToast(err.message || 'Update failed', 'error');
        } finally {
          toggle.disabled = false;
        }
      });
    }

    const runBtn = card.querySelector('[data-run]');
    if (runBtn) {
      runBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const prev = runBtn.textContent;
        runBtn.textContent = 'Running…';
        runBtn.disabled = true;
        try {
          const r = await runScheduleNow(item);
          if (!r || r.success === false) throw new Error(r?.error || 'Run failed');
          if (r.queued) pmToast(`${item.name} queued${r.queueReason ? `: ${r.queueReason}` : ''}`, 'success');
          else if (r.status === 'running') pmToast(`${item.name} running`, 'success');
          else pmToast(`${item.name} run requested`, 'success');
        } catch (err) {
          pmToast(err.message || 'Run failed', 'error');
        } finally {
          runBtn.textContent = prev;
          runBtn.disabled = false;
        }
      });
    }

    card.addEventListener('keydown', (event) => {
      if (event.target?.closest?.('button, input, select, textarea')) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openScheduleChat(item);
      }
    });
  });
}
