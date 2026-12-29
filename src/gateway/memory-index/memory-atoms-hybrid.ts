import crypto from 'crypto';
import { buildMemoryTopicIndex, expandMemoryTopics, memoryTopicPointers } from './memory-topic-index.js';
import { sanitizeMemoryRecallText } from './memory-recall.js';
import { boundRetrievalTrace } from '../../runtime/retrieval-provenance';
import fs from 'fs';
import path from 'path';
import { getAutomaticMemoryEmbeddingProvider } from '../memory/embeddings/registry.js';
import type { MemoryEmbeddingProvider } from '../memory/embeddings/types.js';
import { rerankMmr } from '../memory/ranking/mmr.js';
import {
  formatMemoryAtomReferenceContext,
  parseMemoryAtoms,
  type MemoryAtom,
  type MemoryAtomMatch,
  type MemoryAtomReferenceOptions,
  type MemoryAtomRetrievalResult,
} from './memory-atoms.js';

const STOP = new Set([
  'a','about','after','again','all','am','an','and','are','as','at','be','because','been','before','but','by','can','could',
  'did','do','does','for','from','get','give','got','had','has','have','how','i','if','in','into','is','it','its','just','like','me','my',
  'of','on','or','our','please','should','so','some','that','the','their','them','then','there','these','they','this','to','us','was','we',
  'were','what','when','where','which','who','why','will','with','would','you','your',
  // Conversational retrieval cues are not topical evidence. Removing them here
  // prevents a vague request such as "anything important I should remember" from
  // pulling a durable atom merely because the atom itself is important/helpful.
  'advice','already','any','anything','approach','best','context','continue','decision','focus','help','important','know','learn',
  'matter','memory','previous','project','recall','relevant','remember','remind','safeguard','something','tell','thing','think',
  'through','today','useful','vaguely','work',
  // Generic request verbs/fillers carry no topic signal.
  'make','open','use','fix','ahead','need','want','let','lets','try','look','check','see','new','add','run','next',
  'more','only','stuff','okay','ok','yea','yeah','pls','plz','rn','basically','really','now','also','going','gonna','way',
]);

const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ['edit','change','modify','patch','update','refactor','fix'],
  ['code','codebase','source','repo','repository'],
  ['delete','remove','removal','erase','purge','clear'],
  ['file','disk','document','path'],
  ['release','launch','ship','publish','deploy'],
  ['app','application','program','software','client'],
  ['mobile','phone','ios','android'],
  ['memory','remember','recall','continuity'],
  ['schedule','cron','reminder','recurring'],
  ['bug','issue','problem','error','failure','broken'],
  ['agent','subagent','bot','worker'],
  ['approval','permission','signoff','authorize'],
  ['blocked','stuck','waiting','pending'],
  ['legal','lawyer','attorney','counsel'],
  ['database','sqlite','storage','persistence'],
  ['concurrency','concurrent','simultaneous','parallel'],
  ['responsive','snappy','stall','freeze','latency'],
  ['trading','market','position','entry','scalp'],
  ['messaging','conversation','email','reply'],
  ['browser','chrome','web'],
  ['safety','safeguard','backup','preserve','protect'],
  ['sync','synchronize','relay'],
  ['auth','oauth','login','credentials'],
  ['voice','audio','speech','realtime'],
  ['video','promo','commercial','campaign'],
  ['business','company','commercial','customer'],
  ['design','visual','style','theme'],
];

const COMMON_RELATION_TERMS = new Set([
  'prometheus','raul','project','system','user','memory','agent','agents','app','work','working','context','source','file','files',
  'current','future','use','using','used','need','needs','make','making','keep','relevant','runtime','workspace',
]);

// Generic query words: they can't justify a direct memory hit on their own.
const GENERIC_QUERY_TERMS = new Set([
  'skill', 'memory', 'agent', 'subagent', 'team', 'prompt', 'runtime', 'video', 'creative', 'workflow', 'tool', 'chat',
  'model', 'match', 'same', 'fix', 'build', 'update', 'day', 'work', 'good', 'improve', 'issue', 'thing', 'change',
  'use', 'make', 'pr', 'run', 'task',
].map(stem));

const conceptByTerm = new Map<string, string>();
for (const group of CONCEPT_GROUPS) {
  const concept = `concept:${group[0]}`;
  for (const term of group) conceptByTerm.set(term, concept);
}

