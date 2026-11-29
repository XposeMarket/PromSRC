import fs from 'fs';
import path from 'path';

export type BrainContinuityStatus = 'active' | 'in_progress' | 'blocked' | 'dormant' | 'resolved';
export type BrainContinuityPriority = 'critical' | 'high' | 'normal' | 'low';

export interface BrainThoughtCapsule {
  id: string;
  threadKey: string;
  kind: string;
  priority: BrainContinuityPriority;
  status: BrainContinuityStatus;
  createdAt: string;
  expiresAt: string;
  summary: string;
  facts: string[];
  nextUsefulAction: string;
  relevance: {
    projects: string[];
    triggers: string[];
    surfaces: string[];
  };
  evidence: string[];
  lastValidatedAt: string;
  verificationRequired: boolean;
  supersedes?: string[];
}

export interface BrainCarryForwardItem {
  threadKey: string;
  title: string;
  state: 'active' | 'in_progress' | 'blocked' | 'dormant';
  verifiedFacts: string[];
  looseEnds: string[];
  nextNaturalOpening: string;
  reviewBy: string;
  evidence: string[];
  lastValidatedAt: string;
  verificationRequired: boolean;
}

export interface BrainCarryForwardDecisionFile {
  targetDate: string;
  generatedAt: string;
  sourceDream: string;
  items: BrainCarryForwardItem[];
}

const CAPSULE_DIR = path.join('Brain', 'context-capsules');
const CARRY_START = '<!-- BRAIN_CARRY_FORWARD_START -->';
const CARRY_END = '<!-- BRAIN_CARRY_FORWARD_END -->';
const CAPSULE_KINDS = new Set(['active_work', 'decision', 'correction', 'blocker', 'time_sensitive', 'opportunity']);
const CAPSULE_PRIORITIES = new Set<BrainContinuityPriority>(['critical', 'high', 'normal', 'low']);
const CAPSULE_STATUSES = new Set<BrainContinuityStatus>(['active', 'in_progress', 'blocked', 'dormant', 'resolved']);
const MATCH_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'and', 'are', 'because', 'been', 'before', 'being', 'but', 'can', 'could',
  'did', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'into', 'its', 'just', 'like', 'more', 'not', 'now',
  'our', 'out', 'please', 'should', 'some', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'through', 'too', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with',
  'would', 'you', 'your',
]);

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => String(entry || '').trim()).filter(Boolean)
    : [];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function parseCapsule(value: unknown): BrainThoughtCapsule | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (!row.relevance || typeof row.relevance !== 'object' || Array.isArray(row.relevance)) return null;
  const relevance = row.relevance as Record<string, unknown>;
  const kind = String(row.kind || '').trim();
  const priority = String(row.priority || '') as BrainContinuityPriority;
  const status = String(row.status || '') as BrainContinuityStatus;
  if (!String(row.id || '').trim() || !String(row.threadKey || '').trim()) return null;
  if (!CAPSULE_KINDS.has(kind) || !CAPSULE_PRIORITIES.has(priority) || !CAPSULE_STATUSES.has(status)) return null;
  if (!validIso(row.createdAt) || !validIso(row.expiresAt) || !validIso(row.lastValidatedAt)) return null;
  if (!String(row.summary || '').trim()) return null;
  if (typeof row.nextUsefulAction !== 'string' || typeof row.verificationRequired !== 'boolean') return null;
  if (!isStringArray(row.facts) || !isStringArray(row.evidence)) return null;
  if (!isStringArray(relevance.projects) || !isStringArray(relevance.triggers) || !isStringArray(relevance.surfaces)) return null;
  if (row.supersedes !== undefined && !isStringArray(row.supersedes)) return null;
  return {
    id: String(row.id).trim(),
    threadKey: String(row.threadKey).trim(),
    kind,
    priority,
    status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    summary: String(row.summary).trim(),
    facts: asStrings(row.facts),
    nextUsefulAction: row.nextUsefulAction.trim(),
    relevance: {
      projects: asStrings(relevance.projects),
      triggers: asStrings(relevance.triggers),
      surfaces: asStrings(relevance.surfaces),
    },
    evidence: asStrings(row.evidence),
    lastValidatedAt: row.lastValidatedAt,
    verificationRequired: row.verificationRequired,
    supersedes: asStrings(row.supersedes),
  };
}

