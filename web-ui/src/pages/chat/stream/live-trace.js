// Live and completed tool trace: entries, grouping, labels and markup.
import {
  foldMobileReasoningSummaryGroups, isMobileReasoningSummaryEntry, mobileReasoningSummaryKey, mobileReasoningSummaryTitle,
} from '../../../mobile/mobile-reasoning-summary-fold.js';
import {
  liveTraceSummaryKey, desktopTraceProgressSummary as formatDesktopTraceProgressSummary,
} from '../../../features/chat/trace-summary-presentation.js';
import { escHtml, renderMd, renderThinkingState } from '../../../utils.js';
import {
  coalesceToolActivityEntries, renderToolActivityIcon, renderToolActivityEntry, toolActivitySummary,
} from '../../../features/chat/optional/tool-activity-runtime.js';
import { waitCountdownHtml } from '../../../features/chat/tool-wait-countdown.js';
import { normalizeRecoveredTraceEntries } from '../../../features/chat/runtime/recovered-trace.js';
import { chatProgressVisibility } from '../../../features/chat/trace-visibility.js';
import { encodeInlineJsString } from '../shared.js';
import { agentSpawnFromEntry } from '../../../features/chat/core/background-agent-spawn.js';
import { renderAgentRow } from '../background-agents/agent-rows.js';
import { getChatSessionById, isAssistantLikeMessage, persistSession } from '../session/session-store.js';
import { renderChatMessages } from '../messages/timeline.js';
import {
  ensureOpenProcessPanelSet, isHiddenRuntimeProcessEntry, normalizeProcessEntryForRender, processEntriesForMessage,
  processPanelIdForMessage,
} from './process-log.js';

export function isRenderableLiveTraceImageSource(value) {
  const source = String(value || '').trim();
  return /^data:image\//i.test(source)
    || /^\/api\/canvas\/inline\?path=/i.test(source)
    || /^\/api\/canvas\/generated-image-preview\?cache=/i.test(source)
    || /^\/api\/chat\/desktop-screenshot-preview\//i.test(source);
}

function renderLiveTracePreview(entry) {
  const preview = entry?.preview && typeof entry.preview === 'object' ? entry.preview : null;
  const dataUrl = String(preview?.dataUrl || entry?.dataUrl || '').trim();
  if (!isRenderableLiveTraceImageSource(dataUrl)) return '';
  const title = String(entry?.previewTitle || preview?.title || entry?.text || 'Vision preview').trim();
  const width = Number(preview?.width || entry?.width || 0);
  const height = Number(preview?.height || entry?.height || 0);
  const dims = width > 0 && height > 0 ? ` (${Math.round(width)}x${Math.round(height)})` : '';
  return `<button type="button" class="live-turn-vision-preview" style="--vision-aspect:${width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : '16 / 9'}" title="${escHtml(title + dims)}" onclick="openImgPreview(this.querySelector('img')?.src || '', ${encodeInlineJsString(title)})">
    <img src="${escHtml(dataUrl)}" alt="${escHtml(title)}" loading="eager" decoding="async">
  </button>`;
}

