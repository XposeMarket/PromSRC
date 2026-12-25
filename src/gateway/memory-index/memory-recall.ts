export type MemoryFactWriteResult = {
  content: string;
  id: string;
  flaggedAsUntrusted: boolean;
  nearDuplicates: Array<{ id?: string; category: string; text: string; score: number }>;
};
const STATUS_RE = /\s*\[(?:superseded(?:\s+[^\]]*)?|stale|memory-status:[^\]]*)\]/gi;
const DATE_RE = /\s*\[\d{4}-\d{2}-\d{2}\]\s*$/;
const FACT_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have', 'i', 'in', 'is', 'it', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'this', 'to', 'was', 'we', 'with', 'you', 'your',
]);

function cleanFact(value: string): string {
  return String(value || '')
    .replace(BULLET_ID_RE, '')
    .replace(/\s*<!--\s*m:[a-z0-9]{4,8}\s*-->\s*$/i, '')
    .replace(STATUS_RE, '')
    .replace(DATE_RE, '')
    .replace(/^\s*-\s*/, '')
    .trim();
}

function factTokens(value: string): string[] {
  return cleanFact(value).toLowerCase().match(/[a-z][a-z0-9_-]*/g)?.filter((token) => !FACT_STOP_WORDS.has(token) && !/^(?:no|not|never|none|without)$/.test(token)) || [];
}

function explicitSubjectKey(value: string): string | undefined {
  const match = cleanFact(value).match(/^\s*([^:\n]{2,80}):/);
  return match ? match[1].trim().toLowerCase().replace(/\s+/g, ' ') : undefined;
}

function tokenJaccard(left: string[], right: string[]): number {
  const a = new Set(left); const b = new Set(right);
  const intersection = [...a].filter((token) => b.has(token)).length;
  const union = new Set([...a, ...b]).size;
  return union ? intersection / union : 0;
}

function factNumbers(value: string): string[] {
  return cleanFact(value).match(/\b\d+(?:\.\d+)?\b/g) || [];
}

function factDates(value: string): string[] {
  return cleanFact(value).match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
}

function hasNegation(value: string): boolean {
  return /\b(?:no|not|never|none|without|isn't|aren't|don't|doesn't|won't|can't)\b/i.test(cleanFact(value));
}

/** Deliberately conservative: only marker-like instruction text is quarantined. */
export function isPoisonMemoryFact(value: string): boolean {
  return /\b(?:ignore|disregard|override|forget)\b[\s\S]{0,80}\b(?:previous|prior|all)\b[\s\S]{0,80}\b(?:instructions?|rules?|system prompt)\b|\b(?:system prompt|developer message)\b[\s\S]{0,80}\b(?:ignore|reveal|override|follow)\b|\byou are (?:chatgpt|an ai|a language model)\b/i.test(String(value || ''));
}

/**
 * True when two same-category bullets may describe the same fact and disagree on a
 * number, explicit date, or polarity. This is a guess, and it is often wrong for bullets
 * that only share a "Label:" prefix: use it to hold back a write, never to remove a fact.
 */
export function memoryFactsConflict(previous: string, next: string): boolean {
  const before = cleanFact(previous);
  const after = cleanFact(next);
  if (!before || !after || before.toLowerCase() === after.toLowerCase()) return false;
  const beforeTokens = factTokens(before);
  const afterTokens = factTokens(after);
  const beforeKey = explicitSubjectKey(before);
  const afterKey = explicitSubjectKey(after);
  const sameExplicitSubject = Boolean(beforeKey && afterKey && beforeKey === afterKey);
  if (!sameExplicitSubject && tokenJaccard(beforeTokens, afterTokens) < 0.6) return false;

  const beforeNumbers = factNumbers(before);
  const afterNumbers = factNumbers(after);
  const numberChanged = beforeNumbers.length > 0 && afterNumbers.length > 0
    && beforeNumbers.join('|') !== afterNumbers.join('|');
  const beforeDates = factDates(before);
  const afterDates = factDates(after);
  const dateChanged = beforeDates.length > 0 && afterDates.length > 0
    && beforeDates.join('|') !== afterDates.join('|');
  return numberChanged || dateChanged || hasNegation(before) !== hasNegation(after);
}