export function parseBrainThoughtCapsules(raw: string): BrainThoughtCapsule[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseCapsule).filter((row): row is BrainThoughtCapsule => Boolean(row));
  } catch {
    return [];
  }
}

/**
 * Parsed capsule sidecars, reused until something changes. The context-window
 * breakdown and every interactive prompt build used to read and parse all of
 * them (174 files in 68 folders: 60-180 ms of blocking reads per call, about 8 s
 * of every 70 s while a chat ran). Every call still sees the current files: it
 * stats the folders (an add, remove or rename changes a folder's mtime; then the
 * tree is walked again) and every known file (an in-place rewrite changes its
 * mtime/size/inode). A stat is ~5x cheaper than a read+parse on Windows; only
 * changed files are read again. A read error is never cached, and a tree larger
 * than CAPSULE_CACHE_MAX_BYTES is not retained at all (old behavior).
 */
const CAPSULE_MAX_DEPTH = 3;
const CAPSULE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
interface CapsuleFile { mtimeMs: number; size: number; ino: number; rows: BrainThoughtCapsule[] }
interface CapsuleScan { dirs: Map<string, number>; files: Map<string, CapsuleFile>; rows: BrainThoughtCapsule[] }
const capsuleScans = new Map<string, CapsuleScan>();

function capsuleFoldersUnchanged(scan: CapsuleScan): boolean {
  for (const [dir, mtimeMs] of scan.dirs) {
    try { if (fs.statSync(dir).mtimeMs !== mtimeMs) return false; } catch { return false; }
  }
  return true;
}

/** The cached entry when its stamp still matches, else a fresh read. Throws on a stat/read error. */
function readCapsuleFile(full: string, cached: CapsuleFile | undefined): CapsuleFile {
  const st = fs.statSync(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) return cached;
  return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rows: parseBrainThoughtCapsules(fs.readFileSync(full, 'utf-8')) };
}

function rememberCapsuleScan(root: string, scan: CapsuleScan, complete: boolean): BrainThoughtCapsule[] {
  let bytes = 0;
  for (const file of scan.files.values()) bytes += file.size;
  // An incomplete scan (a file failed to stat/read) is retried in full next call, never cached.
  if (!complete || bytes > CAPSULE_CACHE_MAX_BYTES) capsuleScans.delete(root);
  else {
    capsuleScans.delete(root);
    capsuleScans.set(root, scan);
    if (capsuleScans.size > 8) capsuleScans.delete(capsuleScans.keys().next().value as string);
  }
  return scan.rows;
}

function readCapsuleRows(root: string): BrainThoughtCapsule[] {
  const prior = capsuleScans.get(root);
  if (prior && capsuleFoldersUnchanged(prior)) {
    // Same folder entries, so only an in-place rewrite can have changed anything.
    let changed = false;
    let complete = true;
    const files = new Map<string, CapsuleFile>();
    for (const [full, cached] of prior.files) {
      try {
        const next = readCapsuleFile(full, cached);
        if (next !== cached) changed = true;
        files.set(full, next);
      } catch { changed = true; complete = false; }
    }
    if (!changed) return prior.rows;
    const rows = Array.from(files.values()).flatMap((file) => file.rows);
    return rememberCapsuleScan(root, { dirs: prior.dirs, files, rows }, complete);
  }
  if (!fs.existsSync(root)) { capsuleScans.delete(root); return []; }
  const dirs = new Map<string, number>();
  const files = new Map<string, CapsuleFile>();
  const rows: BrainThoughtCapsule[] = [];
  let complete = true;
  const visit = (dir: string, depth: number) => {
    if (depth > CAPSULE_MAX_DEPTH) return;
    let entries: fs.Dirent[];
    try { dirs.set(dir, fs.statSync(dir).mtimeMs); entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { complete = false; return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(full, depth + 1); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const file = readCapsuleFile(full, prior?.files.get(full));
        files.set(full, file);
        rows.push(...file.rows);
      } catch {
        // A malformed or concurrently replaced sidecar is ignored; the Thought markdown remains the evidence source.
        complete = false;
      }
    }
  };
  visit(root, 0);
  return rememberCapsuleScan(root, { dirs, files, rows }, complete);
}

