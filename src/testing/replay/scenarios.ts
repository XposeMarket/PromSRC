/**
 * Replay scenarios for the shared turn loop (handleChat).
 *
 * kind 'contract'  : current behaviour we rely on. Must pass; CI fails if not.
 * kind 'known_gap' : the intended behaviour, written down before the fix. It is
 *                    expected to fail today (reported as XFAIL). When a fix
 *                    lands and it starts passing, the runner fails loudly so
 *                    the scenario gets promoted to 'contract' in the same PR.
 *
 * Every scenario runs the real runtime: prompt/context assembly, tool surface,
 * policy + approval queue, executeTool, loop detector, abort handling. Only
 * the model (ScriptedProvider) and side-effect tools (stubs) are fake.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ReplayTurnInput, ReplayTurnRun } from './harness';
import { lastToolResultText, toolMessagesIn, type ScriptStep } from './scripted-provider';

export interface ReplayScenario {
  id: string;
  kind: 'contract' | 'known_gap';
  /** What the runtime must do, in one sentence. */
  contract: string;
  input: ReplayTurnInput;
  check(run: ReplayTurnRun): void;
}

const NEXT_JOB = { name: 'workspace_run', args: { action: 'run', command: 'node next.js' } };
const resultsOf = (run: ReplayTurnRun) => (Array.isArray(run.result?.toolResults) ? run.result.toolResults : []);

/**
 * `rounds` consecutive rounds of two distinct parallel-safe reads, then a final
 * text. Side requests the runtime makes mid-turn (context compaction) carry no
 * tool surface; they get a canned summary and do not advance the round count.
 */
function parallelReadRounds(rounds: number): ScriptStep[] {
  let mainCalls = 0;
  const step: ScriptStep = (request) => {
    if (request.toolNames.length === 0) return { text: 'Summary: listing skills in parallel rounds.' };
    const round = mainCalls;
    mainCalls += 1;
    if (round >= rounds) return { text: 'All listed.' };
    return {
      toolCalls: [
        { name: 'skill_list', args: { query: `alpha ${round}` } },
        { name: 'skill_list', args: { query: `beta ${round}` } },
      ],
    };
  };
  return Array.from({ length: rounds * 3 }, () => step);
}

