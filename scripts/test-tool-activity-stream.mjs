import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sourcePath = path.resolve('web-ui/src/tool-activity.js');
const activity = await import(pathToFileURL(sourcePath).href);

const {
  applyToolActivityEvent,
  applyCommandProcessEvent,
  appendCommandTerminalChunkToDom,
  coalesceToolActivityEntries,
  renderToolActivityEntry,
  toolActivitySummary,
} = activity;

{
  const rows = [];
  const wait = { action: 'workspace_run', args: { action: 'wait' }, toolCallId: 'wait-A' };
  applyToolActivityEvent(rows, 'call', wait);
  applyToolActivityEvent(rows, 'call', { ...wait, toolCallId: 'wait-B' });
  applyToolActivityEvent(rows, 'progress', { ...wait, message: 'Studio: running · 12:34' });
  const visible = coalesceToolActivityEntries(rows);
  assert.match(renderToolActivityEntry(visible[0]), /Studio: running · 12:34/);
  assert.doesNotMatch(renderToolActivityEntry(visible[1]), /Studio/);
  assert.match(renderToolActivityEntry({ ...visible[0], archived: true }), /data-activity-status="unknown"/);
  assert.match(renderToolActivityEntry(visible[0]), /data-activity-status="running"/);
}

for (const [result, error, label] of [
  ['5/5 steps\n{}', false, /^Window sequence · 5\/5 steps$/],
  ['1/5 steps, stopped at 2: expect mismatch\n{}', true, /^Window sequence failed · 1\/5 steps, stopped at 2: expect mismatch$/],
]) {
  const entries = [];
  const payload = { toolCallId: 'call_sequence', action: 'desktop_window', args: { action: 'sequence', steps: Array(5).fill({ action: 'type', text: 'x' }) } };
  assert.equal(applyToolActivityEvent(entries, 'call', payload).text, 'Running 5 window steps');
  assert.match(applyToolActivityEvent(entries, 'result', { ...payload, result, error, ok: !error }).text, label);
}

{
  const entries = [];
  const preparing = applyToolActivityEvent(entries, 'prepare', {
    id: 'call_click_1',
    action: 'desktop_click',
  });
  assert.equal(entries.length, 1, 'preparing creates one visible operation row');
  assert.match(preparing.text, /Preparing desktop click/i);

  const called = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'call_click_1',
    action: 'desktop_click',
    args: { x: 512, y: 340, window: 'ChatGPT' },
  });
  assert.equal(entries.length, 1, 'normalized call updates the preparing row in place');
  assert.equal(called.id, preparing.id, 'operation identity remains stable');
  assert.match(called.text, /Clicking ChatGPT/);
  assert.match(renderToolActivityEntry(called), /512, 340/, 'coordinates remain available in the expanded detail');

  applyToolActivityEvent(entries, 'progress', {
    toolCallId: 'call_click_1',
    action: 'desktop_click',
    message: 'Verifying screenshot anchor',
  });
  assert.equal(entries.length, 1, 'progress does not append another tool row');
  assert.equal(entries[0].activity.progress, 'Verifying screenshot anchor');

  const result = applyToolActivityEvent(entries, 'result', {
    toolCallId: 'call_click_1',
    action: 'desktop_click',
    args: { x: 512, y: 340, window: 'ChatGPT' },
    result: 'Clicked successfully',
    error: false,
    durationMs: 420,
  });
  assert.equal(entries.length, 2, 'transport retains call and result for replay');
  assert.equal(result.type, 'result');
  assert.match(result.text, /Clicked ChatGPT · 420 ms/);
  const visible = coalesceToolActivityEntries(entries);
  assert.equal(visible.length, 1, 'the visible call changes into its completed state');
  assert.match(renderToolActivityEntry(visible[0]), /Clicked ChatGPT · 420 ms/);
}

{
  const entries = [];
  const restored = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'run_restored_1',
    action: 'workspace_run',
    args: { command: 'npm test' },
    terminal: { runId: 'run_restored_1', state: 'exited', exitCode: 0 },
  });
  assert.equal(restored.activity.terminal.completed, true, 'recovered process snapshots preserve their completed state');
  assert.doesNotMatch(renderToolActivityEntry(restored), /<em>streaming<\/em>/, 'rehydrated exited terminals render as completed');
}


