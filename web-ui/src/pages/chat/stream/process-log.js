// Process log entries, tool formatting and process panel.
import { escHtml } from '../../../utils.js';
import { normalizeRecoveredTraceEntries, normalizeRecoveredTraceEntry } from '../../../features/chat/runtime/recovered-trace.js';
import { getChatSessionById } from '../session/session-store.js';
import { getSessionStreamState } from './stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';
import { manualTraceClosures, mergeLiveTraceProcessEntries } from './live-trace.js';

function pushProgressLine(line) {
  const txt = String(line || '').trim();
  if (!txt) return;
  window.currentProgressThinkingActive = false;
  window.currentProgressThinkingText = '';
  const last = window.currentProgressLines[window.currentProgressLines.length - 1] || '';
  if (last === txt) return;
  window.currentProgressLines.push(txt);
  if (window.currentProgressLines.length > 8) window.currentProgressLines = window.currentProgressLines.slice(-8);
  if (window.isThinking) renderChatMessages();
}

function appendThinkingProgressChunk(chunk) {
  const text = String(chunk || '');
  if (!text) return;
  const lastIdx = window.currentProgressLines.length - 1;
  const hasActiveThinkingLine = window.currentProgressThinkingActive
    && lastIdx >= 0
    && String(window.currentProgressLines[lastIdx] || '').startsWith('Thinking:');
  const nextText = hasActiveThinkingLine
    ? `${window.currentProgressThinkingText || ''}${text}`
    : text;
  const thinkLine = `Thinking: ${nextText.replace(/\n/g, ' ')}`;

  window.currentProgressThinkingActive = true;
  window.currentProgressThinkingText = nextText;

  if (hasActiveThinkingLine) {
    window.currentProgressLines[lastIdx] = thinkLine;
  } else {
    window.currentProgressLines.push(thinkLine);
    if (window.currentProgressLines.length > 8) window.currentProgressLines = window.currentProgressLines.slice(-8);
  }

  if (window.isThinking) renderChatMessages();
}

// ---- Process log ----
function truncateToolLogValue(value, max = 140) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function firstToolArg(args, keys, max = 140) {
  const obj = args && typeof args === 'object' ? args : {};
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const joined = value.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 3).join(' | ');
      if (joined) return truncateToolLogValue(joined, max);
      continue;
    }
    const text = truncateToolLogValue(value, max);
    if (text) return text;
  }
  return '';
}

function titleCaseToolName(action) {
  return String(action || 'tool')
    .replace(/^(browser|desktop|creative|memory|source|webui|web|team|agent|background|bg)_/i, '')
    .split('_')
    .filter(Boolean)
    .map((part) => part ? `${part[0].toUpperCase()}${part.slice(1)}` : '')
    .join(' ') || 'Tool';
}

function toolSubject(args) {
  return firstToolArg(args, [
    'path', 'file', 'filename', 'filepath', 'target_path', 'source_path', 'dest_path', 'directory', 'dir',
    'url', 'query', 'q', 'pattern', 'name', 'id', 'skill_id', 'agent_id', 'team_id', 'model', 'provider',
  ]);
}

function coordSuffix(args) {
  const obj = args && typeof args === 'object' ? args : {};
  const x = Number(obj.x);
  const y = Number(obj.y);
  return Number.isFinite(x) && Number.isFinite(y) ? ` (${Math.round(x)}, ${Math.round(y)})` : '';
}

function quotedTextSuffix(args) {
  const text = firstToolArg(args, ['text', 'value', 'content', 'message'], 90);
  return text ? ` ("${text}")` : '';
}

function formatPlanStepResultForLog(streamState, ok) {
  const completedIndex = Number(streamState?.lastCompletedDeclaredPlanIndex ?? -1);
  const progress = streamState?.runtimeProgressState || {};
  const items = Array.isArray(progress.items) ? progress.items : [];
  const completedNumber = completedIndex >= 0 ? completedIndex + 1 : '';
  const nextIndex = Number(progress.activeIndex);
  const nextItem = Number.isFinite(nextIndex) && nextIndex >= 0 ? items[nextIndex] : null;
  const nextText = String(nextItem?.text || '').trim();
  if (!ok) return completedNumber ? `Plan Step ${completedNumber} Failed` : 'Plan Step Failed';
  return `${completedNumber ? `Plan Step ${completedNumber}` : 'Plan Step'} Complete${nextText ? ` - Next: ${truncateToolLogValue(nextText, 120)}` : ''}`;
}

