import { estimateTextTokensForModel, type TokenizerFamily } from './model-context';

/** @deprecated Compatibility only: summaries are bounded by model capacity, not characters. */
export const MAX_COMPACTION_SUMMARY_CHARS = Number.POSITIVE_INFINITY;

export interface CompactionSummaryBudget {
  sourceTokens?: number;
  outputBudgetTokens?: number;
  tokenizer?: TokenizerFamily;
}

/** Guidance scales with the material retained; it is not a validation ceiling. */
export function adaptiveCompactionTargetTokens(sourceTokens: number, previousSummaryTokens: number, outputCapacity: number): number {
  const retained = Math.max(0, sourceTokens + previousSummaryTokens);
  // Linear for small sources, sublinear for large ones: a ~230k-token thread
  // asks for ~12k tokens instead of ~46k, which is both a real compaction and
  // fast enough to finish. Still adaptive, never a fixed word ceiling.
  const adaptive = Math.max(256, Math.min(retained * 0.45, 3_000 + retained * 0.04));
  return Math.max(1, Math.floor(Math.min(outputCapacity * 0.85, adaptive)));
}

function summaryBudgetRejection(text: string, budget: CompactionSummaryBudget): string {
  const tokens = estimateTextTokensForModel(text, budget.tokenizer);
  if (budget.outputBudgetTokens !== undefined && tokens > budget.outputBudgetTokens) return 'output_budget';
  if (budget.sourceTokens !== undefined) {
    // Small batches need room for the resume schema; substantial batches must
    // actually shrink, including the full previous handoff in the comparison.
    const limit = budget.sourceTokens < 512 ? budget.sourceTokens + 256 : Math.floor(budget.sourceTokens * 0.95);
    if (tokens > limit) return 'no_meaningful_shortening';
  }
  return '';
}

const REQUIRED_SECTIONS = [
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

const canonicalHeading = (text: string) => text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const SECTION_KEYS = REQUIRED_SECTIONS.map(canonicalHeading);
/** Sections whose body must carry a real handoff, not "Unknown"/"None yet". */
const HANDOFF_SECTIONS = [0, 5, 7, 9];

/**
 * `rest` is a heading for section `index` when it is the title alone, or the
 * title followed by ":" / " - " / " — " and inline content. Returns the inline
 * content ('' for a bare title), or null when it is not that heading.
 */
function headingContent(rest: string, index: number): string | null {
  const key = SECTION_KEYS[index];
  if (!key) return null;
  if (canonicalHeading(rest) === key) return '';
  const split = rest.match(/^(.+?)\s*(?::|\s[-–—]\s)\s*(.+)$/);
  return split && canonicalHeading(split[1]) === key ? split[2].trim() : null;
}

/** A rejected summary must never become the checkpoint for discarded messages. */
export function normalizeCompactionSummary(value: unknown): string {
  // Models decorate headings unpredictably ("## 1) Pending tasks", "**1. X**",
  // "1. X" without a colon, "4. Errors, Fixes, and Test Results: None yet.",
  // "### 6 — Recent User Messages"). Canonicalize recognizable headings, moving
  // inline content onto its own line, so valid handoffs are not rejected for
  // formatting alone (Dec 1 2026: Opus summaries were rejected three times in
  // one chat and compaction never ran).
  const strip = (line: string) => line.trim().replace(/^#{1,6}\s*/, '').replace(/\*\*|__/g, '').trim();
  // Inline-content headings only count at the left margin; an indented
  // numbered item is a list entry inside some other section.
  const atMargin = (line: string) => !/^\s{2,}/.test(line);
  const found = new Set<number>();
  const out: string[] = [];
  for (const line of String(value || '').trim().split(/\r?\n/)) {
    const match = strip(line).match(/^(\d{1,2})\s*[.):\-–—]?\s*(.+)$/);
    const index = match ? Number(match[1]) - 1 : -1;
    const content = match ? headingContent(match[2], index) : null;
    if (content === null || (content && !atMargin(line))) { out.push(line); continue; }
    found.add(index);
    out.push(`${index + 1}. ${REQUIRED_SECTIONS[index]}:`);
    if (content) out.push(content);
  }
  // Unnumbered titles ("Pending Tasks:") stand in only for a section that has
  // no numbered heading at all, first occurrence only.
  if (found.size === REQUIRED_SECTIONS.length) return out.join('\n');
  const result: string[] = [];
  for (const line of out) {
    const index = atMargin(line) && !/^(?:\d|[-*•+]\s)/.test(strip(line))
      ? SECTION_KEYS.findIndex((_key, i) => !found.has(i) && headingContent(strip(line), i) !== null)
      : -1;
    if (index < 0) { result.push(line); continue; }
    const content = headingContent(strip(line), index) || '';
    found.add(index);
    result.push(`${index + 1}. ${REQUIRED_SECTIONS[index]}:`);
    if (content) result.push(content);
  }
  return result.join('\n');
}

/**
 * Why a normalized summary is structurally unusable ('' when it is usable):
 * missing_heading_N, duplicate_heading_N, heading_order_N, or empty_section_N.
 */
export function compactionStructureProblem(text: string): string {
  const lines = text.split(/\r?\n/);
  const positions = REQUIRED_SECTIONS.map((section, index) => {
    const heading = `${index + 1}. ${section}:`;
    const matches = lines.flatMap((line, position) => line.trim() === heading ? [position] : []);
    return matches.length === 1 ? matches[0] : matches.length > 1 ? -2 : -1;
  });
  for (let index = 0; index < positions.length; index++) {
    if (positions[index] === -1) return `missing_heading_${index + 1}`;
    if (positions[index] === -2) return `duplicate_heading_${index + 1}`;
    if (index > 0 && positions[index] <= positions[index - 1]) return `heading_order_${index + 1}`;
  }
  // A formal outline with no actual handoff would still drop the active task.
  for (const index of HANDOFF_SECTIONS) {
    const body = lines.slice(positions[index] + 1, positions[index + 1] ?? lines.length).join(' ').trim();
    const meaningfulBody = body.replace(/^(?:[-*]\s*|\d+\.\s*)+/, '');
    if (!meaningfulBody || /^(?:unknown|none yet\.?)(?:\s|$)/i.test(meaningfulBody)) return `empty_section_${index + 1}`;
  }
  return '';
}

export function isUsableCompactionSummary(value: unknown, _maxWords = 0, budget: CompactionSummaryBudget = {}): value is string {
  const text = String(value || '').trim();
  if (!text || summaryBudgetRejection(text, budget)) return false;
  if (/\[\.\.\.truncated(?:[^\]]*)\]|\bCOMPACTION_(?:INCOMPLETE|FAILED)\b/i.test(text)) return false;
  return !compactionStructureProblem(text);
}

