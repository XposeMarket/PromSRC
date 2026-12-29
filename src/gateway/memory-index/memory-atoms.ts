import crypto from 'node:crypto';
import { buildMemoryTopicIndex, expandMemoryTopics, memoryTopicPointers } from './memory-topic-index.js';
import { boundRetrievalTrace, type RetrievalTrace } from '../../runtime/retrieval-provenance';
import fs from 'node:fs';
import path from 'node:path';
import { renderMemoryIdsForPrompt, sanitizeMemoryRecallText } from './memory-recall.js';


export type MemoryAtomKind = 'project_fact' | 'decision' | 'workflow_rule' | 'continuity';

export interface MemoryAtom {
  id: string;
  sourcePath: string;
  sourceSection: string;
  sourceStartLine: number;
  sourceEndLine: number;
  rawText: string;
  contentHash: string;
  kind: MemoryAtomKind;
  authority: 'durable_memory_file';
  durability: 1;
  status: 'active';
  terms: string[];
  entities: string[];
  tags: string[];
}

export interface MemoryAtomMatch {
  atom: MemoryAtom;
  score: number;
  matchedTerms: string[];
  relation: 'direct' | 'related';
  relationReason?: string;
}

export interface MemoryAtomRetrievalResult {
  topicPointers?: Array<{ topic: string; remaining: number }>;
  retrieval?: RetrievalTrace;
  direct: MemoryAtomMatch[];
  related: MemoryAtomMatch[];
  selected: MemoryAtomMatch[];
  stats: {
    atomCount: number;
    directCandidates: number;
    selectedCount: number;
    durationMs: number;
    cacheHit: boolean;
    sourceMtimeMs?: number;
  };
}

export interface MemoryAtomReferenceOptions {
  maxAtoms?: number;
  maxChars?: number;
  additionalContext?: string;
}

type SourceLine = {
  number: number;
  text: string;
  start: number;
  end: number;
  after: number;
};

type AtomSnapshot = {
  mtimeMs: number;
  size: number;
  atoms: MemoryAtom[];
  termDocumentFrequency: Map<string, number>;
};

const snapshotCache = new Map<string, AtomSnapshot>();
const MAX_ATOM_CACHE_ENTRIES = 8;
// The main prompt intentionally has no arbitrary top-N atom budget. The
// default character budget is derived from the source file so a normal-sized
// MEMORY.md can project all qualifying facts, while an unexpectedly enormous
// file still cannot consume the entire model context by itself. Callers such
// as voice may provide a deliberately tighter budget.
const MIN_REFERENCE_CONTEXT_CHARS = 64_000;
const MAX_REFERENCE_CONTEXT_CHARS = 512_000;

const STOP_WORDS = new Set([
  'a', 'about', 'after', 'again', 'all', 'also', 'an', 'and', 'are', 'as', 'at', 'be',
  'because', 'been', 'before', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'for',
  'from', 'get', 'got', 'had', 'has', 'have', 'how', 'i', 'if', 'in', 'into', 'is', 'it',
  'its', 'just', 'like', 'me', 'my', 'of', 'on', 'or', 'our', 'please', 'should', 'so',
  'that', 'the', 'their', 'them', 'there', 'these', 'this', 'to', 'us', 'was', 'we',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you',
  'tell',
  'your', 'prometheus', 'raul',
  // Generic request verbs/fillers carry no topic signal.
  'make', 'open', 'use', 'fix', 'ahead', 'need', 'want', 'let', 'lets', 'try', 'look', 'check',
  'see', 'new', 'add', 'run', 'next', 'more', 'only', 'thing', 'stuff', 'okay', 'yea', 'yeah',
  'pls', 'plz', 'rn', 'basically', 'really', 'now', 'then', 'also', 'going', 'gonna', 'way',
]);

const ENTITY_ALIASES: Array<[string, RegExp]> = [
  ['xpose', /\bxpose(?:\s+market)?\b/i],
  ['hyperframes', /\bhyperframes?\b/i],
  ['vita', /\b(?:ps\s*)?vita\b/i],
  ['mobile', /\bmobile\b/i],
  ['voice', /\bvoice|realtime\b/i],
  ['brain', /\bbrain|thought|dream\b/i],
  ['memory', /\bmemory|memory\.md|memory search\b/i],
  ['runtime', /\bruntime|gateway|prompt|worker\b/i],
  ['trading', /\btrading|daytrading|ny open|robinhood\b/i],
  ['browser', /\bbrowser|chrome|scroll\b/i],
  ['release', /\brelease|installer|public build\b/i],
  ['business', /\bbusiness|auto shop|vendor|invoice|connector\b/i],
  ['skills', /\bskill|skill gardener\b/i],
  ['teams', /\bteam|subagent|manager|agent\b/i],
  ['creative', /\bcreative|promo video|image|video\b/i],
];