export function formatToolCallForLog(actionRaw, args, streamState) {
  const action = String(actionRaw || '').trim();
  const t = action.toLowerCase();
  const subject = toolSubject(args);
  const withSubject = (base, label = subject) => label ? `${base}: ${label}` : base;
  const withParens = (base, label = subject) => label ? `${base} (${label})` : base;
  const modelProvider = [firstToolArg(args, ['model']), firstToolArg(args, ['provider', 'providerId'])].filter(Boolean).join(' / ');
  const command = firstToolArg(args, ['command', 'cmd', 'script'], 180);
  const runningCommand = command ? `Running command · ${command}` : 'Running command';

  const exact = {
    declare_plan: 'Declaring Plan...',
    complete_plan_step: 'Completing Plan Step...',
    step_complete: 'Completing Step...',
    bg_plan_declare: 'Declaring Background Plan...',
    bg_plan_advance: 'Advancing Background Plan...',
    request_tool_category: withSubject('Requesting Tool Category', firstToolArg(args, ['category', 'tool_category', 'name', 'id'])),
    business_context_mode: withSubject('Switching Business Context', firstToolArg(args, ['mode', 'context', 'profile'])),
    switch_model: withParens('Switching Model...', modelProvider),
    write_note: 'Writing Note...',
    memory_search: withSubject('Searching Memory', firstToolArg(args, ['query', 'q', 'text'])),
    memory_read_record: withSubject('Reading Memory Record', firstToolArg(args, ['id', 'record_id'])),
    memory_search_project: withSubject('Searching Project Memory', firstToolArg(args, ['query', 'q'])),
    memory_search_timeline: withSubject('Searching Memory Timeline', firstToolArg(args, ['query', 'q'])),
    memory_get_related: withSubject('Finding Related Memory', firstToolArg(args, ['id', 'record_id', 'query'])),
    memory_graph_snapshot: 'Snapshotting Memory Graph...',
    web_search: withSubject('Searching the Web', firstToolArg(args, ['query', 'q'])),
    web_fetch: withSubject('Fetching URL', firstToolArg(args, ['url'])),
    workspace_run: runningCommand,
    run_command: runningCommand,
    terminal: runningCommand,
    shell: runningCommand,
    shell_command: runningCommand,
    terminal_run: runningCommand,
    start_process: runningCommand,
    skill_list: 'Searching Skills...',
    skill_read: withSubject('Reading Skill', firstToolArg(args, ['id', 'skill_id', 'name'])),
    skill_resource_list: withSubject('Listing Skill Resources', firstToolArg(args, ['id', 'skill_id', 'name'])),
    skill_resource_read: withSubject('Reading Skill Resource', firstToolArg(args, ['path', 'resource', 'resource_path'])),
    voice_skill_lookup: 'Searching Skills...',
    voice_skill_read: withSubject('Reading Skill', firstToolArg(args, ['id', 'skill_id', 'name'])),
    voice_skill_resource_read: withSubject('Reading Skill Resource', firstToolArg(args, ['path', 'resource', 'resource_path'])),
    skill_create: withSubject('Creating Skill', firstToolArg(args, ['name', 'id'])),
    grep_file: withSubject('Grep File', [firstToolArg(args, ['path', 'file']), firstToolArg(args, ['pattern', 'query'])].filter(Boolean).join(' | ')),
    grep_files: withSubject('Grep Files', [firstToolArg(args, ['path', 'directory', 'dir']), firstToolArg(args, ['pattern', 'query'])].filter(Boolean).join(' | ')),
    search_files: withParens('Searching Files...', firstToolArg(args, ['pattern', 'query', 'q'])),
    list_directory: withSubject('Listing Available Directories', firstToolArg(args, ['path', 'directory', 'dir']) || '.'),
    list_files: withSubject('Listing Files', firstToolArg(args, ['path', 'directory', 'dir']) || '.'),
    read_file: withSubject('Reading File'),
    file_stats: withSubject('Checking File Stats'),
    apply_patch: 'Applying Patch...',
    replace_lines: withParens('Replacing Lines', [firstToolArg(args, ['path', 'file']), firstToolArg(args, ['start_line', 'start']), firstToolArg(args, ['end_line', 'end'])].filter(Boolean).join(' | ')),
    insert_after: withParens('Inserting After Line', [firstToolArg(args, ['path', 'file']), firstToolArg(args, ['line', 'after_line'])].filter(Boolean).join(' | ')),
    delete_lines: withParens('Deleting Lines', [firstToolArg(args, ['path', 'file']), firstToolArg(args, ['start_line', 'start']), firstToolArg(args, ['end_line', 'end'])].filter(Boolean).join(' | ')),
    find_replace: withParens('Replacing Text', firstToolArg(args, ['path', 'file'])),
    background_spawn: withParens('Spawning Background Agent', firstToolArg(args, ['task', 'prompt', 'message'], 180)),
    background_status: withSubject('Checking Background Agent', firstToolArg(args, ['background_id', 'id'])),
    background_progress: withSubject('Checking Background Agent Progress', firstToolArg(args, ['background_id', 'id'])),
    background_join: withSubject('Joining Background Agent', firstToolArg(args, ['background_id', 'id'])),
    ask_team_coordinator: 'Talking to Team Coordinator...',
    dispatch_team_agent: withParens('Dispatching Team Agent', firstToolArg(args, ['task', 'prompt', 'message'], 180)),
    request_team_member_turn: withParens('Requesting Team Member Turn', firstToolArg(args, ['task', 'prompt', 'message'], 180)),
    dispatch_to_agent: withParens('Dispatching Agent', firstToolArg(args, ['task', 'prompt', 'message'], 180)),
    get_agent_result: withSubject('Getting Agent Result', firstToolArg(args, ['task_id', 'id'])),
    post_to_team_chat: withParens('Posting to Team Chat', firstToolArg(args, ['message', 'content'], 160)),
    message_main_agent: withParens('Messaging Main Agent', firstToolArg(args, ['message', 'content'], 160)),
    reply_to_team: withParens('Replying to Team', firstToolArg(args, ['message', 'content'], 160)),
    talk_to_subagent: withParens('Talking to Subagent', firstToolArg(args, ['message', 'content', 'task'], 160)),
    message_subagent: withParens('Messaging Subagent', firstToolArg(args, ['message', 'content', 'task'], 160)),
    talk_to_manager: withParens('Talking to Manager', firstToolArg(args, ['message', 'content'], 160)),
    talk_to_teammate: withParens('Talking to Teammate', firstToolArg(args, ['message', 'content'], 160)),
    manage_team_goal: withSubject('Managing Team Goal', firstToolArg(args, ['action', 'goal', 'team_id'])),
    team_manage: withSubject('Managing Team', firstToolArg(args, ['action', 'team_id', 'name'])),
    present_file: withSubject('Presenting File'),
    generate_image: withParens('Generating Image', firstToolArg(args, ['prompt'], 180)),
    download_url: withSubject('Downloading URL', firstToolArg(args, ['url'])),
    download_media: withSubject('Downloading Media', firstToolArg(args, ['url'])),
    analyze_image: withSubject('Analyzing Image'),
    analyze_video: withSubject('Analyzing Video'),
    upload_image: withSubject('Uploading Image'),
    fetch_image: withSubject('Fetching Image', firstToolArg(args, ['url', 'path'])),
    view_connections: 'Viewing Connections...',
    gateway_restart: 'Restarting Gateway...',
    time_now: 'Checking Time...',
    task_control: withSubject('Managing Task', firstToolArg(args, ['action', 'task_id', 'id'])),
  };
  if (exact[t]) return exact[t];

  if (t.startsWith('browser_')) {
    const name = t.slice('browser_'.length);
    if (name === 'open') return withSubject('Opening Browser - URL', firstToolArg(args, ['url']));
    if (name === 'click') return `Clicking...${coordSuffix(args)}`;
    if (name === 'press_key') return withSubject('Pressed', firstToolArg(args, ['key', 'keys']));
    if (name === 'type' || name === 'type_raw' || name === 'fill') return `Typing...${quotedTextSuffix(args)}`;
    if (name === 'snapshot') return 'Snapshotting Browser...';
    if (name === 'scroll') return `Scrolling Browser...${coordSuffix(args)}`;
    if (name === 'wait') return withParens('Waiting in Browser', firstToolArg(args, ['ms', 'milliseconds', 'seconds']));
    if (name === 'run_js') return 'Running Browser JavaScript...';
    return withParens(`${titleCaseToolName(action)} Browser`, subject);
  }

  if (t.startsWith('desktop_')) {
    const name = t.slice('desktop_'.length);
    if (name === 'find_window') return withParens('Finding Desktop Window...', firstToolArg(args, ['name', 'title', 'window', 'query']));
    if (name === 'focus_window') return withParens('Focusing Desktop Window...', firstToolArg(args, ['name', 'title', 'window']));
    if (name === 'screenshot' || name === 'window_screenshot') return 'Screenshotting Desktop...';
    if (name === 'click') return `Clicking...${coordSuffix(args)}`;
    if (name === 'press_key') return withSubject('Pressed', firstToolArg(args, ['key', 'keys']));
    if (name === 'type' || name === 'type_raw') return `Typing...${quotedTextSuffix(args)}`;
    if (name === 'scroll') return `Scrolling Desktop...${coordSuffix(args)}`;
    if (name === 'drag') return 'Dragging Desktop Pointer...';
    if (name === 'launch_app') return withSubject('Launching App', firstToolArg(args, ['app', 'name', 'query']));
    if (name === 'close_app') return withSubject('Closing App', firstToolArg(args, ['app', 'name', 'title']));
    return withParens(`${titleCaseToolName(action)} Desktop`, subject);
  }

  if (t.startsWith('creative_') || t.startsWith('image_') || t.startsWith('video_')) {
    const family = t.startsWith('video_') ? 'Video' : t.startsWith('image_') ? 'Image' : 'Creative';
    return withParens(`${titleCaseToolName(action)} ${family}`, subject);
  }

  if (t.includes('source') || t.startsWith('src_') || t.startsWith('prom_')) {
    if (t.includes('grep')) return withSubject('Grep Source', [firstToolArg(args, ['path', 'file']), firstToolArg(args, ['pattern', 'query'])].filter(Boolean).join(' | '));
    if (t.includes('list')) return withSubject('Listing Source', firstToolArg(args, ['path', 'directory', 'dir']) || '.');
    if (t.includes('stats')) return withSubject('Checking Source Stats');
    if (t.includes('write')) return withSubject('Writing Source');
    return withSubject('Reading Source');
  }

  if (t.startsWith('memory_')) return withSubject(`${titleCaseToolName(action)} Memory`, subject);
  if (t.startsWith('agent_')) return withSubject(`${titleCaseToolName(action)} Agent`, subject);
  if (t.startsWith('vercel_')) return withSubject(`${titleCaseToolName(action)} Vercel`, subject);
  if (t.startsWith('mcp_')) return withSubject(`${titleCaseToolName(action)} MCP`, subject);
  if (t.startsWith('webhook_')) return withSubject(`${titleCaseToolName(action)} Webhook`, subject);
  if (t.startsWith('schedule_') || t === 'timer') return withSubject(`${titleCaseToolName(action)} Schedule`, subject);
  return withParens(titleCaseToolName(action), subject);
}