function normalize(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bsign[ -]?off\b/g, 'signoff')
    .replace(/[^a-z0-9@._+#/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stem(term: string): string {
  if (term.length > 5 && term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (term.length > 5 && term.endsWith('ing')) return term.slice(0, -3);
  if (term.length > 4 && term.endsWith('ed')) return term.slice(0, -2);
  if (term.length > 4 && term.endsWith('es')) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith('s')) return term.slice(0, -1);
  return term;
}

function literalTerms(value: string): string[] {
  return Array.from(new Set(normalize(value)
    .split(' ')
    .filter((term) => term.length >= 2 && !STOP.has(term))
    .map(stem)
    .filter((term) => term.length >= 2 && !STOP.has(term))));
}

function conceptTerms(terms: readonly string[]): string[] {
  return Array.from(new Set(terms.map((term) => conceptByTerm.get(term)).filter((term): term is string => Boolean(term))));
}

function cosine(a?: number[], b?: number[]): number {
  if (!a?.length || !b?.length) return 0;
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    const av = Number(a[i] || 0);
    const bv = Number(b[i] || 0);
    dot += av * bv;
    ma += av * av;
    mb += bv * bv;
  }
  if (!ma || !mb) return 0;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(ma) * Math.sqrt(mb))));
}

type HybridSnapshot = {
  hash: string;
  mtimeMs: number;
  size: number;
  atoms: MemoryAtom[];
  literalById: Map<string, string[]>;
  conceptsById: Map<string, string[]>;
  documentFrequency: Map<string, number>;
};

type AtomEmbeddingCache = {
  sourceHash: string;
  providerId: string;
  model: string;
  dimensions: number;
  vectors: Map<string, number[]>;
};

type ScoredAtom = {
  atom: MemoryAtom;
  deterministicScore: number;
  semanticScore: number;
  score: number;
  matchedTerms: string[];
  matchedConcepts: string[];
  vector?: number[];
};

export interface HybridMemoryAtomOptions extends MemoryAtomReferenceOptions {
  /** Test/diagnostic override. Undefined = resolve configured automatic provider; null = deterministic only. */
  embeddingProvider?: MemoryEmbeddingProvider | null;
  /** End-to-end semantic budget. Deterministic retrieval is returned immediately on timeout/failure. */
  semanticBudgetMs?: number;
  /** Candidate pool before relevance gating/diversity rerank. */
  maxCandidates?: number;
  /** Disable semantic retrieval without changing global embedding configuration. */
  disableSemantic?: boolean;
}

export interface HybridMemoryAtomRetrievalResult extends MemoryAtomRetrievalResult {
  hybrid: {
    semanticAttempted: boolean;
    semanticUsed: boolean;
    semanticProvider?: string;
    semanticModel?: string;
    semanticDimensions?: number;
    semanticTimedOut: boolean;
    semanticError?: string;
    candidateCount: number;
  };
}

const snapshotCache = new Map<string, HybridSnapshot>();
const embeddingCache = new Map<string, AtomEmbeddingCache>();
const MAX_WORKSPACE_CACHE = 8;

function trimCache<T>(cache: Map<string, T>, max: number): void {
  while (cache.size > max) {
    const first = cache.keys().next().value;
    if (!first) break;
    cache.delete(first);
  }
}

function loadSnapshot(workspacePath: string): HybridSnapshot {
  const resolved = path.resolve(workspacePath);
  const memoryPath = path.join(resolved, 'MEMORY.md');
  let raw = '';
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = fs.statSync(memoryPath);
    mtimeMs = stat.mtimeMs;
    size = stat.size;
    const cached = snapshotCache.get(resolved);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached;
    raw = fs.readFileSync(memoryPath, 'utf-8');
  } catch {
    return {
      hash: 'missing',
      mtimeMs: 0,
      size: 0,
      atoms: [],
      literalById: new Map(),
      conceptsById: new Map(),
      documentFrequency: new Map(),
    };
  }
  const hash = crypto.createHash('sha1').update(raw).digest('hex');
  const existing = snapshotCache.get(resolved);
  if (existing?.hash === hash) return existing;
  const atoms = parseMemoryAtoms(sanitizeMemoryRecallText(raw));
  const literalById = new Map<string, string[]>();
  const conceptsById = new Map<string, string[]>();
  const documentFrequency = new Map<string, number>();
  for (const atom of atoms) {
    // Section headings are metadata, not lexical evidence. This prevents a broad
    // heading such as project_memory from making every atom look like a project hit.
    const literal = literalTerms(atom.rawText);
    const concepts = conceptTerms(literal);
    literalById.set(atom.id, literal);
    conceptsById.set(atom.id, concepts);
    for (const term of new Set(literal)) documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
  }
  const snapshot = { hash, mtimeMs, size, atoms, literalById, conceptsById, documentFrequency };
  snapshotCache.set(resolved, snapshot);
  trimCache(snapshotCache, MAX_WORKSPACE_CACHE);
  return snapshot;
}