function normalizeText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stem(value: string): string {
  let token = String(value || '').toLowerCase();
  if (token.endsWith('ies') && token.length > 5) token = `${token.slice(0, -3)}y`;
  else if (token.endsWith('ing') && token.length > 5) token = token.slice(0, -3);
  else if (token.endsWith('ed') && token.length > 4) token = token.slice(0, -2);
  else if (token.endsWith('s') && token.length > 3) token = token.slice(0, -1);
  return token;
}

function tokenize(value: string): string[] {
  return Array.from(new Set(
    normalizeText(value)
      .split(' ')
      .filter((token) => token.length >= 3 && !STOP_WORDS.has(token))
      .map(stem)
      .filter((token) => token.length >= 3 && !STOP_WORDS.has(token)),
  ));
}

function slug(value: string): string {
  return normalizeText(value).replace(/\s+/g, '_').slice(0, 80) || 'root';
}

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function splitSourceLines(raw: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  let number = 1;
  while (offset < raw.length) {
    const start = offset;
    while (offset < raw.length && raw[offset] !== '\n' && raw[offset] !== '\r') offset += 1;
    const end = offset;
    if (raw[offset] === '\r' && raw[offset + 1] === '\n') offset += 2;
    else if (offset < raw.length) offset += 1;
    lines.push({ number, text: raw.slice(start, end), start, end, after: offset });
    number += 1;
  }
  if (!lines.length && raw.length === 0) lines.push({ number: 1, text: '', start: 0, end: 0, after: 0 });
  return lines;
}

function classifyAtom(section: string, text: string): MemoryAtomKind {
  const normalizedSection = normalizeText(section);
  if (normalizedSection.includes('decision')) return 'decision';
  if (normalizedSection.includes('rule') || normalizedSection.includes('runbook')) return 'workflow_rule';
  if (normalizedSection.includes('long term') || normalizedSection.includes('continuity')) return 'continuity';
  if (/\b(?:decided|decision|agreed|chose|guardrail|direction|thesis|positioning)\b/i.test(text)) return 'decision';
  return 'project_fact';
}

function extractEntities(text: string): string[] {
  return ENTITY_ALIASES
    .filter(([, pattern]) => pattern.test(text))
    .map(([name]) => name);
}

function atomTags(section: string, text: string, kind: MemoryAtomKind): string[] {
  return Array.from(new Set([
    slug(section),
    kind,
    ...extractEntities(text),
    ...(text.match(/\b(?:20\d{2}-\d{2}-\d{2})\b/g) || []),
  ]));
}

function finalizeAtom(raw: string, lines: SourceLine[], startIndex: number, endIndex: number, section: string): MemoryAtom | null {
  if (startIndex < 0 || endIndex < startIndex || !section) return null;
  const first = lines[startIndex];
  const last = lines[endIndex];
  if (!first || !last || !/^\s*[-*+]\s+/.test(first.text)) return null;
  const sourceText = raw.slice(first.start, last.end);
  if (!sourceText.trim()) return null;
  // Identity ignores the id token (stored `<!-- m:id -->` or rendered `[m:id]`) so
  // atom ids stay stable when the migration appends ids to existing bullets.
  const identityText = sourceText
    .replace(/^(\s*-\s+)\[m:[a-z0-9]{4,8}\]\s*/i, '$1')
    .replace(/\s*<!--\s*m:[a-z0-9]{4,8}\s*-->\s*$/, '');
  const rawText = renderMemoryIdsForPrompt(sourceText);
  const contentHash = hash(identityText);
  const kind = classifyAtom(section, identityText);
  const entities = extractEntities(identityText);


  return {
    id: `matom_${hash(`workspace/MEMORY.md:${first.number}-${last.number}:${contentHash}`)}`,
    sourcePath: 'workspace/MEMORY.md',
    sourceSection: section,
    sourceStartLine: first.number,
    sourceEndLine: last.number,
    rawText,
    contentHash,
    kind,
    authority: 'durable_memory_file',
    durability: 1,
    status: 'active',
    terms: tokenize(`${section} ${identityText}`),
    entities,
    tags: atomTags(section, rawText, kind),
  };
}