export function formatToolProgressForLog(action, message) {
  const friendly = formatToolCallForLog(action, {}, null).replace(/\.\.\.$/, '');
  return `${friendly}: ${message}`;
}

function compactSkillReadResult(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n').map(s => s.trim()).filter(Boolean);
  const title = lines[0] || 'Skill loaded.';
  const descLine = lines.find(l => /^description:/i.test(l));
  if (!descLine) return title;
  const desc = descLine.replace(/^description:\s*/i, '').trim();
  const truncated = desc.length > 180 ? desc.slice(0, 177) + '...' : desc;
  return `${title}\nDescription: ${truncated}`;
}

export function formatToolResultForLog(action, text, ok, streamState, args = {}) {
  const t = String(action || '').trim().toLowerCase();
  if (/^(?:workspace_run|run_command|terminal|shell|shell_command|terminal_run|start_process)$/.test(t)) {
    const command = firstToolArg(args, ['command', 'cmd', 'script'], 180);
    const label = ok ? 'Ran command' : 'Command failed';
    return `${label}${command ? ` · ${command}` : ''} => ${text || '(no output)'}`;
  }
  if (t === 'complete_plan_step' || t === 'step_complete' || t === 'bg_plan_advance') {
    return `${formatPlanStepResultForLog(streamState, ok)} => ${text || (ok ? 'Done' : 'Failed')}`;
  }
  if (t === 'skill_read') {
    const friendly = formatToolCallForLog(action, {}, streamState).replace(/\.\.\.$/, '');
    const compact = compactSkillReadResult(text);
    return `${friendly || 'Tool'} ${ok ? 'complete' : 'failed'} => ${compact}`;
  }
  const friendly = formatToolCallForLog(action, {}, streamState).replace(/\.\.\.$/, '');
  return `${friendly || 'Tool'} ${ok ? 'complete' : 'failed'} => ${text || '(no output)'}`;
}

