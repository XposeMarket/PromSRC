/**
 * Shared presentation + lifecycle helpers for user-facing tool activity.
 *
 * Provider model events, normalized gateway calls, progress updates, and final
 * results are intentionally folded into two visible records:
 *   1. one operation row that evolves from preparing -> running
 *   2. one result row
 *
 * The stream stays compact; raw protocol details remain available to logs and
 * telemetry instead of adding a second technical panel to every row.
 */

import { renderConnectorLogo } from './features/connectors/connector-logo-runtime.js';
import {
  createToolCallActionIndex, indexToolCallActions, lookupToolCallAction, toolPayloadCallId, toolPayloadStreamId,
  withResolvedToolAction,
} from './tool-call-action-lookup.js';
import { agentModelLabel, providerLogoKey, renderProviderLogo } from './components/provider-logo.js';

// "Opus 5.5 · Medium: prompt" for a spawn row; model/provider come from the call args.
function spawnAgentRoute(args = {}) {
  const rawModel = String(args.model || '').trim();
  const slash = rawModel.indexOf('/');
  const providerId = String(args.provider || (slash > 0 ? rawModel.slice(0, slash) : '')).trim();
  const model = slash > 0 ? rawModel.slice(slash + 1) : rawModel;
  return { providerId, model, reasoningEffort: String(args.reasoning_effort || args.reasoningEffort || '').trim() };
}

function compact(value, max = 120) {
  const source = String(value ?? '');
  // Labels only need max + 1 normalized characters. Tool arguments/results can
  // contain megabytes of code; do not normalize the unseen tail on every paint.
  let end = Math.min(source.length, Math.max(32, max + 1));
  let text = source.slice(0, end).replace(/\s+/g, ' ').trim();
  while (text.length <= max && end < source.length) {
    end = Math.min(source.length, end * 2);
    text = source.slice(0, end).replace(/\s+/g, ' ').trim();
  }
  return text.length > max ? `${text.slice(0, Math.max(1, max - 3))}...` : text;
}

function titleCase(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function firstValue(obj, keys, max = 120) {
  const source = obj && typeof obj === 'object' ? obj : {};
  for (const key of keys) {
    const value = source[key];
    if (value == null || typeof value === 'object') continue;
    const text = compact(value, max);
    if (text) return text;
  }
  return '';
}

function pathLabel(value) {
  const raw = compact(value, 180);
  if (!raw) return '';
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return compact(parts[parts.length - 1] || raw, 72);
}

function quote(value, max = 72) {
  const text = compact(value, max);
  return text ? `“${text}”` : '';
}

// web_search accepts query + queries[] (run in parallel); web_fetch accepts url + urls[].
// Labels and details must reflect every angle, not just the first one.
function webSearchQueries(args = {}) {
  const out = [];
  const push = (value) => {
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (text && !out.includes(text)) out.push(text);
  };
  push(args.query ?? args.q);
  if (Array.isArray(args.queries)) args.queries.forEach(push);
  return out;
}

function webFetchUrls(args = {}) {
  const out = [];
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && !out.includes(text)) out.push(text);
  };
  push(args.url);
  if (Array.isArray(args.urls)) args.urls.forEach(push);
  return out;
}

function urlHost(value) {
  try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return compact(value, 40); }
}

function parseArgs(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function durationLabel(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 1000)} s`;
}

const COMMAND_TERMINAL_MAX_CHARS = 64 * 1024;
const commandTerminalCache = new Map();
function cachedCommandTerminal(runId) {
  return runId ? commandTerminalCache.get(String(runId)) : null;
}
function rememberCommandTerminal(runId, output, sequence) {
  if (!runId) return;
  commandTerminalCache.delete(runId);
  commandTerminalCache.set(runId, { output: boundTerminalText(output), sequence });
  while (commandTerminalCache.size > 50) commandTerminalCache.delete(commandTerminalCache.keys().next().value);
}
const TERMINAL_COMMAND_ACTIONS = new Set([
  'workspace_run',
  'run_command',
  'terminal',
  'shell',
  'shell_command',
  'terminal_run',
  'start_process',
]);

function isMobileToolActivitySurface() {
  return typeof document !== 'undefined' && document.body?.classList?.contains?.('pm-mobile-active') === true;
}

function disclosureState() {
  if (typeof window === 'undefined') return null;
  if (!(window.__toolActivityDisclosureState instanceof Map)) window.__toolActivityDisclosureState = new Map();
  return window.__toolActivityDisclosureState;
}

export function setToolActivityDisclosureState(key, open) {
  const state = disclosureState();
  if (state && key) {
    const normalized = String(key);
    state.delete(normalized);
    state.set(normalized, open === true);
    while (state.size > 500) state.delete(state.keys().next().value);
  }
}

// Geometry is measured from actual icon bounds: wrapped labels, theme icon
// sizes and expanded details must never make the connector touch either icon.
export function refreshParallelToolConnectors(root = document) {
  for (const row of root.querySelectorAll('.tool-activity-wrap[data-parallel-group]')) {
    const next = row.nextElementSibling;
    const same = next?.classList.contains('tool-activity-wrap')
      && next.dataset.parallelGroup === row.dataset.parallelGroup
      && next.dataset.parallelCall && next.dataset.parallelCall !== row.dataset.parallelCall;
    const icon = row.querySelector('.tool-activity-tool-icon, .tool-activity-connector-logo');
    const nextIcon = same ? next.querySelector('.tool-activity-tool-icon, .tool-activity-connector-logo') : null;
    // Closed <details> hides every child except <summary>, so the connector must live in the summary.
    const host = row.tagName === 'DETAILS' ? (row.querySelector(':scope > summary') || row) : row;
    let line = host.querySelector(':scope > .tool-parallel-connector') || row.querySelector(':scope > .tool-parallel-connector');
    const a = icon?.getBoundingClientRect();
    const b = nextIcon?.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    const height = a && b ? b.top - a.bottom - 6 : 0;
    if (!same || !a?.width || !b?.width || height <= 0) { line?.remove(); continue; }
    if (!line) {
      line = row.ownerDocument.createElement('span');
      line.className = 'tool-parallel-connector';
      line.setAttribute('aria-hidden', 'true');
      // The connector is absolutely positioned: its containing block must be the host.
      if (row.ownerDocument.defaultView.getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.style.overflow = 'visible';
      host.appendChild(line);
    }
    const css = `position:absolute;pointer-events:none;width:1px;left:${a.left + a.width / 2 - box.left - .5}px;top:${a.bottom + 3 - box.top}px;height:${height}px;background:color-mix(in srgb,var(--pm-accent,var(--accent,#888)) 55%,transparent)`;
    if (line.style.cssText !== css) line.style.cssText = css;
  }
}

function installParallelToolConnectors(root) {
  const win = root.defaultView || root.ownerDocument?.defaultView || window;
  let queued = false;
  const watched = new Set();
  const resize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(schedule) : null;
  function schedule() {
    if (queued) return;
    queued = true;
    win.requestAnimationFrame(() => {
      queued = false;
      refreshParallelToolConnectors(root);
      for (const row of watched) if (!row.isConnected) { resize?.unobserve(row); watched.delete(row); }
      for (const row of root.querySelectorAll('.tool-activity-wrap[data-parallel-group]')) {
        if (!watched.has(row)) { watched.add(row); resize?.observe(row); }
      }
    });
  }
  const observer = new win.MutationObserver(records => {
    if (records.some(record => !record.target?.classList?.contains('tool-parallel-connector')
      && (record.target?.closest?.('.pm-live-trace,.live-turn-trace,.tool-activity-wrap')
        || [...record.addedNodes].some(node => node.nodeType === 1 && (node.matches?.('[data-parallel-group]') || node.querySelector?.('[data-parallel-group]')))))) schedule();
  });
  observer.observe(root.documentElement || root, { childList: true, subtree: true });
  root.addEventListener('toggle', schedule, true);
  win.addEventListener('resize', schedule);
  schedule();
}

export function installToolActivityExpansionPersistence(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof window === 'undefined' || window.__toolActivityExpansionPersistenceInstalled) return;
  window.__toolActivityExpansionPersistenceInstalled = true;
  installParallelToolConnectors(root);
  root.addEventListener('toggle', (event) => {
    const details = event.target;
    const key = details?.dataset?.toolDisclosureKey;
    if (key) setToolActivityDisclosureState(key, details.open === true);
  }, true);
}

function cleanTerminalText(value) {
  return String(value ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/[^\t\n\u0020-\u007e\u00a0-\uffff]/g, '');
}

function boundTerminalText(value) {
  const text = cleanTerminalText(value);
  if (text.length <= COMMAND_TERMINAL_MAX_CHARS) return text;
  return text.slice(-COMMAND_TERMINAL_MAX_CHARS);
}

function resultFirstLine(value, max = 140) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const first = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || raw;
  return compact(first.replace(/^ERROR:\s*/i, ''), max);
}

function resultCount(value, keys) {
  const raw = String(value ?? '').trim();
  if (!raw || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw);
    for (const key of keys) {
      const count = Number(parsed?.[key]);
      if (Number.isFinite(count) && count >= 0) return count;
    }
  } catch {}
  return null;
}

function textLineCount(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text) return 0;
  const lines = text.split('\n');
  return Math.max(0, lines.length - (lines[lines.length - 1] === '' ? 1 : 0));
}

function lineRangeCount(startRaw, endRaw) {
  const start = Math.floor(Number(startRaw));
  if (!Number.isFinite(start) || start < 1) return null;
  const endValue = endRaw == null || endRaw === '' ? start : Math.floor(Number(endRaw));
  if (!Number.isFinite(endValue) || endValue < start) return null;
  return endValue - start + 1;
}

function resultLineRangeCount(value, verb) {
  const raw = String(value ?? '');
  const match = raw.match(new RegExp(`${verb}\\s+lines?\\s+(\\d+)(?:-(\\d+))?`, 'i'));
  if (!match) return null;
  return lineRangeCount(match[1], match[2] || match[1]);
}

function stringArg(args, keys) {
  const source = args && typeof args === 'object' ? args : {};
  for (const key of keys) {
    if (typeof source[key] === 'string') return source[key];
  }
  return null;
}

function textLineDelta(beforeRaw, afterRaw) {
  const normalizeLines = (value) => {
    const text = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!text) return [];
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
  };
  const before = normalizeLines(beforeRaw);
  const after = normalizeLines(afterRaw);
  if (before.length * after.length > 2_000_000) return null;

  // A line-level LCS gives the smallest honest add/remove counts. In
  // particular, two replacements on one physical line are +1/-1, while the
  // same replacements on two lines are +2/-2.
  let previous = new Uint32Array(after.length + 1);
  for (const beforeLine of before) {
    const current = new Uint32Array(after.length + 1);
    for (let index = 1; index <= after.length; index += 1) {
      current[index] = beforeLine === after[index - 1]
        ? previous[index - 1] + 1
        : Math.max(previous[index], current[index - 1]);
    }
    previous = current;
  }
  const unchanged = previous[after.length];
  return { added: after.length - unchanged, removed: before.length - unchanged };
}

