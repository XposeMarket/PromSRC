import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  compactionInputBudgetTokens,
  compactionPromptFits,
  isUsableCompactionSummary,
  normalizeCompactionSummary,
  compactionSummaryRejection,
  runCompactionTransaction,
  selectCompactionBatch,
} from './compaction-safety';
import { readChatRouterSource } from '../../testing/chat-router-source';

const routerSource = readChatRouterSource();
assert.match(routerSource, /const shouldCompact = projectedTokens >= triggerTokens;/, 'tool-log growth alone must not compact the whole transcript');
assert.match(routerSource, /No fixed word or character cap/, 'legacy word guidance must not be a validation ceiling');
assert.match(routerSource, /abortSignal: signal/, 'provider request must honor the combined cancellation/deadline signal');
assert.match(routerSource, /isAborted: \(\) => signal\.aborted/, 'late provider completion must not commit after timeout');

const headings = [
  'Primary Request and Intent',
  'Key Technical Concepts',
  'Files and Code Sections',
  'Errors, Fixes, and Test Results',
  'Problem Solving and Decisions',
  'Recent User Messages',
  'Pending Tasks',
  'Current Work',
  'Recovery Artifacts',
  'Continue From Here',
];
const summary = headings.map((heading, index) => `${index + 1}. ${heading}:\n- ${heading} retained.`).join('\n');
assert.equal(isUsableCompactionSummary(summary, 100), true);
assert.equal(isUsableCompactionSummary('', 100), false, 'a blank response must not reuse the previous checkpoint');
assert.equal(isUsableCompactionSummary(summary.replace('10. Continue From Here:', ''), 100), false);
assert.equal(isUsableCompactionSummary(summary.replace('Current Work retained.', 'Unknown'), 100), false);
assert.equal(isUsableCompactionSummary(`${summary}\n[...truncated to compaction word limit]`, 100), false);
assert.equal(isUsableCompactionSummary(summary, 20), true, 'legacy maxWords is not a hard cap');
const decorated = headings.map((heading, index) => {
  const variants = [`## ${index + 1}) ${heading}`, `**${index + 1}. ${heading}:**`, `${index + 1}. ${heading.toUpperCase()}`, `### ${index + 1} - ${heading}:`];
  return `${variants[index % variants.length]}\n- ${heading} retained.`;
}).join('\n');
assert.equal(isUsableCompactionSummary(decorated, 100), false, 'raw decorated headings are not canonical');
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(decorated), 100), true, 'decorated/colonless headings normalize to valid sections');
assert.equal(normalizeCompactionSummary('3. Pending Tasks:'), '3. Pending Tasks:', 'wrong-number headings are not silently renumbered');
const largeSummary = `${summary}\n${'durable decision and pending artifact retained. '.repeat(500)}`;
assert.ok(largeSummary.length > 12_000 && largeSummary.split(/\s+/).length > 900);
assert.equal(isUsableCompactionSummary(largeSummary, 900, { sourceTokens: 20_000, outputBudgetTokens: 12_000 }), true);
assert.equal(isUsableCompactionSummary(largeSummary, 900, { sourceTokens: 20_000, outputBudgetTokens: 500 }), false, 'actual capacity remains bounded');
assert.equal(isUsableCompactionSummary(largeSummary, 900, { sourceTokens: 1_000, outputBudgetTokens: 12_000 }), false, 'no meaningful shortening is rejected');

const markdownSummary = headings.map((heading, index) => `## **${index + 1}. ${heading}:**\n- ${heading} retained.`).join('\n');
assert.equal(normalizeCompactionSummary(markdownSummary), summary, 'only heading decoration is normalized');
assert.equal(compactionSummaryRejection(summary, 20, false), '');
assert.equal(compactionSummaryRejection(summary, 100, true), 'unchanged');
assert.equal(compactionSummaryRejection('', 100, false), 'empty');

