import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { foldMobileReasoningSummaryGroups, isMobileReasoningSummaryEntry, mobileReasoningSummaryKey, mobileReasoningSummaryTitle } from '../web-ui/src/mobile/mobile-reasoning-summary-fold.js';
import { readPageSource } from './lib/page-source.cjs';

const desktopPath = new URL('../web-ui/src/pages/ChatPage.js', import.meta.url);
const desktop = readPageSource(desktopPath);
const desktopSendRuntime = fs.readFileSync(new URL('../web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js', import.meta.url), 'utf8');
const generatedDesktopSendRuntime = fs.readFileSync(new URL('../generated/public-web-ui/static/features/chat/runtime/desktop-send-chat-runtime.js', import.meta.url), 'utf8');
const teams = fs.readFileSync(new URL('../web-ui/src/pages/TeamsPage.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  if (name === 'setDesktopLiveProgressNarration') {
    const end = source.indexOf('\nfunction shouldAppendDesktopReasoningSummary', start);
    assert.notEqual(end, -1, `missing end marker for ${name}`);
    return source.slice(start, end);
  }
  const bodyStart = source.indexOf('{', source.indexOf(') {', start));
  assert.notEqual(bodyStart, -1, `missing body for ${name}`);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

const context = {
  appendFinalResponseDelta: (previous, incoming) => `${previous}${incoming}`,
  dedupeDesktopTraceProseText: (value) => String(value || ''),
  normalizeLiveTraceProseText: (value) => String(value || ''),
};
vm.runInNewContext(
  `${extractFunction(desktop, 'setDesktopLiveProgressNarration')}\nthis.setDesktopLiveProgressNarration = setDesktopLiveProgressNarration;`,
  context,
);

const appendTrace = (type, text, options = {}) => {
  testState.liveTraceEntries.push({
    id: `trace_${testState.liveTraceEntries.length}`,
    type,
    text,
    extra: options.extra,
  });
};

const testState = {
  liveTraceEntries: [
    {
      id: 'thought-before-tool',
      type: 'think',
      text: 'Inspecting the request',
      extra: { source: 'agent_progress', visibility: 'summary', reasoningKind: 'summary' },
    },
    { id: 'tool-call', type: 'tool', text: 'Session in browser', activity: { phase: 'start' } },
  ],
};

context.setDesktopLiveProgressNarration(testState, 'Reading the next result', appendTrace);
assert.equal(testState.liveTraceEntries.length, 3, 'a summary after a tool must start a new trace segment');
assert.equal(testState.liveTraceEntries[0].text, 'Inspecting the request', 'the prior thought must not be overwritten');
assert.equal(testState.liveTraceEntries[2].extra.source, 'agent_progress');
assert.equal(testState.liveTraceEntries[2].extra.reasoningKind, 'summary');

context.setDesktopLiveProgressNarration(testState, 'Reading the next result further', appendTrace);
assert.equal(testState.liveTraceEntries.length, 3, 'consecutive summary chunks should reuse the current segment');
assert.equal(testState.liveTraceEntries[2].text, 'Reading the next result further');

const renderContext = {
  waitCountdownHtml: () => '',
  foldMobileReasoningSummaryGroups,
  mobileReasoningSummaryTitle,
  isMobileReasoningSummaryEntry,
  mobileReasoningSummaryKey,
  rememberLazyTraceBody: () => 'lazy-test',
  liveTraceGroups(entries) {
    const groups = [];
    let activeToolGroup = null;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.activity) {
        if (!activeToolGroup) {
          activeToolGroup = { kind: 'tools', entries: [entry] };
          groups.push(activeToolGroup);
        } else {
          activeToolGroup.entries.push(entry);
        }
        continue;
      }
      const isProgress = String(entry?.extra?.source || '').toLowerCase() === 'agent_progress';
      const isSummary = String(entry?.extra?.reasoningKind || '').toLowerCase() === 'summary';
      if (isProgress && isSummary && activeToolGroup) {
        activeToolGroup.entries.push(entry);
        continue;
      }
      activeToolGroup = null;
      const kind = isProgress || isSummary ? 'thought-summary' : 'thought';
      const previous = groups.at(-1);
      if (previous?.kind === kind) previous.entries.push(entry);
      else groups.push({ kind, entries: [entry] });
    }
    return groups.map((group, index) => ({ ...group, id: `${group.kind}-${index}` }));
  },
  isDesktopMutableProgressTraceEntry: (entry) => String(entry?.extra?.source || '').toLowerCase() === 'agent_progress',
  desktopTraceProgressSummary: (entries) => [...(Array.isArray(entries) ? entries : [])]
    .reverse()
    .find((entry) => String(entry?.extra?.source || '').toLowerCase() === 'agent_progress')?.text || '',
  desktopTraceThoughtTextsSimilar: (left, right) => String(left || '') === String(right || ''),
  isDesktopTraceThoughtType: (type) => ['preamble', 'think', 'assistant'].includes(String(type || '').toLowerCase()),
  isDesktopTraceReasoningSummaryType: () => false,
  visibleLiveTraceEntries: (entries) => Array.isArray(entries) ? entries : [],
  renderLiveTraceEntry: (entry) => `<span>${String(entry?.text || '')}</span>`,
  renderLiveTraceList: (entries) => `<div>${(Array.isArray(entries) ? entries : []).map((entry) => `<span>${String(entry?.text || '')}</span>`).join('')}</div>`,
  renderLiveTraceCompactionBreak: () => '',
  renderLiveTracePreview: () => '',
  renderToolActivityIcon: () => '',
  liveTraceCurrentToolLabel: (entries) => entries?.[0]?.text || 'Tool',
  liveTraceToolSummary: (entries) => entries?.[0]?.text || 'Tool',
  liveTraceSummaryKey: (text) => String(text || ''),
  renderThinkingState: (text) => String(text || ''),
  escHtml: (text) => String(text || ''),
};
vm.runInNewContext(
  `${extractFunction(desktop, 'renderLiveTurnTrace')}`
    + '\nthis.renderLiveTurnTrace = renderLiveTurnTrace;',
  renderContext,
);