function textPair(value) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const candidates = [parsed, parsed.data, parsed.diff, parsed.change].filter((item) => item && typeof item === 'object');
  for (const candidate of candidates) {
    const before = stringArg(candidate, ['before', 'beforeText', 'before_text', 'oldText', 'old_text', 'old_content', 'oldContent']);
    const after = stringArg(candidate, ['after', 'afterText', 'after_text', 'newText', 'new_text', 'new_content', 'newContent', 'updatedText', 'updated_text']);
    if (before !== null && after !== null) return { before, after };
  }
  return null;
}

function replacementOccurrenceCount(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const match = raw.match(/(?:^|[\s(])([0-9]+)\s+occurrences?\b/i);
  if (match) return Number(match[1]);
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      for (const source of [parsed, parsed?.data]) {
        for (const key of ['replacements', 'replacement_count', 'occurrences']) {
          const count = Number(source?.[key]);
          if (Number.isFinite(count) && count >= 0) return count;
        }
      }
    } catch {}
  }
  return null;
}

function patchLineDelta(value) {
  const raw = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!raw.trim()) return null;
  let added = 0;
  let removed = 0;
  let sawHunk = false;
  let inHunk = false;
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@')) {
      sawHunk = true;
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('\\ No newline')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return sawHunk ? { added, removed } : null;
}

function editOperationName(actionRaw, args = {}) {
  let action = normalizeAction(actionRaw);
  if (action === 'workspace_edit' || action === 'dev_source_edit') {
    action = normalizeAction(args.action || args.operation || args.mode || args.op);
  }
  if (action === 'patchset' || action === 'apply_workspace_patchset' || action === 'apply_dev_source_patchset') return 'patchset';
  if (action === 'apply_patch' || action === 'patch_file') return 'apply_patch';
  if (action === 'create' || /create_file/.test(action)) return 'create';
  if (/replace_lines/.test(action)) return 'replace_lines';
  if (/insert_after/.test(action)) return 'insert_after';
  if (/delete_lines/.test(action)) return 'delete_lines';
  if (/find_replace/.test(action) || action === 'edit_file') return 'find_replace';
  if (action === 'write' || /^write(?:_|$)/.test(action)) return 'write';
  return action;
}

function editOperationDelta(actionRaw, argsRaw = {}, resultRaw = '') {
  const args = parseArgs(argsRaw);
  const operation = editOperationName(actionRaw, args);
  if (operation === 'apply_patch') return patchLineDelta(args.patch);
  if (operation === 'create') {
    const content = stringArg(args, ['content', 'new_content', 'newContent']);
    return content == null ? null : { added: textLineCount(content), removed: 0 };
  }
  if (operation === 'insert_after') {
    const content = stringArg(args, ['content', 'new_content', 'newContent']);
    return content == null ? null : { added: textLineCount(content), removed: 0 };
  }
  if (operation === 'delete_lines') {
    const removed = resultLineRangeCount(resultRaw, 'deleted')
      ?? lineRangeCount(args.start_line ?? args.startLine, args.end_line ?? args.endLine);
    return removed == null ? null : { added: 0, removed };
  }
  if (operation === 'replace_lines') {
    const content = stringArg(args, ['new_content', 'newContent', 'content']);
    const removed = resultLineRangeCount(resultRaw, 'replaced')
      ?? lineRangeCount(args.start_line ?? args.startLine, args.end_line ?? args.endLine);
    return content == null || removed == null ? null : { added: textLineCount(content), removed };
  }
  if (operation === 'find_replace') {
    const oldText = stringArg(args, ['find', 'old_str', 'old_text', 'oldText']);
    const newText = stringArg(args, ['replace', 'new_str', 'new_text', 'newText']);
    if (oldText == null || !oldText || newText == null) return null;
    const replaceAll = args.replace_all === true || args.replaceAll === true;
    const occurrences = replaceAll ? replacementOccurrenceCount(resultRaw) : 1;
    if (!Number.isFinite(occurrences) || occurrences < 1) return null;
    const beforeAfter = textPair(args) || textPair(resultRaw);
    if (beforeAfter) return textLineDelta(beforeAfter.before, beforeAfter.after);
    if (replaceAll && occurrences > 1) return null;
    return {
      added: textLineCount(newText) * occurrences,
      removed: textLineCount(oldText) * occurrences,
    };
  }
  if (operation === 'patchset') {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) return null;
    let added = 0;
    let removed = 0;
    for (const rawEdit of edits) {
      const edit = rawEdit && typeof rawEdit === 'object' ? rawEdit : {};
      const delta = editOperationDelta(edit.op || edit.action || edit.type, edit, '');
      if (!delta) return null;
      added += delta.added;
      removed += delta.removed;
    }
    return { added, removed };
  }
  // Full-file overwrites and deletes do not carry enough before-state in the
  // activity payload to calculate an honest diff. Omit stats instead of lying.
  return null;
}

export function toolActivityEditStats(activity = {}) {
  if (activity.kind !== 'result' || activity.ok === false) return null;
  const delta = editOperationDelta(activity.action, activity.args, activity.result);
  if (!delta) return null;
  return {
    added: Math.max(0, Math.floor(Number(delta.added) || 0)),
    removed: Math.max(0, Math.floor(Number(delta.removed) || 0)),
  };
}

function normalizeAction(value) {
  return String(value || '').trim().toLowerCase();
}

const TOOL_ACTIVITY_ICON_PATHS = Object.freeze({
  wrench: '<path d="M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8l-5.4 5.4a2.1 2.1 0 0 0 3 3l5.4-5.4a4.5 4.5 0 0 0 5.8-5.8l-3.2 3.2-2.6-.6-.6-2.6z"/>',
  terminal: '<path d="m4 5 6 7-6 7"/><path d="M13 19h7"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h5"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  edit: '<path d="m4 16-.8 4.8L8 20 19 9l-4-4-11 11z"/><path d="m13.5 5.5 5 5"/>',
  browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M7 6h.01M10 6h.01"/>',
  pointer: '<path d="m5 3 3.5 17 4-6 6.5-2.5z"/>',
  keyboard: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M6 10h.01M9 10h.01M12 10h.01M15 10h.01M18 10h.01M6 14h8M16 14h2"/>',
  scroll: '<path d="M8 4h8M8 20h8"/><path d="M12 4v16M9 7l3-3 3 3M9 17l3 3 3-3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.4 2.5 3.6 5.5 3.6 9s-1.2 6.5-3.6 9c-2.4-2.5-3.6-5.5-3.6-9S9.6 5.5 12 3z"/>',
  link: '<path d="M10 13.8 14 10"/><path d="M7.5 16.5H6a4 4 0 0 1 0-8h3"/><path d="M16.5 7.5H18a4 4 0 0 1 0 8h-3"/>',
  sparkles: '<path d="m12 3 1.2 4.8L18 9l-4.8 1.2L12 15l-1.2-4.8L6 9l4.8-1.2zM19 15l.6 2.4L22 18l-2.4.6L19 21l-.6-2.4L16 18l2.4-.6z"/>',
  checklist: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m7 9 1.5 1.5L11 8M13 9h4M7 15l1.5 1.5L11 14M13 15h4"/>',
  bookmark: '<path d="M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18l-6-3-6 3z"/>',
  monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 3 3 2-2 6 6"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
});

function toolActivityIconKind(activity = {}) {
  const family = normalizeAction(activity.family);
  const key = normalizeAction(activity.key || activity.action);
  const action = normalizeAction(activity.action);
  const value = `${family} ${key} ${action}`;
  if (family === 'command' || /\b(command|terminal|shell)\b/.test(value)) return 'terminal';
  if (family === 'file') {
    if (/search|grep|find/.test(value)) return 'search';
    if (/edit|write|patch|create|delete/.test(value)) return 'edit';
    if (/list|tree/.test(value)) return 'list';
    return 'file';
  }
  if (family === 'browser') {
    if (/click|tap/.test(value)) return 'pointer';
    if (/type|fill|keyboard/.test(value)) return 'keyboard';
    if (/scroll/.test(value)) return 'scroll';
    if (/read|extract/.test(value)) return 'file';
    return 'browser';
  }
  if (family === 'desktop') {
    if (/click|tap/.test(value)) return 'pointer';
    if (/type|keyboard/.test(value)) return 'keyboard';
    if (/scroll/.test(value)) return 'scroll';
    if (/screenshot|screen|capture/.test(value)) return 'image';
    return 'monitor';
  }
  if (family === 'web') return /fetch|link|url/.test(value) ? 'link' : 'globe';
  if (family === 'skill') return 'sparkles';
  if (family === 'plan') return 'checklist';
  if (family === 'memory') return 'bookmark';
  if (family === 'presentation') return 'browser';
  if (family === 'media') return /video/.test(value) ? 'video' : 'image';
  if (family === 'system') return 'layers';
  if (/image|photo|screenshot/.test(value)) return 'image';
  if (/video|movie/.test(value)) return 'video';
  if (/browser|navigate|page/.test(value)) return 'browser';
  if (/web|fetch|url|link/.test(value)) return 'globe';
  if (/file|read|write|edit/.test(value)) return 'file';
  return 'wrench';
}