// Dec 1 2026: Opus summaries (~1,300 words) were rejected as "sections_or_content"
// three times in one chat, so compaction never ran. Short sections were written
// inline on the heading line. Those headings must normalize, not fail.
const withSection = (index: number, line: string) => headings.map((heading, i) => i === index ? line : `${i + 1}. ${heading}:\n- ${heading} retained.`).join('\n');
const inline = withSection(3, '4. Errors, Fixes, and Test Results: None yet, no tests have run.');
assert.equal(isUsableCompactionSummary(inline, 100), false, 'raw inline heading is not canonical');
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(inline), 100), true, 'inline content moves under its heading');
assert.match(normalizeCompactionSummary(inline), /^4\. Errors, Fixes, and Test Results:\nNone yet, no tests have run\.$/m);
for (const variant of [
  '**6. Recent User Messages:** "Build the NASCAR game for the Vita."',
  '### 6 — Recent User Messages',
  '6) Recent User Messages - "Build the NASCAR game for the Vita."',
  '6. RECENT USER MESSAGES:',
]) {
  const text = normalizeCompactionSummary(withSection(5, `${variant}\n- "Continue with race.gd next."`));
  assert.equal(compactionSummaryRejection(text, 100, false), '', `heading variant normalizes: ${variant}`);
}
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(withSection(2, '3. Files & Code Sections:')), 100), true, '"&" reads as "and"');
// Unnumbered titles fill in only for a section that has no numbered heading.
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(withSection(6, 'Pending Tasks:')), 100), true, 'unnumbered title stands in');
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(withSection(6, 'Pending Tasks: write race.gd and hud.gd')), 100), true);
// Nested list items and bullets are content, never headings.
const nested = summary.replace('- Pending Tasks retained.', '- Pending Tasks retained.\n  8. Current Work: also draft menu.gd');
assert.equal(normalizeCompactionSummary(nested), nested, 'an indented numbered item stays a list item');
assert.equal(isUsableCompactionSummary(normalizeCompactionSummary(nested), 100), true, 'and does not duplicate the real heading');
const bulletOnly = summary.replace('8. Current Work:\n- Current Work retained.', '- Current Work: writing menu.gd');
assert.equal(compactionSummaryRejection(normalizeCompactionSummary(bulletOnly), 100, false), 'sections_or_content:missing_heading_8', 'a bullet is not a heading');
assert.equal(normalizeCompactionSummary('3. Pending Tasks: wrong number'), '3. Pending Tasks: wrong number', 'wrong-number headings are still not renumbered');
// Rejections name the exact problem, so the next failure is diagnosable from the log.
assert.equal(compactionSummaryRejection(summary.replace('10. Continue From Here:', ''), 100, false), 'sections_or_content:missing_heading_10');
assert.equal(compactionSummaryRejection(summary.replace('Current Work retained.', 'Unknown'), 100, false), 'sections_or_content:empty_section_8');
assert.equal(compactionSummaryRejection(`${summary}\n2. Key Technical Concepts:\n- again`, 100, false), 'sections_or_content:duplicate_heading_2');
const swapped = summary.replace('1. Primary Request and Intent:', '1. PLACEHOLDER').replace('2. Key Technical Concepts:', '1. Primary Request and Intent:').replace('1. PLACEHOLDER', '2. Key Technical Concepts:');
assert.equal(compactionSummaryRejection(swapped, 100, false), 'sections_or_content:heading_order_2');

const budget = compactionInputBudgetTokens(8_192, 1_500);
assert.ok(budget > 0 && budget < 8_192 - 1_500);
assert.equal(compactionPromptFits('Short prompt', budget), true);
assert.equal(compactionPromptFits('x'.repeat(40_000), budget), false);

// The final message plus metadata does not fit, so include every message in
// an earlier pass and send metadata in a separate final pass.
const batches: Array<{ start: number; end: number; metadata: boolean }> = [];
let start = 0;
while (start < 5) {
  const selected = selectCompactionBatch(start, 5, (end, metadata) =>
    (end - start) * 1_000 + (metadata ? 4_000 : 0) <= 2_000);
  assert.ok(selected);
  batches.push({ start, end: selected.end, metadata: selected.includeFinalMetadata });
  start = selected.end;
}
assert.deepEqual(batches.map((batch) => [batch.start, batch.end]), [[0, 2], [2, 4], [4, 5]]);
assert.ok(batches.every((batch) => !batch.metadata));
assert.equal(selectCompactionBatch(0, 1, () => false), null, 'an oversized single message must leave context intact');