export function formatForwardedToolMessageForLog(message) {
  const raw = String(message || '').trim();
  if (!raw) return '';
  const match = raw.match(/^([a-z][a-z0-9_]*)(?:\s+(.+))?$/i);
  if (!match) return raw;
  const action = match[1];
  const tail = String(match[2] || '').trim();
  if (!action.includes('_')) return raw;
  const friendly = formatToolCallForLog(action, {}, null);
  return tail ? `${friendly} ${tail}` : friendly;
}

export function ensureOpenProcessPanelSet() {
  if (!(window.openProcessLogPanels instanceof Set)) window.openProcessLogPanels = new Set();
  return window.openProcessLogPanels;
}

function processPanelHash(value) {
  const text = String(value || '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function processPanelIdForMessage(msg) {
  // Must stay stable across streaming re-renders, so do NOT include mutating
  // fields like content/toolLog — otherwise the panel id changes every tick and
  // the open-state set never matches, snapping the panel closed repeatedly.
  const stable = [
    msg?.timestamp || '',
    msg?.channel || '',
    msg?.channelLabel || '',
    msg?.role || '',
  ].join('|');
  return `proc_msg_${processPanelHash(stable)}`;
}

function renderProcessPill(entries, panelId) {
  const id = panelId || ('proc_' + Math.random().toString(36).slice(2));
  const open = ensureOpenProcessPanelSet().has(id);
  return `
    <div style="margin-top:8px">
      <button class="process-pill-btn" onclick="togglePL('${id}')">Process</button>
      <div id="${id}" style="display:${open ? 'block' : 'none'};margin-top:8px;border:1px solid var(--line);border-radius:10px;background:var(--panel-2);padding:8px;max-height:220px;overflow:auto;font-size:11px;line-height:1.6">
        ${formatProcessLines(entries)}
      </div>
    </div>
  `;
}

function parsePersistedToolLogEntries(toolLog, msg) {
  const raw = String(toolLog || '').trim();
  if (!raw || !/^--- tool call \d+ ---/m.test(raw)) return [];
  const ts = msg?.timestamp ? new Date(Number(msg.timestamp)).toLocaleTimeString() : '';
  const blocks = raw
    .split(/(?=^--- tool call \d+ ---$)/m)
    .map((block) => block.trim())
    .filter(Boolean);
  const entries = [];
  for (const block of blocks) {
    const name = (block.match(/^name:\s*(.+)$/m)?.[1] || '').trim();
    if (!name) continue;
    const status = (block.match(/^status:\s*(.+)$/m)?.[1] || '').trim().toLowerCase();
    const argsMatch = block.match(/^args:\s*\n([\s\S]*?)\nresult:\s*\n([\s\S]*)$/m);
    const argsText = argsMatch ? argsMatch[1].trim() : '';
    const resultText = argsMatch ? argsMatch[2].trim() : '';
    let args = {};
    if (argsText) {
      try {
        args = JSON.parse(argsText);
      } catch {
        args = {};
      }
    }
    const ok = status !== 'error';
    const extra = { source: 'toolLog', toolName: name, args };
    entries.push({
      ts,
      type: name.startsWith('skill_') ? 'skill' : 'tool',
      actor: 'Prom',
      content: formatToolCallForLog(name, args, null),
      extra,
    });
    entries.push({
      ts,
      type: ok ? 'result' : 'error',
      actor: 'Prom',
      content: formatToolResultForLog(name, resultText, ok, null, args),
      extra,
    });
  }
  return entries;
}

function isInternalRestartProcessEntry(entry) {
  const packetType = String(entry?.extra?.packetType || '').trim();
  return packetType === 'hot_restart_context'
    || packetType === 'restart_context_packet'
    || packetType === 'runtime_recovery_context';
}

export function isHiddenRuntimeProcessEntry(entry) {
  if (isInternalRestartProcessEntry(entry)) return true;
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  // Plan progress has its own progress UI. Never treat recovered checkpoint
  // state as an ordinary tool row inside the chat trace.
  return String(extra.source || '').toLowerCase() === 'runtime_checkpoint'
    && String(extra.event || '').toLowerCase() === 'progress_state';
}

export function processEntriesForMessage(msg) {
  if (Array.isArray(msg?.processEntries) && msg.processEntries.length) {
    return normalizeRecoveredTraceEntries(msg.processEntries)
      .filter((entry) => !isHiddenRuntimeProcessEntry(entry))
      .map(normalizeProcessEntryForRender)
      .filter(Boolean);
  }
  const toolLog = String(msg?.toolLog || '').trim();
  if (!toolLog) return [];
  const parsedToolLog = parsePersistedToolLogEntries(toolLog, msg);
  if (parsedToolLog.length) return parsedToolLog.map(normalizeProcessEntryForRender).filter(Boolean);
  const ts = msg?.timestamp ? new Date(Number(msg.timestamp)).toLocaleTimeString() : '';
  return [{
    ts,
    type: 'info',
    actor: 'Prom',
    content: toolLog,
    extra: { source: 'toolLog' },
  }];
}

function renderMessageProcessPill(msg) {
  const entries = processEntriesForMessage(msg);
  return entries.length ? renderProcessPill(entries, processPanelIdForMessage(msg)) : '';
}

function processEntryKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return [
    String(entry.ts || entry.timestamp || ''),
    String(entry.type || ''),
    String(entry.actor || entry.extra?.actor || ''),
    String(entry.content || '').slice(0, 500),
  ].join('|');
}