export function renderToolActivityIcon(activity = {}, escapeHtml) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (value) => String(value ?? '');
  const connectorLogo = renderConnectorLogo(activity, esc);
  if (connectorLogo) return connectorLogo;
  if (activity.key === 'background.spawn') {
    const route = spawnAgentRoute(spawnArgsWithResult(activity));
    if (providerLogoKey(route.providerId, route.model)) return renderProviderLogo(route.providerId, route.model, 'tool-activity-tool-icon tool-activity-provider-logo');
  }
  const kind = toolActivityIconKind(activity);
  const path = TOOL_ACTIVITY_ICON_PATHS[kind] || TOOL_ACTIVITY_ICON_PATHS.wrench;
  return `<svg class="tool-activity-tool-icon" data-tool-icon="${esc(kind)}" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
}

function actionFromPayload(payload = {}) {
  return normalizeAction(payload.action || payload.toolName || payload.name || payload.activity?.action);
}

function callIdFromPayload(payload = {}, { allowGenericId = true } = {}) {
  return compact(
    payload.callId
      || payload.call_id
      || payload.toolCallId
      || payload.tool_call_id
      || (allowGenericId ? payload.id : ''),
    180,
  );
}

function streamIdFromPayload(payload = {}) {
  return compact(payload.streamId || payload.stream_id || payload.activity?.streamId || '', 180);
}

function sequenceFromPayload(payload = {}) {
  const raw = payload.seq ?? payload.sequence ?? payload.activity?.seq;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function stepNumberFromPayload(payload = {}) {
  const raw = payload.stepNum ?? payload.step_num ?? payload.step ?? payload.activity?.stepNum;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : null;
}

function eventKeyFromPayload(payload = {}) {
  const explicit = compact(payload.eventKey || payload.event_id || payload.eventId || payload.activity?.eventKey || '', 220);
  if (explicit) return explicit;
  const streamId = streamIdFromPayload(payload);
  const seq = sequenceFromPayload(payload);
  return streamId && seq != null ? `${streamId}:${seq}` : '';
}

function actionArgs(payload = {}) {
  return parseArgs(payload.args || payload.params || payload.input || payload.arguments || payload.activity?.args);
}

function targetFromArgs(args = {}) {
  const path = firstValue(args, ['file', 'filename', 'path', 'source', 'target', 'to_path', 'from_path', 'workspacePath']);
  if (path) return pathLabel(path);
  return firstValue(args, ['title', 'window', 'windowTitle', 'app', 'url', 'href', 'query', 'q', 'pattern', 'text', 'label', 'selector', 'ref', 'name', 'id'], 90);
}

const CONNECTOR_APP_LABELS = Object.freeze({
  github: 'GitHub', gmail: 'Gmail', gdrive: 'Google Drive', google_drive: 'Google Drive', ga4: 'Google Analytics',
  hubspot: 'HubSpot', linkedin: 'LinkedIn', instagram: 'Instagram', notion: 'Notion', reddit: 'Reddit',
  salesforce: 'Salesforce', slack: 'Slack', vercel: 'Vercel', obsidian: 'Obsidian', x: 'X', xai: 'xAI',
});
const CONNECTOR_WORD_LABELS = Object.freeze({ api: 'API', prs: 'PRs', pr: 'PR', url: 'URL', id: 'ID', crm: 'CRM' });

function connectorAppLabel(app) {
  const key = normalizeAction(app);
  return CONNECTOR_APP_LABELS[key] || titleCase(key);
}

function connectorOperationLabel(op) {
  return String(op || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => CONNECTOR_WORD_LABELS[word] || word)
    .join(' ');
}

// Connected-app / MCP tool names -> "GitHub · list PRs". Returns null for names
// that do not follow a connector naming convention.
function connectorToolParts(action) {
  let match = /^connector_([a-z0-9]+)_(.+)$/.exec(action);
  if (match) {
    if (match[1] === 'google' && match[2].startsWith('drive_')) return { app: connectorAppLabel('gdrive'), op: connectorOperationLabel(match[2].slice(6)) };
    return { app: connectorAppLabel(match[1]), op: connectorOperationLabel(match[2]) };
  }
  match = /^mcp__([^_].*?)__(.+)$/.exec(action);
  if (match) return { app: connectorAppLabel(match[1]), op: connectorOperationLabel(match[2]) };
  return null;
}

function describeTool(actionRaw, argsRaw = {}, depth = 0) {
  let action = normalizeAction(actionRaw);
  const args = parseArgs(argsRaw);
  // tool_call wraps every connected-app/MCP/composite call; label the real tool.
  if (action === 'tool_call' && depth < 2) {
    const innerName = normalizeAction(firstValue(args, ['name', 'tool', 'tool_name', 'toolName'], 160));
    if (innerName && innerName !== 'tool_call') return describeTool(innerName, parseArgs(args.arguments ?? args.args ?? args.input ?? {}), depth + 1);
  }
  const subAction = normalizeAction(args.action || args.operation || args.mode);
  if ((/^browser_(act|observe|session|extract)$/.test(action) || /^desktop_(act|observe|input|window|screen|apps|background|window_control)$/.test(action)) && subAction) {
    action = `${action.split('_')[0]}_${subAction}`;
  }
  const target = targetFromArgs(args);
  const fileTarget = pathLabel(firstValue(args, ['file', 'filename', 'path', 'source', 'target', 'to_path', 'from_path', 'workspacePath'], 180));
  const command = firstValue(args, ['command', 'cmd', 'script'], 150);
  const search = firstValue(args, ['pattern', 'query', 'q', 'search'], 90);
  const url = firstValue(args, ['url', 'href', 'targetUrl'], 100);
  const textTarget = firstValue(args, ['label', 'text', 'ariaLabel', 'element_name'], 72);
  const windowTarget = firstValue(args, ['window', 'windowTitle', 'window_title', 'title', 'app', 'name'], 72);
  const coords = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))
    ? `${Math.round(Number(args.x))}, ${Math.round(Number(args.y))}`
    : '';
  const make = (key, noun, preparing, running, success, options = {}) => ({
    key,
    noun,
    preparing,
    running,
    success,
    target: compact(options.target ?? target, 100),
    family: options.family || 'tool',
    countNoun: options.countNoun || noun.toLowerCase(),
  });

  if (action === 'context_compaction') return make('context.compact', 'context compaction', 'Preparing context compaction…', 'Compacting context', 'Context compacted', { family: 'system', target: '' });
  if (action === 'declare_plan') return make('plan.declare', 'plan', 'Preparing plan…', 'Creating plan', 'Created plan', { family: 'plan', target: '' });
  if (['complete_plan_step', 'step_complete', 'bg_plan_advance'].includes(action)) return make('plan.step', 'plan step', 'Preparing plan update…', 'Updating plan', 'Updated plan', { family: 'plan', target: '' });
  if (action === 'write_note') return make('note.write', 'note', 'Preparing note…', 'Writing note', 'Saved note', { family: 'memory', target: firstValue(args, ['tag', 'title'], 72) });
  if (action === 'analyze_image') return make('media.inspect.image', 'image analysis', 'Preparing image…', 'Analyzing image', 'Analyzed image', { family: 'media', target: fileTarget });
  if (action === 'analyze_video' || action === 'video_analyze_imported_video') return make('media.inspect.video', 'video analysis', 'Preparing video frames…', 'Analyzing video', 'Analyzed video', { family: 'media', target: fileTarget });
  if (action === 'background_ops' || /^background_(spawn|steer|wait|status|progress|join)$/.test(action)) {
    const operation = action === 'background_ops' ? subAction : action.slice(11);
    if (operation === 'spawn') {
      const who = agentModelLabel(spawnAgentRoute(args)) || 'agent';
      const task = firstValue(args, ['prompt', 'task', 'message'], 80);
      const label = task ? `${who}: ${task}` : who;
      return make('background.spawn', 'agent', 'Preparing agent…', `Spawning ${label}`, `Spawned ${label}`, { family: 'background', target: '', countNoun: 'agent' });
    }
    const count = Array.isArray(args.background_ids) ? args.background_ids.length : args.background_id ? 1 : 0;
    const agents = count ? `${count} agent${count === 1 ? '' : 's'}` : 'background agents';
    const ms = Number(args.wait_ms ?? args.timeout_ms);
    const wait = Number.isFinite(ms) && ms >= 0 ? ` for up to ${durationLabel(ms) || '0s'}` : '';
    const labels = {
      spawn: ['Starting background agent', 'Started background agent'],
      steer: [`Messaging ${count ? agents : 'agent'}`, `Sent message to ${count ? agents : 'agent'}`],
      wait: [`Waiting for ${agents}${wait}`, `Finished waiting for ${agents}`],
      join: [`Waiting for ${agents}${wait}`, `Collected background results`],
      status: [`Checking ${agents}`, `Checked ${agents}`],
      progress: [`Checking progress of ${agents}`, `Checked agent progress`],
    }[operation] || ['Managing background agents', 'Updated background agents'];
    return make(`background.${operation}`, 'background operation', `${labels[0]}…`, ...labels, { family: 'background', target: '', countNoun: 'background operation' });
  }
  if (action === 'skill_list') return make('skill.search', 'skill search', 'Preparing skill search…', 'Searching skills', 'Searched skills', { family: 'skill', target: search });
  if (/^(?:voice_)?skill_(?:read|resource_read)$/.test(action)) return make('skill.read', 'skill', 'Preparing skill…', 'Reading skill', 'Loaded skill', { family: 'skill', target: firstValue(args, ['id', 'skill_id', 'name', 'path', 'resource_path'], 90) });
  if (action === 'skill_resource_list') return make('skill.list', 'skill resources', 'Preparing skill resources…', 'Listing skill resources', 'Listed skill resources', { family: 'skill' });

  if (action === 'workspace_read' || action === 'dev_source_read' || action === 'source_read') {
    const isSearch = /search|grep|find/.test(subAction);
    const isList = /list|tree/.test(subAction);
    const isStats = /stats|stat/.test(subAction);
    if (isSearch) return make('file.search', 'source search', 'Preparing source search…', search ? `Searching source for ${quote(search)}` : 'Searching source', 'Searched source', { family: 'file', target: search || fileTarget, countNoun: 'source search' });
    if (isList) return make('file.list', 'file listing', 'Preparing file listing…', fileTarget ? `Listing files in ${fileTarget}` : 'Listing files', 'Listed files', { family: 'file', target: fileTarget, countNoun: 'file listing' });
    if (isStats) return make('file.stats', 'file check', 'Preparing file check…', fileTarget ? `Checking ${fileTarget}` : 'Checking file', 'Checked file', { family: 'file', target: fileTarget, countNoun: 'file check' });
    return make('file.read', 'file read', 'Preparing file read…', fileTarget ? `Reading ${fileTarget}` : 'Reading file', fileTarget ? `Read ${fileTarget}` : 'Read file', { family: 'file', target: fileTarget, countNoun: 'file read' });
  }
  if (['read_file', 'file_read'].includes(action)) return make('file.read', 'file read', 'Preparing file read…', fileTarget ? `Reading ${fileTarget}` : 'Reading file', fileTarget ? `Read ${fileTarget}` : 'Read file', { family: 'file', target: fileTarget, countNoun: 'file read' });
  if (/^(?:grep_file|grep_files|search_files|find_files)$/.test(action)) return make('file.search', 'file search', 'Preparing file search…', search ? `Searching files for ${quote(search)}` : 'Searching files', 'Searched files', { family: 'file', target: search || fileTarget, countNoun: 'file search' });
  if (/^(?:list_directory|list_files)$/.test(action)) return make('file.list', 'file listing', 'Preparing file listing…', fileTarget ? `Listing ${fileTarget}` : 'Listing files', 'Listed files', { family: 'file', target: fileTarget, countNoun: 'file listing' });
  if (action === 'workspace_edit' || action === 'dev_source_edit' || /^(?:apply_patch|apply_workspace_patchset|apply_dev_source_patchset|replace_lines|insert_after|delete_lines|find_replace|write_file|edit_file|create_file|patch_file|replace_file|delete_file)$/.test(action)) {
    const targetText = fileTarget ? `Editing ${fileTarget}` : 'Editing files';
    return make('file.edit', 'file edit', 'Preparing file edit…', targetText, fileTarget ? `Updated ${fileTarget}` : 'Updated files', { family: 'file', target: fileTarget, countNoun: 'file edit' });
  }

  if (action === 'process_wait' || (action === 'workspace_run' && args.action === 'wait')) {
    return make('command.wait', 'command wait', 'Preparing wait...', 'Waiting for command', 'Finished waiting for command', { family: 'command', countNoun: 'command wait' });
  }
  if (TERMINAL_COMMAND_ACTIONS.has(action)) {
    return make('command.run', 'command', 'Preparing command…', command ? `Running command · ${compact(command, 110)}` : 'Running command', command ? `Ran command · ${compact(command, 110)}` : 'Ran command', { family: 'command', target: command, countNoun: 'command' });
  }

  if (action.startsWith('desktop_')) {
    const name = action.slice('desktop_'.length);
    const verbs = { minimize: ['Minimizing', 'Minimized'], maximize: ['Maximizing', 'Maximized'], restore: ['Restoring', 'Restored'], close: ['Closing', 'Closed'], launch: ['Opening', 'Opened'], launch_app: ['Opening', 'Opened'], find_window: ['Finding', 'Found'] };
    if (verbs[name]) return make(`desktop.${name}`, 'window action', 'Preparing window action…', `${verbs[name][0]} ${windowTarget || 'window'}`, `${verbs[name][1]} ${windowTarget || 'window'}`, { family: 'desktop', target: windowTarget });
    if (name === 'sequence') {
      const steps = Array.isArray(args.steps) && args.steps.length ? `${args.steps.length} window steps` : 'window steps';
      return make('desktop.sequence', 'window sequence', 'Preparing window steps…', `Running ${steps}`, `Ran ${steps}`, { family: 'desktop', target: windowTarget, countNoun: 'window sequence' });
    }
    if (name.includes('press_key') || name === 'key') return make('desktop.key', 'key press', 'Preparing key press…', `Pressing ${firstValue(args, ['key', 'keys'], 60) || 'key'} on desktop`, `Pressed ${firstValue(args, ['key', 'keys'], 60) || 'key'} on desktop`, { family: 'desktop', target: windowTarget });
    if (name.includes('click')) return make('desktop.click', 'desktop click', 'Preparing desktop click…', `Clicking ${windowTarget || 'desktop'}`, `Clicked ${windowTarget || 'desktop'}`, { family: 'desktop', target: windowTarget || coords, countNoun: 'desktop click' });
    if (name.includes('screenshot') || name === 'screen') return make('desktop.screenshot', 'desktop capture', 'Preparing desktop capture…', windowTarget ? `Capturing ${windowTarget}` : 'Capturing desktop', windowTarget ? `Captured ${windowTarget}` : 'Captured desktop', { family: 'desktop', target: windowTarget, countNoun: 'desktop capture' });
    if (name.includes('focus')) return make('desktop.focus', 'window focus', 'Preparing window focus…', windowTarget ? `Focusing ${windowTarget}` : 'Focusing desktop window', windowTarget ? `Focused ${windowTarget}` : 'Focused desktop window', { family: 'desktop', target: windowTarget, countNoun: 'window focus' });
    if (name.includes('type')) return make('desktop.type', 'desktop typing', 'Preparing desktop typing…', firstValue(args, ['text', 'value'], 60) ? `Typing ${quote(firstValue(args, ['text', 'value'], 60))}` : 'Typing on desktop', 'Typed on desktop', { family: 'desktop', target: windowTarget, countNoun: 'desktop typing action' });
    if (name.includes('scroll')) return make('desktop.scroll', 'desktop scroll', 'Preparing desktop scroll…', `Scrolling ${windowTarget || 'desktop'}`, `Scrolled ${windowTarget || 'desktop'}`, { family: 'desktop', target: windowTarget, countNoun: 'desktop scroll' });
    return make(`desktop.${name}`, 'desktop action', 'Preparing desktop action…', `${titleCase(name)} on desktop`, `${titleCase(name)} completed`, { family: 'desktop', target, countNoun: 'desktop action' });
  }

  if (action.startsWith('browser_')) {
    const name = action.slice('browser_'.length);
    let site = '';
    try { site = url ? new URL(url).hostname : ''; } catch {}
    const location = site ? ` on ${site}` : ' in browser';
    if (name.includes('press_key') || name === 'key') return make('browser.key', 'key press', 'Preparing key press…', `Pressing ${firstValue(args, ['key', 'keys'], 60) || 'key'}${location}`, `Pressed ${firstValue(args, ['key', 'keys'], 60) || 'key'}${location}`, { family: 'browser', target: url });
    if (name.includes('click')) return make('browser.click', 'browser click', 'Preparing browser click…', `Clicking${textTarget ? ` ${quote(textTarget)}` : ''}${location}`, `Clicked${textTarget ? ` ${quote(textTarget)}` : ''}${location}`, { family: 'browser', target: textTarget, countNoun: 'browser click' });
    if (['open', 'navigate', 'goto'].includes(name)) return make('browser.open', 'page open', 'Preparing page…', url ? `Opening ${compact(url, 90)}` : 'Opening page', url ? `Opened ${compact(url, 90)}` : 'Opened page', { family: 'browser', target: url, countNoun: 'page open' });
    if (name.includes('type') || name === 'fill') return make('browser.type', 'browser typing', 'Preparing browser input…', firstValue(args, ['text', 'value'], 60) ? `Typing ${quote(firstValue(args, ['text', 'value'], 60))} in browser` : 'Typing in browser', 'Entered text in browser', { family: 'browser', target: textTarget, countNoun: 'browser input' });
    if (name.includes('snapshot') || name.includes('screenshot')) return make('browser.capture', 'browser capture', 'Preparing browser capture…', 'Capturing browser', 'Captured browser', { family: 'browser', target: url, countNoun: 'browser capture' });
    if (name.includes('scroll')) return make('browser.scroll', 'browser scroll', 'Preparing browser scroll…', `Scrolling${location}`, `Scrolled${location}`, { family: 'browser', target: url, countNoun: 'browser scroll' });
    if (name.includes('extract') || name.includes('read')) return make('browser.read', 'page read', 'Preparing page read…', 'Reading page', 'Read page', { family: 'browser', target: url, countNoun: 'page read' });
    return make(`browser.${name}`, 'browser action', 'Preparing browser action…', `${titleCase(name)} in browser`, `${titleCase(name)} completed`, { family: 'browser', target, countNoun: 'browser action' });
  }

  if (action === 'web_search') {
    const queries = webSearchQueries(args);
    if (queries.length > 1) {
      const n = queries.length;
      return make('web.search', 'web search', 'Preparing web search…', `Searching the web · ${n} queries in parallel: ${quote(queries[0], 48)} +${n - 1}`, `Searched the web · ${n} queries`, { family: 'web', target: queries[0], countNoun: 'web search' });
    }
    return make('web.search', 'web search', 'Preparing web search…', search ? `Searching the web for ${quote(search)}` : 'Searching the web', 'Searched the web', { family: 'web', target: search, countNoun: 'web search' });
  }
  if (action === 'web_fetch' && webFetchUrls(args).length > 1) {
    const urls = webFetchUrls(args);
    const hosts = [...new Set(urls.map(urlHost))];
    const hostText = compact(hosts.slice(0, 3).join(', ') + (hosts.length > 3 ? ` +${hosts.length - 3}` : ''), 80);
    return make('web.fetch', 'web fetch', 'Preparing page fetch…', `Fetching ${urls.length} pages in parallel · ${hostText}`, `Fetched ${urls.length} pages · ${hostText}`, { family: 'web', target: hostText, countNoun: 'page fetch' });
  }
  if (action === 'web_fetch') return make('web.fetch', 'web fetch', 'Preparing page fetch…', url ? `Fetching ${compact(url, 90)}` : 'Fetching page', url ? `Fetched ${compact(url, 90)}` : 'Fetched page', { family: 'web', target: url, countNoun: 'page fetch' });
  if (/^(?:present_visual|render_visual|generate_visual|interactive_visual)$/.test(action)) {
    const renderer = firstValue(args, ['renderer', 'format', 'type'], 40);
    return make('presentation.visual', 'interactive visual', 'Preparing interactive visual…', renderer ? `Generating interactive visual · ${renderer}` : 'Generating interactive visual', 'Rendered interactive visual', { family: 'presentation', target: renderer, countNoun: 'interactive visual' });
  }
  if (/^(?:generate_image|image_gen|imagegen)$/.test(action)) return make('media.image', 'image generation', 'Preparing image generation…', 'Generating image', 'Generated image', { family: 'media', target: firstValue(args, ['prompt'], 80), countNoun: 'image generation' });
  if (/^(?:generate_video|video_gen)$/.test(action)) return make('media.video', 'video generation', 'Preparing video generation…', 'Generating video', 'Generated video', { family: 'media', target: firstValue(args, ['prompt'], 80), countNoun: 'video generation' });

  if (action === 'tool_search') {
    const q = firstValue(args, ['query', 'q'], 72);
    return make('tool.discover', 'tool search', 'Preparing tool search…', q ? `Searching tools for ${quote(q)}` : 'Searching tools', q ? `Searched tools for ${quote(q)}` : 'Searched tools', { target: q, countNoun: 'tool search' });
  }
  if (action === 'tool_describe') {
    const name = firstValue(args, ['name'], 90);
    return make('tool.describe', 'tool check', 'Preparing tool check…', name ? `Checking tool ${name}` : 'Checking tool', name ? `Checked tool ${name}` : 'Checked tool', { target: name, countNoun: 'tool check' });
  }
  if (action === 'tool_call') {
    // Wrapper without a readable inner tool name.
    return make('tool.call', 'connected tool', 'Preparing connected tool…', 'Using a connected tool', 'Used a connected tool', { target: '', countNoun: 'connected tool call' });
  }
  const connector = connectorToolParts(action);
  if (connector) {
    const label = connector.op ? `${connector.app} · ${connector.op}` : connector.app;
    return make(`connector.${normalizeAction(connector.app)}`, `${connector.app} call`, `Preparing ${connector.app}…`, `Using ${label}`, `Used ${label}`, { target, countNoun: `${connector.app} call` });
  }

  if (!action) {
    // A result whose call (and tool name) was lost to a replay gap. Never show
    // a bare "Tool" / "Tool completed"; say something neutral and readable.
    return make('tool.unknown', 'step', 'Preparing a step…', target ? `Running a step · ${target}` : 'Running a step', 'Finished a step', { target, countNoun: 'step' });
  }
  const friendly = titleCase(action);
  return make(`tool.${action || 'unknown'}`, friendly.toLowerCase(), `Preparing ${friendly.toLowerCase()}…`, target ? `${friendly} · ${target}` : friendly, target ? `${friendly} completed · ${target}` : `${friendly} completed`, { target, countNoun: friendly.toLowerCase() });
}

function failureLabel(description, result) {
  if (description.key === 'command.run') {
    return description.target ? `Command failed · ${description.target}` : 'Command failed';
  }
  const reason = resultFirstLine(result, 110);
  const base = `${description.noun.charAt(0).toUpperCase()}${description.noun.slice(1)} failed`;
  return reason ? `${base} · ${reason}` : base;
}

function successLabel(description, result) {
  if (description.key === 'background.wait' && result === 'wait limit reached') return 'Background wait limit reached';
  const steps = description.key === 'desktop.sequence' && /^\d+\/\d+ steps/.exec(resultFirstLine(result));
  if (steps) return `Window sequence · ${steps[0]}`;
  const found = resultCount(result, ['returned_count', 'match_count', 'count', 'total']);
  if (description.key === 'file.search' && found != null) return `Found ${found} match${found === 1 ? '' : 'es'}`;
  return description.success;
}

// Default-routed spawns carry no model in args; the spawn result does.
function spawnArgsWithResult(activity = {}) {
  const args = activity.args || {};
  if (args.model || !/background_(?:ops|spawn)/.test(String(activity.action || ''))) return args;
  try {
    const parsed = typeof activity.result === 'string' ? JSON.parse(activity.result) : activity.result;
    if (parsed && parsed.model) return { ...args, model: parsed.model, provider: parsed.providerId || parsed.provider, reasoning_effort: parsed.reasoningEffort || parsed.executor_reasoning_effort };
  } catch {}
  return args;
}

function activityText(activity = {}) {
  const description = describeTool(activity.action, spawnArgsWithResult(activity));
  if (activity.kind === 'result') {
    if (activity.family === 'command') {
      const launcher = activity.result?.match(/^Launcher exited in [\d.]+s \([^)]+\)/);
      if (launcher) return launcher[0] + ' · Supervision continues';
      if (activity.stillRunning && !activity.terminal?.completed) {
        return 'Still running in background' + (activity.target ? ' · ' + compact(activity.target, 110) : '');
      }
      const finished = activity.result?.match(/^[^\n]+?\] (Finished in [\d.]+s)/);
      if (finished) return (activity.ok === false ? 'Command failed · ' : 'Command · ') + finished[1];
    }
    const label = activity.ok === false ? failureLabel(description, activity.result) : successLabel(description, activity.result);
    const duration = durationLabel(activity.durationMs);
    return duration ? `${label} · ${duration}` : label;
  }
  if (activity.status === 'unknown') return titleCase(activity.action);
  if (activity.status === 'preparing') return description.preparing;
  return description.running;
}

function makeActivity(payload, phase, previous = null) {
  const args = actionArgs(payload);
  const action = actionFromPayload(payload) || previous?.action || '';
  const callId = callIdFromPayload(payload) || previous?.callId || '';
  const eventKey = eventKeyFromPayload(payload) || previous?.eventKey || '';
  const streamId = streamIdFromPayload(payload) || previous?.streamId || '';
  const sequence = sequenceFromPayload(payload);
  const seq = sequence != null ? sequence : (previous?.seq ?? null);
  const stepNumber = stepNumberFromPayload(payload);
  const stepNum = stepNumber != null ? stepNumber : (previous?.stepNum ?? null);
  const now = Date.now();
  const durationMs = Number(payload.durationMs ?? payload.elapsedMs ?? payload.elapsed_ms ?? previous?.durationMs);
  const errorValue = payload.error;
  const errorText = typeof errorValue === 'string'
    ? errorValue
    : errorValue && typeof errorValue === 'object' ? (errorValue.message || errorValue.error || '') : '';
  const result = payload.result ?? payload.output ?? errorText ?? previous?.result ?? '';
  const hasStructuredError = errorValue === true
    || (typeof errorValue === 'string' && errorValue.trim().length > 0)
    || (errorValue && typeof errorValue === 'object');
  const ok = payload.ok === false || payload.success === false || hasStructuredError ? false : true;
  const description = describeTool(action, Object.keys(args).length ? args : previous?.args || {});
  const extra = payload.extra && typeof payload.extra === 'object' ? payload.extra : {};
  const incomingTerminal = payload.terminal && typeof payload.terminal === 'object' ? payload.terminal : null;
  const runId = compact(payload.runId || payload.run_id || extra.runId || extra.run_id || incomingTerminal?.runId || previous?.terminal?.runId, 180);
  const commandResult = phase === 'result' && description.family === 'command';
  const resultData = result && typeof result === 'object' ? result : {};
  const explicitState = String(incomingTerminal?.state || payload.status || resultData.status || resultData.state || previous?.terminal?.state || '').toLowerCase();
  const exitCode = incomingTerminal?.exitCode ?? payload.exitCode ?? extra.exitCode ?? resultData.exitCode;
  const terminated = incomingTerminal?.completed === true || exitCode != null
    || ['exited', 'completed', 'failed', 'cancelled', 'terminated', 'killed'].includes(explicitState)
    || /\[exit\s+-?\d+\]/i.test(String(result));
  const stillRunning = commandResult && ok && (extra.stillRunning === true || payload.stillRunning === true
    || /^Started supervised process |^[^\n]*\[(?:still running[^\]]*|output matched; exit pending)\] run=|^\S+ is running after /i.test(String(result)));
  const active = stillRunning || ['running', 'starting', 'started', 'active'].includes(explicitState)
    || /\[still running\]/i.test(String(result));
  const terminal = previous?.terminal || incomingTerminal || (runId || commandResult ? {
    runId, state: 'running', completed: false, output: '', sequence: 0,
  } : undefined);
  if (terminal) {
    Object.assign(terminal, incomingTerminal || {});
    if (terminated) Object.assign(terminal, { state: 'exited', completed: true });
    else if (active) Object.assign(terminal, { state: 'running', completed: false });
    if (commandResult && !terminal.output && result) terminal.output = boundTerminalText(String(result));
  }
  return {
    ...(previous || {}),
    ...(typeof payload.parallelGroupId === 'string' && payload.parallelGroupId && Number(payload.parallelSize) >= 2 ? {
      parallelGroupId: payload.parallelGroupId,
      parallelIndex: Number(payload.parallelIndex),
      parallelSize: Number(payload.parallelSize),
    } : {}),
    kind: phase === 'result' ? 'result' : 'operation',
    callId,
    action,
    stillRunning,
    key: description.key,
    family: description.family,
    countNoun: description.countNoun,
    args: Object.keys(args).length ? args : previous?.args || {},
    target: description.target,
    status: phase === 'prepare' ? 'preparing' : phase === 'result' ? (ok ? 'succeeded' : 'failed') : 'running',
    ok: phase === 'result' ? ok : undefined,
    progress: phase === 'progress' ? compact(payload.message || payload.progress || payload.status, 180) : previous?.progress || '',
    result: phase === 'result' ? String(result || '') : previous?.result || '',
    durationMs: Number.isFinite(durationMs) ? durationMs : previous?.durationMs,
    startedAt: previous?.startedAt || Number(payload.startedAt || payload.at || payload.timestamp || now),
    updatedAt: now,
    technicalName: action,
    activityId: previous?.activityId || payload.activityId || '',
    diffPreview: payload.diffPreview || previous?.diffPreview || '',
    ...(eventKey ? { eventKey } : {}),
    ...(streamId ? { streamId } : {}),
    ...(seq != null ? { seq } : {}),
    ...(stepNum != null ? { stepNum } : {}),
    ...(terminal ? { terminal } : {}),
  };
}

function sameStreamScope(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  // Legacy entries without a stream id keep the old step-only pairing.
  if (!left || !right) return true;
  return left === right;
}

function matchingOperation(entries, payload, phase) {
  const callId = callIdFromPayload(payload);
  const eventKey = eventKeyFromPayload(payload);
  const stepNum = stepNumberFromPayload(payload);
  const streamId = streamIdFromPayload(payload);
  const action = actionFromPayload(payload);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const activity = entries[index]?.activity;
    if (!activity || activity.kind !== 'operation') continue;
    // Explicitly different calls must never collapse via the action fallback.
    // Background commentary often separates consecutive uses of the same tool.
    if (callId && activity.callId && callId !== activity.callId) continue;
    if (callId && activity.callId && callId === activity.callId) return entries[index];
    if (eventKey && activity.eventKey && eventKey === activity.eventKey) return entries[index];
    // stepNum restarts at 1 on every new stream (restart resume, steer
    // continuation). Only pair by step inside the same stream, otherwise the
    // resumed turn's step 1 silently overwrites the pre-restart step 1 and no
    // new tool row ever appears until the thread is reopened.
    if (stepNum != null && activity.stepNum != null && stepNum === activity.stepNum
      && sameStreamScope(streamId, activity.streamId)) return entries[index];
    if (activity.resultAttached) continue;
    if (action && activity.action === action && ['preparing', 'running'].includes(activity.status)) return entries[index];
    if (phase === 'call' && activity.status === 'preparing' && action && describeTool(action).key === activity.key) return entries[index];
  }
  return null;
}

// `knownEntries`: other entries of the same turn (cached/checkpoint process
// entries) used only to name a result whose call frame was missed.
export function applyToolActivityEvent(entriesInput, phaseRaw, payload = {}, knownEntries = null) {
  const entries = Array.isArray(entriesInput) ? entriesInput : [];
  const phase = String(phaseRaw || '').toLowerCase();
  if (!['prepare', 'prepared', 'call', 'progress', 'result'].includes(phase)) return null;
  let operationEntry = matchingOperation(entries, payload, phase);

  if (phase === 'prepared') {
    if (!operationEntry) return null;
    const args = actionArgs(payload);
    if (Object.keys(args).length) operationEntry.activity.args = args;
    return operationEntry;
  }

  if (phase !== 'result') {
    if (!operationEntry) {
      const activity = makeActivity(payload, phase === 'prepare' ? 'prepare' : 'call');
      operationEntry = {
        id: `tool_activity_${activity.callId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`}`,
        type: 'tool',
        activity,
        text: '',
        ts: new Date().toLocaleTimeString(),
      };
      operationEntry.activity.activityId = operationEntry.id;
      operationEntry.text = activityText(activity);
      entries.push(operationEntry);
    } else {
      operationEntry.activity = makeActivity(payload, phase === 'prepare' ? 'prepare' : phase, operationEntry.activity);
      operationEntry.text = activityText(operationEntry.activity);
    }
    return operationEntry;
  }

  if (!operationEntry && !actionFromPayload(payload)) {
    // Result-only frame (its call was missed): recover the tool name by call
    // id from whatever the turn already holds before building the operation.
    const resolved = withResolvedToolAction(payload, entries, knownEntries);
    if (resolved !== payload) payload = resolved;
  }
  if (!operationEntry) {
    const operation = makeActivity(payload, 'call');
    operationEntry = {
      id: `tool_activity_${operation.callId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`}`,
      type: 'tool',
      activity: operation,
      text: activityText(operation),
      ts: new Date().toLocaleTimeString(),
    };
    operationEntry.activity.activityId = operationEntry.id;
    entries.push(operationEntry);
  }
  operationEntry.activity.resultAttached = true;
  operationEntry.activity.status = 'called';
  operationEntry.activity.progress = '';
  operationEntry.text = activityText(operationEntry.activity);

  const resultActivity = makeActivity(payload, 'result', operationEntry.activity);
  resultActivity.kind = 'result';
  // Keep a bounded, display-ready diff on the result itself. Reconnect caches
  // intentionally trim large tool arguments, but the inline disclosure must
  // remain expandable after the live event has been rehydrated.
  resultActivity.diffPreview = resultActivity.diffPreview || editActivityDiff(resultActivity);
  const existingResult = entries.find((entry) => entry?.activity?.kind === 'result'
    && ((resultActivity.eventKey && entry.activity.eventKey === resultActivity.eventKey)
      || (resultActivity.callId && entry.activity.callId === resultActivity.callId)
      || (resultActivity.stepNum != null && entry.activity.stepNum === resultActivity.stepNum
        && sameStreamScope(resultActivity.streamId, entry.activity.streamId))));
  if (existingResult) {
    // A reconnect replays reduced recovery entries (checkpoint process rows)
    // for results already rendered live. Merge onto the existing result so a
    // poorer payload never erases the live duration, args preview or output
    // ("Memory completed · 1.6 s" must not become "Memory completed").
    const merged = makeActivity(payload, 'result', { ...operationEntry.activity, ...existingResult.activity });
    merged.kind = 'result';
    if (!String(merged.result || '').trim() && existingResult.activity.result) merged.result = existingResult.activity.result;
    merged.diffPreview = merged.diffPreview || existingResult.activity.diffPreview || editActivityDiff(merged);
    existingResult.activity = merged;
    existingResult.type = merged.ok ? 'result' : 'error';
    existingResult.text = activityText(merged);
    return existingResult;
  }
  const resultEntry = {
    id: `tool_result_${resultActivity.callId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`}`,
    type: resultActivity.ok ? 'result' : 'error',
    activity: resultActivity,
    text: activityText(resultActivity),
    ts: new Date().toLocaleTimeString(),
  };
  const operationIndex = entries.indexOf(operationEntry);
  if (operationIndex >= 0) entries.splice(operationIndex + 1, 0, resultEntry);
  else entries.push(resultEntry);
  return resultEntry;
}