async function testTransaction(): Promise<void> {
  const messages = ['oldest user request', 'assistant work', 'newest user request'];
  const updatedSummary = summary.replace('Primary Request and Intent retained.', 'Primary Request and Intent updated.');
  const prompts: string[] = [];
  const committed: string[] = [];
  const input = {
    messages,
    previousSummary: '',
    maxWords: 100,
    numCtx: 2_300,
    numPredict: 500,
    renderSource: (batch: string[], metadata: boolean) => `${batch.map((message) => `${message}:${'x'.repeat(2_000)}`).join('\n')}${metadata ? 'm'.repeat(1_200) : ''}`,
    renderPrompt: (batch: string[], previous: string, metadata: boolean) =>
      `${previous}\n${batch.map((message) => `${message}:${'x'.repeat(2_000)}`).join('\n')}${metadata ? 'm'.repeat(1_200) : ''}`,
    summarize: async (prompt: string) => {
      prompts.push(prompt);
      return prompts.length === 1 ? summary : `${updatedSummary}\n- Metadata pass ${prompts.length} retained.`;
    },
    commit: (value: string) => { committed.push(value); },
  };
  const completed = await runCompactionTransaction(input);
  assert.equal(completed.compacted, true);
  assert.ok(prompts.length > 1, 'oversized source must be split into multiple passes');
  assert.ok(prompts[0].includes('oldest user request'));
  assert.ok(prompts.some((prompt) => prompt.includes('newest user request')));
  assert.ok(prompts.at(-1)?.includes('m'.repeat(1_200)), 'final metadata must be included before commit');
  assert.ok(prompts[1].includes(summary), 'the earlier pass must feed the later pass');
  assert.equal(committed.length, 1, 'only the completed transaction may advance the checkpoint');
  assert.ok(committed[0].includes('Metadata pass'), 'metadata must be merged before commit');

  assert.ok(committed[0].includes('Key Technical Concepts retained.'), 'prior facts survive the final metadata pass');
  const largeCommitted: string[] = [];
  const largeResult = await runCompactionTransaction({
    ...input, messages: ['new long thread'], previousSummary: largeSummary, numCtx: 100_000, numPredict: 12_000,
    renderSource: () => 'source fact '.repeat(15_000),
    renderPrompt: (_batch, previous) => previous + '\n' + 'source fact '.repeat(15_000),
    summarize: async () => largeSummary + '\n- New pending task retained.',
    commit: (value) => { largeCommitted.push(value); },
  });
  assert.equal(largeResult.compacted, true, 'large meaningful summary can exceed legacy limits');
  assert.ok(largeCommitted[0].includes(largeSummary), 'full previous facts must survive');
  let reductionCalls = 0;
  const nonReducing = await runCompactionTransaction({
    ...input, messages: ['source'], previousSummary: '', numCtx: 20_000, numPredict: 12_000,
    renderSource: () => 'fact '.repeat(1_000), renderPrompt: () => 'short prompt',
    summarize: async () => { reductionCalls++; return largeSummary; },
    commit: () => { throw new Error('non-reducing handoff must not commit'); },
  });
  assert.deepEqual(nonReducing, { compacted: false, reason: 'invalid_summary' });
  assert.equal(reductionCalls, 2, 'no meaningful shortening gets one bounded repair');

  let repairCalls = 0;
  const repairs: string[] = [];
  const repaired = await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 8_192, previousSummary: '',
    renderPrompt: () => 'preserve the request and all sections',
    summarize: async (prompt: string) => { repairs.push(prompt); return ++repairCalls === 1 ? 'invalid' : markdownSummary; },
    commit: () => {},
  });
  assert.equal(repaired.compacted, true, 'one repair can recover a rejected outline');
  assert.equal(repairCalls, 2);
  assert.ok(repairs[1].includes('500 output tokens'));
  assert.ok(repairs[1].startsWith(repairs[0]), 'repair keeps the entire source, handoff and original output target');
  assert.match(repairs[1], /sections_or_content:missing_heading_1/);
  let repeatedCalls = 0;
  let rejectedCommits = 0;
  const rejected = await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 8_192,
    renderPrompt: () => 'small prompt',
    summarize: async () => { repeatedCalls++; return 'invalid'; },
    commit: () => { rejectedCommits++; },
  });
  assert.equal(rejected.compacted, false);
  assert.equal(repeatedCalls, 2, 'repair retry is bounded');
  assert.equal(rejectedCommits, 0, 'invalid retry never advances the checkpoint');

  let cancelled = false;
  let cancelCalls = 0;
  const cancelledRepair = await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 8_192,
    renderPrompt: () => 'small prompt',
    summarize: async () => { if (++cancelCalls === 2) cancelled = true; return cancelCalls === 1 ? 'invalid' : summary; },
    isAborted: () => cancelled,
    commit: () => { throw new Error('cancelled repair must not commit'); },
  });
  assert.deepEqual(cancelledRepair, { compacted: false, reason: 'aborted' });
  const diagnostics: string[] = [];
  let unchangedCalls = 0;
  const unchanged = await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 8_192, previousSummary: summary,
    renderPrompt: () => 'small prompt',
    summarize: async () => { unchangedCalls++; return summary; },
    onInvalidSummary: (details) => { diagnostics.push(details.reason); },
    commit: () => { throw new Error('unchanged summary must not commit'); },
  });
  assert.deepEqual(unchanged, { compacted: false, reason: 'invalid_summary' });
  assert.equal(unchangedCalls, 2);
  assert.deepEqual(diagnostics, ['unchanged', 'unchanged']);

  // A structural rejection reports which section failed and the line near it.
  const structural: Array<{ reason: string; near?: string }> = [];
  const bulletSummary = summary.replace('8. Current Work:\n- Current Work retained.', '- Current Work: writing menu.gd');
  await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 8_192, previousSummary: '',
    renderPrompt: () => 'small prompt',
    summarize: async () => bulletSummary,
    onInvalidSummary: (details) => { structural.push({ reason: details.reason, near: details.near }); },
    commit: () => { throw new Error('structurally invalid summary must not commit'); },
  });
  assert.deepEqual(structural.map((entry) => entry.reason), ['sections_or_content:missing_heading_8', 'sections_or_content:missing_heading_8']);
  assert.equal(structural[0].near, '- Current Work: writing menu.gd');

  const budgetDiagnostics: number[] = [];
  let budgetCalls = 0;
  const nearLimitPrompt = 'x'.repeat(4_700);
  await runCompactionTransaction({
    ...input, messages: ['small source'], numCtx: 2_048, numPredict: 50,
    renderPrompt: () => nearLimitPrompt,
    summarize: async () => { budgetCalls++; return 'invalid'; },
    onInvalidSummary: (details) => { budgetDiagnostics.push(details.attempt); },
    commit: () => { throw new Error('invalid near-limit response must not commit'); },
  });
  assert.equal(budgetCalls, 0, 'a request exceeding the complete input budget must not run');
  assert.deepEqual(budgetDiagnostics, [], 'do not report a nonexistent response');

  let failedCommits = 0;
  let calls = 0;
  const failed = await runCompactionTransaction({
    ...input,
    summarize: async () => ++calls === 1 ? summary : '',
    commit: () => { failedCommits++; },
  });
  assert.deepEqual(failed, { compacted: false, reason: 'invalid_summary' });
  assert.equal(failedCommits, 0, 'a failed later pass must keep all active messages');

  calls = 0;
  await assert.rejects(runCompactionTransaction({
    ...input,
    summarize: async () => {
      if (++calls === 1) return summary;
      throw new Error('provider failed');
    },
    commit: () => { failedCommits++; },
  }), /provider failed/);
  assert.equal(failedCommits, 0, 'provider failure must not commit a partial summary');
}

testTransaction().then(() => console.log('compaction-safety regression: ok')).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