function termWeight(term: string, snapshot: HybridSnapshot): number {
  const df = snapshot.documentFrequency.get(term) || 0;
  return Math.max(0.18, Math.log((snapshot.atoms.length + 1) / (df + 1)) + 0.25);
}

/** The question, read once per lookup: it can carry a long pasted text. */
type PreparedQuery = { normalized: string; literal: string[]; concepts: string[]; entities: Map<string, boolean> };

function prepareQuery(query: string): PreparedQuery {
  const literal = literalTerms(query);
  return { normalized: normalize(query), literal, concepts: conceptTerms(literal), entities: new Map() };
}

function exactEntityMatches(atom: MemoryAtom, query: PreparedQuery): string[] {
  return atom.entities.filter((entity) => {
    const known = query.entities.get(entity);
    if (known !== undefined) return known;
    const normalizedEntity = normalize(entity);
    const found = normalizedEntity.length >= 2 && new RegExp(`(?:^|\\s)${normalizedEntity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s)`, 'i').test(query.normalized);
    query.entities.set(entity, found);
    return found;
  });
}

function scoreDeterministic(snapshot: HybridSnapshot, atom: MemoryAtom, query: PreparedQuery): ScoredAtom {
  const { normalized: queryNormalized, literal: queryLiteral, concepts: queryConcepts } = query;
  const atomLiteral = snapshot.literalById.get(atom.id) || [];
  const atomConcepts = snapshot.conceptsById.get(atom.id) || [];
  const atomSet = new Set(atomLiteral);
  const atomConceptSet = new Set(atomConcepts);
  const matchedTerms = queryLiteral.filter((term) => atomSet.has(term));
  const matchedConcepts = queryConcepts.filter((term) => atomConceptSet.has(term));
  const weightedQuery = queryLiteral.reduce((sum, term) => sum + termWeight(term, snapshot), 0);
  const weightedMatched = matchedTerms.reduce((sum, term) => sum + termWeight(term, snapshot), 0);
  const lexicalCoverage = weightedQuery > 0 ? weightedMatched / weightedQuery : 0;
  const conceptCoverage = queryConcepts.length ? matchedConcepts.length / queryConcepts.length : 0;
  const entityMatches = exactEntityMatches(atom, query);
  // A generic entity (memory, skill, video...) earns no bonus unless a specific term also matched.
  const specificMatched = matchedTerms.filter((term) => !GENERIC_QUERY_TERMS.has(term) && !COMMON_RELATION_TERMS.has(term)).length;
  const countedEntities = entityMatches.filter((entity) => {
    const n = normalize(entity);
    return !(GENERIC_QUERY_TERMS.has(n) || GENERIC_QUERY_TERMS.has(stem(n))) || specificMatched > 0;
  });
  const normalizedAtom = normalize(atom.rawText);
  const exactPhrase = queryNormalized.length >= 12 && normalizedAtom.includes(queryNormalized);

  // A single ambiguous token is weak evidence. Unique identifiers/entities may
  // still retrieve deterministically, but generic one-word queries should not
  // spray a large durable memory section into the prompt.
  const singleLiteralAmbiguous = queryLiteral.length === 1
    && (snapshot.documentFrequency.get(queryLiteral[0]) || 0) > 1
    && entityMatches.length === 0;

  let score = lexicalCoverage * 0.66
    + Math.min(0.16, countedEntities.length * 0.10)
    + (exactPhrase ? 0.16 : 0);
  if (matchedConcepts.length >= 2) score += Math.min(0.16, conceptCoverage * 0.16);
  else if (matchedConcepts.length === 1 && matchedTerms.length > 0) score += 0.04;
  if (singleLiteralAmbiguous) score *= 0.20;
  // Multi-term query where the atom shares only one common word: weak evidence.
  const loneCommonTerm = queryLiteral.length > 1
    && matchedTerms.length === 1
    && entityMatches.length === 0
    && !exactPhrase
    && (snapshot.documentFrequency.get(matchedTerms[0]) || 0) > 2;
  if (loneCommonTerm) score *= 0.35;

  return {
    atom,
    deterministicScore: Math.min(1, score),
    semanticScore: 0,
    score: Math.min(1, score),
    matchedTerms,
    matchedConcepts,
  };
}