export function applyCommandProcessEvent(entriesInput, eventTypeRaw, payload = {}) {
  const entries = Array.isArray(entriesInput) ? entriesInput : [];
  const run = payload.run && typeof payload.run === 'object' ? payload.run : {};
  const eventType = String(eventTypeRaw || payload.type || '').trim().toLowerCase();
  const runId = compact(run.runId || payload.runId, 180);
  const callId = compact(run.toolCallId || payload.toolCallId || payload.tool_call_id, 180);
  const command = compact(run.command || payload.command, 500);
  const candidates = entries.filter((entry) => entry?.activity?.family === 'command');
  let operationEntry = candidates.find((entry) => runId && entry.activity?.terminal?.runId === runId)
    || candidates.find((entry) => callId && entry.activity?.callId === callId)
    || [...candidates].reverse().find((entry) => entry.activity?.kind === 'operation'
      && (!entry.activity.terminal?.runId || (command && entry.activity.args?.command === command)));
  if (!operationEntry) return null;

  const terminal = operationEntry.activity.terminal || {
    runId,
    state: 'starting',
    output: '',
    sequence: 0,
  };
  terminal.runId = runId || terminal.runId || '';
  terminal.command = command || terminal.command || firstValue(operationEntry.activity.args, ['command', 'cmd', 'script'], 500);
  terminal.cwd = compact(run.cwd || terminal.cwd, 300);
  terminal.state = String(run.state || terminal.state || (eventType === 'process_run_exited' ? 'exited' : 'running'));
  if (['exited', 'completed', 'failed', 'cancelled', 'terminated'].includes(terminal.state.toLowerCase())) terminal.completed = true;
  terminal.exitCode = run.exitCode ?? terminal.exitCode;
  terminal.durationMs = run.durationMs ?? terminal.durationMs;

  if (eventType === 'process_run_output') {
    const sequence = Number(payload.sequence ?? run.outputSeq ?? 0);
    const cached = cachedCommandTerminal(terminal.runId);
    const baseline = cached && cached.sequence > Number(terminal.sequence || 0) ? cached : terminal;
    if (!sequence || sequence > Number(baseline.sequence || 0)) {
      terminal.output = boundTerminalText(`${baseline.output || ''}${payload.chunk || ''}`);
      terminal.sequence = sequence || Number(baseline.sequence || 0) + 1;
      terminal.lastStream = String(payload.stream || 'stdout');
      rememberCommandTerminal(terminal.runId, terminal.output, terminal.sequence);
    } else if (cached && cached.sequence > Number(terminal.sequence || 0)) {
      terminal.output = cached.output;
      terminal.sequence = cached.sequence;
    }
  } else if (!terminal.output && run.outputPreview) {
    terminal.output = boundTerminalText(run.outputPreview);
    terminal.sequence = Number(run.outputSeq || terminal.sequence || 0);
  }
  if (eventType === 'process_run_exited' || terminal.state === 'exited') terminal.completed = true;
  operationEntry.activity.terminal = terminal;
  for (const entry of candidates) {
    if (entry === operationEntry) continue;
    const sameCall = callId && entry.activity?.callId === callId;
    const sameRun = runId && entry.activity?.terminal?.runId === runId;
    if (sameCall || sameRun) entry.activity.terminal = terminal;
  }
  return terminal;
}