{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'skill_read_1',
    action: 'skill_read',
    args: { id: 'checkout-workflow' },
  });
  applyToolActivityEvent(entries, 'result', {
    toolCallId: 'skill_read_1',
    action: 'skill_read',
    args: { id: 'checkout-workflow' },
    result: '---\nname: Checkout workflow\ndescription: Guides a safe checkout.\n---\n# Checkout',
    error: false,
  });
  const html = renderToolActivityEntry(entries[1], (value) => String(value));
  assert.match(html, /tool-activity-disclosure/);
  assert.match(html, /tool-activity-chevron/);
  assert.match(html, /checkout-workflow/);
  assert.match(html, /Guides a safe checkout/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'wait_1',
    action: 'background_ops',
    args: { action: 'wait', background_ids: ['agent_1'], wait_ms: 1000 },
    at: Date.now() - 1500,
  });
  const visible = coalesceToolActivityEntries(entries);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].activity.kind, 'result', 'elapsed background wait loses its spinner');
  assert.match(renderToolActivityEntry(visible[0]), /wait limit reached/i);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'file_edit_1',
    action: 'apply_patch',
    args: { path: 'app.js', patch: '*** Begin Patch\n@@\n-old\n+new\n*** End Patch' },
  });
  applyToolActivityEvent(entries, 'result', {
    toolCallId: 'file_edit_1',
    action: 'apply_patch',
    args: { path: 'app.js', patch: '*** Begin Patch\n@@\n-old\n+new\n*** End Patch' },
    result: 'Done',
    error: false,
  });
  const html = renderToolActivityEntry(entries[1], (value) => String(value));
  assert.match(html, /tool-activity-disclosure/);
  assert.match(html, /tool-activity-file-diff/);
  assert.match(html, /tool-activity-diff-line is-removed/);
  assert.match(html, /tool-activity-diff-marker[^>]*>−</);
  assert.match(html, /tool-activity-diff-code">old</);
  assert.match(html, /tool-activity-diff-line is-added/);
  assert.match(html, /tool-activity-diff-marker[^>]*>\+</);
  assert.match(html, />new<\/span>/);
  assert.doesNotMatch(html, /unchanged-four/);
  const cached = coalesceToolActivityEntries(JSON.parse(JSON.stringify(entries)));
  assert.equal(cached.length, 1, 'file edit shows one expandable row');
  assert.match(renderToolActivityEntry(cached[0]), /tool-activity-diff-line is-added/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'file_replace_1',
    action: 'workspace_edit',
    args: { action: 'find_replace', path: 'app.js', find: 'const oldValue = 1;', replace: 'const newValue = 2;' },
  });
  applyToolActivityEvent(entries, 'result', {
    toolCallId: 'file_replace_1',
    action: 'workspace_edit',
    args: { action: 'find_replace', path: 'app.js', find: 'const oldValue = 1;', replace: 'const newValue = 2;' },
    result: 'Updated app.js (1 occurrence replaced).',
    error: false,
  });
  const html = renderToolActivityEntry(entries[1], (value) => String(value));
  assert.match(html, /tool-activity-disclosure/);
  assert.match(html, /tok-keyword">const<\/span> oldValue = <span class="tok-number">1<\/span>;/);
  assert.match(html, /tok-keyword">const<\/span> newValue = <span class="tok-number">2<\/span>;/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'html_replace_1',
    action: 'workspace_edit',
    args: {
      action: 'find_replace',
      path: 'dashboard.html',
      find: '<div class="cards"><div class="card"><strong>48</strong></div></div>',
      replace: '<div class="cards"><div class="card"><strong>49</strong></div></div>',
    },
  });
  applyToolActivityEvent(entries, 'result', {
    toolCallId: 'html_replace_1',
    action: 'workspace_edit',
    args: {
      action: 'find_replace',
      path: 'dashboard.html',
      find: '<div class="cards"><div class="card"><strong>48</strong></div></div>',
      replace: '<div class="cards"><div class="card"><strong>49</strong></div></div>',
    },
    result: 'Updated dashboard.html.',
    error: false,
  });
  const html = renderToolActivityEntry(entries[1], (value) => String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  assert.match(html, /tool-activity-diff-line is-removed/);
  assert.match(html, /tool-activity-diff-line is-added/);
  assert.match(html, /tok-tag">div<\/span> <span class="tok-attr">class<\/span>=<span class="tok-string">"cards"<\/span>/);
  assert.doesNotMatch(html, /cards"&gt;&lt;div/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', { toolCallId: 'persist_open_1', action: 'workspace_read', args: { action: 'read', path: 'main.cpp' } });
  const html = renderToolActivityEntry(entries[0], (value) => String(value));
  assert.match(html, /tool-activity-entry-summary/);
  assert.doesNotMatch(html, /data-tool-disclosure-key="activity:persist_open_1:operation"/);
  assert.doesNotMatch(html, /tool-activity-details|Arguments|Result/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    toolCallId: 'command_live_1',
    action: 'workspace_run',
    args: { action: 'run', command: 'npm test' },
  });
  applyCommandProcessEvent(entries, 'process_run_started', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', sessionId: 'chat_1', command: 'npm test', state: 'running', outputSeq: 0 },
  });
  applyCommandProcessEvent(entries, 'process_run_output', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', state: 'running', outputSeq: 1 },
    sequence: 1,
    stream: 'stdout',
    chunk: '\u001b[32mPASS\u001b[0m first\n',
  });
  applyCommandProcessEvent(entries, 'process_run_output', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', state: 'running', outputSeq: 2 },
    sequence: 2,
    stream: 'stderr',
    chunk: 'warning second\n',
  });
  applyCommandProcessEvent(entries, 'process_run_output', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', state: 'running', outputSeq: 1 },
    sequence: 1,
    chunk: 'duplicate ignored\n',
  });
  assert.equal(entries[0].activity.terminal.output, 'PASS first\nwarning second\n');
  assert.equal(coalesceToolActivityEntries(entries)[0].activity.terminal.output, 'PASS first\nwarning second\n');
  let html = renderToolActivityEntry(entries[0], (value) => String(value));
  assert.match(html, /tool-command-terminal is-live/);
  assert.match(html, /data-command-run-id="run_live_1" open/);
  assert.doesNotMatch(html, /duplicate ignored|\u001b/);
  const staleRender = JSON.parse(JSON.stringify(entries[0]));
  appendCommandTerminalChunkToDom('run_live_1', 'third line\n', 3);
  appendCommandTerminalChunkToDom('run_live_1', 'duplicate third\n', 3);
  const rerendered = renderToolActivityEntry(staleRender, (value) => String(value));
  assert.match(rerendered, /third line/, 'a timeline rerender keeps the latest streamed output');
  assert.doesNotMatch(rerendered, /duplicate third/, 'repeated transport events do not append twice');
  const operation = entries.find((entry) => entry?.activity?.terminal?.runId === 'run_live_1' && entry.activity.kind === 'operation');
  const ended = applyCommandProcessEvent([operation], 'process_run_update', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', state: 'exited', exitCode: 0, outputSeq: 2 },
  });
  assert.equal(ended.completed, true, 'a terminal process snapshot ends the inline terminal even when its event name is update');
  html = renderToolActivityEntry(operation, (value) => String(value));
  assert.match(html, /tool-command-terminal is-complete/);
  assert.doesNotMatch(html, /<em>streaming<\/em>/);

  applyCommandProcessEvent(entries, 'process_run_exited', {
    run: { runId: 'run_live_1', toolCallId: 'command_live_1', state: 'exited', exitCode: 0, durationMs: 850, outputSeq: 2 },
  });
  applyToolActivityEvent(entries, 'result', {
    toolCallId: 'command_live_1',
    action: 'workspace_run',
    args: { action: 'run', command: 'npm test' },
    result: 'tests passed',
    error: false,
    extra: { runId: 'run_live_1' },
  });
  html = renderToolActivityEntry(entries[1], (value) => String(value));
  assert.match(html, /tool-command-terminal is-complete/);
  assert.doesNotMatch(html, /data-command-run-id="run_live_1" open/);
  assert.match(html, /PASS first/);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'prepare', { id: 'batch_window', action: 'desktop_window' });
  applyToolActivityEvent(entries, 'prepare', { id: 'batch_input', action: 'desktop_input' });
  applyToolActivityEvent(entries, 'call', { id: 'batch_window', action: 'desktop_window' });
  applyToolActivityEvent(entries, 'result', { id: 'batch_window', action: 'desktop_window', result: 'ok', error: false });
  assert.deepEqual(
    entries.map((entry) => `${entry.activity.callId}:${entry.activity.kind}`),
    ['batch_window:operation', 'batch_window:result', 'batch_input:operation'],
    'a result is inserted directly below its matching call even when later calls prepared first',
  );
  applyToolActivityEvent(entries, 'call', { id: 'batch_input', action: 'desktop_input' });
  applyToolActivityEvent(entries, 'result', { id: 'batch_input', action: 'desktop_input', result: 'ok', error: false });
  assert.deepEqual(
    entries.map((entry) => `${entry.activity.callId}:${entry.activity.kind}`),
    ['batch_window:operation', 'batch_window:result', 'batch_input:operation', 'batch_input:result'],
  );
  assert.equal(toolActivitySummary(entries), '2 desktop actions', 'related desktop actions collapse into one clean summary');
}