/** The first line that mentions a section the summary got wrong, for the rejection log. */
export function compactionProblemExcerpt(text: string, problem: string): string {
  const index = Number(problem.match(/_(\d+)$/)?.[1] || 0) - 1;
  const key = SECTION_KEYS[index];
  if (!key) return '';
  const line = text.split(/\r?\n/).find((candidate) => canonicalHeading(candidate).includes(key));
  return line ? line.trim().slice(0, 160) : '(section title not found)';
}

/** Reserve output tokens and headroom before sending a compactor request. */
export function compactionInputBudgetTokens(numCtx: number, numPredict: number): number {
  return Math.max(0, Math.floor(numCtx * 0.9) - numPredict - 256);
}

export function compactionPromptFits(
  prompt: string,
  tokenBudget: number,
  tokenizer: TokenizerFamily = 'heuristic',
): boolean {
  return tokenBudget > 0 && estimateTextTokensForModel(prompt, tokenizer) + 16 <= tokenBudget;
}

/** Select the largest next batch; final metadata may need its own pass. */
export function selectCompactionBatch(
  start: number,
  messageCount: number,
  fits: (end: number, includeFinalMetadata: boolean) => boolean,
): { end: number; includeFinalMetadata: boolean } | null {
  for (let end = messageCount; end > start; end--) {
    const includeFinalMetadata = end === messageCount;
    if (fits(end, includeFinalMetadata)) return { end, includeFinalMetadata };
  }
  // All shorter prefixes were already checked without metadata.
  if (messageCount > start && fits(messageCount, false)) return { end: messageCount, includeFinalMetadata: false };
  return null;
}

export function compactionSummaryRejection(value: string, _maxWords: number, unchanged: boolean, budget: CompactionSummaryBudget = {}): string {
  if (!value.trim()) return 'empty';
  if (unchanged) return 'unchanged';
  const budgetReason = summaryBudgetRejection(value, budget);
  if (budgetReason) return budgetReason;
  if (/\[\.\.\.truncated(?:[^\]]*)\]|\bCOMPACTION_(?:INCOMPLETE|FAILED)\b/i.test(value)) return 'truncated';
  const problem = compactionStructureProblem(value.trim());
  return problem ? `sections_or_content:${problem}` : '';
}

export interface CompactionTransactionInput<T> {
  messages: T[];
  previousSummary: string;
  maxWords: number;
  numCtx: number;
  numPredict: number;
  /** Only active tool loops: undefined keeps manual and rolling guidance unchanged. */
  workflowFailures?: number;
  tokenizer?: TokenizerFamily;
  renderPrompt: (messages: T[], previousSummary: string, includeMetadata: boolean) => string;
  renderSource?: (messages: T[], includeMetadata: boolean) => string;
  summarize: (prompt: string) => Promise<string>;
  commit: (summary: string, passCount: number) => void | Promise<void>;
  isAborted?: () => boolean;
  /** `near` is the offending line (<=160 chars) when a section is wrong, so the log says what to fix. */
  onInvalidSummary?: (details: { reason: string; words: number; chars: number; attempt: number; near?: string }) => void;
}

export type CompactionTransactionResult =
  | { compacted: true; summaryText: string; passCount: number }
  | { compacted: false; reason: 'aborted' | 'input_budget' | 'invalid_summary' };