export function mergeProcessEntryLists(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const raw of Array.isArray(list) ? list : []) {
      const entry = normalizeProcessEntryForRender(raw);
      if (!entry) continue;
      const key = processEntryKey(entry);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(entry);
    }
  }
  return out.slice(-500);
}

function normalizeProcessActor(rawActor, type, content, extra) {
  const explicit = String(rawActor || extra?.actor || '').trim();
  if (explicit) {
    if (/background\s*agent/i.test(explicit)) return 'Background Agent';
    if (/background\s*task/i.test(explicit)) return 'Background Task';
    if (/prom/i.test(explicit)) return 'Prom';
  }
  const lower = `${String(type || '').toLowerCase()} ${String(content || '').toLowerCase()}`;
  if (/background_(spawn|status|progress|join)|background agent|\bbg_[a-z0-9-]+/.test(lower)) return 'Background Agent';
  if (/background task|\btask_[a-z0-9-]+/.test(lower)) return 'Background Task';
  return 'Prom';
}

export function normalizeProcessEntryForRender(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const normalized = normalizeRecoveredTraceEntry(entry);
  if (!normalized || typeof normalized !== 'object') return null;
  const extra = normalized.extra && typeof normalized.extra === 'object' ? normalized.extra : null;
  if (extra?.source === 'direct_response') return null;
  const type = String(normalized.type || 'info').toLowerCase();
  let content = String(normalized.content ?? normalized.text ?? normalized.message ?? '').trim();
  const toolName = String(extra?.toolName || normalized.toolName || normalized.action || '').trim();
  if (!content && type === 'tool' && toolName) {
    let args = '';
    try {
      args = extra?.args ? JSON.stringify(extra.args) : '';
    } catch {
      args = '';
    }
    content = args && args !== '{}' ? `${toolName} ${args}` : toolName;
  }
  if (!content && (type === 'result' || type === 'error') && toolName) {
    content = type === 'error' ? `${toolName} failed` : `${toolName} complete`;
  }
  if (!content && ['tool', 'result', 'error', 'info'].includes(type)) return null;
  return {
    ...normalized,
    ts: normalized.ts || normalized.time || normalized.timestamp || '',
    type,
    content,
    extra,
  };
}