function legacyPayload(entry = {}) {
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const nested = extra.extra && typeof extra.extra === 'object' ? extra.extra : {};
  const text = String(entry.text || entry.content || entry.message || '').trim();
  return {
    ...nested,
    ...extra,
    action: extra.action || extra.toolName || entry.action || entry.toolName || '',
    args: extra.args || entry.args || {},
    result: extra.result ?? extra.output ?? (entry.type === 'result' || entry.type === 'error' ? text : undefined),
    terminal: entry.terminal || extra.terminal || nested.terminal,
    runId: entry.runId || extra.runId || nested.runId,
    callId: entry.callId || extra.callId || nested.callId,
    error: entry.type === 'error' || extra.error === true,
    tool_call_id: extra.tool_call_id || extra.toolCallId || entry.tool_call_id || '',
    durationMs: extra.durationMs ?? extra.elapsedMs ?? entry.durationMs,
  };
}

export function coalesceToolActivityEntries(entriesInput) {
  const source = Array.isArray(entriesInput) ? entriesInput : [];
  const out = [];
  // One pass-wide call-id index (O(1) per result); `out` entries are indexed as they are added.
  const actionIndex = indexToolCallActions(createToolCallActionIndex(), source);
  let indexedOut = 0;
  for (const original of source) {
    if (!original || typeof original !== 'object') continue;
    // Public task snapshots are already paired. Replaying them as events would
    // discard neutral outcomes and turn ambiguous calls back into running ones.
    if (original.activity?.pairedSnapshot) { out.push(original); continue; }
    if (original.activity) {
      const phase = original.activity.kind === 'result'
        ? 'result'
        : original.activity.status === 'preparing' ? 'prepare' : 'call';
      const current = applyToolActivityEvent(out, phase, { ...original.activity, error: original.activity.ok === false });
      if (phase === 'call' && current?.activity && original.activity.progress) current.activity.progress = original.activity.progress;
      continue;
    }
    const type = String(original.type || '').toLowerCase();
    const text = String(original.text || original.content || '').replace(/\s+/g, ' ').trim();
    const payload = legacyPayload(original);
    const event = String(original.extra?.event || original.event || '').toLowerCase();
    const action = actionFromPayload(payload);
    if (type === 'tool' && /^Prepared\b/i.test(text)) {
      applyToolActivityEvent(out, 'prepared', payload);
      continue;
    }
    if (type === 'tool' && /^Preparing\b/i.test(text)) {
      applyToolActivityEvent(out, event === 'tool_call' && action ? 'call' : 'prepare', {
        ...payload,
        action: action || text.replace(/^Preparing\s+/i, '').replace(/\.{3}$/, '').replace(/\s+/g, '_'),
      });
      continue;
    }
    if ((type === 'tool' || type === 'skill') && action) {
      applyToolActivityEvent(out, 'call', payload);
      continue;
    }
    if ((type === 'result' || type === 'error') && action) {
      applyToolActivityEvent(out, 'result', payload);
      continue;
    }
    if ((type === 'result' || type === 'error') && toolPayloadCallId(payload)) {
      // Reduced checkpoint/cache rows can keep the call id but drop the name.
      // Scoped to the result's stream; ambiguous candidates give no name.
      if (out.length > indexedOut) {
        indexToolCallActions(actionIndex, out.slice(indexedOut));
        indexedOut = out.length;
      }
      const scope = toolPayloadStreamId(payload)
        || String(original.streamId || original.stream_id || original.extra?.streamId || original.extra?.stream_id || '').trim();
      const found = lookupToolCallAction(actionIndex, toolPayloadCallId(payload), scope);
      if (found.action) {
        applyToolActivityEvent(out, 'result', { ...payload, action: found.action });
        continue;
      }
      if (found.ambiguous) {
        // Candidates disagree and scope cannot tell them apart: neutral label, never a guessed name.
        applyToolActivityEvent(out, 'result', payload);
        continue;
      }
    }
    if (type === 'result' || type === 'error') {
      // Older persisted traces sometimes contain a result body without the
      // tool name. Attach it to the most recent unfinished operation instead
      // of creating a second anonymous raw result card.
      const priorOperation = [...out].reverse().find((entry) => (
        entry?.activity?.kind === 'operation' && entry.activity.resultAttached !== true
      ));
      if (priorOperation?.activity?.action) {
        applyToolActivityEvent(out, 'result', {
          ...payload,
          action: priorOperation.activity.action,
          args: priorOperation.activity.args,
          callId: priorOperation.activity.callId,
        });
        continue;
      }
    }
    if ((event === 'tool_progress' || type === 'progress') && action) {
      applyToolActivityEvent(out, 'progress', { ...payload, message: text });
      continue;
    }
    out.push({ ...original });
  }
  for (const entry of [...out]) {
    const activity = entry?.activity;
    if (activity?.kind !== 'operation' || activity.key !== 'background.wait' || activity.resultAttached) continue;
    const limitMs = Number(activity.args?.wait_ms ?? activity.args?.timeout_ms);
    const startedAt = Number(activity.startedAt);
    const reachedLimit = Number.isFinite(limitMs) && limitMs > 0
      && startedAt > 0 && Date.now() >= startedAt + limitMs;
    const hasLaterAction = out.slice(out.indexOf(entry) + 1).some((next) => next?.activity?.kind === 'operation');
    if (!reachedLimit && !hasLaterAction) continue;
    const resultActivity = makeActivity({
      action: activity.action,
      args: activity.args,
      callId: activity.callId,
      result: reachedLimit ? 'wait limit reached' : 'wait finished',
      durationMs: reachedLimit ? limitMs : Math.max(0, Date.now() - startedAt),
      ok: true,
    }, 'result', activity);
    out.splice(out.indexOf(entry) + 1, 0, {
      id: `tool_result_${activity.activityId || activity.callId || 'background_wait'}`,
      type: 'result',
      activity: resultActivity,
      text: activityText(resultActivity),
      ts: entry.ts,
    });
  }
  // A call and its result are separate transport events, but one action in
  // the transcript. Keep both in the source journal for terminal updates and
  // replay, then show only the current state of that action here.
  const completedCalls = new Set(out.filter((entry) => entry?.activity?.kind === 'result')
    .map((entry) => entry.activity.callId || entry.activity.activityId || entry.id));
  return out.filter((entry) => entry?.activity?.kind !== 'operation'
    || !completedCalls.has(entry.activity.callId || entry.activity.activityId || entry.id));
}