export function parseMemoryAtoms(raw: string): MemoryAtom[] {
  const source = String(raw || '');
  const lines = splitSourceLines(source);
  const atoms: MemoryAtom[] = [];
  let section = '';
  let startIndex = -1;
  let lastMeaningfulIndex = -1;

  const flush = () => {
    const atom = finalizeAtom(source, lines, startIndex, lastMeaningfulIndex, section);
    if (atom) {
      atoms.push(atom);
    }
    startIndex = -1;
    lastMeaningfulIndex = -1;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = line.text.match(/^#{2,6}\s+(.+?)\s*$/);
    if (heading) {
      flush();
      section = heading[1].trim();
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line.text)) {
      flush();
      startIndex = index;
      lastMeaningfulIndex = index;
      continue;
    }

    if (startIndex >= 0 && line.text.trim()) lastMeaningfulIndex = index;
  }
  flush();
  const seenContent = new Set<string>();
  return atoms.filter((atom) => {
    const normalizedContent = normalizeText(atom.rawText);
    if (!normalizedContent || seenContent.has(normalizedContent)) return false;
    seenContent.add(normalizedContent);
    return true;
  });
}

function buildTermDocumentFrequency(atoms: MemoryAtom[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const atom of atoms) {
    for (const term of new Set(atom.terms)) counts.set(term, (counts.get(term) || 0) + 1);
  }
  return counts;
}

function loadSnapshot(workspacePath: string): { snapshot: AtomSnapshot; cacheHit: boolean } {
  const resolvedWorkspace = path.resolve(workspacePath);
  const memoryPath = path.join(resolvedWorkspace, 'MEMORY.md');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(memoryPath);
  } catch {
    const empty: AtomSnapshot = { mtimeMs: 0, size: 0, atoms: [], termDocumentFrequency: new Map() };
    return { snapshot: empty, cacheHit: false };
  }

  const cached = snapshotCache.get(resolvedWorkspace);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { snapshot: cached, cacheHit: true };
  }

  // Use the same active-only, poison-safe projection as the recall index so
  // MEMORY.md atom injection cannot bypass supersession/quarantine policy.
  const raw = sanitizeMemoryRecallText(fs.readFileSync(memoryPath, 'utf-8'));
  const atoms = parseMemoryAtoms(raw);
  const snapshot: AtomSnapshot = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    atoms,
    termDocumentFrequency: buildTermDocumentFrequency(atoms),
  };
  snapshotCache.set(resolvedWorkspace, snapshot);
  while (snapshotCache.size > MAX_ATOM_CACHE_ENTRIES) {
    const oldest = snapshotCache.keys().next().value;
    if (!oldest) break;
    snapshotCache.delete(oldest);
  }
  return { snapshot, cacheHit: false };
}

export function invalidateMemoryAtomSnapshot(workspacePath: string): void {
  snapshotCache.delete(path.resolve(workspacePath));
}

export function warmMemoryAtomSnapshot(workspacePath: string): number {
  return loadSnapshot(workspacePath).snapshot.atoms.length;
}

function termWeight(term: string, documentFrequency: Map<string, number>, totalAtoms: number): number {
  const df = documentFrequency.get(term) || 0;
  return Math.max(0.15, Math.log((totalAtoms + 1) / (df + 1)) + 0.2);
}

function scoreAtom(
  atom: MemoryAtom,
  queryTerms: string[],
  // Worked out once per lookup: the project text in contextTerms can be long.
  normalizedQuery: string,
  contextTerms: Set<string>,
  weightedQuery: number,
  documentFrequency: Map<string, number>,
  totalAtoms: number,
): { score: number; matchedTerms: string[] } {
  const atomTerms = new Set(atom.terms);
  const matchedTerms = queryTerms.filter((term) => atomTerms.has(term));
  const weightedMatched = matchedTerms.reduce((sum, term) => sum + termWeight(term, documentFrequency, totalAtoms), 0);
  const lexical = weightedQuery ? weightedMatched / weightedQuery : 0;
  const entityMatches = atom.entities.filter((entity) => contextTerms.has(stem(entity))).length;
  const exactPhrase = normalizedQuery.length >= 12 && normalizeText(atom.rawText).includes(normalizedQuery);
  const sectionMatch = tokenize(atom.sourceSection).some((term) => contextTerms.has(term));
  const score = Math.min(
    1,
    lexical * 0.72
      + Math.min(0.18, entityMatches * 0.09)
      + (exactPhrase ? 0.16 : 0)
      + (sectionMatch ? 0.04 : 0),
  );
  return { score, matchedTerms };
}