const renderedThoughtBeforeTool = renderContext.renderLiveTurnTrace([
  { id: 'summary-before-tool', type: 'think', text: 'Planning the next step', extra: { source: 'agent_progress' } },
  { id: 'tool-call', type: 'tool', text: 'Session in browser', activity: { kind: 'operation', action: 'browser_open' } },
], { streaming: true });
assert.match(renderedThoughtBeforeTool, /Planning the next step/, 'a tool event must not erase the preceding thought group');
assert.match(renderedThoughtBeforeTool, /Session in browser/, 'the tool group must remain rendered after a thought');
assert.equal((renderedThoughtBeforeTool.match(/data-live-trace-group=/g) || []).length, 2, 'unclassified progress remains a separate boundary; it must not be mistaken for an explicit summary');
const renderedExplicitSummary = renderContext.renderLiveTurnTrace([
  { id: 'explicit-summary', type: 'think', text: 'Planning the next step', extra: { source: 'reasoning_summary', visibility: 'user', reasoningKind: 'summary' } },
  { id: 'tool-after-summary', type: 'tool', text: 'Session in browser', activity: { kind: 'operation', action: 'browser_open' } },
], { streaming: true });
assert.equal((renderedExplicitSummary.match(/data-live-trace-group=/g) || []).length, 1, 'an explicit public summary labels the tool phase');

const renderedDurableThoughtAndLiveSummary = renderContext.renderLiveTurnTrace([
  {
    id: 'durable-thought',
    type: 'think',
    text: 'I am checking the browser session before choosing the next tool.',
    extra: { source: 'agent_thought', visibility: 'user', reasoningKind: 'full_thought' },
  },
  {
    id: 'tool-call-with-fake-label',
    type: 'tool',
    text: 'Loading run skill for execution',
    activity: { kind: 'operation', action: 'browser_open' },
  },
  {
    id: 'live-model-summary',
    type: 'think',
    text: 'The browser session is ready; I am reading the requested page now.',
    extra: { source: 'agent_progress', visibility: 'user', reasoningKind: 'summary' },
  },
], { streaming: true });
assert.match(renderedDurableThoughtAndLiveSummary, /I am checking the browser session/, 'durable model thought must stay visible after the tool event');
assert.match(renderedDurableThoughtAndLiveSummary, /The browser session is ready; I am reading the requested page now\./, 'the live model summary must render in the active tool header');
assert.equal((renderedDurableThoughtAndLiveSummary.match(/data-live-trace-group=/g) || []).length, 2, 'a live summary must update the tool group instead of creating a third group');
const toolBodyHtml = renderedDurableThoughtAndLiveSummary.match(/<div class="live-turn-tool-body">([\s\S]*?)<\/div>/)?.[1] || '';
assert.doesNotMatch(toolBodyHtml, /The browser session is ready; I am reading the requested page now\./, 'the mutable summary must have one visual owner');