export function normalizeLiveTraceProseText(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/```/.test(raw)) return raw;
  const repaired = raw
    .replace(/[ \t]*\*{3,}[ \t]*/g, '\n\n')
    .replace(/\*{2}(?=(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Focusing|Prioritizing|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring)\b)/g, '\n\n')
    .replace(
      /([a-z0-9_),.!?:])(?=(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Focusing|Prioritizing|Evaluating|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring)\b)/g,
      '$1\n\n',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const plainNarration = repaired
    .replace(/^\*\*/, '')
    .replace(/\*\*$/, '')
    .trim();
  const lines = plainNarration.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length >= 5) {
    const shortLines = lines.filter((line) => line.split(/\s+/).filter(Boolean).length <= 2).length;
    if (shortLines / lines.length >= 0.75) return plainNarration.replace(/\s+/g, ' ').trim();
  }
  return plainNarration;
}

function isDesktopPreparedTraceEntry(entry) {
  const type = String(entry?.type || '').toLowerCase();
  const text = String(entry?.text || entry?.content || entry?.message || '').replace(/\s+/g, ' ').trim();
  return type === 'tool' && /^Prepared\b/i.test(text);
}

function isDesktopInternalToolProtocolTraceEntry(entry) {
  if (!entry || entry.activity) return false;
  const text = String(entry?.text || entry?.content || entry?.message || '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:latency:\s*provider_[a-z0-9_]+(?:\s+at\b.*)?|processing\.{0,3})$/i.test(text)
    || /^prepared\s+(?:skill|request|tool|provider)\b/i.test(text);
}

function isDesktopStartupStatusText(text) {
  return /^(request received\. starting chat turn|preparing chat context|preparing prometheus runtime|building model context)$/i
    .test(String(text || '').replace(/\s+/g, ' ').trim());
}

function isVisionInjectionStatusText(text) {
  return /^vision screenshot injected \((?:desktop|browser)\) after\b/i
    .test(String(text || '').replace(/\s+/g, ' ').trim());
}

export function isBareThinkingLiveTraceText(text) {
  return /^thinking(?:\.\.\.)?$/i.test(String(text || '').replace(/\s+/g, ' ').trim());
}

export function isDesktopTraceThoughtType(type) {
  const value = String(type || '').toLowerCase();
  return value === 'preamble' || value === 'think' || value === 'assistant' || value === 'reasoning_summary';
}

function isDesktopTraceReasoningSummaryType(type) {
  return String(type || '').toLowerCase() === 'reasoning_summary';
}

function isDesktopTransientReasoningTraceEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const type = String(entry.type || entry.kind || '').trim().toLowerCase();
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const event = String(entry.event || extra.event || extra.eventType || '').trim().toLowerCase();
  const source = String(entry.source || extra.source || '').trim().toLowerCase();
  const visibility = String(entry.visibility || extra.visibility || '').trim().toLowerCase();
  const reasoningKind = String(entry.reasoningKind || extra.reasoningKind || extra.presentationKind || '').trim().toLowerCase();
  // A provider may carry summary visibility/source fields onto a following
  // curated thought packet. An explicit full_thought marker is authoritative;
  // never let the summary cleanup path delete that durable thought.
  if (visibility === 'private' || visibility === 'internal') return true;
  if (reasoningKind === 'full_thought') return false;
  if (source === 'agent_progress' || source === 'reasoning_summary'
    || type === 'reasoning_summary' || event === 'reasoning_summary'
    || (reasoningKind === 'summary' && ['user', 'summary'].includes(visibility))) return false;
  return source === 'agent_progress'
    || source === 'reasoning_summary'
    || type === 'reasoning_summary'
    || ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(type)
    || ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(event)
    || reasoningKind === 'summary'
    || (visibility === 'summary' && ['think', 'thinking', 'agent_thought'].includes(type));
}

function isDesktopMutableProgressTraceEntry(entry) {
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  return String(entry?.source || extra.source || '').trim().toLowerCase() === 'agent_progress';
}

function desktopTracePresentationEntries(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    if (!entry || entry.activity) return entry;
    const type = String(entry.type || '').toLowerCase();
    const text = String(entry.text || entry.content || entry.message || '').trim();
    const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const action = String(extra.action || extra.toolName || entry.action || entry.toolName || '').trim();
    if (['info', 'progress'].includes(type) && !action
      && String(extra.source || entry.source || '').toLowerCase() === 'agent_progress') {
      return {
        ...entry,
        type: 'think',
        extra: {
          ...extra,
          source: extra.source || 'agent_progress',
          visibility: extra.visibility || 'user',
        },
      };
    }
    // Preserve explicit public reasoning prose, but never allow a mutable
    // progress marker to override private/internal visibility.
    if (isDesktopTransientReasoningTraceEntry(entry)) return null;
    return entry;
  }).filter(Boolean);
}

function desktopTraceComparableText(value) {
  return normalizeLiveTraceProseText(value)
    .replace(/\s+/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .toLowerCase();
}

function desktopTraceThoughtTextsSimilar(a, b) {
  const left = desktopTraceComparableText(a);
  const right = desktopTraceComparableText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (Math.min(left.length, right.length) >= 40 && (left.includes(right) || right.includes(left))) return true;
  const leftTokens = new Set(left.split(/[^a-z0-9_']+/i).filter((token) => token.length > 2));
  const rightTokens = new Set(right.split(/[^a-z0-9_']+/i).filter((token) => token.length > 2));
  const smaller = Math.min(leftTokens.size, rightTokens.size);
  if (smaller < 8) return false;
  let overlap = 0;
  leftTokens.forEach((token) => { if (rightTokens.has(token)) overlap += 1; });
  return overlap / smaller >= 0.72;
}

function isDesktopTraceThoughtFragmentText(value) {
  const raw = String(value || '').trim();
  const comparable = desktopTraceComparableText(raw);
  if (!comparable) return true;
  const words = comparable.split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  if (/[.!?]\s*$/.test(raw) || /\n\s*\n/.test(raw)) return false;
  return words.length === 1 && comparable.length <= 16;
}

export function dedupeDesktopTraceProseText(value) {
  const normalized = normalizeLiveTraceProseText(value);
  if (!normalized || /```/.test(normalized)) return normalized;
  const lines = normalized.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3) return normalized;
  const isTitleLike = (line) => {
    const clean = String(line || '').replace(/^[#*_`\s]+|[*_`\s]+$/g, '').trim();
    if (!clean || clean.length > 96 || /[.!?]$/.test(clean)) return false;
    const words = clean.split(/\s+/).filter(Boolean);
    return words.length > 0 && words.length <= 9;
  };
  for (let i = 0; i < lines.length - 2; i += 1) {
    if (!isTitleLike(lines[i])) continue;
    const titleKey = desktopTraceComparableText(lines[i]);
    if (!titleKey) continue;
    for (let j = i + 2; j < lines.length; j += 1) {
      const repeatedLineKey = desktopTraceComparableText(lines[j]);
      if (repeatedLineKey !== titleKey && !repeatedLineKey.startsWith(`${titleKey} `)) continue;
      const firstBlock = lines.slice(i, j).join('\n');
      const duplicateTail = lines.slice(j).join('\n');
      const firstComparable = desktopTraceComparableText(firstBlock);
      const tailComparable = desktopTraceComparableText(duplicateTail);
      if (!tailComparable) continue;
      if (desktopTraceThoughtTextsSimilar(firstBlock, duplicateTail)
        || (tailComparable.length >= titleKey.length && firstComparable.startsWith(tailComparable))) {
        return lines.slice(0, j).join('\n').trim();
      }
    }
  }
  return normalized;
}

function isDesktopUserVisibleReasoningTraceEntry(entry) {
  const type = String(entry?.type || '').toLowerCase();
  if (type === 'preamble' || type === 'assistant') return true;
  if (type !== 'think' && !isDesktopTraceReasoningSummaryType(type)) return false;
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const reasoningKind = String(extra.reasoningKind || entry?.reasoningKind || '').trim().toLowerCase();
  if (reasoningKind === 'private') return false;
  if (reasoningKind === 'summary' || reasoningKind === 'full_thought') return true;
  const source = String(extra.source || entry?.source || '').toLowerCase();
  const visibility = String(extra.visibility || entry?.visibility || '').toLowerCase();
  return type === 'reasoning_summary'
    ? source === 'reasoning_summary' || source === 'agent_progress' || ['user', 'summary', 'visible'].includes(visibility)
    : source === 'reasoning_summary' || source === 'agent_progress' || source === 'agent_thought' || ['user', 'summary', 'visible'].includes(visibility);
}

export function isDesktopSummaryThoughtEvent(event = {}) {
  const extra = event?.extra && typeof event.extra === 'object' ? event.extra : {};
  const reasoningKind = String(event?.reasoningKind || extra.reasoningKind || extra.presentationKind || '').trim().toLowerCase();
  const source = String(event?.source || extra.source || '').trim().toLowerCase();
  if (reasoningKind === 'full_thought') return false;
  return chatProgressVisibility(event) === 'summary'
    || reasoningKind === 'summary'
    || source === 'reasoning_summary';
}

function desktopThoughtMetadata(event = {}, visibility = 'user') {
  const extra = event?.extra && typeof event.extra === 'object' ? event.extra : {};
  const streamId = String(event?.streamId || extra.streamId || '').trim();
  const seqValue = Number(event?.seq ?? extra.seq);
  const seq = Number.isFinite(seqValue) && seqValue >= 0 ? Math.floor(seqValue) : null;
  const eventKey = String(event?.eventKey || extra.eventKey || '').trim()
    || (streamId && seq != null ? `${streamId}:${seq}` : '');
  return {
    source: String(event?.source || extra.source || '').trim() || 'agent_thought',
    visibility,
    event: String(event?.type || event?.eventType || extra.eventType || '').trim() || 'agent_thought',
    reasoningKind: String(event?.reasoningKind || extra.reasoningKind || extra.presentationKind || '').trim().toLowerCase() || 'full_thought',
    ...(streamId ? { streamId } : {}),
    ...(eventKey ? { eventKey } : {}),
    ...(seq != null ? { seq } : {}),
  };
}

export function appendDesktopDurableThought(streamState, text, appendTrace, event = {}) {
  const thoughtText = String(text || '').trim();
  if (!streamState || !thoughtText || typeof appendTrace !== 'function') return false;
  const visibility = chatProgressVisibility(event);
  if (visibility === 'private' || isDesktopSummaryThoughtEvent(event)) return false;
  const thoughtExtra = desktopThoughtMetadata(event, visibility);
  const eventKey = String(thoughtExtra.eventKey || '').trim();
  if (eventKey && Array.isArray(streamState.liveTraceEntries)
    && streamState.liveTraceEntries.some((entry) => (
      String(entry?.eventKey || entry?.extra?.eventKey || '').trim() === eventKey
    ))) return true;
  appendTrace('think', thoughtText, { extra: thoughtExtra });
  return true;
}

// One matcher per message: a turn checks hundreds of trace rows against the same
// answer, so the answer is normalized once instead of once per row.
function finalAnswerMatcher(finalText) {
  const final = String(finalText || '').replace(/\s+/g, ' ').trim();
  const finalLower = final.toLowerCase();
  return (text) => {
    const trace = String(text || '').replace(/\s+/g, ' ').trim();
    if (!trace || !final) return false;
    if (trace === final) return true;
    const traceLower = trace.toLowerCase();
    if (trace.length >= 32 && finalLower.startsWith(traceLower)) return true;
    return final.length >= 32 && traceLower.startsWith(finalLower);
  };
}

function visibleLiveTraceEntries(entries) {
  const sourceEntries = desktopTracePresentationEntries(entries)
    .filter((entry) => !isDesktopInternalToolProtocolTraceEntry(entry));
  const replaceableProgressTexts = sourceEntries
    .filter((entry) => String(entry?.extra?.source || entry?.source || '').toLowerCase() === 'agent_progress')
    .map((entry) => String(entry?.text || entry?.content || '').trim())
    .filter(Boolean);
  // Summary narration and full thoughts are different presentation surfaces.
  // Similar prose is only a duplicate inside the same surface; otherwise a
  // thought that follows a summary disappears during the next tool repaint.
  const thoughtTextsByKind = new Map();
  return coalesceToolActivityEntries(sourceEntries).filter((entry) => {
    if (!entry || isDesktopPreparedTraceEntry(entry) || isDesktopInternalToolProtocolTraceEntry(entry)
      || isVisionInjectionStatusText(entry?.text) || isBareThinkingLiveTraceText(entry?.text)) return false;
    const type = String(entry?.type || '').toLowerCase();
    if (isDesktopTransientReasoningTraceEntry(entry)) return false;
    const hasContent = String(entry?.text || '').trim() || isRenderableLiveTraceImageSource(entry?.preview?.dataUrl || entry?.dataUrl);
    if (!hasContent) return false;
    if (!isDesktopTraceThoughtType(type)) thoughtTextsByKind.clear();
    if (isDesktopTraceThoughtType(type)) {
      if (desktopTraceThoughtKind(entry) === 'full_thought') return true;
      if (replaceableProgressTexts.length
        && type === 'think'
        && String(entry?.extra?.source || entry?.source || '').toLowerCase() === 'reasoning_summary'
        && replaceableProgressTexts.some((progressText) => desktopTraceThoughtTextsSimilar(entry?.text || '', progressText))) return false;
      if (!isDesktopUserVisibleReasoningTraceEntry(entry)) return false;
      const text = dedupeDesktopTraceProseText(entry?.text || '');
      if (text) {
        if (isDesktopTraceThoughtFragmentText(text)) return false;
        const comparable = desktopTraceComparableText(text);
        const words = comparable.split(/\s+/).filter(Boolean).length;
        const thoughtKind = desktopTraceThoughtKind(entry);
        const thoughtTexts = thoughtTextsByKind.get(thoughtKind) || [];
        if (thoughtTexts.some((seen) => {
          const seenComparable = desktopTraceComparableText(seen);
          return desktopTraceThoughtTextsSimilar(seen, text)
            || (comparable.length >= 18 && words >= 3 && seenComparable.includes(comparable));
        })) return false;
        thoughtTextsByKind.set(thoughtKind, thoughtTexts);
        thoughtTexts.push(text);
      }
    }
    return true;
  });
}

function renderLiveTraceEntry(entry) {
  if (entry?.activity) return renderToolActivityEntry(entry, escHtml);
  const type = String(entry.type || 'info').toLowerCase();
  const text = String(entry.text || '').trim();
  const entryId = String(entry.id || `${type}_${text.replace(/\s+/g, ' ').slice(0, 80)}_${String(entry.ts || entry.time || '')}`).trim();
  const attr = entryId ? ` data-live-entry-id="${escHtml(entryId)}"` : '';
  const previewHtml = renderLiveTracePreview(entry);
  if (isDesktopTraceThoughtType(type)) {
    return `<div class="live-turn-prose live-turn-${escHtml(type)}${isMobileReasoningSummaryEntry(entry) ? ' is-reasoning-prose' : ''}"${attr}>
      <div class="live-turn-md">${renderMd(dedupeDesktopTraceProseText(text))}</div>
      ${previewHtml}
    </div>`;
  }
  const label = type === 'vision' ? 'Vision' : type === 'result' ? 'Tool result' : type === 'error' ? 'Tool error' : 'Tool';
  const body = text ? `<div class="live-turn-text">${escHtml(text)}</div>` : '';
  return `<div class="live-turn-segment live-turn-${escHtml(type)}"${attr}>
    <span>${escHtml(label)}</span>
    ${body}
    ${previewHtml}
  </div>`;
}

function isLiveTraceCompactionEntry(entry) {
  return String(entry?.type || '').toLowerCase() === 'compaction';
}

export function renderLiveTraceCompactionBreak(entry) {
  const status = String(entry?.status || entry?.extra?.status || '').toLowerCase();
  const entryId = String(entry?.id || `compaction_${entry?.time || entry?.ts || entry?.timestamp || ''}_${status}`).trim();
  const label = String(entry?.text || '').trim()
    || (status === 'compacting' ? 'Compacting context' : status === 'failed' ? 'Context compaction failed' : 'Context compacted');
  const summary = String(entry?.summary || entry?.extra?.summary || '').trim();
  const body = summary
    ? `<div class="live-turn-compaction-body"><div class="live-turn-md">${renderMd(summary)}</div></div>`
    : (status === 'compacting' ? '<div class="live-turn-compaction-body muted">Compaction summary will appear when complete.</div>' : '');
  return `<details class="live-turn-compaction" data-status="${escHtml(status || 'done')}"${entryId ? ` data-live-trace-entry-id="${escHtml(entryId)}"` : ''}>
    <summary>
      <span class="live-turn-compaction-line" aria-hidden="true"></span>
      <strong>${escHtml(label)}</strong>
      <span class="live-turn-compaction-line" aria-hidden="true"></span>
    </summary>
    ${body}
  </details>`;
}

function renderLiveTraceList(entries, { presented = false } = {}) {
  const list = presented ? entries : visibleLiveTraceEntries(entries);
  if (!list.length) return '';
  return `<div class="live-turn-trace">${list.map(renderLiveTraceEntry).join('')}</div>`;
}

function isLiveTraceThoughtEntry(entry) {
  return isDesktopTraceThoughtType(entry?.type || 'info');
}

export function desktopTraceThoughtKind(entry) {
  if (!isLiveTraceThoughtEntry(entry)) return '';
  if (String(entry?.type || '').toLowerCase() === 'preamble') return 'full_thought';
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const explicit = String(extra.reasoningKind || extra.presentationKind || entry?.reasoningKind || '').trim().toLowerCase();
  if (explicit === 'summary' || explicit === 'full_thought') return explicit;
  const source = String(extra.source || entry?.source || '').trim().toLowerCase();
  return isDesktopTraceReasoningSummaryType(entry?.type)
    || source === 'reasoning_summary'
    || source === 'agent_progress'
    || extra.visibility === 'summary'
    ? 'summary'
    : 'full_thought';
}

function liveTraceGroupStableKey(group, index = 0) {
  const kind = String(group?.kind || 'group');
  const first = Array.isArray(group?.entries) ? group.entries[0] : null;
  // Position is not stable: a later preamble inserts a thought group before
  // the following tool group. Anchor the DOM group to the first durable trace
  // entry instead so an open summary survives that insertion.
  const entryKey = String(
    first?.activity?.callId
    || first?.activity?.activityId
    || first?.id
    || `${kind}_${index}`
  ).trim();
  return `trace_group_${kind}_${entryKey}`;
}

function liveTraceGroups(entries) {
  const list = visibleLiveTraceEntries(entries);
  const groups = [];
  let activeToolGroup = null;
  list.forEach((entry) => {
    if (isLiveTraceCompactionEntry(entry)) {
      activeToolGroup = null;
      groups.push({ kind: 'compaction', entries: [entry] });
      return;
    }
    if (String(entry?.type || '').toLowerCase() === 'vision' && renderLiveTracePreview(entry)) {
      // A screenshot is a top-level timeline beat, not hidden content inside a
      // collapsible tool group. End the current group so the visible order is
      // tool/result group -> screenshot -> next tool/result group.
      if (groups[groups.length - 1]?.kind === 'vision') groups[groups.length - 1].entries.push(entry);
      else groups.push({ kind: 'vision', entries: [entry] });
      activeToolGroup = null;
      return;
    }
    if (isLiveTraceThoughtEntry(entry)) {
      // Narration, reasoning and tools each own chronological segments.
      // Runtime lifecycle status never belongs to this journal.
      activeToolGroup = null;
      const type = String(entry?.type || '').toLowerCase();
      const groupKind = type === 'preamble' || type === 'assistant'
        ? 'narration'
        : (desktopTraceThoughtKind(entry) === 'summary' ? 'thought-summary' : 'thought');
      const previous = groups[groups.length - 1];
      if (previous?.kind === groupKind) previous.entries.push(entry);
      else groups.push({ kind: groupKind, entries: [entry] });
      return;
    }
    if (agentSpawnFromEntry(entry)) {
      // An agent is its own beat, like narration; parallel spawns stack as rows.
      // Call and result arrive unmerged until the tool-activity runtime loads.
      activeToolGroup = null;
      const callId = entry.activity?.callId || entry.extra?.toolCallId;
      const sameCall = callId && groups.find((group) => group.kind === 'agent'
        && (group.entries[0].activity?.callId || group.entries[0].extra?.toolCallId) === callId);
      if (sameCall) sameCall.entries.push(entry);
      else groups.push({ kind: 'agent', entries: [entry] });
      return;
    }
    if (!activeToolGroup) {
      // A thought that precedes a tool is a completed timeline segment. Keep
      // it in place and start a new tool group; moving a mutable summary into
      // the next tool group makes the first tool event erase that thought.
      activeToolGroup = { kind: 'tools', entries: [entry] };
      groups.push(activeToolGroup);
      return;
    }
    activeToolGroup.entries.push(entry);
  });
  return groups.map((group, index) => ({ ...group, id: liveTraceGroupStableKey(group, index) }));
}

function liveTraceHasToolGroup(groups) {
  return groups.some((group) =>
    ['tools', 'agent', 'compaction'].includes(group.kind) && group.entries.length > 0
  );
}

function liveTraceToolLabel(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^\s*\d+\.\s+/, '')
    .replace(/^Preparing\s+/i, '')
    .replace(/^Prepared\s+/i, '')
    .replace(/\s*(?:->|→).*/, '')
    .replace(/:\s+(?!\{).*/, '')
    .replace(/\s+(?:complete|failed)$/i, '')
    .replace(/:\s*\{.*$/, '')
    .trim();
}

function liveTraceCountPhrase(count) {
  if (count === 1) return 'once';
  if (count === 2) return 'twice';
  return `${count} times`;
}

function liveTraceJsonPayload(text) {
  const raw = String(text || '');
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  const opener = raw[start];
  const closer = opener === '[' ? ']' : '}';
  const end = raw.lastIndexOf(closer);
  if (end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

function liveTracePayloadValues(payload, keys, limit = 4) {
  const wanted = new Set((keys || []).map((key) => String(key || '').toLowerCase()));
  const out = [];
  const visit = (value, depth = 0) => {
    if (out.length >= limit || value == null || depth > 5) return;
    if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1)); return; }
    if (typeof value !== 'object') return;
    Object.entries(value).forEach(([key, item]) => {
      if (out.length >= limit) return;
      if (wanted.has(String(key || '').toLowerCase()) && item != null && typeof item !== 'object') {
        const text = String(item || '').trim();
        if (text) out.push(text);
      } else {
        visit(item, depth + 1);
      }
    });
  };
  visit(payload);
  return [...new Set(out)];
}

function liveTraceFirstPayloadValue(payload, keys) {
  return liveTracePayloadValues(payload, keys, 1)[0] || '';
}

function liveTraceArrowDetail(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const match = raw.match(/(?:->|=>|→)\s*([^.;\n]+)/);
  return match ? match[1].replace(/\s+bundle\s+Description.*$/i, '').trim() : '';
}

function liveTraceTitleCaseSlug(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/[-_]/.test(raw)) return raw;
  return raw.split(/[-_]+/).filter(Boolean).map((part) => {
    const lower = part.toLowerCase();
    if (['ai', 'ui', 'api', 'url', 'json', 'html', 'css', 'js', 'ts', 'tsx', 'jsx', 'x'].includes(lower)) return lower.toUpperCase();
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }).join(' ');
}