{
  const legacy = [
    {
      type: 'tool',
      text: 'Preparing dev_source_read',
      extra: { event: 'tool_call', toolName: 'dev_source_read', args: { action: 'stats', file: 'src/gateway/missing-helper.ts' }, stepNum: 1 },
    },
    {
      type: 'error',
      text: 'ERROR: src/gateway/missing-helper.ts not found',
      extra: { event: 'tool_result', toolName: 'dev_source_read', args: { action: 'stats', file: 'src/gateway/missing-helper.ts' }, error: true, stepNum: 1 },
    },
    {
      type: 'tool',
      text: 'Preparing dev_source_read',
      extra: { event: 'tool_call', toolName: 'dev_source_read', args: { action: 'grep', pattern: 'class Win32DesktopHelper' }, stepNum: 2 },
    },
    {
      type: 'result',
      text: JSON.stringify({ match_count: 1, returned_count: 1 }),
      extra: { event: 'tool_result', toolName: 'dev_source_read', args: { action: 'grep', pattern: 'class Win32DesktopHelper' }, error: false, stepNum: 2 },
    },
    {
      type: 'tool',
      text: 'Preparing dev_source_read',
      extra: { event: 'tool_call', toolName: 'dev_source_read', args: { action: 'read', file: 'src/gateway/desktop-platform-win32-helper.ts', start_line: 1 }, stepNum: 3 },
    },
    {
      type: 'result',
      text: 'source text containing the phrase verification failed inside a comment',
      extra: { event: 'tool_result', toolName: 'dev_source_read', args: { action: 'read', file: 'src/gateway/desktop-platform-win32-helper.ts', start_line: 1 }, error: false, stepNum: 3 },
    },
    {
      type: 'tool',
      text: 'Preparing dev_source_read',
      extra: { event: 'tool_call', toolName: 'dev_source_read', args: { action: 'read', file: 'src/gateway/desktop-platform-win32-helper.ts', start_line: 125 }, stepNum: 4 },
    },
    {
      type: 'result',
      text: 'more source text',
      extra: { event: 'tool_result', toolName: 'dev_source_read', args: { action: 'read', file: 'src/gateway/desktop-platform-win32-helper.ts', start_line: 125 }, error: false, stepNum: 4 },
    },
  ];
  const rows = coalesceToolActivityEntries(legacy);
  assert.equal(rows.filter((entry) => entry.activity?.kind === 'operation').length, 0);
  assert.equal(rows.filter((entry) => entry.activity?.kind === 'result').length, 4);
  assert.equal(rows.filter((entry) => entry.type === 'error').length, 1, 'structured error metadata is authoritative');
  const summary = toolActivitySummary(legacy);
  assert.match(summary, /2 file reads/);
  assert.match(summary, /failed/i);
  assert.doesNotMatch(summary, /Read 3 files/i);
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', { id: 'literal_error_text', action: 'read_file', args: { path: 'example.txt' } });
  applyToolActivityEvent(entries, 'result', {
    id: 'literal_error_text',
    action: 'read_file',
    result: 'ERROR: this is literal file content, not a failed operation',
    error: false,
  });
  assert.equal(entries[1].type, 'result', 'result text never overrides explicit success metadata');
}

