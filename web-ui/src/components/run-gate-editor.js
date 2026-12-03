/**
 * run-gate-editor.js: the shared "Wake the model only when…" fields for schedules and heartbeats, used by the
 * desktop schedule modal, desktop Settings > Heartbeat, the desktop subagent Heartbeat tab, and the mobile
 * schedule editor, heartbeat settings and subagent heartbeat tab.
 *
 * A run gate is checked before any model call (backend: src/gateway/scheduling/schedule-precheck.ts):
 * a skipped tick costs nothing, a broken gate is a visible error and never runs the model.
 *   null                          Always (every tick runs the model, today's default)
 *   { kind: 'files', glob, when, match? }   no shell, every OS
 *   { command, skipWhen, pattern? }         advanced: a read-only command
 *
 * Usage: html = runGateFieldsHtml('schedule-gate', job.precheck, { status }); container.innerHTML = html;
 *        wireRunGateFields(container, 'schedule-gate'); const { gate, error } = readRunGateFields(container, 'schedule-gate');
 */

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function runGateMode(gate) {
  if (!gate) return 'always';
  return gate.kind === 'files' ? 'files' : 'command';
}

/** Stable comparison key (compare the key read right after render against the key read at save). */
export function runGateKey(gate) {
  return JSON.stringify(gate || null);
}

/**
 * One line about recent gate decisions. Schedules send { day, ticks, skipped, failed, go } (today);
 * heartbeats send { ticks, skipped, failed, modelRuns } (since the gateway started).
 */
export function runGateStatusText({ stats, lastGate } = {}) {
  const parts = [];
  const stale = stats?.day && stats.day !== new Date().toLocaleDateString('en-CA'); // yesterday's counts are not "today"
  if (stats && !stale && Number(stats.ticks) > 0) {
    const runs = Number(stats.go ?? stats.modelRuns ?? 0);
    const failed = Number(stats.failed || 0);
    parts.push(`${stats.day ? 'Today' : 'Since restart'}: ${Number(stats.skipped || 0)} of ${Number(stats.ticks)} ticks skipped with no model call, ${runs} model run${runs === 1 ? '' : 's'}${failed ? `, ${failed} gate error${failed === 1 ? '' : 's'}` : ''}.`);
  }
  if (lastGate?.status === 'failed') parts.push(`Last gate error: ${String(lastGate.error || lastGate.output || 'unknown').slice(0, 300)}`);
  return parts.join(' ');
}

function formatJsonValue(value) {
  return value === null ? 'null' : String(value);
}