export function toolActivitySummary(entriesInput, { live = false, coalesced = false } = {}) {
  // Only callers holding a presentation list may opt out. Raw journals retain
  // the default fold, including mutable progress and expiring background waits.
  const entries = coalesced ? (Array.isArray(entriesInput) ? entriesInput : []) : coalesceToolActivityEntries(entriesInput);
  const operations = entries.filter((entry) => entry?.activity?.kind === 'operation').map((entry) => entry.activity);
  const results = entries.filter((entry) => entry?.activity?.kind === 'result').map((entry) => entry.activity);
  if (!operations.length && !results.length) return '';
  if (live) {
    const current = entries.filter((entry) => entry?.activity?.kind === 'operation' || entry?.activity?.kind === 'result').at(-1)?.activity;
    if (!current) return '';
    const text = activityText(current);
    return current.progress ? `${text} · ${current.progress}` : text;
  }
  const failed = results.filter((activity) => activity.ok === false);
  const succeeded = results.filter((activity) => activity.ok !== false);
  const groups = new Map();
  for (const activity of succeeded) {
    const key = activity.stillRunning || activity.key === 'command.wait' ? activity : activity.countNoun || activity.key || activity.action || 'tool';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(activity);
  }
  const parts = [];
  for (const list of groups.values()) {
    const first = list[0];
    if (list.length === 1) parts.push(activityText(first).replace(/\s+·\s+\d+(?:\.\d+)?\s*(?:ms|s)$/i, ''));
    else if (first.family === 'command') parts.push(`Ran ${list.length} commands`);
    else if (first.key === 'background.spawn') parts.push(`Spawned ${list.length} agents`);
    else if (first.key === 'web.search') {
      // Each web_search call can fan out into several parallel queries; surface the real total.
      const queryTotal = list.reduce((sum, activity) => sum + Math.max(1, webSearchQueries(parseArgs(activity.args)).length), 0);
      parts.push(`${list.length} web searches${queryTotal > list.length ? ` · ${queryTotal} queries` : ''}`);
    } else if (first.key === 'web.fetch') {
      const pageTotal = list.reduce((sum, activity) => sum + Math.max(1, webFetchUrls(parseArgs(activity.args)).length), 0);
      parts.push(`${list.length} page fetches${pageTotal > list.length ? ` · ${pageTotal} pages` : ''}`);
    } else {
      const noun = first.countNoun || 'tool call';
      parts.push(`${list.length} ${/s$/i.test(noun) ? noun : /(?:sh|ch|x|z)$/i.test(noun) ? `${noun}es` : `${noun}s`}`);
    }
  }
  if (failed.length === 1) parts.push(activityText(failed[0]).replace(/\s+·\s+\d+(?:\.\d+)?\s*(?:ms|s)$/i, ''));
  else if (failed.length > 1) parts.push(`${failed.length} operations failed`);
  if (!parts.length) return `${operations.length} tool call${operations.length === 1 ? '' : 's'}`;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} · ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} · ${parts[parts.length - 1]}`;
}

export function toolActivityDetailItems(_activity = {}) {
  // Kept as a compatibility export for integrations that imported the helper;
  // the user-facing stream intentionally has no technical detail section.
  return [];
}

function skillActivityDetail(activity = {}) {
  if (activity.kind !== 'result' || activity.ok === false || activity.key !== 'skill.read') return null;
  const args = parseArgs(activity.args);
  const result = String(activity.result || '').trim();
  let parsed = null;
  try { parsed = JSON.parse(result); } catch {}
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  const markdown = String(source.content || source.text || source.markdown || result).trim();
  const frontmatter = markdown.match(/^---\s*\n([\s\S]*?)\n---/);
  const metadata = frontmatter?.[1] || '';
  const readMeta = (key) => {
    const match = metadata.match(new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'mi'));
    return String(match?.[1] || '').trim();
  };
  const name = String(source.name || source.skill?.name || args.name || args.id || args.skill_id || readMeta('name') || activity.target || 'Skill').trim();
  const description = String(source.description || source.skill?.description || readMeta('description')).trim();
  if (!name && !description) return null;
  return { name, description: description || 'No description provided.' };
}

function editActivityDiff(activity = {}) {
  if (activity.kind !== 'result' || activity.ok === false || activity.key !== 'file.edit') return '';
  const args = parseArgs(activity.args);
  let parsedResult = null;
  try { parsedResult = JSON.parse(String(activity.result || '')); } catch {}
  const cropPatch = (value, context = 3) => {
    const lines = String(value || '').replace(/\r\n/g, '\n').split('\n');
    const keep = new Set();
    lines.forEach((line, index) => {
      if (/^(?:\+\+\+|---|@@|diff --git|\*\*\* (?:Begin|End|Update|Add|Delete) Patch)/.test(line)) keep.add(index);
      if (!/^[+-]/.test(line) || /^(?:\+\+\+|---)/.test(line)) return;
      for (let nearby = Math.max(0, index - context); nearby <= Math.min(lines.length - 1, index + context); nearby += 1) keep.add(nearby);
    });
    return lines.filter((_, index) => keep.has(index)).join('\n').trim();
  };
  const cachedPreview = String(activity.diffPreview || '').trim();
  if (cachedPreview) return cropPatch(cachedPreview);
  const directPatch = String(args.patch || args.diff || parsedResult?.patch || parsedResult?.diff || '').trim();
  if (directPatch) return cropPatch(directPatch);
  const operation = editOperationName(activity.action, args);
  if (operation === 'find_replace') {
    const before = stringArg(args, ['find', 'old_str', 'old_text', 'oldText']);
    const after = stringArg(args, ['replace', 'new_str', 'new_text', 'newText']);
    if (before != null && after != null) {
      return [
        ...String(before).replace(/\r\n/g, '\n').split('\n').map((line) => `-${line}`),
        ...String(after).replace(/\r\n/g, '\n').split('\n').map((line) => `+${line}`),
      ].join('\n');
    }
  }
  const pair = textPair(args) || textPair(activity.result);
  if (!pair && Array.isArray(args.edits)) {
    return args.edits.map((edit, index) => {
      const editArgs = edit && typeof edit === 'object' ? edit : {};
      const patch = String(editArgs.patch || editArgs.diff || '').trim();
      if (patch) return cropPatch(patch);
      const editPair = textPair(editArgs);
      if (!editPair) return '';
      const path = String(editArgs.path || editArgs.file || `edit ${index + 1}`);
      return [
        `--- ${path}`,
        `+++ ${path}`,
        ...String(editPair.before || '').replace(/\r\n/g, '\n').split('\n').map((line) => `-${line}`),
        ...String(editPair.after || '').replace(/\r\n/g, '\n').split('\n').map((line) => `+${line}`),
      ].join('\n');
    }).filter(Boolean).join('\n\n');
  }
  if (!pair) return '';
  const before = String(pair.before || '').replace(/\r\n/g, '\n').split('\n');
  const after = String(pair.after || '').replace(/\r\n/g, '\n').split('\n');
  return [
    '--- before',
    '+++ after',
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
  ].join('\n');
}

function formatMarkupSnippet(value) {
  const raw = String(value || '').trim();
  if (!raw) return [];
  const tokens = raw.replace(/>\s*</g, '>\n<').split('\n').map((line) => line.trim()).filter(Boolean);
  const voidTag = /^<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\b/i;
  let depth = 0;
  return tokens.map((token) => {
    if (/^<\//.test(token)) depth = Math.max(0, depth - 1);
    const formatted = `${'  '.repeat(depth)}${token}`;
    const opens = /^<[a-z][^>]*>/i.test(token)
      && !voidTag.test(token)
      && !/\/\s*>$/.test(token)
      && !/<\/[^>]+>\s*$/.test(token);
    if (opens) depth += 1;
    return formatted;
  });
}

function formatDiffForDisplay(value, target = '') {
  const source = String(value || '').replace(/\r\n/g, '\n').trim();
  if (!source) return '';
  const markup = /\.(?:html?|xml|svg|vue|svelte)$/i.test(String(target || ''));
  if (!markup) return source;
  return source.split('\n').flatMap((line) => {
    const prefix = /^[+-](?!---|\+\+\+)/.test(line) ? line[0] : '';
    const body = prefix ? line.slice(1) : line;
    if (!body.includes('><')) return [line];
    return formatMarkupSnippet(body).map((formatted) => `${prefix}${formatted}`);
  }).join('\n');
}

function highlightMarkupTag(tag, esc) {
  const match = String(tag).match(/^(<\/?)([\w:-]+)([\s\S]*?)(\/?>)$/);
  if (!match) return esc(tag);
  const [, open, name, tail, close] = match;
  let renderedTail = '';
  let cursor = 0;
  const tokenPattern = /([\w:-]+)(\s*=\s*)("[^"]*"|'[^']*')/g;
  let token;
  while ((token = tokenPattern.exec(tail))) {
    renderedTail += esc(tail.slice(cursor, token.index));
    renderedTail += `<span class="tok-attr">${esc(token[1])}</span>${esc(token[2])}<span class="tok-string">${esc(token[3])}</span>`;
    cursor = token.index + token[0].length;
  }
  renderedTail += esc(tail.slice(cursor));
  return `<span class="tok-punctuation">${esc(open)}</span><span class="tok-tag">${esc(name)}</span>${renderedTail}<span class="tok-punctuation">${esc(close)}</span>`;
}

function highlightMarkupLine(content, esc) {
  const source = String(content || '');
  let html = '';
  let cursor = 0;
  const tagPattern = /<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>/g;
  let match;
  while ((match = tagPattern.exec(source))) {
    html += esc(source.slice(cursor, match.index));
    html += match[0].startsWith('<!--')
      ? `<span class="tok-comment">${esc(match[0])}</span>`
      : highlightMarkupTag(match[0], esc);
    cursor = match.index + match[0].length;
  }
  return html + esc(source.slice(cursor));
}

function highlightCodeLine(content, target, esc) {
  const source = String(content || ' ');
  const markup = /\.(?:html?|xml|svg|vue|svelte)$/i.test(String(target || '')) || /^\s*</.test(source);
  if (markup) return highlightMarkupLine(source, esc);
  const keywords = /^(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|let|new|null|of|return|static|super|switch|this|throw|true|try|typeof|undefined|var|void|while|yield)$/;
  let html = '';
  let cursor = 0;
  const tokenPattern = /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/gm;
  let match;
  while ((match = tokenPattern.exec(source))) {
    html += esc(source.slice(cursor, match.index));
    const value = match[0];
    const after = source.slice(match.index + value.length);
    const kind = /^\/[/\*]/.test(value) ? 'comment'
      : /^["'`]/.test(value) ? 'string'
        : /^\d/.test(value) ? 'number'
          : keywords.test(value) ? 'keyword'
            : /^\s*\(/.test(after) ? 'function'
              : 'plain';
    html += kind === 'plain' ? esc(value) : `<span class="tok-${kind}">${esc(value)}</span>`;
    cursor = match.index + value.length;
  }
  return html + esc(source.slice(cursor));
}