export function loadActiveBrainThoughtCapsules(workspacePath: string, now = new Date()): BrainThoughtCapsule[] {
  const nowMs = now.getTime();
  // Shared, read-only parsed rows: filtering below builds new arrays and never mutates a capsule.
  const rows = readCapsuleRows(path.join(workspacePath, CAPSULE_DIR));

  const supersededIds = new Set(rows.flatMap((row) => row.supersedes || []));
  const newestByThread = new Map<string, BrainThoughtCapsule>();
  for (const row of rows) {
    if (row.status === 'resolved' || Date.parse(row.expiresAt) <= nowMs || supersededIds.has(row.id)) continue;
    const prior = newestByThread.get(row.threadKey);
    if (!prior || Date.parse(row.createdAt) > Date.parse(prior.createdAt)) newestByThread.set(row.threadKey, row);
  }
  return Array.from(newestByThread.values()).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function normalizeTerms(value: string): Set<string> {
  const terms = value.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) || [];
  return new Set(terms.filter((term) => !MATCH_STOP_WORDS.has(term)));
}

function capsuleScore(capsule: BrainThoughtCapsule, messageTerms: Set<string>): number {
  const terms = normalizeTerms([
    capsule.threadKey,
    capsule.summary,
    capsule.nextUsefulAction,
    ...capsule.relevance.projects,
    ...capsule.relevance.triggers,
  ].join(' '));
  let overlap = 0;
  for (const term of terms) if (messageTerms.has(term)) overlap += 1;
  const priority = capsule.priority === 'critical' ? 8 : capsule.priority === 'high' ? 5 : capsule.priority === 'normal' ? 2 : 0;
  const state = capsule.status === 'blocked' ? 2 : capsule.status === 'in_progress' ? 1 : 0;
  return (overlap * 10) + priority + state;
}

function formatCapsule(capsule: BrainThoughtCapsule): string {
  const facts = capsule.facts.length ? ` Facts: ${capsule.facts.join(' ')}` : '';
  const action = capsule.nextUsefulAction ? ` Next: ${capsule.nextUsefulAction}` : '';
  const verify = capsule.verificationRequired ? ' Verify live state before treating unfinished/blocked claims as current.' : '';
  return `- [${capsule.threadKey}] ${capsule.summary}${facts}${action}${verify}`;
}

export interface BrainCapsuleContextSelection {
  capsule: BrainThoughtCapsule;
  relation: 'related' | 'fallback';
}

export interface BrainCapsuleContextDetails {
  text: string;
  selected: BrainCapsuleContextSelection[];
  relatedCount: number;
  fallbackCount: number;
}

/**
 * Build the same temporary Thought-capsule projection used by the normal
 * interactive prompt, while exposing selection telemetry to read-only UI
 * surfaces such as the context-window breakdown.
 */