export function formatProcessLines(entries) {
  const cleanEntries = (Array.isArray(entries) ? entries : []).map(normalizeProcessEntryForRender).filter(Boolean);
  if (cleanEntries.length === 0) return '<div style="color:var(--muted)">No process details.</div>';
  const TYPE_COLORS = {
    user: 'var(--text)', think: '#388bfd', tool: '#e3b341',
    result: '#bc8cff', error: 'var(--red)', final: '#56d364',
    warn: 'var(--yellow)', step: '#56d364', info: '#79c0ff',
    split: 'var(--accent2)', synth: 'var(--accent2)',
  };
  return cleanEntries.map(e => {
    const rawType = String(e.type || 'info');
    const actorLabel = normalizeProcessActor(e.actor, rawType, e.content, e.extra);
    const typeLabel = escHtml(rawType).toUpperCase();
    const typeColor = TYPE_COLORS[rawType] || 'var(--muted)';
    const content = escHtml(String(e.content || ''));
    return `<div style="margin-bottom:4px;white-space:pre-wrap"><span style="color:var(--muted)">[${escHtml(String(e.ts || ''))}]</span> <span style="color:#8b949e;font-weight:600">[${escHtml(actorLabel)}]</span> <span style="color:${typeColor};font-weight:600">${typeLabel}</span> ${content}</div>`;
  }).join('');
}

function toggleCurrentProcess() {
  const panel = document.getElementById('current-turn-process');
  if (!panel) return;
  const open = panel.style.display !== 'none';
  const nextOpen = !open;
  const sid = window.activeChatSessionId || window.streamingSessionId || '';
  const st = getSessionStreamState(sid);
  if (st) st.currentTurnProcessOpen = nextOpen;
  window.currentTurnProcessOpen = nextOpen;
  panel.style.display = open ? 'none' : 'block';
  if (nextOpen) {
    const sess = getChatSessionById(sid);
    const startIndex = Number.isFinite(Number(st?.currentTurnStartIndex))
      ? Number(st.currentTurnStartIndex)
      : (Number.isFinite(Number(window.currentTurnStartIndex)) ? Number(window.currentTurnStartIndex) : -1);
    const processLog = Array.isArray(sess?.processLog) ? sess.processLog : window.processLogEntries;
    const liveTrace = Array.isArray(st?.liveTraceEntries) ? st.liveTraceEntries : [];
    const turnEntries = startIndex >= 0 ? mergeLiveTraceProcessEntries(liveTrace, processLog.slice(startIndex)) : mergeLiveTraceProcessEntries(liveTrace, []);
    panel.innerHTML = formatProcessLines(turnEntries);
  }
}

function isNearBottom(el, threshold = 40) {
  if (!el) return true;
  return (el.scrollHeight - (el.scrollTop + el.clientHeight)) <= threshold;
}

function setupProcessAndRightScrollTracking() {
  const processEl = document.getElementById('process-log');
  if (processEl && !processEl.dataset.scrollBound) {
    processEl.dataset.scrollBound = '1';
    processEl.addEventListener('scroll', () => {
      window.processLogAutoFollow = isNearBottom(processEl, 36);
    });
  }

  const rightEl = document.getElementById('right-panel');
  if (rightEl && !rightEl.dataset.scrollBound) {
    rightEl.dataset.scrollBound = '1';
    rightEl.addEventListener('scroll', () => {
      window.rightColumnAutoFollow = isNearBottom(rightEl, 28);
    });
  }
}

export function maybeAutoScrollRightColumn(force = false) {
  const rightEl = document.getElementById('right-panel');
  if (!rightEl) return;
  if (force || window.rightColumnAutoFollow || window.isThinking) {
    rightEl.scrollTop = rightEl.scrollHeight;
  }
}