function liveTraceCompactDetail(value, { path = false, url = false, slug = false } = {}) {
  let raw = String(value || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (url || /^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      raw = `${parsed.host}${parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''}`;
    } catch {}
  } else if (path || /[\\/]/.test(raw)) {
    raw = raw.split(/[\\/]/).filter(Boolean).pop() || raw;
  } else if (slug) {
    raw = liveTraceTitleCaseSlug(raw);
  }
  return raw.length > 48 ? `${raw.slice(0, 45)}...` : raw;
}

function liveTraceDescriptorFor(rawText, entryType = 'tool') {
  const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
  const type = String(entryType || '').toLowerCase();
  const label = liveTraceToolLabel(raw);
  const lower = `${label} ${raw}`.toLowerCase();
  const payload = liveTraceJsonPayload(raw);
  const arrow = liveTraceArrowDetail(raw);
  const fileValues = liveTracePayloadValues(payload, ['file', 'filename', 'path', 'source', 'target', 'to_path', 'from_path'], 3)
    .map((value) => liveTraceCompactDetail(value, { path: true }))
    .filter(Boolean);
  const urlValue = liveTraceFirstPayloadValue(payload, ['url', 'href', 'currentUrl', 'pageUrl', 'targetUrl']);
  const windowValue = liveTraceFirstPayloadValue(payload, ['window', 'windowTitle', 'title', 'name', 'app']);
  const commandValue = liveTraceFirstPayloadValue(payload, ['command', 'cmd', 'script']);
  const skillValue = liveTraceFirstPayloadValue(payload, ['id', 'skill', 'skillId', 'name']);
  const make = (key, past, gerund, noun, plural, detail = '', opts = {}) => ({
    key, past, gerund, noun, plural: plural || `${noun}s`,
    detail: String(detail || '').trim(),
    detailPrefix: opts.detailPrefix || '',
    countStyle: opts.countStyle || 'noun',
    status: type === 'error' || /\bfailed\b/i.test(raw) ? 'failed' : '',
  });
  if (type === 'vision' || /\b(vision|screenshot|screen shot|image preview)\b/.test(lower)) return make('vision', 'Viewed', 'Viewing', 'screenshot', 'screenshots', windowValue || arrow);
  if (/\b(skill read|read skill)\b/.test(lower)) return make('skillRead', 'Read', 'Reading', 'skill', 'skills', liveTraceCompactDetail(skillValue || arrow, { slug: true }), { detailPrefix: 'skill' });
  if (/\b(skill list|list skills|skill search|skill match)\b/.test(lower)) return make('skillList', 'Searched', 'Searching', 'skill list', 'skill searches', liveTraceCompactDetail(liveTraceFirstPayloadValue(payload, ['query', 'q', 'search']) || arrow), { detailPrefix: 'for' });
  if (/\b(desktop focus|focus window|desktop window)\b/.test(lower)) return make('desktopFocus', 'Focused', 'Focusing', 'window', 'windows', liveTraceCompactDetail(windowValue || arrow, { slug: true }));
  if (/\b(desktop screen|desktop screenshot|screen capture)\b/.test(lower)) return make('desktopScreen', 'Captured', 'Capturing', 'desktop screen', 'desktop screens', liveTraceCompactDetail(windowValue, { slug: true }));
  if (/\b(browser scroll|scrolled?|scroll_collect|scroll collect)\b/.test(lower)) return make('browserScroll', 'Scrolled', 'Scrolling', 'scroll', 'scrolls', liveTraceCompactDetail(liveTraceFirstPayloadValue(payload, ['direction', 'dir']) || arrow), { countStyle: 'times' });
  if (/\b(browser click|clicked?|tap|tapped)\b/.test(lower)) return make('browserClick', 'Clicked', 'Clicking', 'click', 'clicks', liveTraceCompactDetail(liveTraceFirstPayloadValue(payload, ['text', 'label', 'selector', 'target', 'ariaLabel']) || arrow), { countStyle: 'times' });
  if (/\b(browser open|browser navigate|navigate|opened page|open page|go to|goto|visited)\b/.test(lower)) return make('browserOpen', 'Opened', 'Opening', 'page', 'pages', liveTraceCompactDetail(urlValue || arrow, { url: true }));
  if (/\b(browser extract|get page text|page text|read page|browser read)\b/.test(lower)) return make('browserRead', 'Read', 'Reading', 'page', 'pages', liveTraceCompactDetail(urlValue || arrow, { url: true }));
  if (/\b(workspace edit|dev source edit|apply patch|edited?|update file|delete file)\b/.test(lower)) return make('fileEdit', 'Edited', 'Editing', 'file', 'files', fileValues[0] || liveTraceCompactDetail(arrow, { path: true }), { detailPrefix: 'file' });
  if (/\b(write note|workspace write|create file|write file|save file)\b/.test(lower)) return make('fileWrite', 'Wrote', 'Writing', 'file', 'files', fileValues[0] || liveTraceCompactDetail(arrow, { path: true }), { detailPrefix: 'file' });
  if (/\b(workspace read|dev source read|read files batch|read file|file read|fetch file|get-content|cat|sed|open file|view file)\b/.test(lower)) return make('fileRead', 'Read', 'Reading', 'file', 'files', fileValues[0] || liveTraceCompactDetail(arrow, { path: true }), { detailPrefix: 'file' });
  if (/\b(grep|rg|ripgrep|search source|search file|search files|file search|find in files)\b/.test(lower)) return make('fileSearch', 'Searched', 'Searching', 'files', 'file searches', liveTraceCompactDetail(liveTraceFirstPayloadValue(payload, ['pattern', 'query', 'q', 'search']) || fileValues[0] || arrow), { detailPrefix: 'for' });
  if (/\b(web search|search query|searched web|web\.run|internet search|search web)\b/.test(lower)) return make('webSearch', 'Searched', 'Searching', 'web', 'web searches', liveTraceCompactDetail(liveTraceFirstPayloadValue(payload, ['q', 'query', 'search']) || arrow), { detailPrefix: 'for' });
  if (/\b(shell|powershell|command|terminal|run command|workspace run|cmd\.exe)\b/.test(lower)) return make('command', 'Ran', 'Running', 'command', 'commands', liveTraceCompactDetail(commandValue || arrow || label), { detailPrefix: 'command' });
  if (/\b(approval|approve|permission)\b/.test(lower)) return make('approval', 'Requested', 'Requesting', 'approval', 'approvals', liveTraceCompactDetail(arrow));
  return make(`tool:${label || raw || 'tool'}`, 'Used', 'Using', 'tool', 'tools', liveTraceCompactDetail(arrow || label || raw));
}