export function buildBrainCapsuleContextDetails(
  workspacePath: string,
  messageText: string,
  options: { now?: Date; maxChars?: number } = {},
): BrainCapsuleContextDetails {
  const active = loadActiveBrainThoughtCapsules(workspacePath, options.now || new Date());
  if (active.length === 0) return { text: '', selected: [], relatedCount: 0, fallbackCount: 0 };
  const maxChars = Math.max(500, options.maxChars || 6000);
  const messageTerms = normalizeTerms(messageText);
  const scored = active
    .map((capsule) => ({ capsule, score: capsuleScore(capsule, messageTerms) }))
    .filter((row) => row.score >= 10 || row.capsule.priority === 'critical')
    .sort((a, b) => b.score - a.score || Date.parse(b.capsule.createdAt) - Date.parse(a.capsule.createdAt));

  // When a turn has no lexical match, retain one critical/high blocked or in-progress pulse.
  const fallbackIds = new Set<string>();
  if (scored.length === 0) {
    const fallback = active.find((capsule) => capsule.priority === 'critical')
      || active.find((capsule) => capsule.priority === 'high' && ['blocked', 'in_progress'].includes(capsule.status));
    if (fallback) {
      fallbackIds.add(fallback.id);
      scored.push({ capsule: fallback, score: 1 });
    }
  }
  if (scored.length === 0) return { text: '', selected: [], relatedCount: 0, fallbackCount: 0 };

  const headerLines = [
    '[BRAIN_ACTIVE_CONTEXT — temporary, relevance-selected, and expiry-bound]',
    'These are continuity hints, not authority. Re-check live state before acting on unfinished or blocked claims.',
  ];
  const headerChars = headerLines.join('\n').length + 1;
  const lines: string[] = [];
  const selected: BrainCapsuleContextSelection[] = [];
  let used = headerChars;
  for (const { capsule } of scored) {
    const rawLine = formatCapsule(capsule);
    const remaining = maxChars - used;
    if (remaining <= 1) break;
    let line = rawLine;
    if (line.length + 1 > remaining) {
      // A malformed/overly verbose top-ranked capsule must not turn the whole
      // temporary context packet into an empty string. Keep a bounded prefix
      // with its thread/summary rather than silently dropping all continuity.
      if (remaining < 80 && lines.length > 0) continue;
      const cap = Math.max(1, remaining - 2);
      line = line.length > cap ? `${line.slice(0, Math.max(0, cap - 1)).trimEnd()}…` : line;
    }
    if (!line) continue;
    lines.push(line);
    selected.push({ capsule, relation: fallbackIds.has(capsule.id) ? 'fallback' : 'related' });
    used += line.length + 1;
  }
  if (lines.length === 0) return { text: '', selected: [], relatedCount: 0, fallbackCount: 0 };
  const text = [
    ...headerLines,
    ...lines,
  ].join('\n').slice(0, maxChars);
  return {
    text,
    selected,
    relatedCount: selected.filter((entry) => entry.relation === 'related').length,
    fallbackCount: selected.filter((entry) => entry.relation === 'fallback').length,
  };
}

export function buildBrainCapsuleContext(
  workspacePath: string,
  messageText: string,
  options: { now?: Date; maxChars?: number } = {},
): string {
  return buildBrainCapsuleContextDetails(workspacePath, messageText, options).text;
}

function parseCarryItem(value: unknown): BrainCarryForwardItem | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (!String(row.threadKey || '').trim() || !String(row.title || '').trim()) return null;
  if (!validIso(row.reviewBy) || !validIso(row.lastValidatedAt)) return null;
  const state = String(row.state || 'active') as BrainCarryForwardItem['state'];
  return {
    threadKey: String(row.threadKey).trim(),
    title: String(row.title).trim(),
    state: ['active', 'in_progress', 'blocked', 'dormant'].includes(state) ? state : 'active',
    verifiedFacts: asStrings(row.verifiedFacts),
    looseEnds: asStrings(row.looseEnds),
    nextNaturalOpening: String(row.nextNaturalOpening || '').trim(),
    reviewBy: row.reviewBy,
    evidence: asStrings(row.evidence),
    lastValidatedAt: row.lastValidatedAt,
    verificationRequired: row.verificationRequired !== false,
  };
}

export function parseBrainCarryForwardDecision(raw: string): BrainCarryForwardDecisionFile | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !String(parsed.targetDate || '').trim()) return null;
    const items = Array.isArray(parsed.items)
      ? parsed.items.map(parseCarryItem).filter((row): row is BrainCarryForwardItem => Boolean(row))
      : [];
    return {
      targetDate: String(parsed.targetDate).trim(),
      generatedAt: validIso(parsed.generatedAt) ? parsed.generatedAt : new Date().toISOString(),
      sourceDream: String(parsed.sourceDream || '').trim(),
      items,
    };
  } catch {
    return null;
  }
}