function renderDiffLines(value, esc, target = '') {
  let oldLine = null;
  let newLine = null;
  return String(value || '').split('\n').map((line, index) => {
    const hunk = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    const meta = /^(?:@@|---|\+\+\+|diff --git|\*\*\*)/.test(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    }
    if (meta) {
      return `<div class="tool-activity-diff-line is-meta" data-diff-row="${index}"><span class="tool-activity-diff-meta">${esc(line || ' ')}</span></div>`;
    }

    const kind = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context';
    const content = kind === 'context' && line.startsWith(' ') ? line.slice(1) : (kind === 'context' ? line : line.slice(1));
    const oldNumber = kind === 'added' ? '' : (oldLine == null ? '' : oldLine++);
    const newNumber = kind === 'removed' ? '' : (newLine == null ? '' : newLine++);
    const marker = kind === 'added' ? '+' : kind === 'removed' ? '−' : '';
    return `<div class="tool-activity-diff-line is-${kind}" data-diff-row="${index}">
      <span class="tool-activity-diff-number" aria-hidden="true">${oldNumber}</span>
      <span class="tool-activity-diff-number" aria-hidden="true">${newNumber}</span>
      <span class="tool-activity-diff-marker" aria-hidden="true">${marker}</span>
      <code class="tool-activity-diff-code">${highlightCodeLine(content, target, esc)}</code>
    </div>`;
  }).join('');
}