export function retrieveMemoryAtoms(
  workspacePath: string,
  query: string,
  options: MemoryAtomReferenceOptions = {},
): MemoryAtomRetrievalResult {
  const startedAt = Date.now();
  const { snapshot, cacheHit } = loadSnapshot(workspacePath);
  const queryText = String(query || '').trim();
  const additionalContext = String(options.additionalContext || '').trim();
  // Score lexical relevance against the user's query only. Project/other
  // additional context is positive-only supporting context inside scoreAtom
  // (entity/section disambiguation); it must not dilute a direct memory match.
  const queryTerms = tokenize(queryText);
  if (!queryTerms.length || !snapshot.atoms.length) {
    return {
      retrieval: { source: 'atomic', state: 'skipped', reason: !queryTerms.length ? 'no_query_terms' : 'no_atoms', thresholds: {}, candidates: [], candidateCount: 0, truncated: false },
      direct: [],
      related: [],
      selected: [],
      stats: {
        atomCount: snapshot.atoms.length,
        directCandidates: 0,
        selectedCount: 0,
        durationMs: Date.now() - startedAt,
        cacheHit,
        sourceMtimeMs: snapshot.mtimeMs,
      },
    };
  }

  const normalizedQuery = normalizeText(queryText);
  const contextTerms = new Set(tokenize(`${queryText} ${additionalContext}`));
  const weightedQuery = queryTerms.reduce((sum, term) => sum + termWeight(term, snapshot.termDocumentFrequency, snapshot.atoms.length), 0);
  const evaluated = snapshot.atoms.map(atom => ({ atom, ...scoreAtom(atom, queryTerms, normalizedQuery, contextTerms, weightedQuery, snapshot.termDocumentFrequency, snapshot.atoms.length) }));
  const scored = evaluated
    .filter((entry) => entry.matchedTerms.length > 0 && entry.score >= 0.13)
    .sort((a, b) => b.score - a.score || a.atom.sourceStartLine - b.atom.sourceStartLine);

  // Relative cutoff: when a strong hit exists, weak tail hits are filler.
  // Absolute floor 0.26: measured 2026-09-24, hits below it were off-topic
  // ("open a pr for the thread ops bug" -> mobile white-screen rule at 0.25).
  const topScore = scored[0]?.score || 0;
  const directFloor = Math.max(0.26, topScore * 0.5);
  const direct = scored
    .filter((entry) => entry.score >= directFloor)
    .map((entry) => ({ ...entry, relation: 'direct' as const }));
  const directIds = new Set(direct.map((entry) => entry.atom.id));
  // Use every direct hit as an expansion anchor. This is deliberately not a
  // top-four/top-N heuristic: the full MEMORY.md is no longer injected, so
  // losing a related durable fact merely to save a few prompt tokens is the
  // wrong tradeoff for the main chat path.
  const anchorTerms = new Set(direct.flatMap((entry) => entry.matchedTerms));
  const anchorEntities = new Set(direct.flatMap((entry) => entry.atom.entities));
  const related: MemoryAtomMatch[] = scored
    .filter((entry) => !directIds.has(entry.atom.id))
    .map((entry) => {
      const sharedTerms = entry.atom.terms.filter((term) => anchorTerms.has(term));
      const sharedEntities = entry.atom.entities.filter((entity) => anchorEntities.has(entity));
      const sameSection = direct.some((hit) => hit.atom.sourceSection === entry.atom.sourceSection);
      const relationBoost = Math.min(0.18, sharedTerms.length * 0.035 + sharedEntities.length * 0.08 + (sameSection ? 0.03 : 0));
      return {
        ...entry,
        score: Math.min(1, entry.score + relationBoost),
        relation: 'related' as const,
        relationReason: sharedEntities.length
          ? `shared_entity:${sharedEntities[0]}`
          : sharedTerms.length >= 2
            ? 'shared_decision_family_terms'
            : sameSection
              ? 'same_memory_section'
              : undefined,
      };
    })
    .filter((entry) => entry.relationReason && entry.score >= 0.18)
    .sort((a, b) => b.score - a.score || a.atom.sourceStartLine - b.atom.sourceStartLine);

  const topicIndex = buildMemoryTopicIndex(snapshot.atoms);
  const linked = expandMemoryTopics(topicIndex, direct, directIds);
  related.unshift(...linked);

  const requestedMaxAtoms = Number(options.maxAtoms);
  const maxAtoms = Number.isFinite(requestedMaxAtoms) && requestedMaxAtoms > 0
    ? Math.max(1, Math.floor(requestedMaxAtoms))
    : Number.POSITIVE_INFINITY;
  const requestedMaxChars = Number(options.maxChars);
  const derivedMaxChars = Math.min(
    MAX_REFERENCE_CONTEXT_CHARS,
    Math.max(MIN_REFERENCE_CONTEXT_CHARS, snapshot.size * 2 + 8_000),
  );
  const maxChars = Number.isFinite(requestedMaxChars) && requestedMaxChars > 0
    ? Math.max(800, Math.floor(requestedMaxChars))
    : derivedMaxChars;
  const selected: MemoryAtomMatch[] = [];
  let selectedChars = 0;
  for (const entry of [...direct, ...related]) {
    if (selected.some((hit) => hit.atom.id === entry.atom.id)) continue;
    const cost = entry.atom.rawText.length + 180;
    if (selected.length >= maxAtoms || selectedChars + cost > maxChars) continue;
    selected.push(entry);
    selectedChars += cost;
  }

  const eligible = new Map<string, MemoryAtomMatch>([...direct, ...related].map(e => [e.atom.id, e]));
  const selectedIds = new Set(selected.map(e => e.atom.id));
  const ranked = [...evaluated].sort((a,b) => b.score - a.score || a.atom.sourceStartLine - b.atom.sourceStartLine);
  const retrieval = boundRetrievalTrace({ source: 'atomic', state: 'available', thresholds: { candidateFloor: 0.13, directFloor, relatedFloor: 0.18, maxChars, maxAtoms: Number.isFinite(maxAtoms) ? maxAtoms : 'unbounded' }, candidateCount: evaluated.length, truncated: false,
    candidates: ranked.map((e, index) => ({ sourceId: e.atom.id, source: e.atom.sourcePath, rank: index + 1, score: eligible.get(e.atom.id)?.score ?? e.score, matchedTerms: e.matchedTerms, selected: selectedIds.has(e.atom.id), reason: selectedIds.has(e.atom.id) ? (eligible.get(e.atom.id)?.relationReason || eligible.get(e.atom.id)?.relation || 'selected') : !e.matchedTerms.length ? 'no_matched_terms' : e.score < 0.13 ? 'below_candidate_floor' : !eligible.has(e.atom.id) ? 'below_direct_floor_or_no_qualifying_relation' : 'atom_or_character_budget' })) });
  return {
    retrieval,
    direct,
    related,
    selected,
    topicPointers: memoryTopicPointers(topicIndex, selected),
    stats: {
      atomCount: snapshot.atoms.length,
      directCandidates: scored.length,
      selectedCount: selected.length,
      durationMs: Date.now() - startedAt,
      cacheHit,
      sourceMtimeMs: snapshot.mtimeMs,
    },
  };
}