export function renderCarryForwardSection(decision: BrainCarryForwardDecisionFile): string {
  const lines = [
    CARRY_START,
    '## Carry-Forward Context',
    `> Generated by Brain Dream at ${decision.generatedAt} from ${decision.sourceDream || 'the prior-day Dream'}. Temporary working context, not permanent memory. Revalidate before acting.`,
    '> **During the day, note when/if any item below changes, completes, becomes blocked, or is superseded so the next Thought/Dream can update or remove it.**',
  ];
  if (decision.items.length === 0) {
    lines.push('', '_No temporary threads were carried forward._');
  }
  for (const item of decision.items) {
    lines.push(
      '',
      `### ${item.title}`,
      `- **Thread:** \`${item.threadKey}\``,
      `- **State:** ${item.state}`,
      `- **Verified facts:** ${item.verifiedFacts.length ? item.verifiedFacts.join(' ') : 'None recorded.'}`,
      `- **Loose ends:** ${item.looseEnds.length ? item.looseEnds.join(' ') : 'None recorded.'}`,
      `- **Next natural opening:** ${item.nextNaturalOpening || 'Use only when the current conversation makes this thread relevant.'}`,
      `- **Review by:** ${item.reviewBy}`,
      `- **Last validated:** ${item.lastValidatedAt}`,
      `- **Validation:** ${item.verificationRequired ? 'Verify live state before treating this as current.' : 'Freshly verified by the Dream.'}`,
      `- **Evidence:** ${item.evidence.length ? item.evidence.join('; ') : 'Dream synthesis.'}`,
    );
  }
  lines.push('', CARRY_END);
  return lines.join('\n');
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, file);
}

export function carryForwardFileForDate(workspacePath: string, date: string): string {
  return path.join(workspacePath, 'Brain', 'carry-forward', `${date}.md`);
}

/** Prompt read of the Brain carry-forward for a date (empty when none). */
export function readCarryForwardForPrompt(workspacePath: string, date: string, maxChars = 3_000): string {
  try {
    const file = carryForwardFileForDate(workspacePath, date);
    if (!fs.existsSync(file)) return '';
    const raw = fs.readFileSync(file, 'utf-8').trim();
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...[carry-forward context truncated for prompt budget]` : raw;
  } catch {
    return '';
  }
}

/**
 * Write the Brain carry-forward to Brain/carry-forward/<date>.md. It no longer
 * goes into Raul's intraday notes file (it was ~19% of note bytes and buried
 * real progress). Any legacy block already in the notes file is removed.
 * Returns the carry-forward file path.
 */
export function applyCarryForwardToIntradayFile(workspacePath: string, decision: BrainCarryForwardDecisionFile): string {
  const carryPath = carryForwardFileForDate(workspacePath, decision.targetDate);
  atomicWrite(carryPath, `${renderCarryForwardSection(decision)}\n`);
  const notesPath = path.join(workspacePath, 'memory', `${decision.targetDate}-intraday-notes.md`);
  if (!fs.existsSync(notesPath)) return carryPath;
  const existing = fs.readFileSync(notesPath, 'utf-8');
  const start = existing.indexOf(CARRY_START);
  const end = existing.indexOf(CARRY_END);
  if (start >= 0 && end >= start) {
    atomicWrite(notesPath, `${existing.slice(0, start)}${existing.slice(end + CARRY_END.length)}`.replace(/\n{3,}/g, '\n\n'));
  }
  return carryPath;
}

/** @deprecated legacy layout (carry-forward embedded in the notes file); kept for migrations/tests. */
export function applyCarryForwardInsideNotesFileLegacy(workspacePath: string, decision: BrainCarryForwardDecisionFile): string {
  const notesPath = path.join(workspacePath, 'memory', `${decision.targetDate}-intraday-notes.md`);
  const existing = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf-8') : '';
  const generated = renderCarryForwardSection(decision);
  let remainder = existing;
  const start = existing.indexOf(CARRY_START);
  const end = existing.indexOf(CARRY_END);
  if (start >= 0 && end >= start) {
    remainder = `${existing.slice(0, start)}${existing.slice(end + CARRY_END.length)}`;
  }
  remainder = remainder.trim();
  if (remainder.startsWith(`# Intraday Notes — ${decision.targetDate}`)) {
    remainder = remainder.slice(`# Intraday Notes — ${decision.targetDate}`.length).trim();
  }
  if (remainder.startsWith('## Live Notes')) remainder = remainder.slice('## Live Notes'.length).trim();
  const next = [
    `# Intraday Notes — ${decision.targetDate}`,
    '',
    generated,
    '',
    '## Live Notes',
    remainder ? `\n${remainder}` : '',
    '',
  ].join('\n');
  atomicWrite(notesPath, next);
  return notesPath;
}

export const BRAIN_CARRY_FORWARD_MARKERS = { start: CARRY_START, end: CARRY_END } as const;