function hybridScore(candidate: ScoredAtom, queryTermCount: number): number {
  const d = candidate.deterministicScore;
  const s = candidate.semanticScore;
  if (s <= 0) return d;
  if (d <= 0) return s * (queryTermCount >= 3 ? 0.72 : 0.48);
  return Math.min(1, (d * 0.60) + (s * 0.40) + Math.min(0.08, candidate.matchedTerms.length * 0.02));
}

function specificTermCount(candidate: ScoredAtom): number {
  return candidate.matchedTerms.filter((term) => !GENERIC_QUERY_TERMS.has(term) && !COMMON_RELATION_TERMS.has(term)).length;
}

// Direct recall needs a specific (non-generic) matched term, or a strong semantic signal.
function isDirectCandidate(candidate: ScoredAtom, queryTermCount: number, semanticUsed: boolean, semanticTopRank: boolean): boolean {
  const specific = specificTermCount(candidate);
  const d = candidate.deterministicScore;
  const s = candidate.semanticScore;
  if (d >= 0.34 && specific >= 1) return true;
  if (d >= 0.20 && specific >= 2) return true;
  if (!semanticUsed || queryTermCount < 3) return false;
  if (s >= 0.60 && semanticTopRank) return true;
  if (s >= 0.50 && d >= 0.12 && specific >= 1) return true;
  return false;
}

function relationAnchors(snapshot: HybridSnapshot, direct: ScoredAtom[], queryTerms: Set<string>): { terms: Set<string>; entities: Set<string> } {
  const terms = new Set<string>();
  const entities = new Set<string>();
  for (const hit of direct.slice(0, 4)) {
    for (const term of snapshot.literalById.get(hit.atom.id) || []) {
      if (queryTerms.has(term) || COMMON_RELATION_TERMS.has(term)) continue;
      if ((snapshot.documentFrequency.get(term) || 0) <= Math.max(2, Math.ceil(snapshot.atoms.length * 0.08))) terms.add(term);
    }
    for (const entity of hit.atom.entities) {
      const normalizedEntity = normalize(entity);
      if (!normalizedEntity || COMMON_RELATION_TERMS.has(normalizedEntity)) continue;
      entities.add(normalizedEntity);
    }
  }
  return { terms, entities };
}

function buildRelated(snapshot: HybridSnapshot, direct: ScoredAtom[], all: ScoredAtom[], queryTerms: Set<string>): MemoryAtomMatch[] {
  if (!direct.length) return [];
  const directIds = new Set(direct.map((entry) => entry.atom.id));
  // Related expansion only chains off strong direct anchors (combined score >= 0.40).
  const anchorHits = direct.filter((entry) => entry.score >= 0.40);
  if (!anchorHits.length) return [];
  const anchors = relationAnchors(snapshot, anchorHits, queryTerms);
  const related: MemoryAtomMatch[] = [];
  for (const entry of all) {
    if (directIds.has(entry.atom.id)) continue;
    const literal = snapshot.literalById.get(entry.atom.id) || [];
    const sharedTerms = literal.filter((term) => anchors.terms.has(term));
    const sharedEntities = entry.atom.entities
      .map(normalize)
      .filter((entity) => anchors.entities.has(entity));
    const strongAnchor = sharedEntities.length > 0 || sharedTerms.length >= 2;
    if (!strongAnchor) continue;
    const relationBoost = Math.min(0.18, sharedEntities.length * 0.10 + sharedTerms.length * 0.035);
    const score = Math.min(1, entry.score + relationBoost);
    if (score < 0.30) continue;
    related.push({
      atom: entry.atom,
      score,
      matchedTerms: entry.matchedTerms,
      relation: 'related',
      relationReason: sharedEntities.length
        ? `shared_entity:${sharedEntities[0]}`
        : 'shared_rare_memory_terms',
    });
  }
  return related
    .sort((a, b) => b.score - a.score || a.atom.sourceStartLine - b.atom.sourceStartLine)
    .slice(0, 2);
}

