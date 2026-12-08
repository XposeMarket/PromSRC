import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  backgroundAgentRecordToMessage,
  normalizeBackgroundAgentWork,
  resolveBackgroundAgentIdentity,
} from '../web-ui/src/features/chat/core/background-agent-work.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const mobileRenderer = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const mobilePages = read('web-ui/src/mobile/mobile-pages.js');
const desktopPage = read('web-ui/src/pages/ChatPage.js');
const sessionStore = read('src/gateway/session.ts');

for (const value of ['undefined', 'null', '', 'Background agent']) {
  const identity = resolveBackgroundAgentIdentity('bg-stream-regression', { existingName: value });
  assert.ok(identity.name && !/^(?:undefined|null)$/i.test(identity.name), `identity must recover from ${value}`);
}

const normalized = normalizeBackgroundAgentWork({
  id: 'bg-stream-regression',
  sessionId: 'session-regression',
  agentName: 'undefined',
  status: 'running',
});
assert.ok(normalized?.agentName && normalized.agentName !== 'undefined', 'stored undefined agent names must be normalized');
assert.notEqual(backgroundAgentRecordToMessage(normalized).from, 'undefined', 'recovered messages must have a display name');

assert.match(sessionStore, /INTERNAL_SESSION_ID_RE = \/\^\(background_\|/, 'background runtime sessions must stay out of user session discovery');
assert.match(mobileRenderer, /Read durable work before[\s\S]{0,420}findBackgroundAgentWork\(id, parentSessionId\)/, 'mobile lane upserts must consult durable work before resolving identity');
assert.match(mobileRenderer, /_mergeMobileProcessEntries\(lane\.message, storedProcessEntries\)/, 'mobile recovery must merge durable process entries instead of replacing the live lane');
assert.match(mobileRenderer, /action: source\.action \|\| source\.name \|\| source\.toolName/, 'mobile events must retain structured current-tool metadata');
assert.match(mobileRenderer, /function _mobileBackgroundSpawnTraceEntries\(/, 'mobile background lanes must have a grouped-trace source');
assert.match(mobileRenderer, /pm-background-spawn-trace[\s\S]*?_renderMobileGroupedTrace\(/, 'mobile background lanes must render the shared grouped trace');
assert.doesNotMatch(mobileRenderer, /_renderMobileProcess\(entries\)/, 'mobile background lanes must not render the legacy flat process list');
assert.match(mobileRenderer, /latency:\\s\*provider_/, 'mobile trace must recognize provider latency diagnostics');
assert.match(mobilePages, /function _isMobileInternalToolProtocolText\(/, 'mobile recovery must recognize provider protocol diagnostics');
assert.match(desktopPage, /function isDesktopInternalToolProtocolTraceEntry\(/, 'desktop trace must recognize provider protocol diagnostics');
assert.match(read('web-ui/src/background-stream-summary.js'), /function mergeBackgroundReasoningSummary\(/, 'desktop background streams must own one mutable reasoning summary');
assert.match(desktopPage, /liveTraceEntries: Array\.isArray\(record\.liveTraceEntries\)/, 'desktop side panes must prefer persisted structured traces');
assert.match(
  desktopPage,
  /function renderBackgroundAgentSidePaneHtml[\s\S]{0,2400}renderUnifiedDesktopLiveMessageHtml\(message, \{ sessionId: `background:\$\{record\.id\}` \}\)/,
  'the background detail renderer must delegate to the unified desktop message renderer',
);
assert.match(
  desktopPage,
  /function backgroundAgentEventsToLiveTraceEntries\(events = \[\]\) \{[\s\S]*?if \(eventType === 'reasoning_summary' \|\| eventType === 'reasoning_summary_delta' \|\| eventType === 'reasoning_delta'\) \{\s*const text = String\(extra\.thinking \|\| extra\.text \|\| extra\.message \|\| entry\.content \|\| ''\);\s*mergeBackgroundReasoningSummary\(trace, text, \{\s*\.\.\.extra,\s*source: 'reasoning_summary',\s*visibility: 'summary',\s*reasoningKind: 'summary'/,
  'summary deltas must be tagged mutable so they cannot become a second stream row',
);
assert.match(read('web-ui/src/background-stream-summary.js'), /export function backgroundSpawnLaneSummary\(/, 'background summaries need a shared dock detail selector');
assert.match(desktopPage, /const detail = backgroundSpawnLaneSummary\(lane, \{\s*entries: backgroundSpawnLaneLiveTrace\(lane\),\s*progressSummary: desktopTraceProgressSummary,\s*liveToolLabel: liveTraceCurrentToolLabel,\s*toolSummary: liveTraceToolSummary,/, 'desktop pills must use the mobile summary precedence, never the raw latest event');
{
  const { backgroundSpawnLaneSummary, backgroundSpawnStatusLabel } = await import('../web-ui/src/background-stream-summary.js');
  const rawEventLane = { status: 'running', task: 'Audit the tabs', events: [{ type: 'tool_call', content: 'workspace_read {"action":"grep","pattern":"x"}' }] };
  const liveEntries = [{ type: 'tool', text: 'workspace_read' }];
  assert.equal(
    backgroundSpawnLaneSummary(rawEventLane, { entries: liveEntries, liveToolLabel: () => 'Searching the code' }),
    'Searching the code',
    'running lanes show the friendly current-tool label',
  );
  assert.equal(
    backgroundSpawnLaneSummary(rawEventLane, { entries: liveEntries, progressSummary: () => 'Checked 3 files', liveToolLabel: () => 'Searching' }),
    'Checked 3 files',
    'agent progress summaries win over tool labels',
  );
  assert.equal(backgroundSpawnLaneSummary(rawEventLane, {}), 'Audit the tabs', 'without trace entries the pill shows the task, not the raw event');
  assert.equal(backgroundSpawnLaneSummary({ status: 'completed', result: 'Done:\n  all good' }, { entries: liveEntries, toolSummary: () => 'Used 2 tools' }), 'Done: all good');
  assert.equal(backgroundSpawnLaneSummary({ status: 'failed', error: 'Model timed out' }, {}), 'Model timed out');
  assert.equal(backgroundSpawnLaneSummary({ status: 'running', approvalRequest: { status: 'pending', title: 'Run npm test' } }, {}), 'Approval needed: Run npm test');
  assert.equal(backgroundSpawnStatusLabel({ status: 'in_progress' }), 'running');
  assert.equal(backgroundSpawnStatusLabel({ status: 'timed_out' }), 'timed out');
  assert.equal(backgroundSpawnStatusLabel({ status: 'running', approvalRequest: { status: 'pending' } }), 'approval');
}
assert.match(
  desktopPage,
  /case 'reasoning_summary_delta':[\s\S]{0,450}eventType,\s*source: 'reasoning_summary',\s*visibility: 'summary',\s*reasoningKind: 'summary'/,
  'summary event metadata must survive websocket ingestion and reopen replay normalization',
);






console.log('[background-agent-stream-ui] grouped trace, reasoning summary, protocol filtering, and identity recovery passed');

const { backgroundSpawnCollapsedDetail, mergeBackgroundReasoningSummary } = await import('../web-ui/src/background-stream-summary.js');
assert.equal(backgroundSpawnCollapsedDetail({ events: [
  { content: 'Editing files', extra: { eventType: 'tool_call' } },
  { content: 'Private summary', extra: { reasoningKind: 'summary' } },
] }), 'Editing files');
assert.equal(backgroundSpawnCollapsedDetail({ result: 'done' }, (value, max) => `${value}:${max}`), 'done:120');
const summaryTrace = [];
mergeBackgroundReasoningSummary(summaryTrace, 'Checking', {}, 0);
mergeBackgroundReasoningSummary(summaryTrace, ' files', {}, 1, { delta: true });
assert.equal(summaryTrace.length, 1);
assert.equal(summaryTrace[0].text, 'Checking files');
const wordTrace = [];
mergeBackgroundReasoningSummary(wordTrace, 'Check', {}, 0);
mergeBackgroundReasoningSummary(wordTrace, 'ing', {}, 1, { delta: true });
assert.equal(wordTrace[0].text, 'Checking');
const spacedTrace = [];
mergeBackgroundReasoningSummary(spacedTrace, 'by ', {}, 0);
mergeBackgroundReasoningSummary(spacedTrace, 'this', {}, 1, { delta: true });
assert.equal(spacedTrace[0].text, 'by this');
assert.equal(summaryTrace[0].extra.reasoningKind, 'summary');

// Execute the real desktop adapter/grouping functions with presentation-only
// dependencies stubbed; chronological boundaries must survive tool updates.
const functionSource = (name) => {
  const start = desktopPage.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const end = desktopPage.indexOf('\nfunction ', start + 1);
  return desktopPage.slice(start, end < 0 ? undefined : end);
};
const groupsFor = new Function('visibleLiveTraceEntries', 'isLiveTraceCompactionEntry',
  'renderLiveTracePreview', 'isLiveTraceThoughtEntry', 'desktopTraceThoughtKind',
  'liveTraceGroupStableKey', `${functionSource('liveTraceGroups')}; return liveTraceGroups;`)(
  (entries) => entries, () => false, () => '',
  (entry) => ['think', 'preamble', 'assistant'].includes(entry.type),
  () => 'summary', (group, index) => `${group.kind}:${index}`);
assert.deepEqual(groupsFor([
  { type: 'think', text: 'Checking the implementation' },
  { type: 'tool', text: 'Read files' },
  { type: 'preamble', text: 'The desktop adapter needs a change.' },
  { type: 'tool', text: 'Edit files' },
  { type: 'think', text: 'Verify the result' },
]).map((group) => group.kind), ['thought-summary', 'tools', 'narration', 'tools', 'thought-summary']);
const recoverTrace = new Function('mergeBackgroundReasoningSummary',
  'applyToolActivityEvent', 'chatProgressVisibility',
  `${functionSource('backgroundAgentEventsToLiveTraceEntries')}; return backgroundAgentEventsToLiveTraceEntries;`)(
  mergeBackgroundReasoningSummary,
  (trace, kind, payload) => trace.push({ type: 'tool', text: payload.action }),
  () => 'user');
const recovered = recoverTrace([
  { type: 'info', content: 'Preparing Prometheus runtime…', extra: { eventType: 'ui_preflight' } },
  { type: 'info', content: 'Loading tool schemas…', extra: { eventType: 'info' } },
  { type: 'think', content: 'Inspecting the desktop renderer', extra: { eventType: 'reasoning_summary' } },
  { type: 'tool', extra: { eventType: 'tool_call', action: 'read_file' } },
  { type: 'preamble', content: 'Found the problem.' },
]);
assert.deepEqual(recovered.map((entry) => entry.type), ['think', 'tool', 'preamble']);
assert.ok(!JSON.stringify(recovered).includes('Loading tool schemas'));
assert.match(desktopPage, /<details class="live-turn-thought-group"/, 'reasoning must use the shared collapsible desktop thinking component');
console.log('[background-agent-stream-ui] desktop runtime filtering and narration/tool/reasoning boundaries passed');

const isTransientReasoning = new Function(`${functionSource('isDesktopTransientReasoningTraceEntry')}; return isDesktopTransientReasoningTraceEntry;`)();
assert.equal(isTransientReasoning({ type: 'think', extra: { source: 'agent_progress', visibility: 'private' } }), true);
assert.equal(isTransientReasoning({ type: 'think', extra: { source: 'agent_progress', visibility: 'summary', reasoningKind: 'summary' } }), false);
assert.doesNotMatch(desktopPage, /isDesktopTransientReasoningTraceEntry\(entry\) && !isDesktopMutableProgressTraceEntry/, 'private reasoning must not bypass filtering through mutable progress');

assert.match(desktopPage, /liveTraceHasReasoning\(entries\)/, 'completed trace drawer must keep reasoning-only traces');
assert.match(desktopPage, /backgroundDetailFrame = requestAnimationFrame/, 'detail updates must stay rAF-coalesced and patch only the open pane');
assert.match(desktopPage, /data-background-agent-id=/, 'detail pane must expose its agent id for the pane-only patch');

// Long background runs (Raul, Dec 8 2026): the side pane showed
// "Set ting up the h ero view.I'll write..." and lost earlier tool rows.
// Feed real ingestion (coalescing append) into the real trace builder.
{
  const { createDesktopBackgroundAgentWork } = await import('../web-ui/src/features/chat/core/desktop-background-agent-work.js');
  const backgroundCore = await import('../web-ui/src/features/chat/core/background-agent-work.js');
  const work = createDesktopBackgroundAgentWork({
    mergeBackgroundAgentEvents: backgroundCore.mergeBackgroundAgentEvents,
    mergeBackgroundAgentTraceEntries: backgroundCore.mergeBackgroundAgentTraceEntries,
    normalizeBackgroundAgentWork: backgroundCore.normalizeBackgroundAgentWork,
    readBackgroundAgentWork: () => [],
    writeBackgroundAgentWork: () => [],
  });
  const streamId = 'stream-venus';
  let seq = 0;
  let events = [];
  const summaryDelta = (text) => {
    seq += 1;
    events = work.appendBackgroundAgentEvent(events, {
      streamId, seq, type: 'think', content: text,
      extra: { eventType: 'reasoning_summary_delta', event: 'reasoning_summary_delta', text, source: 'reasoning_summary', visibility: 'summary', reasoningKind: 'summary' },
    });
  };
  const tool = (action) => {
    seq += 1;
    events = work.appendBackgroundAgentEvent(events, { streamId, seq, type: 'tool', content: action, extra: { event: 'tool_call', action } });
  };
  const token = (text) => {
    seq += 1;
    events = work.appendBackgroundAgentEvent(events, { streamId, seq, type: 'token', content: text, extra: { event: 'token', text } });
  };
  for (const chunk of ['Set', 'ting up the h', 'ero view: it', "'s fine.", '\n\n', "I'll write the kit"]) summaryDelta(chunk);
  tool('run_command');
  for (let i = 0; i < 1500; i += 1) token(i % 2 ? ' word' : 'Still');
  tool('analyze_image');
  assert.ok(events.length <= 6, `token deltas must fold into one event per run (got ${events.length})`);
  const recover = new Function('mergeBackgroundReasoningSummary', 'applyToolActivityEvent', 'chatProgressVisibility',
    `${functionSource('backgroundAgentEventsToLiveTraceEntries')}; return backgroundAgentEventsToLiveTraceEntries;`)(
    mergeBackgroundReasoningSummary,
    (trace, kind, payload) => trace.push({ type: 'tool', text: payload.action }),
    () => 'summary');
  const trace = recover(events);
  assert.equal(trace[0].type, 'think');
  assert.equal(trace[0].text, "Setting up the hero view: it's fine.\n\nI'll write the kit", 'summary deltas keep their own spacing and paragraph breaks');
  assert.deepEqual(trace.filter((entry) => entry.type === 'tool').map((entry) => entry.text), ['run_command', 'analyze_image'], 'early tool calls survive a long token stream');
  const firstId = trace[0].id;
  tool('workspace_read');
  assert.equal(recover(events)[0].id, firstId, 'trace rows keep a stable id as the run grows');
  // Replay overlap: a frame already folded into the latest event is ignored.
  const before = events.at(-1);
  events = work.appendBackgroundAgentEvent(events, { streamId, seq, type: 'tool', content: 'workspace_read', extra: { event: 'tool_call', action: 'workspace_read' } });
  assert.equal(events.at(-1), before);
  // Folded events persist and reload with their seq range.
  const persisted = backgroundCore.normalizeBackgroundAgentWork({ id: 'venus', sessionId: 'main', events });
  assert.equal(persisted.events[0].seqEnd, 6);
  assert.equal(recover(persisted.events)[0].text, trace[0].text);
  // New single (unfolded) deltas are stamped raw and join verbatim: info and
  // heartbeat frames split segments, so most chunks never get a seqEnd.
  let split = [];
  ['Planning the layout.\n\n', '**Writing**', ' Checking the', ' files'].forEach((text, i) => {
    split = work.appendBackgroundAgentEvent(split, { streamId: 'stream-mars', seq: i * 2 + 1, type: 'think', content: text, extra: { eventType: 'reasoning_summary_delta', text, visibility: 'summary' } });
    split = work.appendBackgroundAgentEvent(split, { streamId: 'stream-mars', seq: i * 2 + 2, type: 'info', content: 'heartbeat', extra: { eventType: 'info' } });
  });
  const splitDeltas = split.filter((event) => event.type === 'think');
  assert.equal(splitDeltas.length, 4);
  assert.ok(splitDeltas.every((event) => event.extra.raw === 1 && !event.seqEnd), 'single new deltas carry the raw marker');
  assert.equal(recover(split)[0].text, 'Planning the layout.\n\n**Writing** Checking the files', 'raw deltas keep paragraph breaks and their own spacing');
  // Unmarked (pre-fold) records keep the legacy word-boundary join.
  const unmarked = ['Checking', ' files', ' \n\n'].map((text, i) => ({ streamId: 'old', seq: i + 1, type: 'think', content: text, extra: { eventType: 'reasoning_summary_delta', text, visibility: 'summary' } }));
  assert.equal(recover(unmarked)[0].text, 'Checking files', 'unmarked legacy chunks use the legacy join');
  console.log('[background-agent-stream-ui] long-run coalescing, raw summary deltas and stable row ids passed');
}

// PR #1168 review: persistence and merge must be seq-aware once deltas fold.
{
  const { backgroundAgentEventsCover, createDesktopBackgroundAgentWork, dropOverlappingBackgroundAgentFolds } = await import('../web-ui/src/features/chat/core/desktop-background-agent-work.js');
  const core = await import('../web-ui/src/features/chat/core/background-agent-work.js');
  const tok = (seq, content, seqEnd) => ({ streamId: 's1', seq, ...(seqEnd ? { seqEnd } : {}), type: 'token', content, extra: { event: 'token' } });
  const tool = (seq, action) => ({ streamId: 's1', seq, type: 'tool', content: action, extra: { event: 'tool_call', action } });
  // #1 A reloaded page's short live buffer must not replace older stored history.
  let store = [];
  const work = createDesktopBackgroundAgentWork({
    mergeBackgroundAgentEvents: core.mergeBackgroundAgentEvents,
    mergeBackgroundAgentTraceEntries: core.mergeBackgroundAgentTraceEntries,
    normalizeBackgroundAgentWork: core.normalizeBackgroundAgentWork,
    readBackgroundAgentWork: () => store,
    writeBackgroundAgentWork: (records) => (store = records),
  });
  const lane = { id: 'reload', sessionId: 'main', status: 'running', streamId: 's1' };
  work.persistBackgroundAgentWork({ ...lane, lastSeq: 5, events: [tool(1, 'read_A'), tok(2, 'Before reload text', 4), tool(5, 'write_B')] }, { immediate: true });
  work.persistBackgroundAgentWork({ ...lane, lastSeq: 8, events: [tok(6, 'After reload'), tool(7, 'run_C'), tool(8, 'run_D')] }, { immediate: true });
  const reloadHistory = ['read_A', 'Before reload text', 'write_B', 'After reload', 'run_C', 'run_D'];
  assert.deepEqual(store[0].events.map((event) => event.content), reloadHistory, 'reload must keep older history');
  // A live buffer that reaches back as far as the stored one still replaces it.
  assert.equal(backgroundAgentEventsCover([tok(1, 'a', 3), tool(4, 'x')], [tok(1, 'a', 2)]), true);
  assert.equal(backgroundAgentEventsCover([tok(6, 'a')], [tool(1, 'x')]), false);
  // Same repro through the shared (mobile) core persistence.
  const storage = new Map();
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  core.persistBackgroundAgentWork({ ...lane, lastSeq: 5, events: [tool(1, 'read_A'), tok(2, 'Before reload text', 4), tool(5, 'write_B')] }, { immediate: true });
  core.persistBackgroundAgentWork({ ...lane, lastSeq: 8, events: [tok(6, 'After reload'), tool(7, 'run_C'), tool(8, 'run_D')] }, { immediate: true });
  assert.deepEqual(core.readBackgroundAgentWork()[0].events.map((event) => event.content), reloadHistory, 'core reload must keep older history');
  // #2 Same first seq: the longer fold wins whole, in either order.
  const long = tok(10, 'abcdef', 15);
  const short = tok(10, 'abc', 12);
  for (const pair of [[[long], [short]], [[short], [long]]]) {
    const [merged] = core.mergeBackgroundAgentEvents(...pair);
    assert.equal(merged.content, 'abcdef');
    assert.equal(merged.seqEnd, 15);
  }
  // Overlapping folds from two windows (one char per seq: a=10 .. i=18): a fold
  // running past the kept fold's end wins (it holds the later text); folds
  // fully inside a kept fold are dropped, so nothing is duplicated.
  const later = tok(13, 'defghi', 18);
  const overlap = dropOverlappingBackgroundAgentFolds(core.mergeBackgroundAgentEvents([long, tool(19, 'after')], [later, tok(12, 'c'), tok(14, 'ef', 15)]));
  assert.deepEqual(overlap.map((event) => event.content), ['defghi', 'after']);
  const probe = dropOverlappingBackgroundAgentFolds([long, tok(13, 'x', 40)]);
  assert.deepEqual(probe.map((event) => event.seqEnd), [40], 'seqs past the first fold must not be lost');
  assert.deepEqual(dropOverlappingBackgroundAgentFolds([long, tok(11, 'bc', 12)]), [long], 'a fully contained fold is dropped');
  // The desktop persist path applies the same overlap pass.
  work.persistBackgroundAgentWork({ ...lane, lastSeq: 18, events: [later] }, { immediate: true });
  work.persistBackgroundAgentWork({ ...lane, lastSeq: 19, events: [long, tool(19, 'after')] }, { immediate: true });
  assert.deepEqual(store[0].events.slice(-2).map((event) => event.content), ['defghi', 'after'], 'overlapping folds keep the later text once');
  // Coverage is per stream: a new stream's buffer starting at seq 1 must not
  // replace another stream's stored events.
  assert.equal(backgroundAgentEventsCover([{ streamId: 's2', seq: 1 }], [{ streamId: 's1', seq: 5 }]), false);
  const streams = { id: 'streams', sessionId: 'main', status: 'running', streamId: 's2' };
  work.persistBackgroundAgentWork({ ...streams, lastSeq: 1, events: [{ ...tool(4, 'old_stream') }, { ...tool(1, 'new_1'), streamId: 's2' }] }, { immediate: true });
  work.persistBackgroundAgentWork({ ...streams, lastSeq: 2, events: [{ ...tool(1, 'new_1'), streamId: 's2' }, { ...tool(2, 'new_2'), streamId: 's2' }] }, { immediate: true });
  assert.deepEqual(store.find((record) => record.id === 'streams').events.map((event) => event.content).sort(), ['new_1', 'new_2', 'old_stream'], 'another stream\'s stored events survive');
  // #3 Folded text is stored once (content/text mirror) and capped to its tail.
  let folded = [];
  for (let seq = 1; seq <= 3; seq += 1) folded = work.appendBackgroundAgentEvent(folded, { streamId: 's2', seq, type: 'token', content: 'x'.repeat(5000), extra: { event: 'token', text: 'x'.repeat(5000) } });
  assert.equal(folded.length, 1);
  assert.equal(folded[0].content.length, 8000);
  assert.equal(folded[0].extra.text, undefined, 'folded text must not be duplicated into extra');
  // #4 Legacy (pre-fold, no seqEnd) summary deltas keep the old word-boundary join.
  const legacy = [];
  mergeBackgroundReasoningSummary(legacy, 'Checking', {}, 0, { delta: true, legacy: true });
  mergeBackgroundReasoningSummary(legacy, ' files', {}, 1, { delta: true, legacy: true });
  mergeBackgroundReasoningSummary(legacy, ' \n\n', {}, 2, { delta: true, legacy: true });
  assert.equal(legacy[0].text, 'Checking files');
  console.log('[background-agent-stream-ui] seq-aware persistence, fold merge, storage cap and legacy join passed');
}