export function updateHeartbeatUI() {
  // Heartbeat indicators are logged in Process Log; progress card now handles plan state.
}

export function renderProcessLog() {
  const el = document.getElementById('process-log');
  if (!el) return;
  setupProcessAndRightScrollTracking();
  // The Sources panel replaced this log; its container is kept, hidden, for old
  // callers. Rebuilding up to 500 rows per tool event there was a third of the
  // page's DOM and never on screen. The data stays in window.processLogEntries.
  if (el.closest('[hidden]')) {
    if (el.firstChild) el.textContent = '';
    return;
  }
  const shouldFollow = window.processLogAutoFollow || window.isThinking;

  if (window.processLogEntries.length === 0) {
    el.innerHTML = '<div style="color:var(--muted);text-align:center;padding:20px 0;opacity:0.5">Waiting for activity...</div>';
    if (shouldFollow) el.scrollTop = el.scrollHeight;
    return;
  }

  const cleanEntries = window.processLogEntries.map(normalizeProcessEntryForRender).filter(Boolean);
  if (cleanEntries.length !== window.processLogEntries.length) {
    window.processLogEntries.splice(0, window.processLogEntries.length, ...cleanEntries);
  }
  if (cleanEntries.length === 0) {
    el.innerHTML = '<div style="color:var(--muted);text-align:center;padding:20px 0;opacity:0.5">Waiting for activity...</div>';
    if (shouldFollow) el.scrollTop = el.scrollHeight;
    return;
  }

  el.innerHTML = cleanEntries.map((e,i) => {
    const actorLabel = normalizeProcessActor(e.actor, e.type, e.content, e.extra);
    const actorChip = `<span style="color:#8b949e;font-weight:600">[${escHtml(actorLabel)}]</span>`;
    let icon, color, label, labelColor;
    switch(e.type) {
      case 'user':    icon='&#x1f464;'; color='var(--accent2)'; labelColor='var(--text)';     label='USER';   break;
      case 'think':   icon='&#x1f9e0;'; color='#388bfd';        labelColor='#388bfd';         label='THINK';  break;
      case 'tool':    icon='&#x1f528;'; color='#e3b341';        labelColor='#e3b341';         label='TOOL';   break;
      case 'result':  icon='&#x2713;';  color='#bc8cff';        labelColor='#bc8cff';         label='OK';     break;
      case 'error':   icon='&#x2717;';  color='var(--red)';     labelColor='var(--red)';      label='FAIL';   break;
      case 'final':   icon='&#x2713;';  color='#56d364';        labelColor='#56d364';         label='FINAL';  break;
      case 'warn':    icon='&#x26a0;';  color='var(--yellow)';  labelColor='var(--yellow)';   label='WARN';   break;
      case 'step':    icon='&#x25b8;';  color='#56d364';        labelColor='#56d364';         label='STEP';   break;
      case 'split':   icon='&#x2922;';  color='var(--accent2)'; labelColor='var(--accent2)';  label='SPLIT';  break;
      case 'synth':   icon='&#x2605;';  color='var(--accent2)'; labelColor='var(--accent2)';  label='SYNTH';  break;
      case 'skill':   icon='&#x1f9e9;'; color='#31b884';        labelColor='#31b884';         label='SKILL';  break;
      case 'info':    icon='&#xb7;';    color='#79c0ff';        labelColor='#79c0ff';         label='INFO';   break;
      default:        icon='&#xb7;';    color='var(--muted)';   labelColor='var(--muted)';    label=e.type;   break;
    }

    // Think entries: show full content in a scrollable block
    if (e.type === 'think' && e.content && e.content.length > 60) {
      const id = 'pl_' + Math.random().toString(36).slice(2,8);
      const preview = e.content.slice(0, 80).replace(/\n/g,' ');
      return `
        <div style="margin-bottom:4px">
          <span style="color:var(--muted);font-size:10px">${e.ts}</span>
          <span style="color:${color};margin:0 6px">${icon} ${actorChip} <span style="color:${labelColor}">${label}</span></span>
          <span style="color:var(--muted);cursor:pointer;text-decoration:underline;font-size:10px" onclick="togglePL('${id}')">${escHtml(preview)}…</span>
        </div>
        <div id="${id}" style="display:none;background:var(--bg3);border:1px solid var(--border);border-radius:4px;padding:8px;margin-bottom:6px;white-space:pre-wrap;color:var(--muted);font-size:10px;max-height:200px;overflow-y:auto;font-style:italic">${escHtml(e.content)}</div>
      `;
    }

    // Tool result entries: collapsible if long
    if (e.type === 'result' && e.content && e.content.length > 120) {
      const id = 'pl_' + Math.random().toString(36).slice(2,8);
      const preview = e.content.slice(0, 100).replace(/\n/g,' ');
      return `
        <div style="margin-bottom:4px">
          <span style="color:var(--muted);font-size:10px">${e.ts}</span>
          <span style="color:${color};margin:0 6px">${icon} ${actorChip} <span style="color:${labelColor}">${label}</span></span>
          <span style="color:${color};cursor:pointer;font-size:10px" onclick="togglePL('${id}')">${escHtml(preview)}… <span style="opacity:0.5">[expand]</span></span>
        </div>
        <div id="${id}" style="display:none;background:var(--bg3);border:1px solid var(--border);border-radius:4px;padding:8px;margin-bottom:6px;white-space:pre-wrap;color:var(--text);font-size:10px;max-height:300px;overflow-y:auto">${escHtml(e.content)}</div>
      `;
    }

    // Memory suggestion: show approve/reject buttons
    if (e.type === 'memory') {
      const id = 'pl_mem_' + i;
      const suggest = e.extra || {};
      return `
        <div style="margin-bottom:6px">
          <span style="color:var(--muted);font-size:10px">${e.ts}</span>
          <span style="color:${color};margin:0 6px">${icon} ${actorChip} <span style="color:${labelColor}">${label}</span></span>
          <span style="color:var(--text);">${escHtml(String(e.content || ''))}</span>
          <div style="margin-top:6px">
            <button class="btn btn-sm" onclick="confirmMemory(${i})">Approve</button>
            <button class="btn btn-sm" style="margin-left:6px" onclick="rejectMemory(${i})">Reject</button>
          </div>
        </div>
      `;
    }

    // If an 'extra' object/array was provided, show a details toggle
    if (e.extra) {
      const id = 'pl_extra_' + i;
      const pretty = escHtml(JSON.stringify(e.extra, null, 2));
      return `
        <div style="margin-bottom:3px">
          <span style="color:var(--muted);font-size:10px">${e.ts}</span>
          <span style="color:${color}">${icon} ${actorChip} <span style="color:${labelColor}">${label}</span></span>
          <span style="color:var(--text);margin-left:8px">${escHtml(String(e.content || ''))}</span>
          <span style="color:var(--muted);cursor:pointer;margin-left:8px;font-size:10px" onclick="togglePL('${id}')">[details]</span>
        </div>
        <pre id="${id}" style="display:none;background:var(--bg3);border:1px solid var(--border);border-radius:4px;padding:8px;margin-bottom:6px;color:var(--muted);font-size:11px;max-height:300px;overflow:auto">${pretty}</pre>
      `;
    }

    return `<div style="margin-bottom:3px"><span style="color:var(--muted);font-size:10px">${e.ts}</span> <span style="color:${color}">${icon} ${actorChip} <span style="color:${labelColor}">${label}</span></span>  <span style="color:var(--text)">${escHtml(String(e.content || ''))}</span></div>`;
  }).join('');

  if (shouldFollow) el.scrollTop = el.scrollHeight;
}