function capSelection(entries: MemoryAtomMatch[], snapshot: HybridSnapshot, options: HybridMemoryAtomOptions): MemoryAtomMatch[] {
  const requestedAtoms = Number(options.maxAtoms);
  const maxAtoms = Number.isFinite(requestedAtoms) && requestedAtoms > 0
    ? Math.max(1, Math.floor(requestedAtoms))
    : 6;
  const requestedChars = Number(options.maxChars);
  const maxChars = Number.isFinite(requestedChars) && requestedChars > 0
    ? Math.max(800, Math.floor(requestedChars))
    : Math.min(14_000, Math.max(4_000, snapshot.size));
  const selected: MemoryAtomMatch[] = [];
  let chars = 0;
  for (const entry of entries) {
    if (selected.length >= maxAtoms) break;
    if (selected.some((match) => match.atom.id === entry.atom.id)) continue;
    const cost = entry.atom.rawText.length + 180;
    if (chars + cost > maxChars) continue;
    selected.push(entry);
    chars += cost;
  }
  return selected;
}

async function withBudget<T>(promise: Promise<T>, budgetMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Atomic semantic retrieval timed out after ${budgetMs}ms.`);
          error.name = 'TimeoutError';
          reject(error);
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function providerCacheKey(workspacePath: string, snapshot: HybridSnapshot, provider: MemoryEmbeddingProvider): string {
  return `${path.resolve(workspacePath)}|${snapshot.hash}|${provider.id}|${provider.defaultModel}`;
}

// Per-atom vectors keyed by the embedded text, persisted to disk. Editing one
// MEMORY.md bullet used to invalidate every vector (49 atoms = ~6.5s on local
// Ollama), so semantic retrieval timed out on almost every turn and silently
// degraded to deterministic-only. Now only changed atoms are re-embedded, in
// the background, and the hot path only pays for the query embedding.
const atomVectorStores = new Map<string, { file: string; vectors: Map<string, number[]>; dirty: boolean }>();
const inflightAtomEmbeds = new Map<string, Promise<AtomEmbeddingCache | null>>();

function atomText(atom: MemoryAtom): string {
  return `${atom.sourceSection}\n${atom.rawText}`;
}

function atomTextKey(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function vectorStoreFor(workspacePath: string, provider: MemoryEmbeddingProvider) {
  const id = `${path.resolve(workspacePath)}|${provider.id}|${provider.defaultModel}`;
  let store = atomVectorStores.get(id);
  if (store) return store;
  const safe = `${provider.id}_${provider.defaultModel}`.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 80);
  const file = path.join(path.resolve(workspacePath), '.prometheus', 'cache', `memory-atom-vectors.${safe}.json`);
  const vectors = new Map<string, number[]>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    for (const [k, v] of Object.entries(parsed?.vectors || {})) {
      if (Array.isArray(v) && v.length) vectors.set(k, v as number[]);
    }
  } catch {}
  store = { file, vectors, dirty: false };
  atomVectorStores.set(id, store);
  return store;
}

function persistVectorStore(store: { file: string; vectors: Map<string, number[]>; dirty: boolean }, liveKeys: Set<string>): void {
  if (!store.dirty) return;
  for (const key of [...store.vectors.keys()]) if (!liveKeys.has(key)) store.vectors.delete(key);
  try {
    fs.mkdirSync(path.dirname(store.file), { recursive: true });
    const tmp = `${store.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, vectors: Object.fromEntries(store.vectors) }), 'utf-8');
    fs.renameSync(tmp, store.file);
    store.dirty = false;
  } catch {}
}

function cacheFromStore(snapshot: HybridSnapshot, provider: MemoryEmbeddingProvider, store: { vectors: Map<string, number[]> }): { cache: AtomEmbeddingCache; missing: MemoryAtom[] } {
  const vectors = new Map<string, number[]>();
  const missing: MemoryAtom[] = [];
  for (const atom of snapshot.atoms) {
    const vector = store.vectors.get(atomTextKey(atomText(atom)));
    if (vector) vectors.set(atom.id, vector);
    else missing.push(atom);
  }
  const first = vectors.values().next().value as number[] | undefined;
  return {
    cache: { sourceHash: snapshot.hash, providerId: provider.id, model: provider.defaultModel, dimensions: first?.length || 0, vectors },
    missing,
  };
}