export const scenarios: ReplayScenario[] = [
  {
    id: 'text-answer',
    kind: 'contract',
    contract: 'A plain answer takes one model call, streams once and ends with exactly one final response.',
    input: { message: 'Say hello', script: [{ text: 'Hello Raul.' }] },
    check(run) {
      assert.equal(run.error, null);
      assert.equal(run.result?.text, 'Hello Raul.');
      assert.equal(run.provider.requests.length, 1);
      assert.equal(run.finalEvents, 1, 'exactly one final_response_start');
      assert.deepEqual(run.dispatched, []);
      assert.ok(run.provider.requests[0].toolNames.length > 0, 'model is offered a tool surface');
    },
  },
  {
    id: 'tool-round-trip',
    kind: 'contract',
    contract: 'A tool call executes once and its result goes back to the model under the same tool_call_id.',
    input: {
      message: 'Run the read-only skill_list tool to inspect the coding skills.',
      script: [{ toolCalls: [{ id: 'call_rt', name: 'skill_list', args: { query: 'coding' } }] }, { text: 'Listed.' }],
    },
    check(run) {
      assert.equal(run.result?.text, 'Listed.');
      assert.deepEqual(run.dispatched, ['skill_list']);
      assert.equal(run.provider.requests.length, 2);
      const fed = toolMessagesIn(run.provider.requests[1]);
      assert.equal(fed.length, 1);
      assert.equal(fed[0].tool_call_id, 'call_rt');
      assert.match(lastToolResultText(run.provider.requests[1]), /totalInstalled/);
      assert.equal(run.finalEvents, 1);
    },
  },
  {
    id: 'parallel-tool-results-paired',
    kind: 'contract',
    contract: 'Two tool calls in one step both execute and each result is paired with its own tool_call_id.',
    input: {
      message: 'Fetch and list',
      tools: { web_fetch: (args) => ({ result: `body of ${args.url}` }) },
      script: [
        { toolCalls: [
          { id: 'call_a', name: 'web_fetch', args: { url: 'https://a.test' } },
          { id: 'call_b', name: 'skill_list', args: { query: 'x' } },
        ] },
        { text: 'Both done.' },
      ],
    },
    check(run) {
      assert.deepEqual([...run.dispatched].sort(), ['skill_list', 'web_fetch']);
      const fed = toolMessagesIn(run.provider.requests[1]);
      const byId = new Map(fed.map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(byId.get('call_a') || '', /body of https:\/\/a\.test/);
      assert.match(byId.get('call_b') || '', /totalInstalled/);
      assert.equal(run.result?.text, 'Both done.');
    },
  },
  {
    id: 'skipped-parallel-group-leader',
    kind: 'contract',
    contract: 'Repeated calls skipped by the ordered loop stay skipped in mixed and fully parallel batches.',
    input: {
      message: 'Inspect the skill catalog and fetch two reference pages.',
      tools: { web_fetch: (args) => ({ result: String(args.url) }) },
      script: [
        ...Array.from({ length: 5 }, () => ({ toolCalls: [{ name: 'skill_list', args: { query: 'catalog' } }] })),
        { toolCalls: [
          { name: 'skill_list', args: { query: 'catalog' } },
          { name: 'web_fetch', args: { url: 'https://a.test' } },
          { name: 'web_fetch', args: { url: 'https://a.test' } },
        ] },
        { toolCalls: [
          { name: 'web_fetch', args: { url: 'https://b.test' } },
          { name: 'skill_list', args: { query: 'catalog' } },
        ] },
        { text: 'Checked.' },
      ],
    },
    check(run) {
      assert.equal(run.dispatched.filter(name => name === 'skill_list').length, 5);
      assert.equal(run.dispatched.filter(name => name === 'web_fetch').length, 3);
      assert.equal(run.result?.text, 'Checked.');
    },
  },
  {
    id: 'blocked-read-stays-out-of-parallel-group',
    kind: 'contract',
    contract: 'A read the equivalent-failure guard blocks is never dispatched as a member of a parallel group.',
    input: {
      message: 'Read missing.txt and fetch the reference page.',
      tools: {
        web_fetch: (args) => ({ result: `body of ${args.url}` }),
        read_file: () => ({ result: 'File not found: missing.txt', error: true }),
      },
      script: [
        { toolCalls: [{ id: 'call_miss_1', name: 'read_file', args: { filename: 'missing.txt' } }] },
        { toolCalls: [{ id: 'call_miss_2', name: 'read_file', args: { filename: 'missing.txt' } }] },
        { toolCalls: [
          { id: 'call_fetch_1', name: 'web_fetch', args: { url: 'https://a.test' } },
          { id: 'call_miss_3', name: 'read_file', args: { filename: 'missing.txt' } },
          { id: 'call_fetch_2', name: 'web_fetch', args: { url: 'https://a.test' } },
        ] },
        { text: 'Pivoted.' },
      ],
    },
    check(run) {
      assert.deepEqual(run.dispatchedCalls.map(call => `${call.name} ${call.args?.url ?? call.args?.filename}`), [
        'read_file missing.txt',
        'read_file missing.txt',
        'web_fetch https://a.test',
        'web_fetch https://a.test',
      ]);
      const fed = new Map(toolMessagesIn(run.provider.requests[3]).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_miss_3') || '', /READ RETRY BLOCKED/);
      assert.match(fed.get('call_fetch_1') || '', /body of https:\/\/a\.test/);
      assert.match(fed.get('call_fetch_2') || '', /body of https:\/\/a\.test/);
      assert.equal(run.result?.text, 'Pivoted.');
    },
  },
  {
    id: 'skipped-lazy-group-leader-runs-members-serially',
    kind: 'contract',
    contract: 'When the ordered loop blocks a lazy group leader, the group never launches and its members run once, serially, without group metadata.',
    input: {
      message: 'Read missing.txt and fetch two reference pages.',
      tools: {
        web_fetch: (args) => ({ result: `body of ${args.url}` }),
        read_file: () => ({ result: 'File not found: missing.txt', error: true }),
      },
      script: [
        { toolCalls: [{ id: 'call_miss_1', name: 'read_file', args: { filename: 'missing.txt' } }] },
        // Groups: [read, fetch a] then [read, fetch b]. The second leader passes
        // preflight but fails the guard once the first read fails again.
        { toolCalls: [
          { id: 'call_miss_2', name: 'read_file', args: { filename: 'missing.txt' } },
          { id: 'call_fetch_a', name: 'web_fetch', args: { url: 'https://a.test' } },
          { id: 'call_miss_3', name: 'read_file', args: { filename: 'missing.txt' } },
          { id: 'call_fetch_b', name: 'web_fetch', args: { url: 'https://b.test' } },
        ] },
        { text: 'Pivoted.' },
      ],
    },
    check(run) {
      assert.deepEqual(run.dispatchedCalls.map(call => `${call.name} ${call.args?.url ?? call.args?.filename}`).sort(), [
        'read_file missing.txt',
        'read_file missing.txt',
        'web_fetch https://a.test',
        'web_fetch https://b.test',
      ]);
      const fed = new Map(toolMessagesIn(run.provider.requests[2]).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_miss_3') || '', /READ RETRY BLOCKED/);
      assert.match(fed.get('call_fetch_b') || '', /body of https:\/\/b\.test/);
      const toolCallEvent = (id: string) => run.events.find((entry) => entry.event === 'tool_call' && entry.data?.toolCallId === id)?.data;
      assert.equal(toolCallEvent('call_fetch_a')?.parallelSize, 2, 'the launched group carries its metadata');
      assert.equal(toolCallEvent('call_fetch_b')?.parallelGroupId, undefined, 'a member of a skipped group runs without group metadata');
      assert.equal(run.result?.text, 'Pivoted.');
    },
  },
  {
    id: 'loop-blocked-reordered-twin-stays-out-of-parallel-group',
    kind: 'contract',
    contract: 'A call the loop detector blocks under its key-order-independent identity is held before launch, even when its args key order differs from earlier repeats.',
    input: {
      message: 'Fetch the reference page.',
      tools: { web_fetch: (args) => ({ result: `body of ${args.url}` }) },
      script: [
        // 4 + 3 calls with the same args in two key orders: the duplicate guard
        // sees 4 and 3, the loop detector sees 7 of one call.
        ...Array.from({ length: 4 }, () => ({ toolCalls: [{ name: 'web_fetch', args: { url: 'https://a.test', max_chars: 100 } }] })),
        ...Array.from({ length: 3 }, () => ({ toolCalls: [{ name: 'web_fetch', args: { max_chars: 100, url: 'https://a.test' } }] })),
        // Groups: [fetch c, twin] then [fetch c]. The twin is the 8th repeat.
        { toolCalls: [
          { id: 'call_fetch_c1', name: 'web_fetch', args: { url: 'https://c.test' } },
          { id: 'call_twin', name: 'web_fetch', args: { max_chars: 100, url: 'https://a.test' } },
          { id: 'call_fetch_c2', name: 'web_fetch', args: { url: 'https://c.test' } },
        ] },
        { text: 'Pivoted.' },
      ],
    },
    check(run) {
      const urls = run.dispatchedCalls.map((call) => String(call.args?.url));
      assert.equal(urls.filter((url) => url === 'https://a.test').length, 7, 'the loop-blocked twin never launches');
      assert.equal(urls.filter((url) => url === 'https://c.test').length, 2);
      const fed = new Map(toolMessagesIn(run.provider.requests[8]).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_twin') || '', /Loop detector/);
      assert.match(fed.get('call_fetch_c1') || '', /body of https:\/\/c\.test/);
      assert.equal(run.result?.text, 'Pivoted.');
    },
  },
  {
    id: 'reordered-poll-twin-waits-for-earlier-twin',
    kind: 'contract',
    contract: 'A poll repeating an earlier poll of its batch under another key order never launches early, so it is never reported as blocked after it ran.',
    input: {
      message: 'Check on the background agent.',
      tools: { background_ops: () => ({ result: 'Agent bg-1 is still running.' }) },
      script: [
        // 19 unchanged polls leave the stale-poll gate one call short for the batch below.
        { toolCalls: Array.from({ length: 19 }, () => ({ name: 'background_ops', args: { action: 'status', id: 'bg-1' } })) },
        { toolCalls: [
          { id: 'call_poll_a', name: 'background_ops', args: { action: 'status', id: 'bg-1' } },
          { id: 'call_poll_b', name: 'background_ops', args: { id: 'bg-1', action: 'status' } },
        ] },
        { text: 'Still running.' },
      ],
    },
    check(run) {
      assert.equal(run.dispatched.filter((name) => name === 'background_ops').length, 20, 'the gated twin never runs');
      const fed = new Map(run.provider.requests.flatMap((request) => toolMessagesIn(request)).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_poll_a') || '', /still running/);
      assert.match(fed.get('call_poll_b') || '', /Loop detector/);
      assert.equal(run.result?.text, 'Still running.');
    },
  },
  {
    id: 'loop-blocked-reads-hold-fresh-range-of-same-file',
    kind: 'contract',
    contract: 'Loop-blocked reads count toward the equivalent-read guard in the lazy-group preflight, so a read it launches is never reported as blocked.',
    input: {
      message: 'Read notes.txt and fetch the reference page.',
      tools: {
        web_fetch: (args) => ({ result: `body of ${args.url}` }),
        read_file: (args) => ({ result: `notes.txt from line ${args.start_line}` }),
      },
      script: [
        // Two ranges, each read 7 times in two key orders: under the duplicate
        // guard, one short of the loop gate.
        ...[1, 11].map((start_line) => ({ toolCalls: [
          ...Array.from({ length: 4 }, () => ({ name: 'read_file', args: { filename: 'notes.txt', start_line, num_lines: 10 } })),
          ...Array.from({ length: 3 }, () => ({ name: 'read_file', args: { num_lines: 10, start_line, filename: 'notes.txt' } })),
        ] })),
        // One lazy group: the fetch leads; both repeats are loop-blocked.
        { toolCalls: [
          { id: 'call_fetch', name: 'web_fetch', args: { url: 'https://a.test' } },
          { id: 'call_range_1', name: 'read_file', args: { filename: 'notes.txt', start_line: 1, num_lines: 10 } },
          { id: 'call_range_11', name: 'read_file', args: { filename: 'notes.txt', start_line: 11, num_lines: 10 } },
          { id: 'call_range_21', name: 'read_file', args: { filename: 'notes.txt', start_line: 21, num_lines: 10 } },
        ] },
        { text: 'Pivoted.' },
      ],
    },
    check(run) {
      const fed = new Map(run.provider.requests.flatMap((request) => toolMessagesIn(request)).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_fetch') || '', /body of https:\/\/a\.test/);
      assert.match(fed.get('call_range_1') || '', /Loop detector/);
      assert.match(fed.get('call_range_11') || '', /Loop detector/);
      assert.match(fed.get('call_range_21') || '', /READ RETRY BLOCKED/);
      assert.equal(run.dispatchedCalls.filter((call) => call.args?.start_line === 21).length, 0, 'a blocked read was never launched');
      assert.equal(run.result?.text, 'Pivoted.');
    },
  },
  {
    id: 'repeat-of-settled-group-call-runs-in-later-group',
    kind: 'contract',
    contract: 'A call repeating a call from an earlier, already settled group of its batch still runs concurrently in its own group.',
    input: (() => {
      let inFlight = 0;
      let maxInFlight = 0;
      return {
        message: 'Read notes.txt, update it, then read todo.txt and notes.txt again.',
        tools: {
          read_file: async (args: any) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 20));
            inFlight -= 1;
            return { result: `${args.filename} (max in flight ${maxInFlight})` };
          },
          write_file: (args: any) => ({ result: `wrote ${args.filename}` }),
        },
        script: [
          // Groups: [read notes] [write notes] [read todo, read notes].
          { toolCalls: [
            { id: 'call_read_a1', name: 'read_file', args: { filename: 'notes.txt' } },
            { id: 'call_write_a', name: 'write_file', args: { filename: 'notes.txt', content: 'updated' } },
            { id: 'call_read_b', name: 'read_file', args: { filename: 'todo.txt' } },
            { id: 'call_read_a2', name: 'read_file', args: { filename: 'notes.txt' } },
          ] },
          { text: 'Done.' },
        ],
      };
    })(),
    check(run) {
      assert.deepEqual(run.dispatchedCalls.map((call) => `${call.name} ${call.args?.filename}`), [
        'read_file notes.txt',
        'write_file notes.txt',
        'read_file todo.txt',
        'read_file notes.txt',
      ]);
      const toolCallEvent = (id: string) => run.events.find((entry) => entry.event === 'tool_call' && entry.data?.toolCallId === id)?.data;
      assert.equal(toolCallEvent('call_read_a1')?.parallelGroupId, undefined);
      assert.equal(toolCallEvent('call_write_a')?.parallelGroupId, undefined);
      const lastGroup = toolCallEvent('call_read_b')?.parallelGroupId;
      assert.ok(lastGroup, 'the last two reads launch as a parallel group');
      assert.equal(toolCallEvent('call_read_a2')?.parallelGroupId, lastGroup);
      assert.equal(toolCallEvent('call_read_a2')?.parallelSize, 2);
      const fed = new Map(run.provider.requests.flatMap((request) => toolMessagesIn(request)).map((m) => [m.tool_call_id, String(m.content)]));
      assert.match(fed.get('call_write_a') || '', /wrote notes\.txt/);
      assert.match(fed.get('call_read_a2') || '', /max in flight 2/, 'the two reads overlapped');
      assert.equal(run.result?.text, 'Done.');
    },
  },
  {
    id: 'tool-crash-is-reported',
    kind: 'contract',
    contract: 'A tool that throws becomes an error result the model can see; the turn continues.',
    input: {
      message: 'Fetch it',
      tools: { web_fetch: () => { throw new Error('socket exploded'); } },
      script: [{ toolCalls: [{ name: 'web_fetch', args: { url: 'https://example.com' } }] }, { text: 'Handled the failure.' }],
    },
    check(run) {
      const [first] = resultsOf(run);
      assert.equal(first?.error, true);
      assert.match(String(first?.result), /socket exploded/);
      assert.match(lastToolResultText(run.provider.requests[1]), /socket exploded/);
      assert.equal(run.result?.text, 'Handled the failure.');
    },
  },
  {
    id: 'approval-granted-executes',
    kind: 'contract',
    contract: 'A commit-tier tool waits for approval and runs once it is approved.',
    input: {
      message: 'Write a note',
      approvals: 'approve',
      script: [{ toolCalls: [{ name: 'write_note', args: { content: 'replay approved note' } }] }, { text: 'Noted.' }],
    },
    check(run) {
      assert.deepEqual(run.approvals.map((a) => `${a.toolName}:${a.decision}`), ['write_note:approved']);
      const [first] = resultsOf(run);
      assert.equal(first?.error, false);
      assert.match(String(first?.result), /Note saved/);
    },
  },
  {
    id: 'approval-denied-blocks',
    kind: 'contract',
    contract: 'A denied approval stops the tool and tells the model it was denied.',
    input: {
      message: 'Write a note',
      approvals: 'deny',
      script: [{ toolCalls: [{ name: 'write_note', args: { content: 'replay denied note' } }] }, { text: 'Understood.' }],
    },
    check(run) {
      assert.deepEqual(run.approvals.map((a) => `${a.toolName}:${a.decision}`), ['write_note:denied']);
      const [first] = resultsOf(run);
      assert.equal(first?.error, true);
      assert.match(String(first?.result), /denied/i);
      assert.match(lastToolResultText(run.provider.requests[1]), /denied/i);
    },
  },
  {
    id: 'abort-during-generation',
    kind: 'contract',
    contract: 'Stopping a turn while the model is generating ends it promptly with no final answer.',
    input: { message: 'Write a long essay', abortAfterMs: 300, timeoutMs: 15_000, script: [{ text: 'never sent', delayMs: 20_000 }] },
    check(run) {
      assert.equal(run.aborted, true);
      assert.equal(run.timedOut, false);
      assert.ok(run.elapsedMs < 3_000, `turn ended ${run.elapsedMs}ms after start`);
      assert.equal(run.finalEvents, 0);
      assert.notEqual(run.result?.text, 'never sent');
    },
  },
  {
    id: 'abort-during-tool-stops-loop',
    kind: 'contract',
    contract: 'Stopping a turn while a tool runs never sends another model request.',
    input: {
      message: 'Fetch slowly',
      abortAfterMs: 300,
      timeoutMs: 15_000,
      tools: { web_fetch: async () => { await new Promise((r) => setTimeout(r, 1_500)); return { result: 'page body' }; } },
      script: [{ toolCalls: [{ name: 'web_fetch', args: { url: 'https://example.com' } }] }, { text: 'should never be requested' }],
    },
    check(run) {
      assert.equal(run.aborted, true);
      assert.equal(run.timedOut, false);
      assert.equal(run.provider.requests.length, 1, 'no model call after the abort');
      assert.equal(run.finalEvents, 0);
    },
  },
  {
    id: 'provider-error-is-not-success',
    kind: 'contract',
    contract: 'A provider failure surfaces as an error, never as a successful answer.',
    input: { message: 'Say hi', script: [{ throw: 'ECONNRESET socket hang up' }, { text: 'Hi (should not appear).' }] },
    check(run) {
      assert.match(String(run.result?.text ?? run.error?.message ?? ''), /ECONNRESET/);
      assert.notEqual(run.result?.text, 'Hi (should not appear).');
      assert.equal(run.finalEvents, 0);
    },
  },
  {
    id: 'loop-detector-blocks-repeats',
    kind: 'contract',
    contract: 'Identical repeated tool calls stop executing after a handful and the model is told why.',
    input: {
      message: 'Keep listing',
      script: Array.from({ length: 12 }, () => ({ toolCalls: [{ name: 'skill_list', args: { query: 'loop' } }] })),
      providerOptions: { onExhausted: 'final_text', exhaustedText: 'Stopping.' },
    },
    check(run) {
      const results = resultsOf(run);
      const executed = results.filter((r: any) => !r.error).length;
      assert.ok(executed <= 6, `identical call executed ${executed} times`);
      assert.ok(results.some((r: any) => /Loop detector/.test(String(r.result))), 'model saw a loop-detector message');
    },
  },
  {
    id: 'harness-blocks-unstubbed-side-effects',
    kind: 'contract',
    contract: 'Replay safety: a side-effect tool with no stub is blocked and never touches the machine.',
    input: {
      message: 'Run a command',
      script: [
        // run_command is outside the core surface; activate its category first
        // so the call is offered and reaches the harness interception.
        { toolCalls: [{ name: 'request_tool_category', args: { category: 'workspace_write' } }] },
        { toolCalls: [{ name: 'run_command', args: { command: 'echo hi' } }] },
        { text: 'Ok.' },
      ],
    },
    check(run) {
      assert.deepEqual(run.blockedTools, ['run_command']);
      const runResult = resultsOf(run).find((entry: any) => entry?.name === 'run_command');
      assert.match(String(runResult?.result), /blocked in the replay harness/);
    },
  },

  // ── Dispatch policy (src/gateway/chat/tool-dispatch-policy.ts) ───────────────
  // These five started as known gaps in #615 and were fixed by enforcing the
  // tool surface, approval release and an idle-round ceiling at dispatch.
  {
    id: 'unknown-tool-needs-no-approval',
    kind: 'contract',
    contract: 'A tool that does not exist fails immediately; the user is never asked to approve it.',
    input: {
      message: 'Do it',
      approvals: 'approve',
      timeoutMs: 8_000,
      script: [{ toolCalls: [{ name: 'definitely_not_a_tool', args: {} }] }, { text: 'Recovered.' }],
    },
    check(run) {
      assert.deepEqual(run.approvals, [], 'no approval for a nonexistent tool');
      assert.match(String(resultsOf(run)[0]?.result), /Unknown tool/);
      assert.deepEqual(run.dispatched, []);
      assert.equal(run.result?.text, 'Recovered.');
    },
  },
  {
    id: 'tool-outside-surface-is-refused',
    kind: 'contract',
    contract: 'The runtime only executes tools that were offered to the model this turn.',
    input: {
      message: 'Take a screenshot',
      // Stubbed so that, if it is dispatched, it "succeeds" harmlessly.
      tools: { desktop_screenshot: () => ({ result: 'captured (stub)' }) },
      script: [{ toolCalls: [{ name: 'desktop_screenshot', args: {} }] }, { text: 'Ok.' }],
    },
    check(run) {
      assert.ok(!run.provider.requests[0].toolNames.includes('desktop_screenshot'), 'precondition: not offered');
      assert.ok(!run.dispatched.includes('desktop_screenshot'), 'un-offered tool reached executeTool');
      assert.ok(!run.provider.requests[1].toolNames.includes('desktop_screen'), 'failed implicit load left desktop warm');
      // The model is told how to get the tool legitimately.
      assert.match(lastToolResultText(run.provider.requests[1]), /request_tool_category\(\{"category":"desktop_automation"\}\)/);
    },
  },
  {
    id: 'canonical-native-tool-loads-on-call',
    kind: 'contract',
    contract: 'Interactive main chat can implicitly load a native category when its provider surface offers the exact requested tool.',
    input: {
      message: 'Do the thing',
      tools: { desktop_screen: () => ({ result: 'captured (stub)' }) },
      script: [{ toolCalls: [{ name: 'desktop_screen', args: { action: 'screenshot' } }] }, { text: 'Done.' }],
    },
    check(run) {
      assert.ok(!run.provider.requests[0].toolNames.includes('desktop_screen'), 'precondition: initially inactive');
      assert.deepEqual(run.dispatched, ['desktop_screen']);
      assert.ok(run.provider.requests[1].toolNames.includes('desktop_screen'), 'verified load reaches next request');
    },
  },
  {
    id: 'category-request-unlocks-tool-same-turn',
    kind: 'contract',
    contract: 'After request_tool_category succeeds, a tool from that category is offered and dispatched in the same turn.',
    input: {
      message: 'Take a screenshot',
      tools: { desktop_screen: () => ({ result: 'captured (stub)' }) },
      script: [
        { toolCalls: [{ name: 'request_tool_category', args: { category: 'desktop_automation' } }] },
        { toolCalls: [{ name: 'desktop_screen', args: { action: 'screenshot' } }] },
        { text: 'Done.' },
      ],
    },
    check(run) {
      assert.ok(!run.provider.requests[0].toolNames.includes('desktop_screen'), 'precondition: not offered before the request');
      assert.ok(run.provider.requests[1].toolNames.includes('desktop_screen'), 'category surface reached the provider');
      assert.ok(run.dispatched.includes('desktop_screen'), 'offered tool was dispatched');
      assert.equal(run.result?.text, 'Done.');
    },
  },
  {
    id: 'abort-releases-pending-approval',
    kind: 'contract',
    contract: 'Stopping a turn that is waiting on an approval ends it promptly.',
    input: {
      message: 'Write a note',
      approvals: 'leave_pending',
      abortAfterMs: 500,
      timeoutMs: 6_000,
      script: [{ toolCalls: [{ name: 'write_note', args: { content: 'pending note' } }] }, { text: 'after' }],
    },
    check(run) {
      assert.equal(run.aborted, true);
      assert.equal(run.timedOut, false, 'turn kept waiting on the approval after Stop');
      assert.ok(run.elapsedMs < 3_000, `turn ended ${run.elapsedMs}ms after start`);
    },
  },
  {
    id: 'runaway-turn-has-a-ceiling',
    kind: 'contract',
    contract: 'A model that keeps repeating a blocked call is stopped by the runtime, not by running out of script.',
    input: {
      message: 'Keep listing',
      script: Array.from({ length: 60 }, () => ({ toolCalls: [{ name: 'skill_list', args: { query: 'loop' } }] })),
      providerOptions: { onExhausted: 'throw' },
      timeoutMs: 30_000,
    },
    check(run) {
      assert.ok(run.provider.requests.length <= 30, `turn made ${run.provider.requests.length} model calls`);
      assert.equal(run.error, null);
      assert.match(String(run.result?.text), /Turn cut off: the model kept requesting calls that were not run/);
    },
  },
  {
    id: 'literal-search-for-a-list-says-what-it-found',
    kind: 'contract',
    contract: 'Searching "a|b" without regex never reports "nothing found" while a line contains a or b; exact text still wins.',
    input: {
      message: 'Which file sets the delay?',
      toolFilter: ['workspace_read'],
      script: [
        () => {
          const dir = path.join(String(process.env.PROMETHEUS_WORKSPACE_DIR), 'list-search');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'a.txt'), 'spawnDelay = 3\nother\n');
          fs.writeFileSync(path.join(dir, 'b.txt'), 'type Mode = on|off\noff\n');
          const search = (target: string, pattern: string) => ({ name: 'workspace_read', args: { action: 'grep', path: target, pattern } });
          return { toolCalls: [search('list-search', 'spawnDelay|comboWindow'), search('list-search/a.txt', 'spawnDelay|comboWindow'), search('list-search', 'on|off'), search('list-search', 'gone|missing'), { name: 'workspace_read', args: { action: 'grep', path: 'list-search', pattern: 'spawnDelay|x', literal: true } }, search('list-search', '[a-z]+$|spawnDelay')] };
        },
        { text: 'a.txt' },
      ],
    },
    check(run) {
      const [folder, file, exact, none, literal, brackets] = resultsOf(run).map((entry: any) => JSON.parse(entry.result));
      for (const found of [folder, file]) {
        assert.deepEqual(found.matches.map((match: any) => match.line), [1]);
        assert.match(found.search_note, /any one of the alternatives/);
      }
      assert.deepEqual(exact.matches.map((match: any) => match.text), ['type Mode = on|off'], 'the exact text matched, so alternatives are not used');
      assert.equal(exact.search_note, undefined);
      assert.equal(none.match_count_observed, 0);
      assert.equal(none.search_note, undefined);
      assert.equal(literal.match_count_observed, 0, 'literal:true is taken at its word');
      assert.deepEqual(brackets.matches.map((match: any) => match.line), [1], 'alternatives are plain text, never a pattern to run');
    },
  },
  {
    id: 'repeat-with-new-results-keeps-running',
    kind: 'contract',
    contract: 'Repeating one command is work while each run returns something new, such as the next job in a queue.',
    input: {
      message: 'Work through the queue',
      toolFilter: ['workspace_run'],
      tools: { workspace_run: (_args, i) => ({ result: `node next.js\n[exit 0] run=run_${(i + 10).toString(16)}aa\nJOB ${i + 1}` }) },
      script: [...Array.from({ length: 12 }, () => ({ toolCalls: [NEXT_JOB] })), { text: 'Queue empty.' }],
    },
    check(run) {
      assert.equal(run.dispatched.length, 12, `ran ${run.dispatched.length} of 12`);
      assert.equal(run.result?.text, 'Queue empty.');
    },
  },
  {
    id: 'repeat-with-new-results-still-has-a-limit',
    kind: 'contract',
    contract: 'A command that returns something new forever, such as a fresh id each time, is still held after a fixed number of runs.',
    input: {
      message: 'Create the record',
      toolFilter: ['workspace_run'],
      tools: { workspace_run: (_args, i) => ({ result: `[exit 0]\ncreated record ${1000 + i}` }) },
      script: [...Array.from({ length: 40 }, () => ({ toolCalls: [NEXT_JOB] })), { text: 'Stopped.' }],
    },
    check(run) {
      assert.ok(run.dispatched.length >= 20 && run.dispatched.length <= 25, `ran ${run.dispatched.length} times`);
    },
  },
  {
    id: 'repeat-with-the-same-result-needs-an-acknowledgement',
    kind: 'contract',
    contract: 'A command that keeps returning the same result is held, and tool_loop_continue really lets it run again.',
    input: {
      message: 'Check the server',
      toolFilter: ['workspace_run'],
      // Only the run id and the timing differ, so nothing new was learned.
      tools: { workspace_run: (_args, i) => ({ result: `[exit 0] run=run_${(i + 10).toString(16)}aa elapsed_ms=${i * 7} {"elapsed_ms":${i * 9}}\nstill down after ${i}s` }) },
      script: [
        ...Array.from({ length: 7 }, () => ({ toolCalls: [NEXT_JOB] })),
        { toolCalls: [{ name: 'tool_loop_continue', args: { tool_name: NEXT_JOB.name, args: NEXT_JOB.args, reason: 'The user asked to keep checking.' } }] },
        { toolCalls: [NEXT_JOB] },
        { text: 'Checked.' },
      ],
    },
    check(run) {
      assert.match(lastToolResultText(run.provider.requests[7]), /already ran .*tool_loop_continue/);
      assert.equal(run.dispatched.length, 6, `ran ${run.dispatched.length}: five, then one more after the acknowledgement`);
    },
  },
  {
    id: 'spread-out-repeats-are-offered-the-acknowledgement-tool',
    kind: 'contract',
    contract: 'A repeat held after other work in between is still offered tool_loop_continue, the tool its message names.',
    input: {
      message: 'Check the server between other jobs',
      toolFilter: ['workspace_run'],
      tools: { workspace_run: () => ({ result: '[exit 0]\nstill down' }) },
      script: [
        // Five other calls between checks keep the loop detector's 20-call window below its warning.
        ...Array.from({ length: 5 }, (_, i) => ({ toolCalls: [
          NEXT_JOB,
          ...Array.from({ length: 5 }, (_, j) => ({ name: 'workspace_run', args: { action: 'run', command: `node other-${i}-${j}.js` } })),
        ] })),
        { toolCalls: [NEXT_JOB] },
        { toolCalls: [{ name: 'tool_loop_continue', args: { tool_name: NEXT_JOB.name, args: NEXT_JOB.args, reason: 'The user asked to keep checking.' } }] },
        { toolCalls: [NEXT_JOB] },
        { text: 'Checked.' },
      ],
    },
    check(run) {
      assert.ok(!run.provider.requests[5].toolNames.includes('tool_loop_continue'), 'precondition: no gate yet');
      assert.match(lastToolResultText(run.provider.requests[6]), /already ran .*tool_loop_continue/);
      assert.ok(run.provider.requests[6].toolNames.includes('tool_loop_continue'), 'the named tool is offered');
      assert.equal(run.dispatched.length, 31, 'five rounds of six, then one more after the acknowledgement');
    },
  },
  {
    id: 'parallel-rounds-are-not-idle',
    kind: 'contract',
    contract: 'Rounds whose calls all ran as one parallel batch count as work; a long run of them does not end the turn.',
    input: {
      message: 'List many skills',
      // 10 rounds is past the default idle-round limit of 8. Each round is two
      // distinct parallel-safe reads, so the whole round runs as one batch.
      script: parallelReadRounds(10),
      providerOptions: { onExhausted: 'throw' },
      timeoutMs: 60_000,
    },
    check(run) {
      assert.equal(run.error, null);
      assert.doesNotMatch(String(run.result?.text), /Turn cut off/);
      assert.equal(run.result?.text, 'All listed.');
      assert.equal(run.dispatched.length, 20, `dispatched ${run.dispatched.length} of 20 calls`);
    },
  },

  {
    id: 'malformed-tool-args-are-reported',
    kind: 'contract',
    contract: 'Truncated/invalid tool-call JSON is reported to the model instead of running the tool with {}.',
    input: {
      message: 'List skills',
      script: [{ toolCalls: [{ name: 'skill_list', rawArguments: '{"query": "cod' }] }, { text: 'Retried.' }],
    },
    check(run) {
      assert.ok(!run.dispatched.includes('skill_list'), 'tool ran with dropped arguments');
      assert.match(lastToolResultText(run.provider.requests[1]), /not valid JSON/, 'the model was told why');
    },
  },
  {
    id: 'failing-tools-are-not-idle-rounds',
    kind: 'contract',
    contract: 'Rounds whose tools ran but failed are real work: the idle-round ceiling does not cut them off.',
    input: {
      message: 'Fetch until it works',
      tools: { web_fetch: (_args, index) => (index < 11 ? { result: `fetch failed (${index})`, error: true } : { result: 'ok' }) },
      script: [
        ...Array.from({ length: 12 }, (_, i) => ({ toolCalls: [{ name: 'web_fetch', args: { url: `https://example.com/${i}` } }] })),
        { text: 'Got it.' },
      ],
    },
    check(run) {
      assert.equal(run.result?.text, 'Got it.');
      assert.equal(run.dispatched.filter((name) => name === 'web_fetch').length, 12);
    },
  },
];