/** Text from the value box becomes a JSON value: true, false, null and plain numbers keep their JSON type. */
function parseJsonValue(text, original) {
  if (original !== undefined && formatJsonValue(original) === text) return original; // unchanged keeps its type
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/**
 * @param {string} prefix   unique id prefix for this editor on the page
 * @param {object|null} gate the stored gate
 * @param {{ status?: string, labelClass?: string, inputClass?: string, hintClass?: string, label?: string }} opts
 */
export function runGateFieldsHtml(prefix, gate, opts = {}) {
  const { status = '', labelClass = '', inputClass = '', hintClass = '', label = 'Wake the model only when…' } = opts;
  const id = (part) => esc(`${prefix}-${part}`);
  const mode = runGateMode(gate);
  const files = mode === 'files' ? gate : {};
  const command = mode === 'command' ? gate : {};
  const jsonEntries = Object.entries(files.match?.json || {});
  const [jsonKey, jsonValue] = jsonEntries[0] || ['', ''];
  const filter = files.match?.json ? 'json' : (files.match?.text !== undefined ? 'text' : 'none');
  const option = (value, text, current) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(text)}</option>`;
  const box = `class="${esc(inputClass)}" style="width:100%;box-sizing:border-box;min-width:0"`;
  const boxHidden = (hidden) => `class="${esc(inputClass)}" style="width:100%;box-sizing:border-box;min-width:0${hidden ? ';display:none' : ''}"`;
  // Inline handler: pages re-render this markup with innerHTML, so the toggles must not depend on a wiring call.
  const sync = 'onchange="window.__pmRunGateSync&&window.__pmRunGateSync(this)"';
  const hint = (text) => `<div class="${esc(hintClass)}" style="font-size:11px;line-height:1.4;opacity:.8;margin-top:4px">${text}</div>`;
  const row = 'display:grid;gap:6px;margin-top:8px';
  return `
    <div class="run-gate-fields" data-run-gate="${esc(prefix)}" data-run-gate-original="${esc(JSON.stringify(gate || null))}">
      <label class="${esc(labelClass)}" for="${id('mode')}">${esc(label)}</label>
      <select id="${id('mode')}" ${box} ${sync}>
        ${option('always', 'Always: every tick runs the model', mode)}
        ${option('files', 'Files match: only when there is work in a folder', mode)}
        ${option('command', 'A command says so (advanced)', mode)}
      </select>
      <div data-run-gate-part="files" style="${row}${mode === 'files' ? '' : ';display:none'}">
        <input id="${id('glob')}" type="text" ${box} value="${esc(files.glob || '')}" placeholder="inbox/*.json" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="Files to watch (glob)">
        <select id="${id('when')}" ${box} aria-label="When to run">
          ${option('any_match', 'Run while a matching file exists', files.when || 'any_match')}
          ${option('changed_since_last_run', 'Run when a matching file is new or changed', files.when || 'any_match')}
        </select>
        <select id="${id('filter')}" ${box} ${sync} aria-label="Filter">
          ${option('none', 'Any matching file counts', filter)}
          ${option('json', 'Only JSON files where a field equals…', filter)}
          ${option('text', 'Only files that contain text…', filter)}
        </select>
        <div data-run-gate-filter="json" style="display:${filter === 'json' ? 'grid' : 'none'};grid-template-columns:1fr 1fr;gap:6px">
          <input id="${id('json-key')}" type="text" ${box} value="${esc(jsonKey)}" placeholder="status" aria-label="JSON field" autocapitalize="off" spellcheck="false">
          <input id="${id('json-value')}" type="text" ${box} value="${esc(jsonKey ? formatJsonValue(jsonValue) : '')}" placeholder="open" aria-label="Required value" autocapitalize="off" spellcheck="false">
        </div>
        <input id="${id('text')}" data-run-gate-filter="text" type="text" ${boxHidden(filter !== 'text')} value="${esc(files.match?.text || '')}" placeholder="TODO" aria-label="Text the file must contain">
        ${hint('Paths are relative to the workspace. * stays in one folder, ** goes into subfolders. No shell needed, works on every computer. A file the gate cannot read wakes the model once, then waits until it changes.')}
      </div>
      <div data-run-gate-part="command" style="${row}${mode === 'command' ? '' : ';display:none'}">
        <input id="${id('command')}" type="text" ${box} value="${esc(command.command || '')}" placeholder="node scripts/check-inbox.js" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="Check command">
        <select id="${id('skip-when')}" ${box} ${sync} aria-label="When to skip">
          ${option('stdout_match', 'Skip when its output matches a pattern', command.skipWhen || 'stdout_match')}
          ${option('exit_nonzero', 'Skip when it exits with a nonzero code', command.skipWhen || 'stdout_match')}
        </select>
        <input id="${id('pattern')}" type="text" ${boxHidden((command.skipWhen || 'stdout_match') !== 'stdout_match')} value="${esc(command.pattern || '')}" placeholder="^SKIP" autocapitalize="off" spellcheck="false" aria-label="Skip pattern">
        ${hint('Runs a read-only command under your command permissions before each tick. A crash or timeout shows as an error and never runs the model.')}
      </div>
      <div id="${id('status')}" class="${esc(hintClass)}" style="font-size:11px;line-height:1.4;opacity:.8;margin-top:6px">${esc(status)}</div>
    </div>`;
}

function part(root, prefix, name) {
  return root?.querySelector?.(`#${CSS.escape(`${prefix}-${name}`)}`) || null;
}