async function embedMissingAtoms(
  workspacePath: string,
  snapshot: HybridSnapshot,
  provider: MemoryEmbeddingProvider,
): Promise<AtomEmbeddingCache | null> {
  const key = providerCacheKey(workspacePath, snapshot, provider);
  const running = inflightAtomEmbeds.get(key);
  if (running) return running;
  const job = (async () => {
    const store = vectorStoreFor(workspacePath, provider);
    const { missing } = cacheFromStore(snapshot, provider, store);
    for (let i = 0; i < missing.length; i += 16) {
      const chunk = missing.slice(i, i + 16);
      const texts = chunk.map(atomText);
      const results = await provider.embedBatch(texts);
      texts.forEach((text, index) => {
        const vector = results[index]?.vector;
        if (Array.isArray(vector) && vector.length) { store.vectors.set(atomTextKey(text), vector); store.dirty = true; }
      });
    }
    persistVectorStore(store, new Set(snapshot.atoms.map((atom) => atomTextKey(atomText(atom)))));
    const { cache, missing: still } = cacheFromStore(snapshot, provider, store);
    if (!still.length) {
      embeddingCache.set(key, cache);
      trimCache(embeddingCache, MAX_WORKSPACE_CACHE * 3);
    }
    return cache;
  })().catch(() => null).finally(() => { inflightAtomEmbeds.delete(key); });
  inflightAtomEmbeds.set(key, job);
  return job;
}

/**
 * Hot-path atom vectors. Never waits on bulk atom embedding: returns whatever
 * vectors exist (memory or disk) and backfills missing atoms in the background.
 */
function atomEmbeddings(
  workspacePath: string,
  snapshot: HybridSnapshot,
  provider: MemoryEmbeddingProvider,
): AtomEmbeddingCache {
  const key = providerCacheKey(workspacePath, snapshot, provider);
  const cached = embeddingCache.get(key);
  if (cached) return cached;
  const store = vectorStoreFor(workspacePath, provider);
  const { cache, missing } = cacheFromStore(snapshot, provider, store);
  if (missing.length) void embedMissingAtoms(workspacePath, snapshot, provider);
  else {
    embeddingCache.set(key, cache);
    trimCache(embeddingCache, MAX_WORKSPACE_CACHE * 3);
  }
  return cache;
}

// Provider resolution probes every candidate's status endpoint (OAuth token
// load + Ollama /api/tags, ~200ms). Cache the answer briefly.
const PROVIDER_CACHE_TTL_MS = 60_000;
let providerCache: { at: number; provider: MemoryEmbeddingProvider | null } | null = null;
let providerInflight: Promise<MemoryEmbeddingProvider | null> | null = null;

async function resolveAutomaticProviderCached(): Promise<MemoryEmbeddingProvider | null> {
  if (providerCache && Date.now() - providerCache.at < PROVIDER_CACHE_TTL_MS) return providerCache.provider;
  if (!providerInflight) {
    providerInflight = getAutomaticMemoryEmbeddingProvider()
      .then((provider) => {
        const usable = provider && provider.id !== 'hash' ? provider : null;
        providerCache = { at: Date.now(), provider: usable };
        return usable;
      })
      .catch(() => null)
      .finally(() => { providerInflight = null; });
  }
  // Serve a stale answer instantly while refreshing.
  if (providerCache) return providerCache.provider;
  return providerInflight;
}

async function resolveProvider(options: HybridMemoryAtomOptions): Promise<MemoryEmbeddingProvider | null> {
  if (options.disableSemantic || options.embeddingProvider === null) return null;
  if (options.embeddingProvider) return options.embeddingProvider;
  return resolveAutomaticProviderCached();
}

/**
 * Warm the snapshot, provider choice and on-disk atom vectors so the first
 * turn after a restart or MEMORY.md edit does not pay for them. Safe to call
 * repeatedly; never throws.
 */