{
  const entries = [];
  applyToolActivityEvent(entries, 'call', {
    id: 'command_1',
    action: 'run_command',
    args: { command: 'npm test', api_key: 'should-not-render', nested: { password: 'also-hidden' } },
  });
  applyToolActivityEvent(entries, 'result', {
    id: 'command_1',
    action: 'run_command',
    args: { command: 'npm test', api_key: 'should-not-render', nested: { password: 'also-hidden' } },
    result: '24 tests passed',
    durationMs: 3200,
  });
  const html = entries.map((entry) => renderToolActivityEntry(entry, (value) => String(value))).join('\n');
  assert.match(html, /class="tool-activity-entry"/);
  assert.doesNotMatch(html, /tool-activity-kicker/);
  assert.doesNotMatch(html, /tool-activity-state/);
  assert.doesNotMatch(html, /tool-activity-details|Arguments|Result|\[redacted\]/);
  assert.doesNotMatch(html, /should-not-render|also-hidden/);
  assert.match(html, /Ran command · npm test · 3\.2 s/);
  assert.doesNotMatch(html, /Command finished|Workspace Run/);
}

{
  for (const action of ['workspace_run', 'run_command', 'terminal', 'shell', 'shell_command', 'terminal_run', 'start_process']) {
    const entries = [];
    applyToolActivityEvent(entries, 'call', { id: `alias_${action}`, action, args: { action: 'run', command: 'npm test' } });
    applyToolActivityEvent(entries, 'result', { id: `alias_${action}`, action, args: { action: 'run', command: 'npm test' }, result: 'ok', error: false });
    assert.equal(entries[0].text, 'Running command · npm test', `${action} uses the live command label`);
    assert.match(entries[1].text, /^Ran command · npm test/, `${action} uses the completed command label`);
    assert.doesNotMatch(entries.map((entry) => entry.text).join('\n'), /Command finished|Workspace Run/);
  }
}