function liveTraceJoinSummaryParts(parts) {
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

function mergeLiveTraceLogicalDetail(target, source) {
  if (!target || !source) return;
  if (!target.detail && source.detail) target.detail = source.detail;
  if (!target.status && source.status) target.status = source.status;
}

function liveTraceLogicalTools(entries) {
  const list = visibleLiveTraceEntries(entries);
  const calls = [];
  let pending = null;
  let current = null;
  list.forEach((entry) => {
    const type = String(entry?.type || '').toLowerCase();
    if (!['tool', 'result', 'error', 'vision'].includes(type)) return;
    const raw = String(entry?.text || '').replace(/\s+/g, ' ').trim();
    if (!raw && type !== 'vision') return;
    if (/^Processing\.{0,3}$/i.test(raw) || /^Prepared\b/i.test(raw)) return;
    const descriptor = liveTraceDescriptorFor(raw, type);
    if (type === 'tool' && /^Preparing\b/i.test(raw)) {
      pending = (!pending || pending.key !== descriptor.key) ? { ...descriptor, pending: true } : pending;
      return;
    }
    if (type === 'tool' || type === 'vision') {
      if (pending && pending.key !== descriptor.key) calls.push(pending);
      pending = null;
      current = { ...descriptor };
      calls.push(current);
      return;
    }
    const target = current || pending;
    if (target && (!descriptor.key || target.key === descriptor.key || /\bcomplete\b|->|=>|→|\bok\b|\bapplied\b/i.test(raw))) {
      mergeLiveTraceLogicalDetail(target, descriptor);
      if (type === 'error' || /\bfailed\b/i.test(raw)) target.status = 'failed';
      return;
    }
    if (type === 'error' || !/\bcomplete\b/i.test(raw)) {
      current = { ...descriptor };
      calls.push(current);
    }
  });
  if (pending && !calls.includes(pending)) calls.push(pending);
  return calls;
}

function liveTraceLogicalGroupText(calls) {
  const list = Array.isArray(calls) ? calls : [];
  if (!list.length) return '';
  const first = list[0];
  const count = list.length;
  const details = [...new Set(list.map((call) => call.detail).filter(Boolean))].slice(0, 2);
  const failed = list.filter((call) => call.status === 'failed').length;
  if (failed && failed === count) {
    if (count === 1) return `${first.noun.charAt(0).toUpperCase()}${first.noun.slice(1)} failed${details[0] ? `: ${details[0]}` : ''}`;
    return `${count} ${first.plural} failed`;
  }
  if (count === 1) {
    if (first.detailPrefix === 'for' && details[0]) return `${first.past} for ${details[0]}`;
    const detail = details[0] ? `${first.detailPrefix ? ` ${first.detailPrefix}:` : ''} ${details[0]}` : ` ${first.noun}`;
    return `${first.past}${detail}`;
  }
  if (first.countStyle === 'times') return `${first.past} ${liveTraceCountPhrase(count)}`;
  const tail = details.length ? `: ${details.join(', ')}` : '';
  return `${first.past} ${count} ${first.plural}${tail}`;
}

function liveTraceToolSummary(entries, { coalesced = false } = {}) {
  const structured = toolActivitySummary(entries, { coalesced });
  if (structured) return structured;
  const calls = liveTraceLogicalTools(entries);
  const groups = new Map();
  calls.forEach((call) => {
    const key = `${call.key}|${call.status === 'failed' ? 'failed' : 'ok'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(call);
  });
  const parts = [...groups.values()].map(liveTraceLogicalGroupText).filter(Boolean);
  if (parts.length) return liveTraceJoinSummaryParts(parts.slice(0, 3));
  const count = visibleLiveTraceEntries(entries).length;
  return `Used ${count} tool${count === 1 ? '' : 's'}`;
}

function liveTraceCurrentToolLabel(entries, { coalesced = false } = {}) {
  const structured = toolActivitySummary(entries, { live: true, coalesced });
  if (structured) return structured;
  const calls = liveTraceLogicalTools(entries);
  const call = calls[calls.length - 1];
  if (call) {
    if (call.status === 'failed') return `${call.noun.charAt(0).toUpperCase()}${call.noun.slice(1)} failed${call.detail ? `: ${call.detail}` : ''}`;
    if (call.detailPrefix === 'for' && call.detail) return `${call.gerund} for ${call.detail}`;
    if (call.detail) return `${call.gerund}${call.detailPrefix ? ` ${call.detailPrefix}:` : ''} ${call.detail}`;
    return `${call.gerund} ${call.noun}`;
  }
  return liveTraceToolSummary(entries, { coalesced });
}

function desktopTraceProgressSummary(entries) {
  return formatDesktopTraceProgressSummary(entries, dedupeDesktopTraceProseText);
}

export function renderLiveTurnTrace(entries, { streaming = false, openLiveCurrent = false, visibleKinds = null, openThoughts = false, standalone = false, allGroups = null } = {}) {
  const kindFilter = Array.isArray(visibleKinds) || visibleKinds instanceof Set
    ? new Set(Array.from(visibleKinds).map((kind) => String(kind || '').toLowerCase()))
    : null;
  let groups = (allGroups || liveTraceGroups(entries)).filter((group) => !kindFilter || kindFilter.has(String(group.kind || '').toLowerCase()));
  if (!kindFilter) groups = foldMobileReasoningSummaryGroups(groups, { streaming });
  if (!groups.length) return '';
  if (!streaming && !standalone
    && !groups.some((group) => ['tools', 'agent', 'compaction'].includes(group.kind) && group.entries.length > 0)
    && !kindFilter?.has('thought')
    && !kindFilter?.has('thought-summary')) return '';
  let latestToolGroupIndex = groups.reduce((latest, group, index) => (
    group.kind === 'tools' ? index : latest
  ), -1);
  return `<div class="live-turn-timeline">${groups.map((group, index) => {
    if (group.kind === 'reasoning-live') {
      return `<div class="live-turn-thought-summary" data-live-trace-group="${escHtml(group.id)}" aria-live="polite"><strong class="t-think is-reasoning">${renderThinkingState(mobileReasoningSummaryTitle(group.reasoningEntries))}</strong></div>`;
    }
    if (group.kind === 'narration') {
      return `<div class="live-turn-narration" data-live-trace-group="${escHtml(group.id)}">${group.entries.map(renderLiveTraceEntry).join('')}</div>`;
    }
    if (group.kind === 'thought' || group.kind === 'thought-summary') {
      const isSummaryThought = group.kind === 'thought-summary';
      const isLiveThought = streaming && index === groups.length - 1;
      const progressSummary = isSummaryThought && isLiveThought ? desktopTraceProgressSummary(group.entries) : '';
      // The active summary is rendered by the compact narration label. Once
      // another group follows it, keep the old progress entry as prose so
      // the completed thought remains visible in the timeline.
      const hideMutableProgress = isSummaryThought && isLiveThought && Boolean(progressSummary);
      const bodyEntries = hideMutableProgress
        ? group.entries.filter((entry) => !isDesktopMutableProgressTraceEntry(entry))
        : group.entries;
      const summaryMarkup = progressSummary
        ? `<div class="live-turn-thought-summary" aria-live="polite"><strong class="t-think" data-live-trace-summary-key="${escHtml(liveTraceSummaryKey(progressSummary))}">${renderThinkingState(progressSummary)}</strong></div>`
        : '';
      const bodyHtml = bodyEntries.length
        ? `<div class="live-turn-thought-body"><div class="live-turn-trace">${bodyEntries.map(renderLiveTraceEntry).join('')}</div></div>`
        : '';
      return `<details class="live-turn-thought-group"${(openThoughts || streaming) ? ' open' : ''}${isLiveThought && progressSummary ? ' data-live-trace-current="1"' : ''} data-live-trace-group="${escHtml(group.id)}">
        <summary class="live-turn-tool-summary">Thinking</summary>
        ${summaryMarkup}
        ${bodyHtml}
      </details>`;
    }
    if (group.kind === 'compaction') {
      return group.entries.map(renderLiveTraceCompactionBreak).join('');
    }
    if (group.kind === 'agent') return renderAgentRow(group, { streaming });
    if (group.kind === 'vision') {
      const previews = group.entries.map(renderLiveTracePreview).join('');
      const carousel = group.entries.length > 1 && group.entries.every(entry => entry?.preview?.artifactKind === 'sample_frame');
      return `<div class="live-turn-vision-break" data-live-trace-group="${escHtml(group.id)}">${carousel
        ? `<div class="live-turn-vision-carousel" role="group" aria-label="Video sample frames">${previews}</div><small>${group.entries.length} frames · Scroll to browse</small>`
        : previews}</div>`;
    }
    const isLiveCurrent = streaming && index === latestToolGroupIndex && index === groups.length - 1;
    // Closed current groups are lazy too; their hidden tool bodies need no
    // per-token DOM, layout, or syntax highlighting. Toggle hydrates on demand.
    const lazyClosedGroup = !standalone && !(openLiveCurrent && isLiveCurrent);
    // Resolve progress only inside this tool group. This preserves earlier
    // groups and lets a summary that preceded the tool call remain attached
    // to the tool without resurrecting stale narration from another phase.
    // Live: reasoning drives the header. Finished: normal tool summary; reasoning lives in the body.
    const reasoningTitle = isLiveCurrent ? mobileReasoningSummaryTitle(group.reasoningEntries) : '';
    const progressSummary = reasoningTitle || desktopTraceProgressSummary(group.entries.filter((entry) => !isMobileReasoningSummaryEntry(entry)));
    // liveTraceGroups already folded and filtered this presentation list.
    // Replaying it here (and again for the body) rebuilds every tool payload.
    const summary = progressSummary || (isLiveCurrent ? liveTraceCurrentToolLabel(group.entries, { coalesced: true }) : liveTraceToolSummary(group.entries, { coalesced: true }));
    const summaryKey = reasoningTitle && summary === reasoningTitle
      ? mobileReasoningSummaryKey(group.reasoningEntries)
      : liveTraceSummaryKey(summary);
    const visibleEntries = group.entries;
    // The mutable progress packet is rendered in the header only. Leaving it
    // in the body creates a duplicate summary and makes the next event appear
    // to overwrite the stream instead of extending it.
    // group.entries already holds reasoning blocks in chronological order with the calls.
    const toolBodyEntries = visibleEntries.filter((entry) => !isDesktopMutableProgressTraceEntry(entry))
      .map(entry => !streaming && entry.activity ? { ...entry, archived: true } : entry);
    for (const entry of group.reasoningEntries || []) if (!toolBodyEntries.includes(entry)) toolBodyEntries.unshift(entry);
    const callCount = toolBodyEntries.filter((entry) => entry?.activity?.kind === 'operation' || entry?.activity?.pairedSnapshot).length;
    const nonReasoningEntries = toolBodyEntries.filter((entry) => !isDesktopTraceReasoningSummaryType(entry?.type));
    const itemCount = callCount || nonReasoningEntries.length || (toolBodyEntries.length ? 1 : 0);
    const itemLabel = callCount ? 'call' : 'item';
    const openAttr = isLiveCurrent && openLiveCurrent ? ' open' : '';
    return `<details class="live-turn-tool-group"${openAttr}${isLiveCurrent ? ' data-live-trace-current="1"' : ''} data-live-trace-group="${escHtml(group.id)}">
      <summary class="live-turn-tool-summary">
        <span class="live-turn-tool-icon" aria-hidden="true">${renderToolActivityIcon({ family: 'tool', key: 'tool.summary' }, escHtml)}</span>
        <strong class="t-think${reasoningTitle && summary === reasoningTitle ? ' is-reasoning' : ''}" data-live-trace-summary-key="${escHtml(summaryKey)}">${renderThinkingState(summary)}</strong>
        <span class="live-turn-tool-chevron" aria-hidden="true">›</span>
        <em>${itemCount} ${itemLabel}${itemCount === 1 ? '' : 's'}</em>${isLiveCurrent ? waitCountdownHtml(toolBodyEntries) : ''}
      </summary>
      ${lazyClosedGroup && !openAttr && toolBodyEntries.length
        ? `<div class="live-turn-tool-body" data-lazy-trace="${escHtml(rememberLazyTraceBody(toolBodyEntries))}"></div>`
        : `<div class="live-turn-tool-body">${renderLiveTraceList(toolBodyEntries, { presented: true })}</div>`}
    </details>`;
  }).join('')}</div>`;
}

// Finished turns used to build full HTML for every collapsed tool group on
// every chat open/re-render (MBs of markup for long chats). Collapsed groups
// now render an empty body and fill it the first time the group is opened.
const LAZY_TRACE_BODY_MAX = 6000;
const lazyTraceBodies = new Map();
let lazyTraceBodySeq = 0;
function rememberLazyTraceBody(entries) {
  const key = `lt${++lazyTraceBodySeq}`;
  lazyTraceBodies.set(key, entries);
  if (lazyTraceBodies.size > LAZY_TRACE_BODY_MAX) {
    lazyTraceBodies.delete(lazyTraceBodies.keys().next().value);
  }
  return key;
}
// Reconcile by the mounted body, not group id: different panes can have the
// same group id. Keep the latest payload even when the summary never changes.
export function reuseLazyTraceBody(current, staged) {
  const key = current?.getAttribute('data-lazy-trace');
  const incoming = staged?.getAttribute('data-lazy-trace');
  if (!key || !incoming || key === incoming || !lazyTraceBodies.has(incoming)) return;
  const entries = lazyTraceBodies.get(incoming);
  lazyTraceBodies.delete(incoming);
  lazyTraceBodies.delete(key);
  lazyTraceBodies.set(key, entries);
  staged.setAttribute('data-lazy-trace', key);
}
export function hydrateLazyTraceBody(body) {
  const key = body?.getAttribute?.('data-lazy-trace');
  if (!key) return;
  const entries = lazyTraceBodies.get(key);
  lazyTraceBodies.delete(key);
  body.removeAttribute('data-lazy-trace');
  body.innerHTML = entries
    ? renderLiveTraceList(entries)
    : '<div class="live-turn-trace"><small>Details unavailable. Reopen this chat to load them.</small></div>';
}
if (typeof document !== 'undefined' && !window.__pmLazyTraceBound) {
  window.__pmLazyTraceBound = true;
  // 'toggle' does not bubble; capture it at the document.
  document.addEventListener('toggle', (event) => {
    const group = event.target;
    if (!group?.matches?.('details.live-turn-tool-group') || !group.open) return;
    const body = group.querySelector(':scope > .live-turn-tool-body[data-lazy-trace]');
    if (body) hydrateLazyTraceBody(body);
  }, true);
}

export function desktopWorkflowTraceEntriesForMessage(message) {
  const out = [];
  const seen = new Set();
  const liveSources = normalizeRecoveredTraceEntries(message?.liveTraceEntries);
  const structuredActions = new Set(liveSources.map((entry) => String(
    entry?.activity?.action
      || entry?.extra?.action
      || entry?.action
      || entry?.toolName
      || entry?.extra?.toolName
      || '',
  ).trim()).filter(Boolean));
  const structuredCallIds = new Set(liveSources.map((entry) => String(
    entry?.activity?.callId
      || entry?.extra?.callId
      || entry?.extra?.toolCallId
      || entry?.callId
      || entry?.toolCallId
      || '',
  ).trim()).filter(Boolean));
  const looksLikeFinalAnswer = finalAnswerMatcher(message?.content || message?.body?.text);
  const add = (entry, fallbackType = 'info', fromProcess = false) => {
    if (!entry || typeof entry !== 'object') return;
    const normalizedEntry = normalizeProcessEntryForRender(entry);
    if (!normalizedEntry) return;
    if (isHiddenRuntimeProcessEntry(normalizedEntry)) return;
    let type = String(normalizedEntry.type || normalizedEntry.kind || fallbackType || 'info').toLowerCase();
    const extra = normalizedEntry.extra && typeof normalizedEntry.extra === 'object' ? normalizedEntry.extra : null;
    const action = String(extra?.action || extra?.toolName || normalizedEntry.action || normalizedEntry.toolName || '').trim();
    const callId = String(extra?.toolCallId || extra?.tool_call_id || normalizedEntry.toolCallId || '').trim();
    if (fromProcess && action && (structuredActions.has(action) || (callId && structuredCallIds.has(callId)))
      && (['tool', 'skill', 'result', 'error', 'info', 'progress'].includes(type)
        || (type === 'compaction' && out.some((candidate) => (
          String(candidate?.type || '').toLowerCase() === 'compaction'
          && String(candidate?.status || candidate?.extra?.status || '').toLowerCase() !== 'compacting'
        ))))) return;
    let text = String(normalizedEntry.text || normalizedEntry.content || normalizedEntry.message || '').trim();
    let traceEntry = normalizedEntry;
    if (action === 'context_compaction') {
      const event = String(extra?.event || normalizedEntry.event || '').toLowerCase();
      const status = String(extra?.extra?.status || extra?.status || '').toLowerCase()
        || (type === 'error' ? 'failed' : event === 'tool_call' || event === 'tool_progress' || (type === 'tool' && !event) ? 'compacting' : 'compacted');
      type = 'compaction';
      text = status === 'compacting'
        ? 'Compacting context'
        : status === 'failed'
          ? 'Context compaction failed'
          : status === 'skipped'
            ? 'Context compaction skipped'
            : 'Context compacted';
      traceEntry = {
        ...normalizedEntry,
        type,
        text,
        status,
        summary: String(extra?.extra?.summary || extra?.summary || normalizedEntry.summary || '').trim(),
      };
    }
    if (isDesktopTraceThoughtType(type)
      && !isDesktopUserVisibleReasoningTraceEntry({ ...traceEntry, type, extra })) return;
    const preview = normalizedEntry.preview && typeof normalizedEntry.preview === 'object' ? normalizedEntry.preview : null;
    const previewData = String(preview?.dataUrl || normalizedEntry.dataUrl || '').trim();
    if (!text && !previewData) return;
    if (text && isDesktopStartupStatusText(text)) return;
    if (type === 'user' || type === 'final' || /^user\s*:/i.test(text)) return;
    const normalizedText = text.replace(/\s+/g, ' ').trim();
    if (isVisionInjectionStatusText(normalizedText)) return;
    if (isBareThinkingLiveTraceText(normalizedText) && !previewData) return;
    if (!previewData && looksLikeFinalAnswer(normalizedText)) return;
    if (type === 'process' || type === 'info') {
      if (!previewData) return;
    }
    if (type === 'skill') type = 'tool';
    const thoughtKind = isDesktopTraceThoughtType(type)
      ? desktopTraceThoughtKind({ ...traceEntry, type, extra })
      : '';
    // Analyzed images share a label and can share a long directory or data URI prefix.
    const key = `${type}|${thoughtKind}|${normalizedText}|${previewData}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (type === 'compaction') {
      const previous = out[out.length - 1];
      const previousStatus = String(previous?.status || previous?.extra?.status || '').toLowerCase();
      if (previous?.type === 'compaction' && previousStatus === 'compacting') {
        out[out.length - 1] = {
          ...previous,
          ...traceEntry,
          id: previous.id || traceEntry.id,
          summary: traceEntry.summary || previous.summary,
          extra: { ...(previous.extra || {}), ...(traceEntry.extra || {}) },
        };
        return;
      }
    }
    out.push({
      ...traceEntry,
      type,
      text,
      ts: String(normalizedEntry.ts || normalizedEntry.time || normalizedEntry.timestamp || ''),
    });
  };
  (Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : []).forEach((entry) => add(entry, 'info'));
  // Old continuations can have an unsplit runtime journal alongside the
  // correctly sliced durable trace. Don't replay that whole request again.
  if (message?.workflowPart === 'interruption_response' && message.workflowBoundarySeq > 0
    && message.workflowStreamId && Array.isArray(message.liveTraceEntries)
    && message.liveTraceEntries.some(entry => String(entry?.id || '').startsWith(`trace_${message.workflowStreamId}_`))) {
    processEntriesForMessage(message).filter(entry => entry?.streamSeq > message.workflowBoundarySeq)
      .forEach(entry => add(entry, 'process', true));
    return out;
  }
  processEntriesForMessage(message).forEach((entry) => add(entry, 'process', true));
  const bodyEntries = Array.isArray(message?.body?.processEntries) ? message.body.processEntries : [];
  bodyEntries.forEach((entry) => add(entry, 'process', true));
  return out;
}

export function traceDrawerIdForMessage(msg) {
  return `trace_${processPanelIdForMessage(msg)}`;
}

function liveTraceHasReasoning(entries) {
  return (Array.isArray(entries) ? entries : []).some((entry) => {
    const type = String(entry?.type || '').toLowerCase();
    return isDesktopTraceThoughtType(type) && isDesktopUserVisibleReasoningTraceEntry(entry);
  });
}

export const manualTraceClosures = new Set();
export function completedTraceOpen(id) {
  return ensureOpenProcessPanelSet().has(id) || (document.documentElement.dataset.chatActivity === 'expanded' && !manualTraceClosures.has(id));
}
// Everything a finished row derives from its stored trace. The drawer and the
// "Worked for" header both need it; a row builds it once and shares it.
export function completedAssistantTrace(msg) {
  const entries = desktopWorkflowTraceEntriesForMessage(msg);
  const groups = liveTraceGroups(entries);
  return { entries, groups, hasTools: liveTraceHasToolGroup(groups) };
}
export function renderCompletedAssistantTraceDrawer(msg, trace = () => completedAssistantTrace(msg)) {
  const { entries, groups, hasTools } = trace();
  // Reasoning-only traces (no tool calls) must survive, matching main chat.
  if (!hasTools && !liveTraceHasReasoning(entries)) return '';
  const id = traceDrawerIdForMessage(msg);
  const open = completedTraceOpen(id);
  return `<div id="${escHtml(id)}" class="assistant-trace-drawer${open ? ' open' : ''}">
    ${renderLiveTurnTrace(entries, { streaming: false, allGroups: groups })}
  </div>`;
}

export function renderCapturedChatSteerTrace(msg) {
  if (!/^chat_steer_/i.test(String(msg?.workflowGroupId || ''))) return '';
  if (String(msg?.workflowPart || '') !== 'before_interruption') return '';
  return renderLiveTurnTrace(desktopWorkflowTraceEntriesForMessage(msg), { streaming: false });
}

function liveTraceEntriesToProcessEntries(entries, existingEntries = []) {
  const existingKeys = new Set((Array.isArray(existingEntries) ? existingEntries : [])
    .map((entry) => `${String(entry?.type || '').toLowerCase()}|${String(entry?.content || entry?.text || '').replace(/\s+/g, ' ').trim()}`));
  return normalizeRecoveredTraceEntries(entries)
    .map((entry) => {
      const type = String(entry?.type || 'info').toLowerCase();
      const text = String(entry?.text || entry?.content || '').trim();
      if (!text) return null;
      if (!isDesktopTraceThoughtType(type)) return null;
      if (!isDesktopUserVisibleReasoningTraceEntry(entry)) return null;
      const key = `${type}|${text.replace(/\s+/g, ' ').trim()}`;
      if (existingKeys.has(key)) return null;
      existingKeys.add(key);
      return {
        id: String(entry.id || `trace_proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
        type,
        content: text,
        text,
        ts: entry.ts || new Date().toLocaleTimeString(),
      };
    })
    .filter(Boolean);
}

export function mergeLiveTraceProcessEntries(traceEntries, processEntries) {
  const base = Array.isArray(processEntries) ? processEntries.slice() : [];
  const liveProcessEntries = liveTraceEntriesToProcessEntries(traceEntries, base);
  return liveProcessEntries.length ? [...liveProcessEntries, ...base] : base;
}

function processEntryDedupeKey(entry) {
  return `${String(entry?.type || '').toLowerCase()}|${String(entry?.content || entry?.text || entry?.message || '').replace(/\s+/g, ' ').trim()}`;
}

export function mergeVoiceAgentProcessEntryLists(...groups) {
  const out = [];
  const seen = new Set();
  groups.flatMap((group) => Array.isArray(group) ? group : []).forEach((entry) => {
    const normalized = normalizeProcessEntryForRender(entry);
    if (!normalized) return;
    const key = processEntryDedupeKey(normalized);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  });
  return out;
}

export function rememberVoiceAgentProcessEntries(sessionId, entries) {
  const sid = String(sessionId || '').trim();
  const normalized = mergeVoiceAgentProcessEntryLists(entries);
  if (!sid || !normalized.length) return;
  const bucket = window._voiceAgentPendingProcessEntriesBySession || (window._voiceAgentPendingProcessEntriesBySession = {});
  bucket[sid] = mergeVoiceAgentProcessEntryLists(bucket[sid], normalized).slice(-80);
}

export function takePendingVoiceAgentProcessEntries(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const bucket = window._voiceAgentPendingProcessEntriesBySession || {};
  const entries = Array.isArray(bucket[sid]) ? bucket[sid] : [];
  delete bucket[sid];
  return entries;
}

function isVoiceAgentAssistantMessage(msg) {
  if (!msg || !isAssistantLikeMessage(msg)) return false;
  const source = String(msg.source || '').toLowerCase();
  const channel = String(msg.channel || msg.channelLabel || '').toLowerCase();
  return source.includes('voice_agent') || channel.includes('voice') || msg.voiceInterruptionEventId;
}

export function attachVoiceAgentProcessEntriesToRecentAssistantTurn(sessionId, entries, { render = true } = {}) {
  const sid = String(sessionId || '').trim();
  const normalized = mergeVoiceAgentProcessEntryLists(entries);
  if (!sid || !normalized.length) return false;
  const sess = getChatSessionById(sid);
  const history = Array.isArray(sess?.history) ? sess.history : null;
  if (!history) {
    rememberVoiceAgentProcessEntries(sid, normalized);
    return false;
  }
  let target = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (String(msg?.role || '') === 'user') break;
    if (isVoiceAgentAssistantMessage(msg)) {
      target = msg;
      break;
    }
  }
  if (!target) {
    rememberVoiceAgentProcessEntries(sid, normalized);
    return false;
  }
  target.processEntries = mergeVoiceAgentProcessEntryLists(target.processEntries, normalized);
  const now = Date.now();
  target.workStartedAt = Number(target.workStartedAt || target.timestamp || now) || now;
  if (!target.workEndedAt) target.workEndedAt = now;
  target.workDurationMs = Math.max(0, Number(target.workEndedAt || now) - Number(target.workStartedAt || now));
  sess.updatedAt = now;
  try { persistSession(sid); } catch {}
  if (render && window.activeChatSessionId === sid) {
    window.chatHistory = sess.history;
    try { renderChatMessages(); } catch {}
  }
  return true;
}