export async function prewarmHybridMemoryAtoms(
  workspacePath: string,
  explicitProvider?: MemoryEmbeddingProvider,
): Promise<{ atoms: number; embedded: number } | null> {
  try {
    const snapshot = loadSnapshot(workspacePath);
    const provider = explicitProvider || await resolveAutomaticProviderCached();
    if (!provider || !snapshot.atoms.length) return { atoms: snapshot.atoms.length, embedded: 0 };
    const cache = await embedMissingAtoms(workspacePath, snapshot, provider);
    // Prime the query path too (loads the embedding model into Ollama memory).
    await provider.embedQuery('warmup').catch(() => null);
    return { atoms: snapshot.atoms.length, embedded: cache?.vectors.size || 0 };
  } catch {
    return null;
  }
}

function emptyResult(snapshot: HybridSnapshot, startedAt: number, hybrid: HybridMemoryAtomRetrievalResult['hybrid']): HybridMemoryAtomRetrievalResult {
  return {
    direct: [],
    related: [],
    selected: [],
    stats: {
      atomCount: snapshot.atoms.length,
      directCandidates: 0,
      selectedCount: 0,
      durationMs: Date.now() - startedAt,
      cacheHit: false,
      sourceMtimeMs: snapshot.mtimeMs,
    },
    hybrid,
  };
}