/** Shows the parts that belong to the selected options. Safe to call any number of times. */
function syncRunGateContainer(container) {
  if (!container) return;
  const pick = (name) => container.querySelector(`[id$="-${name}"]`);
  const mode = pick('mode')?.value || 'always';
  container.querySelectorAll('[data-run-gate-part]').forEach((el) => { el.style.display = el.getAttribute('data-run-gate-part') === mode ? 'grid' : 'none'; });
  const filter = pick('filter')?.value || 'none';
  const json = container.querySelector('[data-run-gate-filter="json"]');
  if (json) json.style.display = filter === 'json' ? 'grid' : 'none';
  const text = container.querySelector('[data-run-gate-filter="text"]');
  if (text) text.style.display = filter === 'text' ? '' : 'none';
  const pattern = pick('pattern');
  if (pattern) pattern.style.display = (pick('skip-when')?.value || 'stdout_match') === 'stdout_match' ? '' : 'none';
}

if (typeof window !== 'undefined') {
  window.__pmRunGateSync = (el) => syncRunGateContainer(el?.closest?.('[data-run-gate]'));
}

/** Optional: the inline handlers already keep the fields in sync. Kept for callers that render then wire. */
export function wireRunGateFields(root, prefix) {
  syncRunGateContainer(root?.querySelector?.(`[data-run-gate="${CSS.escape(prefix)}"]`));
}

/** True when no rendered field differs from the value it was rendered with. */
function runGateFieldsUntouched(container) {
  return [...container.querySelectorAll('input, select')].every((el) => (el.tagName === 'SELECT'
    ? [...el.options].every((o) => o.selected === o.defaultSelected)
    : el.value === el.defaultValue));
}

/** Reads the fields. Returns { gate } (null = Always) or { error } with a plain sentence for the user. */
export function readRunGateFields(root, prefix) {
  const container = root?.querySelector?.(`[data-run-gate="${CSS.escape(prefix)}"]`);
  if (!container) return { gate: undefined }; // editor not on this page: leave the gate unchanged
  let original = null;
  try { original = JSON.parse(container.getAttribute('data-run-gate-original') || 'null'); } catch { original = null; }
  // An untouched form saves the stored gate exactly (it may hold more than the form shows).
  if (runGateFieldsUntouched(container)) return { gate: original };
  const raw = (name) => String(part(root, prefix, name)?.value || ''); // whitespace matters in values and patterns
  const val = (name) => raw(name).trim();
  const mode = val('mode') || 'always';
  if (mode === 'always') return { gate: null };
  if (mode === 'files') {
    const glob = val('glob');
    if (!glob) return { error: 'Enter the files to watch, for example inbox/*.json.' };
    const gate = { kind: 'files', glob, when: val('when') || 'any_match' };
    const keep = original?.kind === 'files' ? original : null;
    const filter = val('filter') || 'none';
    if (filter === 'json') {
      const key = val('json-key');
      if (!key) return { error: 'Enter the JSON field to check, for example status.' };
      const json = {};
      // Extra fields set by an agent (the form shows one) are kept as they were.
      for (const [k, v] of Object.entries(keep?.match?.json || {})) if (k !== Object.keys(keep.match.json)[0]) json[k] = v;
      json[key] = parseJsonValue(raw('json-value'), keep?.match?.json?.[key]);
      gate.match = { json };
      // A stored text predicate the form does not show is kept only while the filter stays JSON (no mode switch).
      if (keep?.match?.json && keep.match.text !== undefined) gate.match.text = keep.match.text;
    } else if (filter === 'text') {
      const text = String(part(root, prefix, 'text')?.value || '');
      if (!text) return { error: 'Enter the text a file must contain.' };
      gate.match = { text }; // switching JSON -> text drops the JSON predicate
    }
    if (keep?.timeoutMs) gate.timeoutMs = keep.timeoutMs;
    return { gate };
  }
  const command = val('command');
  if (!command) return { error: 'Enter the check command.' };
  const skipWhen = val('skip-when') || 'stdout_match';
  const gate = { command, skipWhen };
  if (skipWhen === 'stdout_match') {
    const pattern = raw('pattern');
    if (!pattern) return { error: 'Enter the pattern that means "nothing to do", for example ^SKIP.' };
    gate.pattern = pattern;
  }
  const keep = original && original.kind !== 'files' ? original : null;
  if (keep?.cwd) gate.cwd = keep.cwd;
  if (keep?.timeoutMs) gate.timeoutMs = keep.timeoutMs;
  return { gate };
}

export function setRunGateStatus(root, prefix, text) {
  const el = part(root, prefix, 'status');
  if (el) el.textContent = text || '';
}