function togglePL(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const set = ensureOpenProcessPanelSet();
  const shouldOpen = el.style.display === 'none';
  el.style.display = shouldOpen ? 'block' : 'none';
  if (shouldOpen) set.add(id);
  else set.delete(id);
}

function toggleTraceDrawer(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const set = ensureOpenProcessPanelSet();
  const shouldOpen = !el.classList.contains('open');
  el.classList.toggle('open', shouldOpen);
  if (shouldOpen) set.add(id);
  else set.delete(id);
  if (shouldOpen) manualTraceClosures.delete(id);
  else if (document.documentElement.dataset.chatActivity === 'expanded') {
    if (manualTraceClosures.size >= 500) manualTraceClosures.delete(manualTraceClosures.values().next().value);
    manualTraceClosures.add(id);
  }
  const btn = Array.from(document.querySelectorAll('.assistant-work-timer--expandable'))
    .find((candidate) => candidate.getAttribute('aria-controls') === id);
  if (btn) {
    btn.classList.toggle('expanded', shouldOpen);
    btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  }
}

function openProcessLogFile() {
  // Call server endpoint to open the process log file
  if (window.activeTaskId) {
    fetch(`/api/open-file?task=${encodeURIComponent(window.activeTaskId)}&type=process`)
      .catch(err => console.error('Unable to open process log:', err));
  }
}
window.pushProgressLine = pushProgressLine;
window.renderProcessPill = renderProcessPill;
window.formatProcessLines = formatProcessLines;
window.toggleCurrentProcess = toggleCurrentProcess;
window.toggleTraceDrawer = toggleTraceDrawer;
window.isNearBottom = isNearBottom;
window.setupProcessAndRightScrollTracking = setupProcessAndRightScrollTracking;
window.maybeAutoScrollRightColumn = maybeAutoScrollRightColumn;
window.updateHeartbeatUI = updateHeartbeatUI;
window.renderProcessLog = renderProcessLog;
window.togglePL = togglePL;
window.openProcessLogFile = openProcessLogFile;