const visibleContext = {
  desktopTracePresentationEntries: (entries) => Array.isArray(entries) ? entries : [],
  isDesktopInternalToolProtocolTraceEntry: () => false,
  coalesceToolActivityEntries: (entries) => Array.isArray(entries) ? entries : [],
  isDesktopPreparedTraceEntry: () => false,
  isVisionInjectionStatusText: () => false,
  isBareThinkingLiveTraceText: () => false,
  isDesktopTransientReasoningTraceEntry: (entry) => String(entry?.extra?.reasoningKind || '') === 'summary',
  isDesktopMutableProgressTraceEntry: (entry) => String(entry?.extra?.source || '') === 'agent_progress',
  isRenderableLiveTraceImageSource: () => false,
  isDesktopTraceThoughtType: (type) => ['preamble', 'think', 'assistant'].includes(String(type || '').toLowerCase()),
  isDesktopTraceThoughtTextsSimilar: (left, right) => String(left || '') === String(right || ''),
  isDesktopUserVisibleReasoningTraceEntry: () => true,
  dedupeDesktopTraceProseText: (value) => String(value || ''),
  isDesktopTraceThoughtFragmentText: () => false,
  desktopTraceComparableText: (value) => String(value || '').toLowerCase(),
  desktopTraceThoughtKind: (entry) => String(entry?.extra?.reasoningKind || '') === 'summary' ? 'summary' : 'full_thought',
};
vm.runInNewContext(
  `${extractFunction(desktop, 'visibleLiveTraceEntries')}`
    + '\nthis.visibleLiveTraceEntries = visibleLiveTraceEntries;',
  visibleContext,
);
const similarSummaryAndThought = visibleContext.visibleLiveTraceEntries([
  { id: 'summary', type: 'think', text: 'Investigating the current model behavior', extra: { source: 'agent_progress', reasoningKind: 'summary' } },
  { id: 'thought', type: 'think', text: 'Investigating the current model behavior', extra: { source: 'agent_thought', reasoningKind: 'full_thought' } },
]);
assert.equal(similarSummaryAndThought.some(entry => entry.id === 'thought'), true,
  'a full thought that resembles the preceding summary must not be deduped away');

const transientContext = {};
vm.runInNewContext(
  `${extractFunction(desktop, 'isDesktopTransientReasoningTraceEntry')}`
    + '\nthis.isDesktopTransientReasoningTraceEntry = isDesktopTransientReasoningTraceEntry;',
  transientContext,
);
assert.equal(transientContext.isDesktopTransientReasoningTraceEntry({
  type: 'preamble',
  text: 'The durable thought streamed before the tool.',
  extra: { visibility: 'user', source: 'reasoning_summary' },
}), false, 'explicit provider summaries remain available for the stable header');
assert.equal(transientContext.isDesktopTransientReasoningTraceEntry({
  type: 'preamble',
  text: 'The durable thought streamed before the tool.',
  extra: { visibility: 'user', source: 'agent_thought', reasoningKind: 'full_thought' },
}), false, 'moved pre-tool prose must survive transient-summary cleanup');

assert.match(desktop, /case 'agent_thought':\s*\{[\s\S]{0,180}msg\.text \|\| msg\.thinking/);
assert.match(desktop, /source: visibility === 'summary' \? 'reasoning_summary' : 'agent_thought'/);
assert.match(desktop, /function setDesktopLiveProgressNarration\([\s\S]*source: 'agent_progress'/);assert.match(desktop, /const hideMutableProgress = isSummaryThought && isLiveThought && Boolean\(progressSummary\)/);
for (const text of [desktopSendRuntime, generatedDesktopSendRuntime]) {
  assert.match(text, /Commentary that already streamed visibly[\s\S]{0,260}source: 'agent_thought', reasoningKind: 'full_thought'/,
    'pre-tool assistant commentary must be durable on the locally-owned SSE path');
}
assert.match(desktop, /function isDesktopMutableProgressTraceEntry\(entry\)/);
assert.doesNotMatch(desktop, /const pendingSummary = previous\?\.kind === 'thought-summary'/,
  'the first tool event must not absorb and erase a preceding thought group');
assert.match(desktop, /const reasoningTitle = isLiveCurrent \? mobileReasoningSummaryTitle\(group\.reasoningEntries\) : '';/);
assert.match(desktop, /const progressSummary = reasoningTitle \|\| desktopTraceProgressSummary\(group\.entries\.filter\(\(entry\) => !isMobileReasoningSummaryEntry\(entry\)\)\)/);
assert.match(desktop, /visibleEntries\.filter\(\(entry\) => !isDesktopMutableProgressTraceEntry\(entry\)\)/);
assert.doesNotMatch(desktop, /if \(duplicatesVisibleReasoning\) return 'Reasoning';/);
assert.doesNotMatch(desktop, /groups = groups\.filter\(\(group\) => !\([\s\S]{0,220}activeProgressSummary/,
  'an old progress summary must not remove a completed thought group when a tool follows it');
// The shared room reducer now owns mutable summary vs visible narration. Exercise it,
// rather than pinning the name/implementation of a retired team-only helper.
const {applyRoomFrame,roomProseMessage} = await import('../web-ui/src/features/chat/agent-room-prose.js');
const stream = {};
for (const [type,text] of [['reasoning_summary_delta','Review'],['reasoning_summary_delta',' '],['reasoning_summary_delta','now'],['agent_thought','Checking the change.'],['reasoning_summary','Next step']]) applyRoomFrame(stream,type,{text});
const shown = roomProseMessage({},stream.roomProse);
assert.equal(shown.roomSummary,'Next step');
assert.deepEqual(shown.liveTraceEntries.map(r=>r.text),['Checking the change.']);
assert.match(teams,/applyRoomFrame\(teamChatStreamingState, eventType, event/);

console.log('desktop reasoning trace segmentation regression passed');