/** The session checkpoint is written only after every input batch succeeds. */
export async function runCompactionTransaction<T>(
  input: CompactionTransactionInput<T>,
): Promise<CompactionTransactionResult> {
  const tokenBudget = compactionInputBudgetTokens(input.numCtx, input.numPredict);
  let previousSummary = input.previousSummary;
  let nextMessage = 0;
  let metadataIncluded = false;
  let passCount = 0;


  while (nextMessage < input.messages.length || !metadataIncluded) {
    if (input.isAborted?.()) return { compacted: false, reason: 'aborted' };
    const previousTokens = estimateTextTokensForModel(previousSummary, input.tokenizer);
    // Keep only the accepted candidate, scoped to this pass. Send exactly what fit.
    let prompt = '';
    let sourceTokens = 0;
    const fits = (end: number, metadata: boolean) => {
      const batch = input.messages.slice(nextMessage, end);
      const tokens = estimateTextTokensForModel(input.renderSource?.(batch, metadata) ?? JSON.stringify(batch), input.tokenizer);
      // Aim lower for large repetitive transcripts, not for the prior handoff.
      // Keep the conservative deadline estimate and real provider limits unchanged.
      const workflow = input.workflowFailures !== undefined;
      const retry = (input.workflowFailures ?? 0) > 0;
      const target = Math.min(adaptiveCompactionTargetTokens(tokens, previousTokens, input.numPredict),
        Math.floor(3_000 + tokens * 0.025 + previousTokens * 0.04),
        workflow ? Math.floor(1_200 + tokens * (retry ? 0.006 : 0.012) + previousTokens * 0.04) : Infinity);
      const guidance = workflow
        ? 'Write a compact resume note, not a running log. Rewrite the previous summary rather than appending to it. Group completed checks by outcome and reference their artifacts instead of reproducing logs, code, or repeated timelines. Keep unresolved blockers, user constraints, active changes, failed approaches and exact next steps.'
        : 'favor continuity over brevity.';
      const candidate = input.renderPrompt(batch, previousSummary, metadata) + `\n\n[ADAPTIVE_LENGTH]\nAim for about ${target} tokens; this is guidance, not a hard limit. Preserve pending tasks, decisions, constraints and recovery artifacts from the full prior handoff and new material. Output capacity: ${input.numPredict} tokens. State each fact once; ${guidance}`;
      if (!compactionPromptFits(candidate, tokenBudget, input.tokenizer)) return false;
      prompt = candidate;
      sourceTokens = tokens;
      return true;
    };
    const selected = nextMessage < input.messages.length
      ? selectCompactionBatch(nextMessage, input.messages.length, fits)
      : fits(nextMessage, true) ? { end: nextMessage, includeFinalMetadata: true } : null;
    if (!selected) return { compacted: false, reason: 'input_budget' };
    const { end, includeFinalMetadata: includeMetadata } = selected;

    let summary = normalizeCompactionSummary(await input.summarize(prompt));
    if (input.isAborted?.()) return { compacted: false, reason: 'aborted' };
    const summaryBudget = { sourceTokens: sourceTokens + previousTokens, outputBudgetTokens: input.numPredict, tokenizer: input.tokenizer };
    const valid = (text: string) => isUsableCompactionSummary(text, input.maxWords, summaryBudget)
      && text !== previousSummary;
    const reportInvalid = (attempt: number) => {
      const reason = compactionSummaryRejection(summary, input.maxWords, summary === previousSummary, summaryBudget);
      const near = reason.startsWith('sections_or_content:') ? compactionProblemExcerpt(summary, reason) : '';
      input.onInvalidSummary?.({
        reason,
        words: (summary.match(/\S+/g) || []).length,
        chars: summary.length,
        attempt,
        ...(near ? { near } : {}),
      });
    };
    if (!valid(summary)) {
      reportInvalid(1);
      // One bounded repair attempt. Never truncate a handoff or advance the
      // checkpoint after an invalid response. Provider errors still propagate.
      const repairPrompt = `${prompt}\n\n[FORMAT_REPAIR]\nThe prior attempt was rejected. Return all 10 required numbered headings, plain text, with meaningful request/current-work/continuation details. Meaningfully shorten the combined source and previous summary. The adaptive target is guidance; stay within ${input.numPredict} output tokens. Do not omit constraints or output a truncated summary.`;
      if (compactionPromptFits(repairPrompt, tokenBudget, input.tokenizer)) {
        summary = normalizeCompactionSummary(await input.summarize(repairPrompt));
        if (input.isAborted?.()) return { compacted: false, reason: 'aborted' };
        if (!valid(summary)) reportInvalid(2);
      }
      if (!valid(summary)) return { compacted: false, reason: 'invalid_summary' };
    }
    previousSummary = summary;
    nextMessage = end;
    metadataIncluded = includeMetadata;
    passCount++;
  }

  if (input.isAborted?.()) return { compacted: false, reason: 'aborted' };
  await input.commit(previousSummary, passCount);
  return { compacted: true, summaryText: previousSummary, passCount };
}