{
  // A reconnect can replay the retained stream from sequence zero. The same
  // call/result frames must reconcile into the existing rows instead of
  // appending a second copy of the tool activity.
  const entries = [];
  const call = {
    streamId: 'replay_stream_1',
    seq: 14,
    stepNum: 3,
    action: 'workspace_read',
    args: { action: 'read', path: 'src/app.js' },
  };
  const result = {
    streamId: 'replay_stream_1',
    seq: 15,
    stepNum: 3,
    action: 'workspace_read',
    args: { action: 'read', path: 'src/app.js' },
    result: 'const app = true;',
    error: false,
  };
  applyToolActivityEvent(entries, 'call', call);
  applyToolActivityEvent(entries, 'result', result);
  applyToolActivityEvent(entries, 'call', call);
  applyToolActivityEvent(entries, 'result', result);
  assert.equal(entries.length, 2, 'replayed sequenced call/result frames remain one operation/result pair');
  assert.equal(entries.filter((entry) => entry.activity?.kind === 'operation').length, 1);
  assert.equal(entries.filter((entry) => entry.activity?.kind === 'result').length, 1);
}

console.log('[tool-activity-stream] two-row lifecycle, compact tool/result rows, and terminal output passed');

// Replayed failures can retain the pre-exit terminal snapshot.
{
  const failed = renderToolActivityEntry({ activity: {
    action: 'workspace_run', kind: 'result', family: 'command', ok: false,
    result: 'Command failed [exit 1]', terminal: { runId: 'failed-replay', state: 'running', completed: false },
  } });
  assert.match(failed, /data-activity-status="failed"/);
  assert.doesNotMatch(failed, /Live terminal|<em>streaming<\/em>/);
  assert.match(failed, /Terminal output/);
}