function displayedDiffDelta(value) {
  let added = 0;
  let removed = 0;
  for (const line of String(value || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }
  return { added, removed };
}

function readableActivityDetail(activity, esc) {
  const args = parseArgs(activity.args);
  const action = normalizeAction(activity.action);
  const fields = [];
  const add = (label, value) => {
    if (typeof value === 'string' && value.trim()) fields.push(`<div><strong>${esc(label)}</strong><span>${esc(value)}</span></div>`);
  };
  let body = '';
  if (action === 'write_note' || action.startsWith('background_')) {
    const content = action === 'write_note' ? args.content : args.message || args.prompt || args.task_prompt;
    if (typeof content === 'string' && content.trim()) {
      // Notes and instructions are documents, not embedded applications.
      const markdown = content.replace(/```(html|svg|chart|mermaid)\b/g, '```text');
      const html = typeof window !== 'undefined' && typeof window.renderMd === 'function'
        ? window.renderMd(markdown) : esc(markdown).replace(/\n/g, '<br>');
      body = `<div class="markdown-body">${html}</div>`;
    }
    add('Model', args.model);
    add('Reasoning', args.reasoning_effort);
    const ids = Array.isArray(args.background_ids) ? args.background_ids.join(', ') : args.background_id;
    add('Agents', ids);
    const wait = Number(args.wait_ms ?? args.timeout_ms);
    if (Number.isFinite(wait) && wait >= 0) add('Wait limit', `${wait / 1000} seconds`);
    if (activity.durationMs != null) add('Elapsed', durationLabel(activity.durationMs));
  } else if (/^(desktop|browser)_/.test(action)) {
    add('Window', firstValue(args, ['window', 'windowTitle', 'window_title', 'app', 'title', 'name'], 500));
    add('Page', firstValue(args, ['url', 'href', 'targetUrl'], 2000));
    add('Element', firstValue(args, ['label', 'ariaLabel', 'selector', 'ref', 'element'], 1000));
    add('Text', firstValue(args, ['text', 'value'], 4000));
    add('Key', firstValue(args, ['key', 'keys'], 200));
    add('Direction', args.direction);
    if (args.x != null && args.y != null) add('Position', `${args.x}, ${args.y}`);
    add('Action', titleCase(args.action || action.replace(/^(desktop|browser)_/, '')));
  } else if (['web_search', 'web_fetch', 'analyze_image', 'analyze_video', 'video_analyze_imported_video'].includes(action)) {
    const queries = action === 'web_search' ? webSearchQueries(args) : [];
    if (queries.length > 1) queries.forEach((q, i) => add(`Query ${i + 1}`, q));
    else add('Search', args.query || args.q);
    const urls = action === 'web_fetch' ? webFetchUrls(args) : [];
    if (urls.length > 1) urls.forEach((u, i) => add(`Page ${i + 1}`, u));
    else add('Page', args.url);
    add('File', args.file_path || args.path || args.video_path || args.image_path);
    add('Instructions', args.prompt || args.question);
  }
  add('Result', activity.publicResult);
  return fields.length || body ? `<div class="tool-activity-inline-detail tool-activity-readable-detail">${fields.length ? `<div class="tool-activity-detail-fields">${fields.join('')}</div>` : ''}${body}</div>` : '';
}

export function renderToolActivityEntry(entry, escapeHtml) {
  const activity = entry?.activity;
  if (!activity) return '';
  const esc = typeof escapeHtml === 'function'
    ? escapeHtml
    : (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const unresolved = !activity.resultAttached && activity.kind === 'operation';
  const archived = entry.archived && unresolved && !activity.pairedSnapshot;
  const liveProgress = unresolved && (activity.action?.startsWith('mcp__') || activity.family === 'command' || activity.action === 'computer_ops');
  const label = archived ? `${titleCase(activity.action)} · No result recorded`
    : String(activityText(activity) || entry.text) + (liveProgress && activity.progress ? ` · ${activity.progress}` : '');
  const toolIconHtml = renderToolActivityIcon(activity.family ? activity : { ...describeTool(activity.action, activity.args || {}), ...activity }, esc);
  // The badge and disclosure must describe the same rows. Markup edits are
  // expanded for readability, so counting the raw one-line replacement here
  // would produce +1/−1 beside a visibly multi-line diff.
  const editDiff = formatDiffForDisplay(editActivityDiff(activity), activity.target);
  const editStats = editDiff ? displayedDiffDelta(editDiff) : toolActivityEditStats(activity);
  const durationMatch = editStats ? label.match(/(\s+·\s+\d+(?:\.\d+)?\s*(?:ms|s))$/i) : null;
  const labelBase = durationMatch ? label.slice(0, -durationMatch[1].length) : label;
  const editStatsHtml = editStats
    ? ` <span class="tool-activity-edit-delta" data-added-lines="${editStats.added}" data-removed-lines="${editStats.removed}"><span class="tool-activity-edit-added" style="color:var(--ok,#4ade80)">+${editStats.added}</span> <span class="tool-activity-edit-removed" style="color:var(--err,#f87171)">−${editStats.removed}</span></span>`
    : '';
  const labelHtml = `${esc(labelBase)}${editStatsHtml}${durationMatch ? esc(durationMatch[1]) : ''}`;
  const state = archived ? 'unknown' : activity.stillRunning && !activity.terminal?.completed ? 'running' : activity.kind === 'result'
    ? (activity.ok === false ? 'failed' : 'succeeded')
    : (activity.resultAttached ? (activity.ok === false ? 'failed' : 'succeeded') : activity.status || 'running');
  const statusLabel = state === 'failed' ? 'Failed' : state === 'succeeded' ? 'Completed' : state === 'preparing' ? 'Preparing' : 'Running';
  const statusIcon = state === 'failed' ? '×' : state === 'unknown' || state === 'succeeded' ? '' : '·';
  const statusIconHtml = statusIcon
    ? `<span class="tool-activity-status-icon" data-status="${esc(state)}" role="img" aria-label="${esc(statusLabel)}">${statusIcon}</span>`
    : '';
  const activityKey = activity.callId || activity.activityId || entry?.id || `${activity.action || 'tool'}_${activity.kind || 'operation'}`;
  const terminal = activity.family === 'command' ? activity.terminal : null;
  const terminalActive = terminal && state !== 'failed' && !terminal.completed && String(terminal.state || '').toLowerCase() !== 'exited';
  const showTerminal = !archived && terminal && ((activity.kind === 'operation' && !activity.resultAttached) || activity.kind === 'result');
  const cachedTerminal = cachedCommandTerminal(terminal?.runId);
  const renderedTerminal = cachedTerminal && cachedTerminal.sequence >= Number(terminal?.sequence || 0)
    ? cachedTerminal : terminal;
  const terminalOutput = String(renderedTerminal?.output || '').trim();
  const terminalDisclosureKey = `terminal:${terminal?.runId || activityKey}`;
  const storedTerminalDisclosure = disclosureState()?.get(terminalDisclosureKey);
  // Mobile: the tool row itself is the disclosure for its terminal. The inner
  // terminal block stays open and is shown/hidden by the row (closed by default).
  const mobileSurface = isMobileToolActivitySurface();
  const terminalOpen = mobileSurface || storedTerminalDisclosure === true || (storedTerminalDisclosure == null && terminalActive);
  const terminalHtml = showTerminal ? `<details class="tool-command-terminal${terminalActive ? ' is-live' : ' is-complete'}" data-tool-disclosure-key="${esc(terminalDisclosureKey)}" data-command-run-id="${esc(terminal.runId || '')}"${terminalOpen ? ' open' : ''}>
    <summary><span>${terminalActive ? 'Live terminal' : 'Terminal output'}</span><em>${terminalActive ? 'streaming' : 'completed'}</em><i aria-hidden="true">›</i></summary>
    <pre data-command-terminal-output="${esc(terminal.runId || '')}" data-terminal-sequence="${esc(renderedTerminal?.sequence || 0)}">${esc(terminalOutput || (terminalActive ? 'Waiting for output…' : 'Open to load output…'))}</pre>
  </details>` : '';
  const skillDetail = skillActivityDetail(activity);
  const readableDetail = readableActivityDetail(activity, esc);
  const inlineDetailKind = skillDetail ? 'skill' : (editDiff ? 'file' : readableDetail ? 'action' : '');
  const inlineDisclosureKey = inlineDetailKind ? `${inlineDetailKind}:${activityKey}` : '';
  const inlineOpen = inlineDisclosureKey && disclosureState()?.get(inlineDisclosureKey) === true;
  const inlineDetailHtml = skillDetail
    ? `<div class="tool-activity-inline-detail tool-activity-skill-detail"><strong>${esc(skillDetail.name)}</strong><span>${esc(skillDetail.description)}</span></div>`
    : editDiff
      ? `<div class="tool-activity-inline-detail tool-activity-file-diff" aria-label="File diff" role="region"><span class="tool-activity-diff-sr">File changes</span>${renderDiffLines(editDiff, esc, activity.target)}</div>`
      : readableDetail;
  const terminalRow = mobileSurface && !!terminalHtml;
  const rowDisclosureKey = inlineDisclosureKey || (terminalRow ? `terminal-row:${activityKey}` : '');
  const rowOpen = inlineDisclosureKey ? inlineOpen : (terminalRow && disclosureState()?.get(rowDisclosureKey) === true);
  if (inlineDetailHtml || terminalRow) {
    return `<details class="tool-activity-wrap tool-activity-disclosure${terminalRow ? ' tool-activity-terminal-row' : ''}" data-activity-key="${esc(activityKey)}" data-activity-status="${esc(state)}"${activity.parallelGroupId ? ` data-parallel-group="${esc(activity.parallelGroupId)}" data-parallel-call="${esc(activity.callId || activityKey)}"` : ''} data-tool-disclosure-key="${esc(rowDisclosureKey)}"${rowOpen ? ' open' : ''}>
  <summary class="tool-activity-entry" data-kind="${esc(activity.kind || 'operation')}" data-status="${esc(state)}">
    <div class="tool-activity-entry-summary">${toolIconHtml}${statusIconHtml}<span class="tool-activity-label">${labelHtml}</span><i class="tool-activity-chevron" aria-hidden="true">›</i></div>
  </summary>
  ${inlineDetailHtml}
  ${terminalHtml}
  </details>`;
  }
  return `<div class="tool-activity-wrap" data-activity-key="${esc(activityKey)}" data-activity-status="${esc(state)}"${activity.parallelGroupId ? ` data-parallel-group="${esc(activity.parallelGroupId)}" data-parallel-call="${esc(activity.callId || activityKey)}"` : ''}>
  <div class="tool-activity-entry" data-kind="${esc(activity.kind || 'operation')}" data-status="${esc(state)}">
    <div class="tool-activity-entry-summary">${toolIconHtml}${statusIconHtml}<span class="tool-activity-label">${labelHtml}</span></div>
  </div>
  ${terminalHtml}
  </div>`;
}

export function appendCommandTerminalChunkToDom(runIdRaw, chunkRaw, sequenceRaw = 0) {
  const runId = String(runIdRaw || '').trim();
  const chunk = cleanTerminalText(chunkRaw);
  if (!runId || !chunk) return;
  const previous = cachedCommandTerminal(runId);
  const sequence = Number(sequenceRaw || 0);
  const alreadyCached = Boolean(sequence && previous && sequence <= previous.sequence);
  const output = alreadyCached ? previous.output : boundTerminalText(`${previous?.output || ''}${chunk}`);
  const nextSequence = alreadyCached ? previous.sequence : (sequence || Number(previous?.sequence || 0) + 1);
  if (!alreadyCached) rememberCommandTerminal(runId, output, nextSequence);
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-command-terminal-output]').forEach((element) => {
    if (String(element.getAttribute('data-command-terminal-output') || '') !== runId) return;
    const previousSequence = Number(element.getAttribute('data-terminal-sequence') || 0);
    if (nextSequence <= previousSequence) return;
    const wasNearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
    element.textContent = output;
    element.setAttribute('data-terminal-sequence', String(nextSequence));
    if (wasNearBottom) element.scrollTop = element.scrollHeight;
  });
}