export async function retrieveHybridMemoryAtoms(
  workspacePath: string,
  query: string,
  options: HybridMemoryAtomOptions = {},
): Promise<HybridMemoryAtomRetrievalResult> {
  const startedAt = Date.now();
  const snapshot = loadSnapshot(workspacePath);
  const queryText = String(query || '').trim();
  const preparedQuery = prepareQuery(queryText);
  const queryTerms = preparedQuery.literal;
  const baseHybrid: HybridMemoryAtomRetrievalResult['hybrid'] = {
    semanticAttempted: false,
    semanticUsed: false,
    semanticTimedOut: false,
    candidateCount: 0,
  };
  if (!queryTerms.length || !snapshot.atoms.length) return emptyResult(snapshot, startedAt, baseHybrid);

  const scored = snapshot.atoms.map((atom) => scoreDeterministic(snapshot, atom, preparedQuery));
  const budgetMs = Math.max(40, Math.min(750, Number(options.semanticBudgetMs || process.env.PROMETHEUS_ATOMIC_MEMORY_SEMANTIC_BUDGET_MS || 300) || 300));
  let semanticUsed = false;
  let semanticError = '';
  let semanticTimedOut = false;
  let provider: MemoryEmbeddingProvider | null = null;
  let embeddingMeta: AtomEmbeddingCache | null = null;

  if (!options.disableSemantic && options.embeddingProvider !== null) {
    baseHybrid.semanticAttempted = true;
    try {
      const semantic = await withBudget((async () => {
        const resolved = await resolveProvider(options);
        if (!resolved) return null;
        const atoms = atomEmbeddings(workspacePath, snapshot, resolved);
        if (!atoms.vectors.size) throw new Error('Atom embeddings are still warming in the background.');
        const queryEmbedding = await resolved.embedQuery(queryText);
        return { resolved, queryEmbedding, atoms };
      })(), budgetMs);
      if (semantic?.queryEmbedding?.vector?.length && semantic.atoms.vectors.size) {
        provider = semantic.resolved;
        embeddingMeta = semantic.atoms;
        semanticUsed = true;
        for (const candidate of scored) {
          const vector = semantic.atoms.vectors.get(candidate.atom.id);
          candidate.vector = vector;
          candidate.semanticScore = Math.max(0, cosine(semantic.queryEmbedding.vector, vector));
          candidate.score = hybridScore(candidate, queryTerms.length);
        }
      }
    } catch (error: any) {
      semanticError = String(error?.message || error).slice(0, 300);
      semanticTimedOut = error?.name === 'TimeoutError' || /timed out/i.test(semanticError);
      // Deterministic retrieval is intentionally the fail-safe path. A cloud or
      // local embedding outage must never make durable memory disappear entirely.
    }
  }

  if (!semanticUsed) {
    for (const candidate of scored) candidate.score = hybridScore(candidate, queryTerms.length);
  }

  const semanticTopIds = new Set([...scored].sort((a, b) => b.semanticScore - a.semanticScore).slice(0, 2).map((c) => c.atom.id));
  const directCandidates = scored
    .filter((candidate) => isDirectCandidate(candidate, queryTerms.length, semanticUsed, semanticTopIds.has(candidate.atom.id)))
    .sort((a, b) => b.score - a.score || b.semanticScore - a.semanticScore || a.atom.sourceStartLine - b.atom.sourceStartLine);
  const maxCandidates = Math.max(6, Math.min(50, Number(options.maxCandidates || 24) || 24));
  const reranked = rerankMmr(
    directCandidates.slice(0, maxCandidates).map((candidate) => ({ ...candidate, text: candidate.atom.rawText })),
    Math.min(maxCandidates, directCandidates.length),
    { enabled: semanticUsed, lambda: 0.82, candidatePool: maxCandidates },
  );
  const direct: MemoryAtomMatch[] = reranked.map((entry) => ({
    atom: entry.atom,
    score: entry.score,
    matchedTerms: entry.matchedTerms,
    relation: 'direct' as const,
  }));
  const topicIndex = buildMemoryTopicIndex(snapshot.atoms);
  const linked = expandMemoryTopics(topicIndex, direct, new Set(direct.map(m => m.atom.id)));
  const related = [...linked, ...buildRelated(snapshot, directCandidates, scored, new Set(queryTerms))]
    .filter((entry, i, all) => all.findIndex(other => other.atom.id === entry.atom.id) === i).slice(0, 2);
  const selected = capSelection([...direct.slice(0, 4), ...related, ...direct.slice(4)], snapshot, options);

  return {
    retrieval: boundRetrievalTrace({ source: 'atomic', state: 'available', reason: semanticError || undefined, thresholds: { deterministicFloor: 0.20, semanticFloor: 0.54, combinedSemanticFloor: 0.48, combinedDeterministicFloor: 0.08, semanticMinimumTerms: 3, semanticUsed, semanticTimedOut, maxCandidates, mmrLambda: 0.82, maxAtoms: options.maxAtoms || 'source_relative', maxChars: options.maxChars || 'source_relative' }, candidateCount: scored.length, truncated: false, candidates: [...scored].sort((a,b) => b.score - a.score).map((e,index) => ({ sourceId: e.atom.id, source: e.atom.sourcePath, rank: index + 1, score: e.score, matchedTerms: e.matchedTerms, selected: selected.some(s => s.atom.id === e.atom.id), reason: selected.some(s => s.atom.id === e.atom.id) ? 'injected_hybrid' : direct.some(s => s.atom.id === e.atom.id) || related.some(s => s.atom.id === e.atom.id) ? 'atom_or_character_budget' : directCandidates.includes(e) ? 'candidate_pool_limit' : 'below_direct_and_relation_gates' })) }),
    direct,
    related,
    selected,
    topicPointers: memoryTopicPointers(topicIndex, selected),
    stats: {
      atomCount: snapshot.atoms.length,
      directCandidates: directCandidates.length,
      selectedCount: selected.length,
      durationMs: Date.now() - startedAt,
      cacheHit: Boolean(embeddingMeta && embeddingCache.has(providerCacheKey(workspacePath, snapshot, provider!))),
      sourceMtimeMs: snapshot.mtimeMs,
    },
    hybrid: {
      semanticAttempted: baseHybrid.semanticAttempted,
      semanticUsed,
      semanticProvider: provider?.id || embeddingMeta?.providerId,
      semanticModel: embeddingMeta?.model,
      semanticDimensions: embeddingMeta?.dimensions,
      semanticTimedOut,
      semanticError: semanticError || undefined,
      candidateCount: directCandidates.length,
    },
  };
}

export async function buildHybridMemoryAtomReferenceContext(
  workspacePath: string,
  query: string,
  options: HybridMemoryAtomOptions = {},
): Promise<string> {
  const result = await retrieveHybridMemoryAtoms(workspacePath, query, options);
  return formatMemoryAtomReferenceContext(result);
}

export function clearHybridMemoryAtomCache(workspacePath?: string): void {
  if (!workspacePath) {
    snapshotCache.clear();
    embeddingCache.clear();
    return;
  }
  const prefix = `${path.resolve(workspacePath)}|`;
  snapshotCache.delete(path.resolve(workspacePath));
  for (const key of [...embeddingCache.keys()]) {
    if (key.startsWith(prefix)) embeddingCache.delete(key);
  }
}