// A returned tool observation is not evidence that its supervised process exited.
for (const [name, observation, state] of [
  ['still-running', { runId: 'active-run', result: '[still running]' }, 'running'],
  ['running-status', { runId: 'active-run', status: 'running', result: 'Process started' }, 'running'],
  ['explicit-running', { terminal: { runId: 'active-run', state: 'running' }, result: 'Process started' }, 'running'],
  ['exited', { runId: 'active-run', result: 'done [exit 0]' }, 'exited'],
  ['exit-code', { runId: 'active-run', exitCode: 0, result: 'done' }, 'exited'],
  ['killed', { runId: 'active-run', status: 'killed', result: 'Stopped' }, 'exited'],
]) {
  const entries = [];
  applyToolActivityEvent(entries, 'call', { toolCallId: name, action: 'workspace_run', args: { action: 'run', command: 'node worker.js' } });
  const entry = applyToolActivityEvent(entries, 'result', { toolCallId: name, action: 'workspace_run', args: { action: 'run' }, ...observation });
  assert.equal(entry.activity.terminal.state, state, name);
  assert.equal(entry.activity.terminal.completed === true, state === 'exited', name);
  assert.match(renderToolActivityEntry(entry), state === 'exited' ? /completed/i : /running/i, name);
}

// Multi-query web_search and multi-URL web_fetch must show every angle, not only the first.
{
  const entries = [];
  const called = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'ws_multi', action: 'web_search',
    args: { query: 'NFL week 8 odds', queries: ['NFL schedule Oct 25', 'NBA odds Oct 25', 'NFL week 8 odds'] },
  });
  assert.match(called.text, /3 queries in parallel/, 'multi-query search label shows the query count');
  const done = applyToolActivityEvent(entries, 'result', { toolCallId: 'ws_multi', action: 'web_search', ok: true, result: 'ok' });
  const html = renderToolActivityEntry(done);
  assert.match(html, /Query 1/); assert.match(html, /Query 3/); assert.match(html, /NBA odds Oct 25/);
  assert.doesNotMatch(html, /Query 4/, 'duplicate of primary query is not listed twice');
}
{
  const entries = [];
  const single = applyToolActivityEvent(entries, 'call', { toolCallId: 'ws_single', action: 'web_search', args: { query: 'only one', queries: [] } });
  assert.match(single.text, /Searching the web for/, 'single-query label unchanged');
}
{
  const entries = [];
  const called = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'wf_multi', action: 'web_fetch',
    args: { urls: ['https://www.espn.com/a', 'https://espn.com/b', 'https://nfl.com/c'] },
  });
  assert.match(called.text, /3 pages in parallel/, 'multi-URL fetch label shows the page count');
  assert.match(called.text, /espn\.com, nfl\.com/, 'hosts are deduped');
  const done = applyToolActivityEvent(entries, 'result', { toolCallId: 'wf_multi', action: 'web_fetch', ok: true, result: 'ok' });
  const html = renderToolActivityEntry(done);
  assert.match(html, /Page 3/); assert.match(html, /nfl\.com\/c/);
}