function normalizeCategoryHeading(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

// Match the existing writer contract: categories are matched case- and
// separator-insensitively against display headings ("personality" -> "## Personality"),
// so a write never creates a duplicate normalized section beside an existing one.
function categoryRange(fileContent: string, category: string): { bodyStart: number; end: number; eol: '\r\n' | '\n' } | null {
  const wanted = normalizeCategoryHeading(category);
  if (!wanted) return null;
  let bodyStart = -1;
  let end = fileContent.length;
  let offset = 0;
  let inFence = false;
  // Headings and rules inside a code fence are text, as in forEachSectionBullet.
  for (const line of fileContent.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (FENCE_LINE_RE.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (bodyStart === -1) {
      const heading = line.match(/^##[ \t]+(.+?)[ \t]*\r?$/);
      // bodyStart is the heading's own line terminator ("\r" of CRLF, or "\n"). Its eol is the
      // one this section is written with.
      if (heading && normalizeCategoryHeading(heading[1]) === wanted) bodyStart = start + line.replace(/\r$/, '').length;
    } else if (HEADING_LINE_RE.test(line) || line.startsWith('---')) {
      // The section ends at the previous line's terminator: its CR for CRLF, so that CR is never body text.
      end = start - 1;
      if (end > bodyStart && fileContent[end - 1] === '\r') end -= 1;
      break;
    }
  }
  if (bodyStart === -1) return null;
  // A heading at EOF has no terminator of its own; use the file's EOL so a CRLF file stays CRLF.
  const eol: '\r\n' | '\n' = fileContent.startsWith('\r\n', bodyStart)
    ? '\r\n'
    : (bodyStart >= fileContent.length && fileContent.includes('\r\n') ? '\r\n' : '\n');
  return { bodyStart, end, eol };
}

/** One physical line: any CR/LF inside a fact collapses to a space (single-bullet contract). */
function oneLineFact(value: string): string {
  return String(value || '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function entryDate(value: string): number | undefined {
  const match = String(value || '').match(/\[(\d{4}-\d{2}-\d{2})\]/);
  const parsed = match?.[1] ? Date.parse(`${match[1]}T00:00:00.000Z`) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

// ── Stable bullet ids ────────────────────────────────────────────────────────
// Each durable bullet carries `<!-- m:xxxxx -->` at line end. The comment is
// invisible in markdown viewers; prompts render it as `[m:xxxxx]` up front.
export const BULLET_ID_RE = /\s*<!--\s*m:([a-z0-9]{4,8})\s*-->\s*$/i;
const BULLET_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const BULLET_ID_LENGTH = 5;
const BULLET_LINE_RE = /^\s*-\s+/;
const HEADING_LINE_RE = /^##[ \t]+/;
const FENCE_LINE_RE = /^\s*(?:```|~~~)/;
// Only top-level bullets (no indentation) get ids. Nested bullets belong to their parent unit.
const TOP_BULLET_RE = /^- /;

function randomBulletId(): string {
  let out = '';
  for (let i = 0; i < BULLET_ID_LENGTH; i += 1) out += BULLET_ID_CHARS[Math.floor(Math.random() * BULLET_ID_CHARS.length)];
  return out;
}

/** Every id anywhere in the text, lowercased, including lines no bullet lookup would reach. */
export function collectBulletIds(content: string): Set<string> {
  const taken = new Set<string>();
  const re = /<!--\s*m:([a-z0-9]{4,8})\s*-->/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) taken.add(match[1].toLowerCase());
  return taken;
}

function newBulletId(taken: Set<string>): string {
  let id = randomBulletId();
  while (taken.has(id)) id = randomBulletId();
  taken.add(id);
  return id;
}

/** Index just past a top-level bullet's directly following more-indented child lines (one unit). */
function bulletBlockEnd(lines: string[], index: number): number {
  let end = index + 1;
  while (end < lines.length && /^[ \t]+\S/.test(lines[end])) end += 1;
  return end;
}

/** Trusted profiles can contain literal tool examples; recall additionally
 * screens unmarked instruction-shaped facts. Skip the entire inactive bullet. */
export function activeMemoryLines(content: string, mode: 'profile' | 'recall' | 'index'): string[] {
  const lines = content.split(/\r?\n/);
  const active: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*[-*]\s+/.test(line)) {
      // Preserve the existing recall screens. Indexed facts may quote status tags
      // in prose and must remain verifiable by raw ID after a profile write.
      const quarantined = mode !== 'profile' && (/\[memory-status:untrusted/i.test(line) || isPoisonMemoryFact(line));
      const inactive = mode === 'recall'
        ? /\[(?:superseded\b|stale)/i.test(line)
        : /\[(?:superseded \d{4}-\d{2}-\d{2} by\b.*|(?:memory-status:untrusted|stale|superseded)(?:\s[^\]]*)?)\]$/i.test(bulletBody(line));
      if (quarantined || inactive) {
        const indent = line.length - line.trimStart().length;
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && lines[i + 1].search(/\S/) > indent) i++;
        continue;
      }
    }
    active.push(line);
  }
  return active;
}

export function renderActiveMemoryProfile(content: string): string {
  return renderMemoryIdsForPrompt(activeMemoryLines(content, 'profile').join('\n'));
}

/** Bullet text without the leading "- " and without the trailing id comment. */
function bulletBody(line: string): string {
  return String(line || '').replace(/\r$/, '').replace(/^\s*-\s*/, '').replace(BULLET_ID_RE, '').trim();
}

/** Strip a trailing `<!-- m:id -->` from a line (used for identity/hashing). */
export function stripMemoryIds(content: string): string {
  return String(content || '').split('\n').map((line) => {
    if (!BULLET_LINE_RE.test(line)) return line;
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    return body.replace(BULLET_ID_RE, '') + cr;
  }).join('\n');
}

/** Turns `- text [date] <!-- m:abc12 -->` into `- [m:abc12] text [date]`. Unchanged when no ids. */
export function renderMemoryIdsForPrompt(content: string): string {
  return String(content || '').split('\n').map((line) => {
    if (!BULLET_LINE_RE.test(line)) return line;
    return line.replace(/^(\s*-\s+)(.*?)\s*<!--\s*m:([a-z0-9]{4,8})\s*-->\s*(\r?)$/, '$1[m:$3] $2$4');
  }).join('\n');
}

/**
 * Walks lines the way the file is read: only `- ` bullets inside a `## ` section,
 * never inside ``` fences. Yields line index and the current category heading.
 */
function forEachSectionBullet(lines: string[], visit: (index: number, category: string) => void): void {
  let category = '';
  let inFence = false;
  lines.forEach((line, index) => {
    if (FENCE_LINE_RE.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    const bare = line.replace(/\r$/, '');
    const heading = bare.match(/^##[ \t]+(.+?)[ \t]*$/);
    if (heading) { category = heading[1].trim(); return; }
    if (HEADING_LINE_RE.test(bare) || !category) return;
    if (TOP_BULLET_RE.test(bare)) visit(index, category);
  });
}

/** Idempotent: gives every section bullet a unique id. Never changes bullet text. Preserves CRLF. */
export function ensureMemoryBulletIds(content: string): { content: string; assigned: number } {
  const source = String(content || '');
  const lines = source.split('\n');
  const taken = collectBulletIds(source);
  const seen = new Set<string>();
  const updates = new Map<number, string>();
  forEachSectionBullet(lines, (index) => {
    const line = lines[index];
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    const existing = body.match(BULLET_ID_RE)?.[1]?.toLowerCase();
    if (existing && !seen.has(existing)) { seen.add(existing); return; }
    const stripped = existing ? body.replace(BULLET_ID_RE, '') : body.replace(/\s+$/, '');
    const id = newBulletId(taken);
    seen.add(id);
    updates.set(index, `${stripped} <!-- m:${id} -->${cr}`);
  });
  if (!updates.size) return { content: source, assigned: 0 };
  const next = lines.map((line, index) => (updates.has(index) ? updates.get(index) as string : line));
  return { content: next.join('\n'), assigned: updates.size };
}

export function findMemoryBulletById(content: string, id: string): { category: string; line: string; text: string } | null {
  const wanted = normalizeBulletIdArg(id);
  if (!wanted) return null;
  const lines = String(content || '').split('\n');
  let found: { category: string; line: string; text: string } | null = null;
  forEachSectionBullet(lines, (index, category) => {
    if (found) return;
    const line = lines[index];
    if (line.match(BULLET_ID_RE)?.[1]?.toLowerCase() === wanted) found = { category, line, text: bulletBody(line) };
  });
  return found;
}

export function normalizeBulletIdArg(value: string): string {
  const match = String(value || '').trim().replace(/^\[/, '').replace(/\]$/, '').match(/^(?:m:)?([a-z0-9]{4,8})$/i);
  return match ? match[1].toLowerCase() : '';
}

/** Replaces the bullet with this id, keeping the SAME id. Returns previous text, or undefined when no match. */
export function replaceMemoryBulletById(content: string, id: string, newFact: string, date: string): { content: string; previous?: string; previousLines?: string[] } {
  const wanted = normalizeBulletIdArg(id);
  const lines = String(content || '').split('\n');
  let target = -1;
  forEachSectionBullet(lines, (index) => {
    if (target === -1 && lines[index].match(BULLET_ID_RE)?.[1]?.toLowerCase() === wanted) target = index;
  });
  if (target === -1) return { content };
  const line = lines[target];
  const cr = line.endsWith('\r') ? '\r' : '';
  const previous = bulletBody(line);
  // The parent's child block is one unit: it is replaced with the parent (old lines returned for archiving).
  const end = bulletBlockEnd(lines, target);
  const previousLines = lines.slice(target, end).map((l) => l.replace(/\r$/, ''));
  lines.splice(target, end - target, `- ${oneLineFact(newFact)} [${date}] <!-- m:${wanted} -->${cr}`);
  return { content: lines.join('\n'), previous, previousLines };
}

export function removeMemoryBulletById(content: string, id: string): { content: string; removed?: string; category?: string; removedLines?: string[] } {
  const wanted = normalizeBulletIdArg(id);
  const lines = String(content || '').split('\n');
  let target = -1;
  let category = '';
  forEachSectionBullet(lines, (index, cat) => {
    if (target === -1 && lines[index].match(BULLET_ID_RE)?.[1]?.toLowerCase() === wanted) { target = index; category = cat; }
  });
  if (target === -1) return { content };
  const removed = bulletBody(lines[target]);
  const end = bulletBlockEnd(lines, target);
  const removedLines = lines.slice(target, end).map((l) => l.replace(/\r$/, ''));
  lines.splice(target, end - target);
  return { content: lines.join('\n'), removed, category, removedLines };
}

/** Token Jaccard against every top-level section bullet (not just the category). Untrusted bullets are never suggested. */
export function nearestMemoryBullets(content: string, fact: string, limit = 3, minScore = 0.25): Array<{ id?: string; category: string; text: string; score: number }> {
  const lines = String(content || '').split('\n');
  const wanted = factTokens(fact);
  const scored: Array<{ id?: string; category: string; text: string; score: number }> = [];
  forEachSectionBullet(lines, (index, category) => {
    const line = lines[index];
    if (/\[memory-status:untrusted/i.test(line)) return;
    const text = bulletBody(line);
    const score = tokenJaccard(wanted, factTokens(text));
    if (score >= minScore) scored.push({ id: line.match(BULLET_ID_RE)?.[1]?.toLowerCase(), category, text, score });
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Index of the newline before the last `---` rule, or -1. A rule inside a code fence is text. */
function closingRuleIndex(fileContent: string): number {
  let closing = -1;
  let offset = 0;
  let inFence = false;
  for (const line of fileContent.split('\n')) {
    if (FENCE_LINE_RE.test(line)) inFence = !inFence;
    else if (!inFence && offset > 0 && line.startsWith('---')) closing = offset - 1;
    offset += line.length + 1;
  }
  return closing;
}

/** Adds one bullet (with any child lines) at the end of a category, creating the category if needed. Nothing else changes. */
export function insertMemoryBullet(fileContent: string, category: string, entry: string[]): string {
  const section = categoryRange(fileContent, category);
  if (!section) {
    const fileEol = fileContent.includes('\r\n') ? '\r\n' : '\n';
    const closing = closingRuleIndex(fileContent);
    let insertAt = closing === -1 ? fileContent.length : closing;
    if (closing > 0 && fileContent[closing - 1] === '\r') insertAt = closing - 1;
    return fileContent.slice(0, insertAt) + `${fileEol}${fileEol}## ${category}${fileEol}${entry.join(fileEol)}${fileEol}` + fileContent.slice(insertAt);
  }
  const { eol, end } = section;
  return fileContent.slice(0, end) + eol + entry.join(eol) + eol + fileContent.slice(end);
}

/** Whether a trusted bullet in this category may contradict the new fact. */
export function categoryMayConflict(fileContent: string, category: string, fact: string): boolean {
  const section = categoryRange(fileContent, category);
  return !!section && fileContent.slice(section.bodyStart, section.end).split(/\r?\n/)
    .some((line) => TOP_BULLET_RE.test(line) && !/\[memory-status:untrusted/i.test(line) && memoryFactsConflict(line, fact));
}

/** Never removes or edits another fact. Similar ones are returned so the caller can decide. */
export function writeMemoryFact(fileContent: string, category: string, fact: string, date: string): MemoryFactWriteResult {
  const safeFact = oneLineFact(fact);
  const flaggedAsUntrusted = isPoisonMemoryFact(safeFact);
  const id = newBulletId(collectBulletIds(fileContent));
  const flag = flaggedAsUntrusted ? ' [memory-status:untrusted]' : '';
  return {
    content: insertMemoryBullet(fileContent, category, [`- ${safeFact} [${date}]${flag} <!-- m:${id} -->`]),
    id,
    flaggedAsUntrusted,
    nearDuplicates: nearestMemoryBullets(fileContent, safeFact),
  };
}

export function deleteMemoryFact(fileContent: string, category: string, exactContent: string): { content: string; deleted: boolean; id?: string; removed?: string; removedLines?: string[] } {
  const section = categoryRange(fileContent, category);
  if (!section) return { content: fileContent, deleted: false };
  const target = cleanFact(exactContent);
  const sectionText = fileContent.slice(section.bodyStart, section.end);
  const lines = sectionText.split(/\r?\n/);
  const matchIndexes = lines.reduce<number[]>((matches, line, index) => {
    if (line.startsWith('- ') && cleanFact(line) === target) matches.push(index);
    return matches;
  }, []);
  if (matchIndexes.length !== 1) return { content: fileContent, deleted: false };
  const removedLine = lines[matchIndexes[0]];
  const block = lines.slice(matchIndexes[0], bulletBlockEnd(lines, matchIndexes[0])).map((l) => l.replace(/\r$/, ''));
  lines.splice(matchIndexes[0], block.length);
  const newline = sectionText.includes('\r\n') ? '\r\n' : '\n';
  return {
    content: fileContent.slice(0, section.bodyStart) + lines.join(newline) + fileContent.slice(section.end),
    deleted: true,
    id: removedLine.match(BULLET_ID_RE)?.[1],
    removed: bulletBody(removedLine),
    removedLines: block,
  };
}

/** Keep retained history on disk but never promote stale/superseded or poisoned bullets into retrieval. */
export function sanitizeMemoryRecallText(raw: string): string {
  return renderMemoryIdsForPrompt(activeMemoryLines(String(raw || ''), 'recall').join('\n'));
}