export function buildMemoryAtomReferenceContext(
  workspacePath: string,
  query: string,
  options: MemoryAtomReferenceOptions = {},
): string {
  const result = retrieveMemoryAtoms(workspacePath, query, options);
  return formatMemoryAtomReferenceContext(result);
}

/**
 * Render a previously retrieved result without scanning MEMORY.md again.
 * Read-only telemetry surfaces use this to measure the exact same reference
 * text and selected direct/related atoms that the prompt compiler would use.
 */
export function formatMemoryAtomReferenceContext(result: MemoryAtomRetrievalResult): string {
  if (!result.selected.length) return '';
  const lines = [
    '[MEMORY_REFERENCE]',
    'Selected durable memory atoms from workspace/MEMORY.md. Preserve the cited meaning and prefer a directly matching atom over a weak association. The source file remains authoritative; use memory_read when the user asks for the complete file or exact historical evidence.',
    `atom_count=${result.selected.length} | source_atoms=${result.stats.atomCount}`,
  ];
  lines.push(formatMemoryAtomReferenceEntries(result.selected));
  for (const pointer of result.topicPointers || []) {
    lines.push(`${pointer.remaining} more related facts on [[${pointer.topic}]]; use memory(action:"related", query:${JSON.stringify(pointer.topic)}).`);
  }
  return lines.join('\n');
}

/** Format only the cited atom entries, without the shared reference header. */
export function formatMemoryAtomReferenceEntries(matches: MemoryAtomMatch[]): string {
  const lines: string[] = [];
  for (const match of matches) {
    const atom = match.atom;
    lines.push(`atom=${atom.id} | kind=${atom.kind} | section=${atom.sourceSection} | source=${atom.sourcePath}:${atom.sourceStartLine}-${atom.sourceEndLine} | relation=${match.relation}${match.relationReason ? `:${match.relationReason}` : ''}`);
    lines.push(atom.rawText);
  }
  return lines.join('\n');
}

export function getMemoryAtomCacheStatus(): { workspaces: number; atoms: number } {
  let atoms = 0;
  for (const snapshot of snapshotCache.values()) atoms += snapshot.atoms.length;
  return { workspaces: snapshotCache.size, atoms };
}