// Collapsed summary counts the real fan-out (queries / pages), not just tool calls.
{
  const entries = [];
  applyToolActivityEvent(entries, 'call', { toolCallId: 's1', action: 'web_search', args: { query: 'a', queries: ['b', 'c'] } });
  applyToolActivityEvent(entries, 'result', { toolCallId: 's1', action: 'web_search', ok: true, result: 'ok' });
  applyToolActivityEvent(entries, 'call', { toolCallId: 's2', action: 'web_search', args: { query: 'd', queries: ['e'] } });
  applyToolActivityEvent(entries, 'result', { toolCallId: 's2', action: 'web_search', ok: true, result: 'ok' });
  applyToolActivityEvent(entries, 'call', { toolCallId: 'f1', action: 'web_fetch', args: { urls: ['https://a.com/1', 'https://b.com/2'] } });
  applyToolActivityEvent(entries, 'result', { toolCallId: 'f1', action: 'web_fetch', ok: true, result: 'ok' });
  applyToolActivityEvent(entries, 'call', { toolCallId: 'f2', action: 'web_fetch', args: { url: 'https://c.com/3' } });
  applyToolActivityEvent(entries, 'result', { toolCallId: 'f2', action: 'web_fetch', ok: true, result: 'ok' });
  const summary = toolActivitySummary(entries);
  assert.match(summary, /2 web searches · 5 queries/, `summary shows query fan-out: ${summary}`);
  assert.match(summary, /2 page fetches · 3 pages/, `summary shows page fan-out: ${summary}`);
}
console.log('[tool-activity-stream] multi-query search / multi-URL fetch labels passed');

{
  // tool_call wraps every connected-app / MCP call; rows must name the real tool.
  const entries = [];
  applyToolActivityEvent(entries, 'prepare', { id: 'tc1', action: 'tool_call' });
  const running = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'tc1',
    action: 'tool_call',
    args: { name: 'connector_github_list_prs', arguments: { state: 'open' } },
  });
  assert.equal(entries.length, 1, 'wrapped call updates its preparing row');
  assert.match(running.text, /Using GitHub · list PRs/, `running label names the inner tool: ${running.text}`);
  const done = applyToolActivityEvent(entries, 'result', { toolCallId: 'tc1', action: 'tool_call', ok: true, result: '[]' });
  assert.match(done.text, /Used GitHub · list PRs/, `finished label keeps the inner tool: ${done.text}`);
  assert.doesNotMatch(done.text, /Tool Call/, 'never shows the bare wrapper name');

  const api = applyToolActivityEvent(entries, 'call', {
    toolCallId: 'tc2', action: 'tool_call', args: JSON.stringify({ name: 'connector_github_api_request', arguments: { method: 'GET' } }),
  });
  assert.match(api.text, /GitHub · API request/, `string args are parsed: ${api.text}`);

  const mcp = applyToolActivityEvent(entries, 'call', { toolCallId: 'tc3', action: 'tool_call', args: { name: 'mcp__vercel__list_deployments' } });
  assert.match(mcp.text, /Vercel · list deployments/, `MCP names are readable: ${mcp.text}`);

  const inner = applyToolActivityEvent(entries, 'call', { toolCallId: 'tc4', action: 'tool_call', args: { name: 'web_search', arguments: { query: 'nq futures' } } });
  assert.match(inner.text, /Searching the web for .*nq futures/, `known inner tools reuse their own describer: ${inner.text}`);

  const bare = applyToolActivityEvent(entries, 'call', { toolCallId: 'tc5', action: 'tool_call', args: {} });
  assert.match(bare.text, /Using a connected tool/, `nameless wrapper is neutral: ${bare.text}`);
  assert.doesNotMatch(bare.text, /undefined|Tool Call/);

  const search = applyToolActivityEvent(entries, 'call', { toolCallId: 'ts1', action: 'tool_search', args: { query: 'list github pull requests' } });
  assert.match(search.text, /Searching tools for .*list github pull requests/, search.text);
  const searched = applyToolActivityEvent(entries, 'result', { toolCallId: 'ts1', action: 'tool_search', ok: true, result: 'ok' });
  assert.match(searched.text, /Searched tools for .*list github pull requests/, searched.text);

  applyToolActivityEvent(entries, 'call', { toolCallId: 'u1', action: 'mystery_tool', args: { query: 'abc' } });
  const fallback = applyToolActivityEvent(entries, 'result', { toolCallId: 'u1', action: 'mystery_tool', ok: true, result: 'ok' });
  assert.match(fallback.text, /Mystery Tool completed · abc/, `generic success keeps its target: ${fallback.text}`);
}
console.log('[tool-activity-stream] tool_call / tool_search connector labels passed');
