/**
 * skills-manager.ts
 *
 * Skills are either simple SKILL.md playbooks or bundled skill packages with
 * skill.json, an entrypoint markdown file, and optional static resources.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { isPublicDistributionBuild } from '../../runtime/distribution';
import {
  buildActiveSkillRoutingContext,
  getSkillRoutingMode,
  recordSkillRoutingReport,
  resolveSkillRuntimeRouting,
} from '../../runtime/skill-routing-resolver';
import {
  getSkillOverlayPath,
  readOptionalSkillManifest,
  getSkillProvenancePath,
  loadSkillPackage,
  normalizeSkillRelativePathForWrite,
  readSkillResourceText,
  resolveSkillRelativePath,
  sanitizeSkillId,
  canReadSkillResource,
  validateSkillTriggers,
  evaluateSkillPromptSignals,
  validateSkillPromptSignals,
  validateSkillTriggerPolicy,
  evaluateSkillTriggerPolicy,
  type SkillTriggerPolicyValidation,
  MAX_SKILL_TRIGGERS,
  type LoadedSkillPackage,
  type SkillPromptSignals,
  type SkillPermissions,
  type SkillResource,
  type SkillLifecycleState,
  type SkillOwnershipState,
  type SkillHealth,
} from './skill-package';
import {
  assertSkillScanAllowed,
  ensureSkillSafetyDirs,
  scanSkillDirectory,
  scanSkillDirectoryCached,
  scanSkillText,
  type SkillSafetyScan,
} from './skill-safety';
import {
  resolveSkillEligibility,
  type SkillAssignment,
  type SkillEligibility,
  type SkillRequires,
  type SkillToolBinding,
} from './skill-eligibility';
import {
  auditSkillImport,
  type SkillImportAudit,
} from './skill-import-auditor';
import { SKILL_TRIGGER_STOPWORDS } from '../../skills/trigger-stopwords';

export interface Skill {
  id: string;
  name: string;
  description: string;
  emoji: string;
  version: string;
  kind: 'simple' | 'bundle';
  triggers: string[];
  promptSignals?: SkillPromptSignals;
  triggerPolicy?: SkillTriggerPolicyValidation;
  categories: string[];
  requiredTools: string[];
  requires?: SkillRequires;
  assignment?: SkillAssignment;
  toolBinding?: SkillToolBinding;
  permissions: SkillPermissions;
  resources: SkillResource[];
  status: 'ready' | 'needs_setup' | 'blocked';
  health: SkillHealth;
  eligibility: SkillEligibility;
  safety: SkillSafetyScan;
  lifecycle: SkillLifecycleState;
  ownership: SkillOwnershipState;
  executionEnabled: boolean;
  implicitInvocation: boolean;
  riskLevel?: string;
  instructions: string;
  filePath: string;
  rootDir: string;
  entrypoint: string;
  promptPath?: string;
  validation: LoadedSkillPackage['validation'];
  manifest: LoadedSkillPackage['manifest'];
  manifestSource: LoadedSkillPackage['manifestSource'];
  manifestPath?: string;
  overlayPath?: string;
  provenancePath?: string;
  provenance?: Record<string, unknown>;
}

export interface SkillChangeMetadata {
  changeType?: string;
  evidence?: string[];
  appliedBy?: string;
  reason?: string;
  /** Trusted caller only: revalidate exact normalized bytes immediately before replacement. */
  verifyOverlay?: (serialized: string) => boolean;
  triggerPositivePrompts?: string[];
  triggerNegativePrompts?: string[];
  promptSignalPositivePrompts?: string[];
  promptSignalNegativePrompts?: string[];
}

export interface SkillChangeLedgerEntry {
  timestamp: string;
  skillId: string;
  changeType: string;
  evidence: string[];
  beforeHash: string;
  afterHash: string;
  appliedBy: string;
  status: 'active';
  snapshotDir?: string;
  changedPaths: string[];
  reason?: string;
}

export interface SkillImportOptions {
  id?: string;
  overwrite?: boolean;
  mode?: 'adapt' | 'force';
  applySafeFixes?: boolean;
}

type BuildTurnContextOptions = {
  maxCharsPerSkill?: number;
  excludedSkillIds?: Iterable<string> | string[];
  forcedSkillIds?: string[];
  sessionId?: string;
  executionMode?: string;
};

function normalizeSkillIdSet(value: unknown): Set<string> {
  const ids = new Set<string>();
  const add = (item: unknown) => {
    const text = String(item || '').trim().toLowerCase();
    if (text) ids.add(text);
  };
  if (typeof value === 'string') {
    value.split(',').forEach(add);
  } else if (value && typeof (value as any)[Symbol.iterator] === 'function') {
    for (const item of value as Iterable<unknown>) add(item);
  }
  return ids;
}

/**
 * Normalize a categories/requiredTools input into a deduped string list.
 *
 * Callers reach createSkill with either a CSV string or an array, so the
 * manager normalizes here rather than trusting one specific tool layer.
 */
function normalizeSkillStringList(value: unknown, maxItems = 12, maxLength = 64): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (item: unknown) => {
    const text = String(item ?? '').trim();
    if (!text || text.length > maxLength) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (out.length < maxItems) out.push(text);
  };
  if (typeof value === 'string') value.split(',').forEach(add);
  else if (Array.isArray(value)) value.forEach(add);
  return out;
}


function normalizeSkillMatchText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Pure and called per trigger x per skill on every ranking pass (skill_list,
// composer routing, curator previews). Skill-side strings are stable across
// calls, so a bounded memo turns repeated normalization into map lookups.
//
// Long strings are the user's message, and they are the ones re-normalized
// once per trigger per skill inside a ranking pass. They live in a small
// separate LRU so a long paste is normalized once per pass, not ~1,000 times
// (2026-10-15: a 14k-char paste x 220 skills blocked the event loop 9-12s and
// the stall watchdog restarted the gateway).
const looseNormalizeCache = new Map<string, string>();
const looseNormalizeLongCache = new Map<string, string>();
const LOOSE_LONG_CACHE_MAX = 16;
function normalizeSkillMatchTextLoose(value: string): string {
  const key = String(value ?? '');
  const long = key.length > 4000;
  const cache = long ? looseNormalizeLongCache : looseNormalizeCache;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const out = normalizeSkillMatchText(value)
    .split(' ')
    .filter((word) => word && !SKILL_TRIGGER_STOPWORDS.has(word))
    .join(' ');
  if (long) {
    if (looseNormalizeLongCache.size >= LOOSE_LONG_CACHE_MAX) {
      const oldest = looseNormalizeLongCache.keys().next().value;
      if (oldest !== undefined) looseNormalizeLongCache.delete(oldest);
    }
  } else if (looseNormalizeCache.size >= 8000) {
    looseNormalizeCache.clear();
  }
  cache.set(key, out);
  return out;
}

/**
 * Routing only needs the intent of a message, not every byte of a giant paste.
 * Keep the head (where requests usually start) and the tail (where the actual
 * ask usually lands after pasted material) so ranking cost stays bounded.
 */
export const SKILL_ROUTING_TEXT_MAX_CHARS = 8000;
export function capSkillRoutingText(value: string): string {
  const text = String(value ?? '');
  if (text.length <= SKILL_ROUTING_TEXT_MAX_CHARS) return text;
  const half = Math.floor(SKILL_ROUTING_TEXT_MAX_CHARS / 2);
  return `${text.slice(0, half)}\n${text.slice(-half)}`;
}

const COMPOSER_SKILL_MATCH_IGNORED_WORDS = new Set([
  ...Array.from(SKILL_TRIGGER_STOPWORDS),
  'can', 'could', 'would', 'should', 'may', 'might',
  'want', 'wants', 'wanted', 'need', 'needs', 'needed',
  'like', 'just', 'thing', 'things', 'something', 'anything', 'stuff',
  'help', 'helps', 'helped', 'make', 'makes', 'made', 'create', 'creates', 'created',
  'use', 'uses', 'used', 'using', 'get', 'gets', 'got', 'give', 'gives', 'gave',
  'pls',
]);
const COMPOSER_SKILL_MATCH_SHORT_WORDS = new Set(['x', 'ui', 'ux', 'ai', 'seo', '3d', 'js', 'ts']);

function composerSkillWords(rawText: string): string[] {
  return normalizeSkillMatchTextLoose(rawText)
    .split(' ')
    .map((word) => word.trim())
    .filter((word) =>
      (word.length >= 3 || COMPOSER_SKILL_MATCH_SHORT_WORDS.has(word)) &&
      !COMPOSER_SKILL_MATCH_IGNORED_WORDS.has(word)
    );
}

function composerWordSet(rawText: string): Set<string> {
  return new Set<string>(composerSkillWords(rawText));
}

/**
 * Per-skill derived ranking data. Skill objects are replaced on every rescan,
 * so a WeakMap keyed by the object can never serve stale metadata.
 */
interface SkillRankDerived {
  skillDomains: Set<string>;
  metadataWords: Set<string>;
  descriptionWords: Set<string>;
  networkOperationSkill: boolean;
  restartLaunchSkill: boolean;
}
const skillRankDerivedCache = new WeakMap<object, SkillRankDerived>();
function getSkillRankDerived(skill: Skill): SkillRankDerived {
  const cached = skillRankDerivedCache.get(skill);
  if (cached) return cached;
  const categories = skill.categories.join(' ');
  const requiredTools = skill.requiredTools.join(' ');
  const skillText = [skill.id, skill.name, categories, requiredTools, skill.description].join(' ');
  const derived: SkillRankDerived = {
    skillDomains: detectSkillDomains(normalizeSkillMatchTextLoose(skillText)),
    metadataWords: new Set(composerSkillWords(`${skill.id} ${skill.name} ${categories}`)),
    descriptionWords: new Set(composerSkillWords(skill.description)),
    networkOperationSkill: /\b(browser|fetch|publish|post media|web research|playwright)\b/i.test(
      `${skill.id} ${skill.name} ${categories} ${requiredTools} ${skill.description}`,
    ),
    restartLaunchSkill: /restart|launch|open app/i.test(`${skill.id} ${skill.name} ${skill.description}`),
  };
  skillRankDerivedCache.set(skill, derived);
  return derived;
}

export type SkillRouteConfidence = 'high' | 'medium' | 'low';

export interface SkillRouteMatch {
  id: string;
  skill: Skill;
  score: number;
  confidence: SkillRouteConfidence;
  explicitMention: boolean;
  implicitEligible: boolean;
  domainConflict: boolean;
  matchedTriggers: string[];
  promptSignalScore: number;
  promptSignalEvidence: string[];
  promptSignalExcluded: boolean;
  matchedDomains: string[];
}

const SKILL_DOMAIN_PATTERNS: Record<string, RegExp> = {
  coding: /\b(code|coding|source|src|repo|repository|typescript|javascript|python|frontend|backend|api|debug|bug|patch|refactor|compile|build|test|webgl|webgpu)\b/i,
  email: /\b(email|gmail|inbox|outlook|mail|imap|smtp)\b/i,
  creative: /\b(creative|video|animation|hyperframes|remotion|motion|3d|graphics|image|design|render|mp4|lottie|gsap)\b/i,
  social: /\b(social|twitter|tweet|linkedin|instagram|tiktok|repost|thread)\b|\bx\b/i,
  browser: /\b(browser|chrome|chromium|website|webpage|dom|playwright|tab)\b/i,
  desktop: /\b(desktop|windows|macos|window|computer use|screen automation)\b/i,
  documents: /\b(document|docx|pdf|presentation|pptx|slides|word)\b/i,
  spreadsheets: /\b(spreadsheet|excel|xlsx|csv|workbook)\b/i,
  scheduling: /\b(schedule|scheduled|scheduler|cron|timer|background job|automation job)\b/i,
  business: /\b(business|client|customer|sales|revenue|invoice|lead|prospect|operations|crm)\b/i,
  research: /\b(research|investigate|sources|citations|competitive analysis|web search)\b/i,
};

function detectSkillDomains(value: string): Set<string> {
  const out = new Set<string>();
  for (const [domain, pattern] of Object.entries(SKILL_DOMAIN_PATTERNS)) {
    if (pattern.test(value)) out.add(domain);
  }
  return out;
}

const exactPhraseRegexCache = new Map<string, RegExp>();
function exactPhraseInText(phrase: string, text: string): boolean {
  const normalizedPhrase = normalizeSkillMatchTextLoose(phrase);
  if (normalizedPhrase.length < 4) return false;
  const normalizedText = normalizeSkillMatchTextLoose(text);
  // Cheap substring precheck: the boundary regex can only match if the phrase occurs.
  // Both sides are already lower-cased by normalization; no per-call copies.
  if (!normalizedText.includes(normalizedPhrase)) return false;
  let pattern = exactPhraseRegexCache.get(normalizedPhrase);
  if (!pattern) {
    const escaped = normalizedPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'i');
    if (exactPhraseRegexCache.size >= 4000) exactPhraseRegexCache.clear();
    exactPhraseRegexCache.set(normalizedPhrase, pattern);
  }
  return pattern.test(normalizedText);
}

function explicitSkillMentionScore(skill: Skill, rawText: string): number {
  const normalizedText = normalizeSkillMatchTextLoose(rawText);
  const idText = normalizeSkillMatchTextLoose(skill.id);
  const nameText = normalizeSkillMatchTextLoose(skill.name);
  const raw = String(rawText || '');
  if (/(?:^|\s)(?:\$|skill:)/i.test(raw)) {
    const escapedId = skill.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\s)(?:\\$${escapedId}|skill:${escapedId})(?=$|\\s|[.,;!?])`, 'i').test(raw)) return 240;
  }

  const nameWords = nameText.split(' ').filter(Boolean);
  const genericShortName = nameWords.length === 1 && nameText.length < 6;
  if (!genericShortName && nameText.length >= 4 && exactPhraseInText(nameText, normalizedText)) {
    return 190 + Math.min(30, nameWords.length * 6);
  }

  const idWords = idText.split(' ').filter(Boolean);
  // A bare one-word slug is not proof that the user explicitly selected a
  // skill: common slugs such as "verification" occur naturally in unrelated
  // requests. Require $slug/skill:slug or a multi-word name for explicit
  // selection, while ordinary routing can still use the skill's triggers.
  const genericShortId = idWords.length === 1;
  if (!genericShortId && idText.length >= 4 && exactPhraseInText(idText, normalizedText)) {
    return 185 + Math.min(24, idWords.length * 5);
  }
  if (genericShortId && exactPhraseInText(`skill ${idText}`, normalizedText)) return 220;
  return 0;
}

function triggerRouteScore(trigger: string, rawText: string, queryWords: Set<string>): number {
  const triggerText = normalizeSkillMatchTextLoose(trigger);
  const triggerWords = triggerText.split(' ').filter((word) => word.length >= 3 || COMPOSER_SKILL_MATCH_SHORT_WORDS.has(word));
  if (!triggerWords.length) return 0;
  if (exactPhraseInText(triggerText, rawText)) return 150 + Math.min(20, triggerWords.length * 4);
  // A trigger that lost words to the length filter (not allowlisted) may only match by exact phrase.
  if (triggerText.split(' ').some((word) => word.length > 0 && word.length < 3 && !COMPOSER_SKILL_MATCH_SHORT_WORDS.has(word))) return 0;
  const overlap = triggerWords.filter((word) => queryWords.has(word)).length;
  if (triggerWords.length >= 2 && overlap === triggerWords.length) return 52;
  if (triggerWords.length >= 3 && overlap >= 2 && overlap / triggerWords.length >= 0.66) return 34;
  return 0;
}

export function rankSkillMatches(
  skills: Skill[],
  messageText: string,
  options?: { includeExplicitOnly?: boolean; includeUnavailable?: boolean; discovery?: boolean; limit?: number },
): SkillRouteMatch[] {
  const text = capSkillRoutingText(String(messageText || '').trim());
  if (!text) return [];
  const normalized = normalizeSkillMatchTextLoose(text);
  const queryWords = composerWordSet(text);
  const queryDomains = detectSkillDomains(normalized);
  const ranked: SkillRouteMatch[] = [];
  // Query-only intents: computed once per ranking pass, not once per skill.
  const sourceWorkIntent = /\b(prometheus\s+(?:source|src)|self[ -]?edit|source\s+code|fix(?:ing)?\s+(?:a\s+)?bug|live\s+ui\s+verification)\b/i.test(text);
  const noBrowseIntent = /\b(draft only|write only|do not browse|don['’]?t browse|no research|do not publish|don['’]?t publish)\b/i.test(text);

  for (const skill of skills) {
    if (skill.lifecycle === 'deprecated' || skill.lifecycle === 'archived') continue;
    // Strict v2 policy is a Boolean pre-rank admission gate for automatic routing.
    // Discovery (skill_list) stays broad; name/slug mentions and legacy triggers cannot bypass it.
    if (!options?.discovery && skill.triggerPolicy?.present && !evaluateSkillTriggerPolicy(skill.triggerPolicy, text).admitted) continue;
    if (!options?.includeUnavailable && (skill.executionEnabled === false || skill.eligibility?.status !== 'ready')) continue;
    if (skill.status === 'blocked' || skill.health.state === 'blocked' || ['blocked', 'quarantined', 'unsupported'].includes(skill.eligibility.status)) continue;
    const explicitMentionScore = explicitSkillMentionScore(skill, text);
    const explicitMention = explicitMentionScore > 0;
    const promptSignalMatch = evaluateSkillPromptSignals(skill.promptSignals || skill.manifest?.promptSignals, text);
    const promptSignalRouteScore = promptSignalMatch.matched
      ? 155 + Math.min(35, promptSignalMatch.score * 3)
      : 0;
    // v2 policy (when present) is the sole admission contract: v1 exclusion and
    // minScore guards never apply to it. Admitted v2 contributes positive evidence.
    const v2Match = skill.triggerPolicy?.present ? evaluateSkillTriggerPolicy(skill.triggerPolicy, text) : null;
    const v2Present = !!v2Match;
    const v2Admitted = !!v2Match?.admitted;
    const promptSignalEvidence = [
      ...(v2Admitted ? [`triggerPolicy: rule ${(v2Match?.matchedRuleIndex ?? 0) + 1}`] : []),
      ...promptSignalMatch.matchedPhrases.map((phrase) => `phrase: ${phrase}`),
      ...promptSignalMatch.matchedAllOf.map((group) => `allOf: ${group.join(' + ')}`),
      ...promptSignalMatch.matchedAnyOf.map((term) => `anyOf: ${term}`),
    ].slice(0, 8);
    const matchedTriggers = skill.triggers
      .map((trigger) => ({ trigger, score: triggerRouteScore(trigger, text, queryWords) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const bestTriggerScore = matchedTriggers[0]?.score || 0;
    const hasExactLegacyTrigger = skill.triggers.some((trigger) => exactPhraseInText(trigger, text));
    // A structured policy is authoritative against weak metadata/content
    // overlap, but an exact legacy trigger remains a valid explicit routing
    // contract for skills that have not migrated every phrase to promptSignals.
    if (!v2Present && promptSignalMatch.configured && promptSignalMatch.excluded && !explicitMention) continue;
    if (!v2Present && promptSignalMatch.configured && !promptSignalMatch.matched && !explicitMention && !hasExactLegacyTrigger) continue;
    const hasExactTrigger = hasExactLegacyTrigger || promptSignalMatch.matched || v2Admitted;

    const derived = getSkillRankDerived(skill);
    const skillDomains = derived.skillDomains;
    const matchedDomains = Array.from(queryDomains).filter((domain) => skillDomains.has(domain));
    const domainConflict = queryDomains.size > 0 && skillDomains.size > 0 && matchedDomains.length === 0;
    const specializedExtraDomains = Array.from(skillDomains).filter((domain) =>
      !queryDomains.has(domain) && ['coding', 'email', 'creative', 'social', 'documents', 'spreadsheets', 'business'].includes(domain)
    );

    let score = explicitMention ? explicitMentionScore : Math.max(bestTriggerScore, promptSignalRouteScore);
    if (v2Admitted) score = Math.max(score, 155);
    // An exact user phrase is a stronger routing contract than a broad
    // coordinator's weak anyOf/allOf match (for example, "check process
    // status" should select the shell playbook over generic investigation).
    if (hasExactLegacyTrigger && !explicitMention) score += 60;
    const metadataWords = derived.metadataWords;
    const metadataOverlap = Array.from(queryWords).filter((word) => metadataWords.has(word)).length;
    score += Math.min(24, metadataOverlap * 8);
    const descriptionWords = derived.descriptionWords;
    const descriptionOverlap = Array.from(queryWords).filter((word) => descriptionWords.has(word)).length;
    score += Math.min(30, descriptionOverlap * 10);
    if (matchedDomains.length) score += 18 + Math.min(12, matchedDomains.length * 4);
    if (queryDomains.size > 0 && specializedExtraDomains.length && !explicitMention && !hasExactTrigger) score -= 60;
    if (domainConflict && !explicitMention && !hasExactTrigger) score -= 80;

    // src-edit-proposal-rigor was merged into promsrc-pr-worktree (2026-10-01 skill cleanup).
    const sourceRigorSkill = /promsrc-pr-worktree|src-edit-proposal-rigor/i.test(skill.id);
    if (sourceWorkIntent && sourceRigorSkill) score += 95;
    if (sourceWorkIntent && derived.restartLaunchSkill && !sourceRigorSkill) score -= 85;

    const networkOperationSkill = derived.networkOperationSkill;
    if (noBrowseIntent && networkOperationSkill && !explicitMention) score -= 100;

    const setupRestricted = skill.status === 'needs_setup' || skill.health.state === 'needs_setup' || skill.health.state === 'partial' || skill.eligibility.status === 'needs_setup';
    const implicitEligible = (!setupRestricted && skill.implicitInvocation !== false) || explicitMention;
    if (!implicitEligible && !options?.includeExplicitOnly) continue;
    if (domainConflict && !explicitMention && !hasExactTrigger) continue;
    if (score < 25) continue;
    const confidence: SkillRouteConfidence = score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low';
    ranked.push({
      id: skill.id,
      skill,
      score,
      confidence,
      explicitMention,
      implicitEligible,
      domainConflict,
      matchedTriggers: matchedTriggers.slice(0, 3).map((item) => item.trigger),
      promptSignalScore: promptSignalMatch.score,
      promptSignalEvidence,
      promptSignalExcluded: promptSignalMatch.excluded,
      matchedDomains,
    });
  }

  return ranked
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, options?.limit || 8));
}

export function evaluateSkillTriggerRouting(
  skills: Skill[],
  targetSkill: Skill,
  positivePrompts: string[],
  negativePrompts: string[],
): {
  passed: boolean;
  failedPositive: string[];
  failedNegative: string[];
  failedPositiveDetails: Array<{ prompt: string; top: { id: string; score: number; confidence: SkillRouteConfidence } | null }>;
  failedNegativeDetails: Array<{ prompt: string; target: { score: number; confidence: SkillRouteConfidence } | null }>;
} {
  const evaluationSkills = skills.map((skill) => skill.id === targetSkill.id ? targetSkill : skill);
  if (!evaluationSkills.some((skill) => skill.id === targetSkill.id)) evaluationSkills.push(targetSkill);
  const failedPositiveDetails = positivePrompts.flatMap((prompt) => {
    const top = rankSkillMatches(evaluationSkills, prompt, { includeExplicitOnly: true, limit: 1 })[0];
    if (top?.id === targetSkill.id && top.confidence === 'high') return [];
    return [{ prompt, top: top ? { id: top.id, score: top.score, confidence: top.confidence } : null }];
  });
  // Negative preflight checks must exercise only the proposed trigger surface.
  // A new skill's broad name, description, categories, and required tools describe
  // its domain, but must not make it fail installation for adjacent requests.
  const failedNegativeDetails = negativePrompts.flatMap((prompt) => {
    const queryWords = composerWordSet(prompt);
    const promptSignalMatch = evaluateSkillPromptSignals(targetSkill.promptSignals, prompt);
    const promptSignalScore = promptSignalMatch.matched
      ? 155 + Math.min(35, promptSignalMatch.score * 3)
      : 0;
    const score = Math.max(
      promptSignalMatch.excluded ? 0 : promptSignalScore,
      ...targetSkill.triggers.map((trigger) => triggerRouteScore(trigger, prompt, queryWords)),
    );
    const confidence: SkillRouteConfidence = score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low';
    if (confidence === 'low') return [];
    return [{ prompt, target: { score, confidence } }];
  });
  return {
    passed: failedPositiveDetails.length === 0 && failedNegativeDetails.length === 0,
    failedPositive: failedPositiveDetails.map((detail) => detail.prompt),
    failedNegative: failedNegativeDetails.map((detail) => detail.prompt),
    failedPositiveDetails,
    failedNegativeDetails,
  };
}

// On Windows, Node's fs.mkdirSync(p, { recursive: true }) throws ENOENT when an
// ancestor of p is a directory junction (e.g. <data>/.prometheus/skills ->
// <workspace>/skills). Every skill create/import/snapshot mkdir runs under the
// skills root, so resolve the junction once and work on the real directory.
export function resolveRealSkillsDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

const SKILL_TREE_SAFETY_RECHECK_MS = 60_000;

export class SkillsManager {
  private skillsDir: string;
  private skillsStore: Map<string, Skill> = new Map();
  private scannedOnce = false;
  private catalogWarm?: Promise<{ count: number; ms: number } | undefined>;

  /** Async readers join the existing warm; never expose a partial catalog. */
  async ensureCatalogReady(): Promise<void> {
    if (this.scannedOnce) return;
    await this.startWarm(12);
    if (!this.scannedOnce) this.scanSkills(); // preserve the synchronous fallback on I/O failure
  }
  private lastScanAt = 0;

  // Loading ~200 skill packages is 0.6-0.9s of synchronous filesystem work.
  // It used to run in the constructor, before the gateway listener was bound,
  // on every restart. The scan is now lazy: the first real access performs it
  // synchronously (so callers never observe an empty catalog), and the gateway
  // warms it right after listen via warmInBackground().
  private get skills(): Map<string, Skill> {
    if (!this.scannedOnce) this.scanSkills();
    return this.skillsStore;
  }

  constructor(workspaceOrSkillsDir: string, private readonly connectorsRootOverride?: string) {
    this.skillsDir = workspaceOrSkillsDir.endsWith('skills')
      ? workspaceOrSkillsDir
      : path.join(workspaceOrSkillsDir, 'skills');

    fs.mkdirSync(this.skillsDir, { recursive: true });
    this.skillsDir = resolveRealSkillsDir(this.skillsDir);
    ensureSkillSafetyDirs(this.skillsDir);
  }

  getSkillsDir(): string { return this.skillsDir; }

  hasScanned(): boolean { return this.scannedOnce; }

  /**
   * Skill count for status displays that must not force the full scan
   * (for example the terminal ready banner, which runs before listen).
   * Returns the loaded count once scanned, otherwise a cheap directory count.
   */
  peekSkillCount(): number {
    if (this.scannedOnce) return this.skillsStore.size;
    try {
      return fs.readdirSync(this.skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
        .length;
    } catch {
      return 0;
    }
  }

  /**
   * Perform the initial scan off the startup critical path. The ~200 packages
   * (~1.4s of synchronous reads on Windows) load in short time slices with an
   * event-loop yield between them, so the UI's first requests after listen are
   * served instead of waiting for the whole scan. A synchronous access or a
   * mutation rescan during the warm wins: the warm then discards its partial work.
   */
  warmInBackground(onDone?: (count: number, ms: number) => void, sliceMs = 12): void {
    if (this.scannedOnce) return;
    void this.startWarm(sliceMs).then(result => {
      if (result) { try { onDone?.(result.count, result.ms); } catch {} }
    });
  }

  private startWarm(sliceMs: number) {
    return this.catalogWarm ??= this.loadCatalogSliced(sliceMs)
      .catch(e => { console.error('[Skills] Background warm failed:', e); return undefined; })
      .finally(() => { this.catalogWarm = undefined; });
  }

  private async loadCatalogSliced(sliceMs: number) {
    const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));
    await yieldTurn();
    if (this.scannedOnce) return;
    const started = Date.now();
    this.ensureTreeWatcher();
    // Clear flags before taking the signature so changes during the scan stay dirty.
    this.treeDirty = false;
    this.treeChangedSinceFullScan = false;
    const signature = this.computeTreeSignature();
    const entries = fs.existsSync(this.skillsDir) ? fs.readdirSync(this.skillsDir, { withFileTypes: true }) : [];
    const staged = new Map<string, Skill>();
    let index = 0;
    while (index < entries.length) {
      const sliceEnd = Date.now() + sliceMs;
      do {
        const entry = entries[index++];
        if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
        this.loadSkillInto(staged, path.join(this.skillsDir, entry.name), entry.name);
      } while (index < entries.length && Date.now() < sliceEnd);
      if (index < entries.length) await yieldTurn();
      if (this.scannedOnce) return; // a synchronous scan won while we yielded
    }
    try {
      this.scanConnectorSkillsInto(staged);
    } catch (e) {
      console.error('[Skills] Background warm failed:', e);
    }
    this.skillsStore = staged;
    this.lastTreeSignature = signature;
    this.lastSignatureCheckAt = started;
    this.lastScanAt = started;
    this.scannedOnce = true;
    console.log(`[Skills] ${staged.size} skills in ${this.skillsDir}`);
    return { count: staged.size, ms: Date.now() - started };
  }

  private loadSkillInto(target: Map<string, Skill>, dir: string, name: string): void {
    try {
      const pkg = loadSkillPackage(dir, name);
      if (!pkg) return;
      // Boot/rescan path: reuse the previous verdict when the skill's files are unchanged.
      const safety = scanSkillDirectoryCached(pkg.rootDir);
      const eligibility = resolveSkillEligibility({
        status: pkg.status,
        safety,
        requires: pkg.requires,
        permissions: pkg.permissions,
      });
      target.set(pkg.id, { ...pkg, safety, eligibility });
    } catch (e) {
      console.error(`[Skills] Failed to load ${name}:`, e);
    }
  }

  // Cheap change detector for the skills tree: one readdir of the skills root
  // plus a stat of each skill folder, its entrypoint/manifest, and the
  // .manifests overlay dir. Editing SKILL.md in place does not touch the folder
  // mtime on Windows/NTFS, so the entrypoint files are stat'ed directly.
  // ~200 skills: ~5-15 ms, versus ~900 ms for a full reload.
  private lastTreeSignature = '';

  private computeTreeSignature(): string {
    const parts: string[] = [];
    const statSig = (p: string): string => {
      try { const s = fs.statSync(p); return `${Math.round(s.mtimeMs)}:${s.size}`; } catch { return '-'; }
    };
    try {
      const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
      parts.push(`root:${entries.length}`);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === '.manifests') { parts.push(`.manifests:${statSig(path.join(this.skillsDir, entry.name))}`); continue; }
        if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
        const dir = path.join(this.skillsDir, entry.name);
        parts.push(`${entry.name}:${statSig(dir)}:${statSig(path.join(dir, 'SKILL.md'))}:${statSig(path.join(dir, 'skill.json'))}`);
      }
      try {
        for (const file of fs.readdirSync(path.join(this.skillsDir, '.manifests'))) parts.push(`m:${file}:${statSig(path.join(this.skillsDir, '.manifests', file))}`);
      } catch { /* no overlays */ }
    } catch {
      return `missing:${Date.now()}`;
    }
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  }

  /**
   * Reload only when the skills tree actually changed. Read paths (skill_list,
   * skill_read, inspect, resources) use this; mutation paths keep calling
   * scanSkills() directly so their own writes are always picked up.
   */
  refreshSkillsIfChanged(): boolean {
    if (!this.scannedOnce) { this.scanSkills(); return true; }
    // The tree signature stats ~600 paths (~130-160 ms on Windows/NTFS), which
    // used to dominate every skill_list/skill_read call. A recursive fs.watch
    // marks the tree dirty on any change, so a clean tree skips the stat walk.
    // A periodic full check still runs as a safety net for missed events.
    const now = Date.now();
    if (this.treeWatcherActive && !this.treeDirty && now - this.lastSignatureCheckAt < SKILL_TREE_SAFETY_RECHECK_MS) {
      return false;
    }
    this.treeDirty = false;
    this.lastSignatureCheckAt = now;
    const signature = this.computeTreeSignature();
    if (signature === this.lastTreeSignature) return false;
    this.scanSkills(signature);
    return true;
  }

  /**
   * Freshness for fleet metadata audits (skill_ops audit_all / repair_metadata).
   * Same coverage as a full scanSkills(): it reloads whenever the catalog was
   * never scanned, the recursive watcher is unavailable, or the watcher saw ANY
   * change under the skills tree since the last full scan (including resource-only
   * edits that the cheap tree signature does not cover), or the last full scan
   * is older than the safety interval (a periodic FULL scan, not signature-only,
   * so a dropped watcher event for a resource-only change cannot persist).
   * Otherwise the watcher proves nothing changed and the ~1-2 s reload is skipped.
   */
  refreshSkillsForAudit(): boolean {
    if (
      !this.scannedOnce
      || !this.treeWatcherActive
      || this.treeChangedSinceFullScan
      || this.lastConnectorSignature !== this.connectorSignature()
      || Date.now() - this.lastScanAt >= SKILL_TREE_SAFETY_RECHECK_MS
    ) {
      this.scanSkills();
      return true;
    }
    return false;
  }

  private treeWatcher: fs.FSWatcher | null = null;
  private treeWatcherActive = false;
  private treeDirty = true;
  // Set by any watcher event; cleared only by a full scan (refreshSkillsIfChanged
  // clears treeDirty after a signature-only check, which must not hide resource edits from audits).
  private treeChangedSinceFullScan = true;
  private lastSignatureCheckAt = 0;

  private ensureTreeWatcher(): void {
    if (this.treeWatcher || process.env.PROMETHEUS_DISABLE_SKILL_WATCH === '1') return;
    try {
      const watcher = fs.watch(this.skillsDir, { recursive: true, persistent: false }, (_event, filename) => {
        const name = String(filename || '');
        // Safety-scan cache writes and similar dot-dirs are not catalog changes,
        // except the .manifests overlay, which the signature tracks.
        if (name && /^[._]/.test(name) && !name.startsWith('.manifests')) return;
        this.treeDirty = true;
        this.treeChangedSinceFullScan = true;
      });
      watcher.on('error', () => {
        this.treeWatcherActive = false;
        this.treeDirty = true;
        this.treeChangedSinceFullScan = true;
        try { watcher.close(); } catch {}
        this.treeWatcher = null;
      });
      this.treeWatcher = watcher;
      this.treeWatcherActive = true;
    } catch {
      // Recursive watch unsupported (older Linux Node): fall back to the stat walk every call.
      this.treeWatcherActive = false;
    }
  }

  scanSkills(knownSignature?: string): void {
    this.ensureTreeWatcher();
    this.treeDirty = false;
    this.treeChangedSinceFullScan = false;
    this.lastSignatureCheckAt = Date.now();
    this.lastTreeSignature = knownSignature || this.computeTreeSignature();
    this.scannedOnce = true;
    this.skillsStore.clear();
    this.lastScanAt = Date.now();

    if (!fs.existsSync(this.skillsDir)) return;

    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
      this.loadSkillInto(this.skillsStore, path.join(this.skillsDir, entry.name), entry.name);
    }

    this.scanConnectorSkillsInto(this.skillsStore);
    console.log(`[Skills] ${this.skills.size} skills in ${this.skillsDir}`);
  }

  /**
   * Connector plugin packaging (Codex/Claude-plugin style): a connector can
   * ship `skill/SKILL.md` next to its manifest. It is registered as skill
   * `connector-<id>` unless the workspace already has a skill with that id
   * (user copies always win).
   */
  private lastConnectorSignature = '';

  private connectorsRoot(): string {
    if (this.connectorsRootOverride) return this.connectorsRootOverride;
    try {
      const { resolveBundledExtensionsDir } = require('../../extensions/loader');
      return path.join(resolveBundledExtensionsDir(), 'connectors');
    } catch { return ''; }
  }

  private connectorSignature(): string {
    const root = this.connectorsRoot();
    const parts: string[] = [];
    const visit = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) visit(p);
        else { const s = fs.statSync(p); parts.push(`${p}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`); }
      }
    };
    if (root && fs.existsSync(root)) try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('_')) continue;
        for (const sub of ['skill', '.manifests']) {
          const dir = path.join(root, e.name, sub);
          if (fs.existsSync(dir)) visit(dir);
        }
      }
    } catch { return `unavailable:${Date.now()}`; }
    return JSON.stringify(parts);
  }

  private scanConnectorSkillsInto(target: Map<string, Skill>): void {
    this.lastConnectorSignature = this.connectorSignature();
    const connectorsRoot = this.connectorsRoot();
    if (!connectorsRoot || !fs.existsSync(connectorsRoot)) return;
    for (const entry of fs.readdirSync(connectorsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
      const skillDir = path.join(connectorsRoot, entry.name, 'skill');
      if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) continue;
      const id = `connector-${entry.name.replace(/_/g, '-')}`;
      if (target.has(id)) continue;
      try {
        const pkg = loadSkillPackage(skillDir, id);
        if (!pkg) continue;
        const safety = scanSkillDirectoryCached(pkg.rootDir);
        const eligibility = resolveSkillEligibility({ status: pkg.status, safety, requires: pkg.requires, permissions: pkg.permissions });
        target.set(pkg.id, { ...pkg, safety, eligibility });
      } catch (e) {
        console.error(`[Skills] Failed to load connector skill ${entry.name}:`, e);
      }
    }
  }

  scanSkillsIfStale(maxAgeMs = 30_000): void {
    if (Date.now() - this.lastScanAt < maxAgeMs && this.skills.size > 0) return;
    this.refreshSkillsIfChanged();
  }

  getAll(): Skill[] {
    return Array.from(this.skills.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Compatibility shim for shutdown hooks. Skills are filesystem-backed. */
  persistState(): void {}

  get(id: string): Skill | undefined {
    return this.skills.get(id) || this.skills.get(sanitizeSkillId(id));
  }

  listResources(id: string): SkillResource[] {
    return this.get(id)?.resources || [];
  }

  getAssignedToAgent(agentId: string): Skill[] {
    const id = String(agentId || '').trim();
    if (!id) return [];
    return this.getAll().filter((skill) => {
      const assigned = skill.assignment?.assignedAgents || [];
      return assigned.includes(id) || skill.assignment?.preferredAgent === id;
    });
  }

  getAssignedToTeam(teamId: string): Skill[] {
    const id = String(teamId || '').trim();
    if (!id) return [];
    return this.getAll().filter((skill) => (skill.assignment?.assignedTeams || []).includes(id));
  }

  readResource(
    id: string,
    relPath: string,
    maxChars?: number,
  ): { ok: true; path: string; content: string; truncated: boolean } | { ok: false; error: string } {
    const skill = this.get(id);
    if (!skill) return { ok: false, error: `Skill "${id}" not found.` };
    return readSkillResourceText(skill, relPath, maxChars);
  }

  readAutoLoadedResources(id: string): Array<{ path: string; content: string }> {
    const skill = this.get(id);
    if (!skill || isPublicDistributionBuild()) return [];
    const paths = skill.id === 'self-repair-protocol'
      ? ['references/dev-escalation.md']
      : [];
    return paths.flatMap((resourcePath) => {
      const result = this.readResource(skill.id, resourcePath, 12_000);
      return result.ok ? [{ path: result.path, content: result.content }] : [];
    });
  }

  inspect(id: string): any {
    const skill = this.get(id);
    if (!skill) return null;
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      kind: skill.kind,
      manifestSource: skill.manifestSource,
      manifestPath: skill.manifestPath,
      overlayPath: skill.overlayPath,
      provenancePath: skill.provenancePath,
      provenance: skill.provenance,
      rootDir: skill.rootDir,
      entrypoint: skill.entrypoint,
      filePath: skill.filePath,
      promptPath: skill.promptPath,
      triggers: skill.triggers,
      promptSignals: skill.promptSignals,
      // Raw API representation: the authored policy value (roundtrips), never the
      // internal validation wrapper. Errors are reported separately.
      triggerPolicy: Object.prototype.hasOwnProperty.call(skill.manifest || {}, 'triggerPolicy')
        ? (skill.manifest as unknown as Record<string, unknown>).triggerPolicy
        : undefined,
      triggerPolicyErrors: skill.triggerPolicy?.errors || [],
      categories: skill.categories,
      requiredTools: skill.requiredTools,
      requires: skill.requires,
      assignment: skill.assignment,
      toolBinding: skill.toolBinding,
      permissions: skill.permissions,
      status: skill.status,
      eligibility: skill.eligibility,
      safety: skill.safety,
      lifecycle: skill.lifecycle,
      ownership: skill.ownership,
      executionEnabled: skill.executionEnabled,
      implicitInvocation: skill.implicitInvocation,
      riskLevel: skill.riskLevel,
      resources: skill.resources,
      validation: skill.validation,
      manifest: skill.manifest,
    };
  }

  writeManifestOverlay(id: string, manifest: Record<string, unknown>, metadata?: SkillChangeMetadata): Skill {
    const existing = this.get(id);
    const skillId = sanitizeSkillId(String(manifest?.id || existing?.id || id));
    const rootDir = existing?.rootDir || path.join(this.skillsDir, skillId);
    if (!fs.existsSync(rootDir)) throw new Error(`Skill "${id}" not found`);
    // Validate authoring triggerPolicy BEFORE any filesystem write (snapshot included).
    if (Object.prototype.hasOwnProperty.call(manifest || {}, 'triggerPolicy') && manifest.triggerPolicy !== undefined) {
      const earlyPolicy = validateSkillTriggerPolicy(manifest.triggerPolicy);
      if (earlyPolicy.errors.length) throw new Error(`Invalid skill triggerPolicy: ${earlyPolicy.errors.join(', ')}`);
    }
    const beforeHash = hashSkillDirectory(rootDir);
    const snapshotDir = this.snapshotSkill(existing || null, rootDir, 'manifest-overlay');
    const overlayPath = getSkillOverlayPath(rootDir, skillId);
    const hasTriggerField = Object.prototype.hasOwnProperty.call(manifest || {}, 'triggers');
    const hasPromptSignalsField = (
      Object.prototype.hasOwnProperty.call(manifest || {}, 'promptSignals')
      && manifest.promptSignals !== undefined
    ) || (
      Object.prototype.hasOwnProperty.call(manifest || {}, 'prompt_signals')
      && manifest.prompt_signals !== undefined
    ) || (manifest?.metadata && typeof manifest.metadata === 'object' && (
      (Object.prototype.hasOwnProperty.call(manifest.metadata, 'promptSignals')
        && (manifest.metadata as Record<string, unknown>).promptSignals !== undefined)
      || (Object.prototype.hasOwnProperty.call(manifest.metadata, 'prompt_signals')
        && (manifest.metadata as Record<string, unknown>).prompt_signals !== undefined)
    ));
    let nextTriggers = existing?.triggers || [];
    if (Object.prototype.hasOwnProperty.call(manifest || {}, 'triggerPolicy') && manifest.triggerPolicy !== undefined) {
      const policyValidation = validateSkillTriggerPolicy(manifest.triggerPolicy);
      if (policyValidation.errors.length) {
        throw new Error(`Invalid skill triggerPolicy: ${policyValidation.errors.join(', ')}`);
      }
    }
    let nextPromptSignals = existing?.promptSignals;
    if (hasTriggerField) {
      const validation = validateSkillTriggers(manifest.triggers);
      if (validation.rejected.length || validation.capped.length) {
        const rejected = validation.rejected.map((item) => `"${item.trigger}" (${item.reason})`);
        const capped = validation.capped.length ? [`${validation.capped.length} over cap ${MAX_SKILL_TRIGGERS}`] : [];
        throw new Error(`Invalid skill trigger set: ${[...rejected, ...capped].join(', ')}`);
      }
      manifest = { ...manifest, triggers: validation.triggers };
      nextTriggers = validation.triggers;
    }
    if (hasPromptSignalsField) {
      const validation = validateSkillPromptSignals(manifest);
      if (validation.rejected.length) {
        throw new Error(`Invalid skill prompt signals: ${validation.rejected.map((item) => `"${item.signal}" (${item.reason})`).join(', ')}`);
      }
      nextPromptSignals = validation.signals;
      const { prompt_signals: _prompt_signals, ...withoutSnakeCaseSignals } = manifest;
      manifest = { ...withoutSnakeCaseSignals, promptSignals: validation.signals };
    }
    const triggersChanged = hasTriggerField && (existing?.triggers || []).join('\n') !== nextTriggers.join('\n');
    const promptSignalsChanged = hasPromptSignalsField
      && JSON.stringify(existing?.promptSignals || null) !== JSON.stringify(nextPromptSignals || null);
    if (triggersChanged || promptSignalsChanged) {
      const positivePrompts = [
        ...(metadata?.triggerPositivePrompts || []),
        ...(metadata?.promptSignalPositivePrompts || []),
      ].map(String).filter(Boolean);
      const negativePrompts = [
        ...(metadata?.triggerNegativePrompts || []),
        ...(metadata?.promptSignalNegativePrompts || []),
      ].map(String).filter(Boolean);
      if (!positivePrompts.length || !negativePrompts.length) {
        throw new Error('Trigger or prompt-signal changes require positive and negative prompt evaluations.');
      }
      if (!existing) throw new Error('Cannot evaluate trigger routing for a missing skill.');
      const candidateSkill: Skill = {
        ...existing,
        triggers: nextTriggers,
        promptSignals: nextPromptSignals,
        implicitInvocation: typeof manifest.implicitInvocation === 'boolean'
          ? manifest.implicitInvocation
          : existing.implicitInvocation,
      };
      const evaluationSkills = this.getAll().map((skill) => skill.id === existing.id ? candidateSkill : skill);
      const failedPositive = positivePrompts.filter((prompt) => {
        const top = rankSkillMatches(evaluationSkills, prompt, { limit: 1 })[0];
        return top?.id !== existing.id || top.confidence !== 'high';
      });
      const failedNegative = negativePrompts.filter((prompt) => {
        const target = rankSkillMatches(evaluationSkills, prompt, { limit: 8 }).find((match) => match.id === existing.id);
        return !!target && target.confidence !== 'low';
      });
      if (failedPositive.length || failedNegative.length) {
        throw new Error(`Trigger/prompt-signal evaluation failed: ${failedPositive.length} positive prompt(s), ${failedNegative.length} negative prompt(s).`);
      }
    }
    fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
    const { emoji: _emoji, ...manifestWithoutEmoji } = manifest || {};
    const normalized = {
      schemaVersion: 'prometheus-skill-bundle-v1',
      entrypoint: 'SKILL.md',
      ...manifestWithoutEmoji,
      id: skillId,
    };
    assertSkillScanAllowed(scanSkillText(JSON.stringify(normalized, null, 2), 'skill.json overlay'), `Manifest overlay for "${skillId}"`);
    const serialized = JSON.stringify(normalized, null, 2) + '\n';
    if (fs.lstatSync(path.dirname(overlayPath)).isSymbolicLink() || (metadata?.verifyOverlay && !metadata.verifyOverlay(serialized))) throw Error('Overlay changed before commit');
    require('../state-file-quarantine').writeFileAtomicSync(overlayPath, serialized);
    this.scanSkills();
    const updated = this.get(skillId);
    if (!updated) throw new Error(`Manifest written but skill "${skillId}" could not be loaded`);
    this.recordSkillChange(updated.id, {
      beforeHash,
      afterHash: hashSkillDirectory(updated.rootDir),
      changedPaths: [path.relative(updated.rootDir, overlayPath).replace(/\\/g, '/') || 'skill.json'],
      snapshotDir,
      metadata: { changeType: 'manifest_overlay', ...metadata },
    });
    return updated;
  }

  findMatchingSkills(toolName: string, messageText?: string): string[] {
    return rankSkillMatches(Array.from(this.skills.values()), `${toolName || ''} ${messageText || ''}`, { limit: 8 })
      .filter((item) => item.confidence !== 'low')
      .map((item) => item.id);
  }

  findMatchingSkillsForMessage(messageText: string): string[] {
    return rankSkillMatches(Array.from(this.skills.values()), messageText, { limit: 4 })
      .filter((item) => item.confidence !== 'low')
      .map((item) => item.id);
  }

  findComposerSkillMatches(messageText: string, limit = 8): string[] {
    return this.findComposerSkillMatchesDetailed(messageText, limit)
      .filter((item) => item.confidence !== 'low')
      .map((item) => item.id);
  }

  findComposerSkillMatchesDetailed(messageText: string, limit = 8): SkillRouteMatch[] {
    return rankSkillMatches(Array.from(this.skills.values()), messageText, { includeExplicitOnly: true, limit });
  }

  resolveRuntimeRouting(messageText: string, options?: { forcedSkillIds?: string[]; excludedSkillIds?: Iterable<string> | string[] }) {
    const all = this.getAll();
    return resolveSkillRuntimeRouting({
      skills: all,
      rankedMatches: rankSkillMatches(all, messageText, { limit: 12 }),
      message: messageText,
      forcedSkillIds: options?.forcedSkillIds,
      excludedSkillIds: options?.excludedSkillIds,
    });
  }

  createSkill(data: {
    id: string;
    name: string;
    description: string;
    emoji?: string;
    triggers?: string[];
    promptSignals?: unknown;
    triggerPositivePrompts?: string[];
    triggerNegativePrompts?: string[];
    categories?: string[];
    requiredTools?: string[];
    implicitInvocation?: boolean;
    triggerPolicy?: unknown;
    instructions: string;
  }): Skill {
    const id = sanitizeSkillId(data.id);
    if (!id) throw new Error('Invalid skill ID');
    const triggerValidation = validateSkillTriggers(data.triggers || []);
    if (triggerValidation.rejected.length || triggerValidation.capped.length) throw new Error('Invalid or over-cap skill triggers.');
    const promptSignalValidation = validateSkillPromptSignals(data.promptSignals);
    if (promptSignalValidation.rejected.length) throw new Error('Invalid skill prompt signals.');
    const policyValidation = validateSkillTriggerPolicy(data.triggerPolicy);
    if (policyValidation.errors.length) throw new Error(`Invalid skill triggerPolicy: ${policyValidation.errors.join(', ')}`);
    // createSkill previously hardcoded these to [], so a caller that supplied
    // categories/requiredTools lost them with no error. Normalize and persist.
    const createCategories = normalizeSkillStringList(data.categories);
    const createRequiredTools = normalizeSkillStringList(data.requiredTools);
    if (triggerValidation.triggers.length || promptSignalValidation.signals) {
      const positive = (data.triggerPositivePrompts || []).map(String).filter(Boolean);
      const negative = (data.triggerNegativePrompts || []).map(String).filter(Boolean);
      if (!positive.length || !negative.length) throw new Error('New skill triggers or prompt signals require positive and negative prompt evaluations.');
      const candidate = {
        id,
        name: data.name,
        description: data.description,
        triggers: triggerValidation.triggers,
        promptSignals: promptSignalValidation.signals,
        categories: createCategories,
        requiredTools: createRequiredTools,
        implicitInvocation: data.implicitInvocation !== false,
        executionEnabled: true,
        status: 'ready',
        health: { state: 'ready' },
        eligibility: { status: 'ready' },
        lifecycle: 'active',
      } as unknown as Skill;
      const evaluation = evaluateSkillTriggerRouting(this.getAll(), candidate, positive, negative);
      if (!evaluation.passed) throw new Error(`New skill trigger evaluation failed: ${evaluation.failedPositive.length} positive, ${evaluation.failedNegative.length} negative. Details: ${JSON.stringify({ positive: evaluation.failedPositiveDetails, negative: evaluation.failedNegativeDetails })}`);
    }

    const skillDir = path.join(this.skillsDir, id);
    const existing = this.get(id);
    const beforeHash = existing ? hashSkillDirectory(existing.rootDir) : '';
    const snapshotDir = existing ? this.snapshotSkill(existing, existing.rootDir, 'skill-overwrite') : undefined;
    fs.mkdirSync(skillDir, { recursive: true });

    const lines = [
      '---',
      `name: ${JSON.stringify(String(data.name || ''))}`,
      `description: ${JSON.stringify(String(data.description || ''))}`,
      '---',
    ];
    const content = lines.join('\n') + '\n\n' + data.instructions;
    assertSkillScanAllowed(scanSkillText(content, 'SKILL.md'), `Skill "${id}"`);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf-8');

    // Keep the entrypoint's frontmatter deliberately minimal. Routing and
    // invocation metadata belongs in the native manifest, where it can be
    // validated without turning a simple SKILL.md into an ad-hoc schema.
    const manifest: Record<string, unknown> = {
      schemaVersion: 'prometheus-skill-bundle-v1',
      id,
      name: data.name,
      description: data.description || '',
      // User/agent-created skills are the owner's own and never ship in a
      // public build until someone deliberately re-tags them "public".
      visibility: 'personal',
      version: '1.0.0',
      entrypoint: 'SKILL.md',
      triggers: triggerValidation.triggers,
      promptSignals: promptSignalValidation.signals,
      categories: createCategories,
      requiredTools: createRequiredTools,
      resources: [],
    };
    // Omission is intentional: the loader applies its existing broad/manual/
    // style/persona heuristic when implicitInvocation is not specified.
    if (typeof data.implicitInvocation === 'boolean') {
      manifest.implicitInvocation = data.implicitInvocation;
    }
    if (policyValidation.present) manifest.triggerPolicy = data.triggerPolicy;
    // createSkill() has no permission input. Do not broaden the old contract
    // by claiming workspace-write access for a newly created skill.
    assertSkillScanAllowed(scanSkillText(JSON.stringify(manifest, null, 2), 'skill.json'), `Skill "${id}"`);
    fs.writeFileSync(path.join(skillDir, 'skill.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    this.writeProvenance(skillDir, id, {
      sourceType: 'prometheus-created',
      source: 'skill_create',
      createdAt: new Date().toISOString(),
      prometheusCreatedVersion: 1,
    });

    this.scanSkills();

    const skill = this.skills.get(id);
    if (!skill) throw new Error('Skill creation failed');
    this.recordSkillChange(skill.id, {
      beforeHash,
      afterHash: hashSkillDirectory(skill.rootDir),
      changedPaths: ['SKILL.md', 'skill.json'],
      snapshotDir,
      metadata: { changeType: existing ? 'skill_overwrite' : 'skill_created', appliedBy: 'skill_create' },
    });
    console.log(`[Skills] Created: ${id}`);
    return skill;
  }

  createBundle(data: {
    id: string;
    name: string;
    description: string;
    instructions: string;
    emoji?: string;
    version?: string;
    triggers?: string[];
    promptSignals?: unknown;
    categories?: string[];
    requiredTools?: string[];
    permissions?: SkillPermissions;
    requires?: SkillRequires;
    assignment?: SkillAssignment;
    toolBinding?: SkillToolBinding;
    implicitInvocation?: boolean;
    triggerPositivePrompts?: string[];
    triggerNegativePrompts?: string[];
    resources?: Array<{ path: string; content: string; type?: string; description?: string }>;
    overwrite?: boolean;
    triggerPolicy?: unknown;
  }): Skill {
    const id = sanitizeSkillId(data.id);
    if (!id) throw new Error('Invalid skill ID');
    const triggerValidation = validateSkillTriggers(data.triggers || []);
    if (triggerValidation.rejected.length || triggerValidation.capped.length) throw new Error('Invalid or over-cap skill triggers.');
    const promptSignalValidation = validateSkillPromptSignals(data.promptSignals);
    if (promptSignalValidation.rejected.length) throw new Error('Invalid skill prompt signals.');
    const policyValidation = validateSkillTriggerPolicy(data.triggerPolicy);
    if (policyValidation.errors.length) throw new Error(`Invalid skill triggerPolicy: ${policyValidation.errors.join(', ')}`);
    if (triggerValidation.triggers.length || promptSignalValidation.signals) {
      const positive = (data.triggerPositivePrompts || []).map(String).filter(Boolean);
      const negative = (data.triggerNegativePrompts || []).map(String).filter(Boolean);
      if (!positive.length || !negative.length) throw new Error('New skill triggers or prompt signals require positive and negative prompt evaluations.');
      const candidate = {
        id,
        name: data.name,
        description: data.description,
        triggers: triggerValidation.triggers,
        promptSignals: promptSignalValidation.signals,
        categories: data.categories || [],
        requiredTools: data.requiredTools || [],
        implicitInvocation: data.implicitInvocation !== false,
        executionEnabled: true,
        status: 'ready',
        health: { state: 'ready' },
        eligibility: { status: 'ready' },
        lifecycle: 'active',
      } as unknown as Skill;
      const evaluation = evaluateSkillTriggerRouting(this.getAll(), candidate, positive, negative);
      if (!evaluation.passed) throw new Error(`New skill trigger evaluation failed: ${evaluation.failedPositive.length} positive, ${evaluation.failedNegative.length} negative. Details: ${JSON.stringify({ positive: evaluation.failedPositiveDetails, negative: evaluation.failedNegativeDetails })}`);
    }
    const skillDir = path.join(this.skillsDir, id);
    const existing = this.get(id);
    const beforeHash = existing ? hashSkillDirectory(existing.rootDir) : '';
    const snapshotDir = existing ? this.snapshotSkill(existing, existing.rootDir, 'bundle-overwrite') : undefined;
    if (fs.existsSync(skillDir)) {
      if (!data.overwrite) throw new Error(`Skill "${id}" already exists. Pass overwrite:true to replace it.`);
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
    assertSkillScanAllowed(scanSkillText(String(data.instructions || '').trim(), 'SKILL.md'), `Skill bundle "${id}"`);
    for (const resource of data.resources || []) {
      assertSkillScanAllowed(scanSkillText(String(resource.content || ''), resource.path), `Skill bundle "${id}" resource "${resource.path}"`);
    }
    fs.mkdirSync(skillDir, { recursive: true });

    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), String(data.instructions || '').trim() + '\n', 'utf-8');
    const manifest = {
      schemaVersion: 'prometheus-skill-bundle-v1',
      id,
      name: data.name,
      description: data.description || '',
      // Preserve the declared public/personal/dev split across bundle
      // rewrites; new bundles default to personal (never shipped publicly).
      visibility: normalizeSkillVisibility((data as any).visibility)
        || normalizeSkillVisibility((existing?.manifest as any)?.visibility)
        || 'personal',
      version: data.version || '1.0.0',
      entrypoint: 'SKILL.md',
      triggers: triggerValidation.triggers,
      promptSignals: promptSignalValidation.signals,
      ...(policyValidation.present ? { triggerPolicy: data.triggerPolicy } : {}),
      categories: data.categories || [],
      requiredTools: data.requiredTools || [],
      requires: data.requires,
      assignment: data.assignment,
      toolBinding: data.toolBinding,
      implicitInvocation: data.implicitInvocation !== false,
      permissions: data.permissions || {
        workspaceRead: true,
        workspaceWrite: true,
        shell: false,
        externalSideEffects: false,
      },
      resources: (data.resources || []).map((resource) => ({
        path: normalizeSkillRelativePathForWrite(resource.path) || resource.path,
        type: resource.type || inferResourceTypeForWrite(resource.path),
        description: resource.description || undefined,
      })),
    };
    fs.writeFileSync(path.join(skillDir, 'skill.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');

    for (const resource of data.resources || []) {
      this.writeResourceFile(skillDir, resource.path, resource.content);
    }

    this.writeProvenance(skillDir, id, {
      sourceType: 'prometheus-created',
      source: 'skill_create_bundle',
      createdAt: new Date().toISOString(),
      prometheusCreatedVersion: 1,
    });
    this.scanSkills();
    const skill = this.get(id);
    if (!skill) throw new Error('Bundle creation failed');
    this.recordSkillChange(skill.id, {
      beforeHash,
      afterHash: hashSkillDirectory(skill.rootDir),
      changedPaths: ['SKILL.md', 'skill.json', ...(data.resources || []).map((resource) => normalizeSkillRelativePathForWrite(resource.path) || resource.path)],
      snapshotDir,
      metadata: { changeType: existing ? 'bundle_overwrite' : 'skill_created', appliedBy: 'skill_create_bundle' },
    });
    return skill;
  }

  writeResource(
    id: string,
    relPath: string,
    content: string,
    options?: { type?: string; description?: string; addToManifest?: boolean; change?: SkillChangeMetadata },
  ): Skill {
    const skill = this.get(id);
    if (!skill) throw new Error(`Skill "${id}" not found`);
    assertSkillScanAllowed(scanSkillText(content, relPath), `Skill "${id}" resource "${relPath}"`);
    const beforeHash = hashSkillDirectory(skill.rootDir);
    const snapshotDir = this.snapshotSkill(skill, skill.rootDir, 'resource-write', [relPath]);
    this.writeResourceFile(skill.rootDir, relPath, content);
    if (options?.addToManifest !== false) {
      this.upsertNativeManifestResource(skill, relPath, options?.type, options?.description);
    }
    this.scanSkills();
    const updated = this.get(skill.id);
    if (!updated) throw new Error(`Resource written but skill "${skill.id}" could not be loaded`);
    const safeRel = normalizeSkillRelativePathForWrite(relPath) || relPath;
    this.recordSkillChange(updated.id, {
      beforeHash,
      afterHash: hashSkillDirectory(updated.rootDir),
      changedPaths: options?.addToManifest === false ? [safeRel] : [safeRel, 'skill.json'],
      snapshotDir,
      metadata: { changeType: inferSkillChangeType(safeRel), ...options?.change },
    });
    return updated;
  }

  deleteResource(id: string, relPath: string, options?: { removeFromManifest?: boolean; change?: SkillChangeMetadata }): Skill {
    const skill = this.get(id);
    if (!skill) throw new Error(`Skill "${id}" not found`);
    const beforeHash = hashSkillDirectory(skill.rootDir);
    const snapshotDir = this.snapshotSkill(skill, skill.rootDir, 'resource-delete', [relPath]);
    const safeRel = normalizeSkillRelativePathForWrite(relPath);
    if (!safeRel) throw new Error('Invalid resource path');
    const abs = resolveSkillRelativePath(skill.rootDir, safeRel);
    if (!abs) throw new Error('Resource path escapes the skill folder');
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
    if (options?.removeFromManifest !== false) this.removeNativeManifestResource(skill, safeRel);
    this.scanSkills();
    const updated = this.get(skill.id);
    if (!updated) throw new Error(`Resource deleted but skill "${skill.id}" could not be loaded`);
    this.recordSkillChange(updated.id, {
      beforeHash,
      afterHash: hashSkillDirectory(updated.rootDir),
      changedPaths: options?.removeFromManifest === false ? [safeRel] : [safeRel, 'skill.json'],
      snapshotDir,
      metadata: { changeType: 'resource_delete', ...options?.change },
    });
    return updated;
  }

  async exportBundle(id: string, outputPath?: string): Promise<{ path: string; bytes: number }> {
    const skill = this.get(id);
    if (!skill) throw new Error(`Skill "${id}" not found`);
    // Never export a bundle whose triggerPolicy is present-but-invalid (fail-closed).
    if (skill.triggerPolicy?.errors?.length) {
      throw new Error(`Skill "${id}" has invalid triggerPolicy: ${skill.triggerPolicy.errors.join(', ')}`);
    }
    const JSZip = require('jszip');
    const zip = new JSZip();
    const root = path.resolve(skill.rootDir);
    const stack = [root];
    while (stack.length) {
      const current = stack.pop();
      if (!current) continue;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(root, abs).replace(/\\/g, '/');
        zip.file(`${skill.id}/${rel}`, fs.readFileSync(abs));
      }
    }
    // Bake the Prometheus overlay into the exported skill.json so metadata edits
    // (update_metadata / manifest_write) survive export + reimport. The overlay
    // lives outside the skill folder (.manifests/<id>.skill.json); when a native
    // skill.json also exists, manifestPath points at the native file, so the
    // overlay must be read and merged the same way loadSkillPackage merges it.
    const overlay = skill.overlayPath && readOptionalSkillManifest(skill.overlayPath);
    if (overlay) {
      const native = readOptionalSkillManifest(path.join(root, 'skill.json'));
      const merged: Record<string, unknown> = { ...native, ...overlay };
      // An overlay written before files were added lists only the older ones. Export
      // what the runtime loads: declared entries plus the files found on disk.
      if (Array.isArray(merged.resources)) {
        merged.resources = loadSkillPackage(root, skill.id)?.resources
          .map(({ path: file, type, description }) => ({ path: file, type, description })) ?? merged.resources;
      }
      zip.file(`${skill.id}/skill.json`, JSON.stringify(merged, null, 2) + '\n');
    }
    const buffer: Buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const out = outputPath
      ? path.resolve(path.dirname(this.skillsDir), outputPath) // relative paths mean the workspace, not the app folder
      : path.join(this.skillsDir, 'exports', `${skill.id}.skill.zip`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buffer);
    return { path: out, bytes: buffer.length };
  }

  async updateFromSource(id: string, options?: { overwrite?: boolean }): Promise<Skill[]> {
    const skill = this.get(id);
    if (!skill) throw new Error(`Skill "${id}" not found`);
    const source = String(skill.provenance?.source || '').trim();
    if (!source) throw new Error(`Skill "${id}" has no provenance source`);
    const folder = skill.provenance?.upstreamFolder;
    if (folder != null && typeof folder !== 'string') throw new Error(`Skill "${id}" has an invalid upstream folder in provenance`);
    return this.installBundles(source, { id: skill.id, overwrite: options?.overwrite !== false }, folder ?? null);
  }

  /** One request-local snapshot for the full catalog, not one blocking scan per skill. */
  async recentChangesBySkill(ids: string[], limit: number): Promise<Map<string, SkillChangeLedgerEntry[]>> {
    const result = new Map<string, SkillChangeLedgerEntry[]>();
    if (!ids.length) return result;
    let text: string;
    try {
      text = await fs.promises.readFile(this.getLedgerPath(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
      throw error;
    }
    const groups = new Map<string, SkillChangeLedgerEntry[]>();
    for (const id of ids) groups.set(sanitizeSkillId(id), []);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as SkillChangeLedgerEntry;
        groups.get(entry.skillId)?.push(entry);
      } catch { /* Ignore malformed lines as in listChangeLedger. */ }
    }
    const count = Math.max(1, Math.floor(Number(limit) || 20));
    for (const entries of groups.values()) {
      entries.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
      if (entries.length > count) entries.length = count;
    }
    for (const id of ids) result.set(id, groups.get(sanitizeSkillId(id))!);
    return result;
  }

  listChangeLedger(skillId?: string, limit = 20): SkillChangeLedgerEntry[] {
    const filePath = this.getLedgerPath();
    if (!fs.existsSync(filePath)) return [];
    const entries: SkillChangeLedgerEntry[] = [];
    for (const line of fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as SkillChangeLedgerEntry;
        if (skillId && parsed.skillId !== sanitizeSkillId(skillId)) continue;
        entries.push(parsed);
      } catch {}
    }
    return entries
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
      .slice(0, Math.max(1, Math.floor(Number(limit) || 20)));
  }

  async auditImportBundles(source: string, options?: { id?: string }): Promise<SkillImportAudit[]> {
    const sourceText = String(source || '').trim();
    if (!sourceText) throw new Error('source is required');
    const tempRoot = fs.mkdtempSync(path.join(this.skillsDir, '.import-audit-'));

    try {
      const staged = await stageSkillBundleSource(sourceText, tempRoot);
      const roots = findBundleRoots(staged);
      if (!roots.length) throw new Error('No skill.json or SKILL.md found in bundle source');
      if (options?.id && roots.length !== 1) throw new Error('id override can only be used when auditing a single skill bundle');
      return roots.map((root) => auditSkillImport(root, {
        source: sourceText,
        fallbackId: options?.id,
      }));
    } finally {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  }

  async importBundle(source: string, options?: SkillImportOptions): Promise<Skill> {
    const installed = await this.importBundles(source, options);
    if (installed.length !== 1) {
      throw new Error(`Expected one skill bundle but found ${installed.length}. Leave id unset and use collection import semantics.`);
    }
    return installed[0];
  }

  async importBundles(source: string, options?: SkillImportOptions): Promise<Skill[]> {
    return this.installBundles(source, options);
  }

  private async installBundles(source: string, options?: SkillImportOptions, upstreamFolder?: string | null): Promise<Skill[]> {
    const sourceText = String(source || '').trim();
    if (!sourceText) throw new Error('source is required');
    const overwrite = options?.overwrite === true;
    const mode = options?.mode || 'adapt';
    const applySafeFixes = options?.applySafeFixes !== false;
    const tempRoot = fs.mkdtempSync(path.join(this.skillsDir, '.import-'));

    try {
      const staged = await stageSkillBundleSource(sourceText, tempRoot);
      const folderOf = (root: string) => root === tempRoot ? '.' : path.basename(root);
      let roots = findBundleRoots(staged);
      if (upstreamFolder === null) {
        if (roots.length !== 1) throw new Error(`No upstream folder in provenance; expected exactly one skill root, found ${roots.length}`);
      } else if (upstreamFolder !== undefined) {
        const folder = roots.length === 1 && roots[0] === tempRoot && upstreamFolder.startsWith('.import-') ? '.' : upstreamFolder;
        roots = roots.filter(root => folderOf(root) === folder);
        if (roots.length !== 1) throw new Error(`Upstream folder "${upstreamFolder}" is ${roots.length ? 'ambiguous' : 'missing'} in source`);
      }
      if (!roots.length) throw new Error('No skill.json or SKILL.md found in bundle source');
      if (options?.id && roots.length !== 1) throw new Error('id override can only be used when importing a single skill bundle');

      // Pre-pass: reject any invalid triggerPolicy across ALL roots before the first write.
      for (const root of roots) {
        const prePkg = loadSkillPackage(root, options?.id || path.basename(root));
        if (prePkg?.triggerPolicy?.errors?.length) {
          throw new Error(`Invalid skill bundle "${prePkg.id}" triggerPolicy: ${prePkg.triggerPolicy.errors.join(', ')}`);
        }
      }
      const installed: Skill[] = [];
      for (const root of roots) {
        const pkg = loadSkillPackage(root, options?.id || path.basename(root));
        if (!pkg) continue;
        if (!pkg.validation.ok) throw new Error(`Invalid skill bundle "${pkg.id}": ${pkg.validation.errors.join('; ')}`);
        const audit = auditSkillImport(root, {
          source: sourceText,
          fallbackId: options?.id,
        });
        if (mode !== 'force' && audit.status === 'blocked') {
          const first = audit.findings.find((finding) => finding.severity === 'critical' || finding.severity === 'error');
          throw new Error(`Imported skill bundle "${audit.skillId}" blocked by compatibility audit: ${first?.code || audit.summary}${first?.message ? ` - ${first.message}` : ''}`);
        }
        assertSkillScanAllowed(scanSkillDirectory(root), `Imported skill bundle "${pkg.id}"`);

        const id = sanitizeSkillId(options?.id || pkg.id);
        const targetDir = path.join(this.skillsDir, id);
        if (fs.existsSync(targetDir)) {
          if (!overwrite) throw new Error(`Skill "${id}" already exists. Pass overwrite:true to replace it.`);
          fs.rmSync(targetDir, { recursive: true, force: true });
        }
        fs.cpSync(root, targetDir, { recursive: true, force: false });
        this.writeProvenance(targetDir, id, {
          sourceType: classifyImportSource(sourceText),
          source: sourceText,
          importedAt: new Date().toISOString(),
          upstreamFolder: folderOf(root),
          prometheusImportedVersion: 1,
          compatibilityAudit: {
            status: audit.status,
            sourceKind: audit.sourceKind,
            findings: audit.findings.length,
          },
        });
        this.writeImportAudit(targetDir, id, audit);
        if (mode !== 'force' && applySafeFixes && audit.manifestOverlay && audit.status !== 'blocked') {
          this.writeManifestOverlayFile(targetDir, id, { ...audit.manifestOverlay, id });
        }
        this.scanSkills();
        const loaded = this.get(id);
        if (!loaded) throw new Error(`Bundle import completed but skill "${id}" could not be loaded`);
        installed.push(loaded);
      }
      return installed;
    } finally {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  }

  private writeProvenance(rootDir: string, id: string, provenance: Record<string, unknown>): void {
    try {
      const p = getSkillProvenancePath(rootDir, id);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(provenance, null, 2) + '\n', 'utf-8');
    } catch (err: any) {
      console.warn(`[Skills] Failed to write provenance for ${id}: ${err?.message || err}`);
    }
  }

  private writeManifestOverlayFile(rootDir: string, id: string, manifest: Record<string, unknown>): void {
    const p = getSkillOverlayPath(rootDir, id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const { emoji: _emoji, ...manifestWithoutEmoji } = manifest || {};
    fs.writeFileSync(p, JSON.stringify({
      schemaVersion: 'prometheus-skill-bundle-v1',
      ...manifestWithoutEmoji,
      id: sanitizeSkillId(String(manifestWithoutEmoji.id || id)),
    }, null, 2) + '\n', 'utf-8');
  }

  private writeImportAudit(rootDir: string, id: string, audit: SkillImportAudit): void {
    try {
      const p = getSkillImportAuditPath(rootDir, id);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(audit, null, 2) + '\n', 'utf-8');
    } catch (err: any) {
      console.warn(`[Skills] Failed to write import audit for ${id}: ${err?.message || err}`);
    }
  }

  private getHistoryRoot(): string {
    return path.join(this.skillsDir, '.history');
  }

  private getLedgerPath(): string {
    return path.join(this.getHistoryRoot(), 'skill-change-ledger.jsonl');
  }

  private snapshotSkill(skill: Skill | null, rootDir: string, reason: string, extraRelPaths: string[] = []): string | undefined {
    try {
      if (!fs.existsSync(rootDir)) return undefined;
      const skillId = sanitizeSkillId(skill?.id || path.basename(rootDir));
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotDir = path.join(this.getHistoryRoot(), skillId, `${stamp}-${sanitizeSkillId(reason)}`);
      fs.mkdirSync(snapshotDir, { recursive: true });
      const rels = Array.from(new Set([
        'SKILL.md',
        'skill.md',
        'skill.json',
        skill?.entrypoint,
        skill?.manifestPath ? path.relative(rootDir, skill.manifestPath).replace(/\\/g, '/') : undefined,
        skill?.overlayPath ? path.relative(rootDir, skill.overlayPath).replace(/\\/g, '/') : undefined,
        ...extraRelPaths,
      ].filter(Boolean) as string[]));

      const copied: string[] = [];
      for (const rel of rels) {
        const abs = path.isAbsolute(rel) ? rel : resolveSkillRelativePath(rootDir, rel);
        if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
        const outName = path.isAbsolute(rel)
          ? path.join('__external', path.basename(abs))
          : rel;
        const target = path.join(snapshotDir, outName);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(abs, target);
        copied.push(outName.replace(/\\/g, '/'));
      }
      fs.writeFileSync(path.join(snapshotDir, 'snapshot.json'), JSON.stringify({
        skillId,
        reason,
        createdAt: new Date().toISOString(),
        rootDir,
        copied,
        hash: hashSkillDirectory(rootDir),
      }, null, 2) + '\n', 'utf-8');
      return snapshotDir;
    } catch (err: any) {
      console.warn(`[Skills] Snapshot failed: ${err?.message || err}`);
      return undefined;
    }
  }

  private recordSkillChange(skillId: string, input: {
    beforeHash: string;
    afterHash: string;
    changedPaths: string[];
    snapshotDir?: string;
    metadata?: SkillChangeMetadata;
  }): void {
    try {
      const entry: SkillChangeLedgerEntry = {
        timestamp: new Date().toISOString(),
        skillId: sanitizeSkillId(skillId),
        changeType: sanitizeLedgerToken(input.metadata?.changeType || 'skill_update'),
        evidence: normalizeEvidence(input.metadata?.evidence),
        beforeHash: input.beforeHash || '',
        afterHash: input.afterHash || '',
        appliedBy: String(input.metadata?.appliedBy || 'skill_manager').slice(0, 120),
        status: 'active',
        snapshotDir: input.snapshotDir,
        changedPaths: Array.from(new Set(input.changedPaths.map((p) => String(p || '').replace(/\\/g, '/')).filter(Boolean))).slice(0, 40),
        reason: input.metadata?.reason ? String(input.metadata.reason).slice(0, 1000) : undefined,
      };
      const ledgerPath = this.getLedgerPath();
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.appendFileSync(ledgerPath, JSON.stringify(entry) + '\n', 'utf-8');
    } catch (err: any) {
      console.warn(`[Skills] Ledger write failed: ${err?.message || err}`);
    }
  }

  private writeResourceFile(rootDir: string, relPath: string, content: string): void {
    const safeRel = normalizeSkillRelativePathForWrite(relPath);
    if (!safeRel) throw new Error('Invalid resource path');
    if (!canReadSkillResource(safeRel)) throw new Error(`Resource extension is not allowed for text resource authoring: ${path.extname(safeRel) || '(none)'}`);
    const abs = resolveSkillRelativePath(rootDir, safeRel);
    if (!abs) throw new Error('Resource path escapes the skill folder');
    const bytes = Buffer.byteLength(String(content || ''), 'utf-8');
    if (bytes > 1_000_000) throw new Error('Resource content is too large for V1 authoring (max 1MB)');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, String(content || ''), 'utf-8');
  }

  private upsertNativeManifestResource(skill: Skill, relPath: string, type?: string, description?: string): void {
    const safeRel = normalizeSkillRelativePathForWrite(relPath);
    if (!safeRel) throw new Error('Invalid resource path');
    const manifestPath = path.join(skill.rootDir, 'skill.json');
    const manifest = readJsonObject(manifestPath) || {
      schemaVersion: 'prometheus-skill-bundle-v1',
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version || '1.0.0',
      entrypoint: skill.entrypoint || 'SKILL.md',
      triggers: skill.triggers || [],
      categories: skill.categories || [],
      requiredTools: skill.requiredTools || [],
      permissions: skill.permissions || {},
    };
    const resources = Array.isArray((manifest as any).resources) ? [...(manifest as any).resources] : [];
    const idx = resources.findIndex((r: any) => String(r?.path || '') === safeRel);
    const entry = {
      path: safeRel,
      type: type || inferResourceTypeForWrite(safeRel),
      ...(description ? { description } : {}),
    };
    if (idx >= 0) resources[idx] = { ...resources[idx], ...entry };
    else resources.push(entry);
    (manifest as any).resources = resources;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  }

  private removeNativeManifestResource(skill: Skill, relPath: string): void {
    const manifestPath = path.join(skill.rootDir, 'skill.json');
    const manifest = readJsonObject(manifestPath);
    if (!manifest || !Array.isArray((manifest as any).resources)) return;
    (manifest as any).resources = (manifest as any).resources.filter((r: any) => String(r?.path || '') !== relPath);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  }

  deleteSkill(id: string): boolean {
    const skill = this.get(id);
    if (!skill) return false;
    try {
      fs.rmSync(skill.rootDir, { recursive: true, force: true });
      this.skills.delete(skill.id);
      return true;
    } catch { return false; }
  }

  getCompactList(): string {
    const all = this.getAll();
    if (!all.length) return 'No skills installed.';
    return all.map(s => {
      const status = s.health.state !== 'ready' ? ` [${s.health.state}]` : '';
      const reason = s.health.state !== 'ready' && s.health.reason ? ` Setup: ${s.health.reason}` : '';
      return `${s.id}${status} - ${s.description || '(no description)'}${reason}`;
    }).join('\n');
  }

  buildTurnContext(_messageText: string, optionsOrMaxChars: number | BuildTurnContextOptions = 3000): string {
    const all = this.getAll();
    if (!all.length) return '';
    const excludedSkillIds = typeof optionsOrMaxChars === 'number'
      ? new Set<string>()
      : normalizeSkillIdSet(optionsOrMaxChars?.excludedSkillIds);
    const forcedSkillIds = typeof optionsOrMaxChars === 'number'
      ? []
      : (Array.isArray(optionsOrMaxChars?.forcedSkillIds) ? optionsOrMaxChars.forcedSkillIds : []);
    const selectedSkills = forcedSkillIds
      .map((id) => String(id || '').trim())
      .filter((id) => !excludedSkillIds.has(String(id || '').trim().toLowerCase()))
      .map((id) => this.get(id))
      .filter((skill): skill is Skill => !!skill && skill.health.state !== 'blocked' && skill.status !== 'blocked')
      .slice(0, 3);
    const selectedIds = new Set(selectedSkills.map((skill) => skill.id));
    const executionMode = typeof optionsOrMaxChars === 'number' ? '' : String(optionsOrMaxChars?.executionMode || '');
    // Heartbeat turns never get implicit skill offers (they were 855 bogus offers and 0 reads).
    const allRankedMatches = (executionMode === 'heartbeat' ? [] : rankSkillMatches(all, _messageText, { limit: 12 }))
      .filter((match) => !excludedSkillIds.has(match.id.toLowerCase()));
    const rankedMatches = allRankedMatches
      .filter((match) => !selectedIds.has(match.id));
    const mandatoryMatch = rankedMatches.find((match) => match.confidence === 'high');
    const advisoryMatches = rankedMatches
      .filter((match) => match.id !== mandatoryMatch?.id && match.confidence !== 'low')
      .slice(0, 3);
    const selectedBlock = selectedSkills.length
      ? (
        `\n\n[USER_SELECTED_SKILLS] — inspect relevance before reading\n` +
        `The user explicitly selected these skills. Read only the ones whose description directly fits the current request; selection is not permission to load unrelated playbooks.\n` +
        selectedSkills.map((skill) => `- ${skill.id}${skill.health.state !== 'ready' ? ` [${skill.health.state}: ${skill.health.reason || 'setup required'}]` : ''} - ${skill.description.slice(0, 180) || skill.name}`).join('\n')
      )
      : '';
    const mandatoryBlock = mandatoryMatch
      ? (
        `\n\n[RELEVANT_SKILL] — one high-confidence read\n` +
        `This is the only implicit skill ranked high enough to read before acting. Read it because its full task scope matches—not merely because one word overlapped.\n` +
        `- ${mandatoryMatch.id} [score ${mandatoryMatch.score}; matched: ${[...mandatoryMatch.promptSignalEvidence, ...mandatoryMatch.matchedTriggers, ...mandatoryMatch.matchedDomains].join(', ') || 'explicit name'}] - ${mandatoryMatch.skill.description.slice(0, 180) || mandatoryMatch.skill.name}`
      )
      : '';
    const advisoryBlock = advisoryMatches.length
      ? (
        `\n\n[POSSIBLY_RELEVANT_SKILLS] — suggestions, not required reads\n` +
        `Do not read these automatically. Read at most one only if a concrete part of the request clearly requires its non-obvious procedure. Ignore cross-domain or merely lexical matches.\n` +
        advisoryMatches.map((match) => `- ${match.id} [score ${match.score}] - ${match.skill.description.slice(0, 160) || match.skill.name}`).join('\n')
      )
      : '';

    const legacyContext = (
      `[SKILLS] You have ${all.length} reusable skill playbook${all.length !== 1 ? 's' : ''}. Skills are saved workflow instructions — the canonical how-to for a task. Reading the right skill makes you faster, cheaper in tokens, and correct, instead of re-deriving a workflow from scratch.\n` +
      `THE GOAL: use focused skills for genuinely repeatable workflows; do not create a skill for every task or one-off variation.\n` +
      `For greetings, small talk, quick Q&A, or confirmations: respond directly — do NOT call skill_list.\n` +
      `Use skill_list only when the request is unfamiliar or specialized and no high-confidence match is supplied. Never list or read skills merely because work is multi-step, involves files, or contains a broad word such as code, email, video, browser, or workflow.\n` +
      `When skill context appears, compare each description against the full user request. Read only the single clearly relevant skill; ignore unrelated matches even if their triggers overlap one token.\n` +
      `If a skill declares toolBinding metadata, treat requiredTools/defaultWorkflow as the operating contract (activate missing tool categories first); if it declares preferredAgent/assignedAgents/assignedTeams, consider routing substantial matching work there.\n` +
      `AFTER finishing a workflow: do not create or update a skill automatically. Normal turn evidence is recorded as a candidate; use skill_candidate_submit only when an explicit, evidence-backed candidate needs to be added. Skill mutations require Curator review or a direct user request. (Full skill-tool reference is in the SKILLS tool block.)` +
      selectedBlock + mandatoryBlock + advisoryBlock
    );
    const report = resolveSkillRuntimeRouting({
      skills: all,
      rankedMatches: allRankedMatches,
      message: _messageText,
      forcedSkillIds,
      excludedSkillIds,
    });
    if (typeof optionsOrMaxChars !== 'number' && optionsOrMaxChars.sessionId) {
      recordSkillRoutingReport(optionsOrMaxChars.sessionId, report);
    }
    const deterministicCommandSkills = /^\s*\/visual(?:\s|$)/i.test(_messageText)
      ? selectedSkills.filter((skill) => skill.id === 'interactive-visuals')
      : [];
    const forcedInstructions = deterministicCommandSkills.length
      ? [
          '[USER_SELECTED_SKILL_INSTRUCTIONS]',
          'The user explicitly selected the following skill instructions for this turn. They are already loaded: follow them directly and do not merely mention or rediscover them.',
          ...deterministicCommandSkills.flatMap((skill) => [
            '',
            `## ${skill.id}`,
            String(skill.instructions || '').trim(),
          ]),
          '[/USER_SELECTED_SKILL_INSTRUCTIONS]',
        ].join('\n')
      : '';
    return getSkillRoutingMode() === 'active'
      ? [buildActiveSkillRoutingContext({ report, skills: all, executionMode }), forcedInstructions].filter(Boolean).join('\n\n')
      : legacyContext;
  }

  buildPromptContext(options?: {
    maxCharsPerSkill?: number;
    reassessSkills?: Array<{ id: string; name: string; emoji: string; turnsActive: number }>;
  }): string {
    return this.buildTurnContext('', options?.maxCharsPerSkill ?? 3000);
  }
}

async function stageSkillBundleSource(source: string, tempRoot: string): Promise<string> {
  const githubTree = parseGitHubTreeUrl(source);
  if (githubTree) {
    const zipUrl = `https://codeload.github.com/${githubTree.owner}/${githubTree.repo}/zip/refs/heads/${githubTree.ref}`;
    const response = await fetch(zipUrl);
    if (!response.ok) throw new Error(`GitHub download failed (${response.status} ${response.statusText})`);
    await extractZipBuffer(Buffer.from(await response.arrayBuffer()), tempRoot);
    const extractedRoot = findSingleExtractedRoot(tempRoot);
    const subdir = path.resolve(extractedRoot, githubTree.subpath);
    const root = path.resolve(extractedRoot);
    if (subdir !== root && !subdir.startsWith(root + path.sep)) throw new Error('GitHub tree path escapes repository root');
    if (!fs.existsSync(subdir) || !fs.statSync(subdir).isDirectory()) throw new Error(`GitHub tree path not found: ${githubTree.subpath}`);
    return subdir;
  }

  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`Download failed (${response.status} ${response.statusText})`);
    const arrayBuffer = await response.arrayBuffer();
    const filename = source.split('/').pop()?.split('?')[0] || 'bundle.zip';
    const buffer = Buffer.from(arrayBuffer);
    if (filename.toLowerCase().endsWith('.zip')) return extractZipBuffer(buffer, tempRoot);
    const target = path.join(tempRoot, filename);
    fs.writeFileSync(target, buffer);
    throw new Error('Downloaded source is not a .zip bundle');
  }

  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) throw new Error(`Source not found: ${source}`);
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const target = path.join(tempRoot, path.basename(resolved));
    fs.cpSync(resolved, target, { recursive: true, force: false });
    return target;
  }
  if (stat.isFile() && resolved.toLowerCase().endsWith('.zip')) {
    return extractZipBuffer(fs.readFileSync(resolved), tempRoot);
  }
  throw new Error('Bundle source must be a directory, .zip file, or https URL to a .zip file');
}

async function extractZipBuffer(buffer: Buffer, tempRoot: string): Promise<string> {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const writes: Array<Promise<void>> = [];
  const root = path.resolve(tempRoot);

  zip.forEach((relativePath: string, file: any) => {
    const normalized = relativePath.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.includes('../')) return;
    const target = path.resolve(tempRoot, normalized);
    if (target !== root && !target.startsWith(root + path.sep)) return;
    if (file.dir) {
      fs.mkdirSync(target, { recursive: true });
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writes.push(file.async('nodebuffer').then((content: Buffer) => {
      fs.writeFileSync(target, content);
    }));
  });

  await Promise.all(writes);
  return tempRoot;
}

function findBundleRoots(root: string): string[] {
  const candidates: string[] = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    if (
      fs.existsSync(path.join(current, 'skill.json')) ||
      fs.existsSync(path.join(current, 'SKILL.md')) ||
      fs.existsSync(path.join(current, 'skill.md'))
    ) {
      candidates.push(current);
    }
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('__MACOSX')) stack.push(path.join(current, entry.name));
    }
  }
  return candidates
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .filter((candidate, index, all) => {
      const parent = all.find((other, otherIndex) => otherIndex < index && candidate.startsWith(other + path.sep));
      return !parent;
    });
}

function findSingleExtractedRoot(tempRoot: string): string {
  const dirs = fs.readdirSync(tempRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('__MACOSX'))
    .map((entry) => path.join(tempRoot, entry.name));
  return dirs.length === 1 ? dirs[0] : tempRoot;
}

function parseGitHubTreeUrl(source: string): { owner: string; repo: string; ref: string; subpath: string } | null {
  const match = String(source || '').match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.+)$/i);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/i, ''),
    ref: match[3],
    subpath: match[4].replace(/^\/+/, ''),
  };
}

function classifyImportSource(source: string): string {
  if (parseGitHubTreeUrl(source)) return 'github-tree';
  if (/^https?:\/\//i.test(source)) return source.toLowerCase().split('?')[0].endsWith('.zip') ? 'zip-url' : 'url';
  if (source.toLowerCase().endsWith('.zip')) return 'zip-file';
  return 'directory';
}

function getSkillImportAuditPath(rootDir: string, skillIdOrFolder?: string): string {
  const folderName = sanitizeSkillId(skillIdOrFolder || path.basename(rootDir));
  return path.join(path.dirname(rootDir), '.manifests', `${folderName}.import-audit.json`);
}

// public = ships in the installer; personal = owner-specific; dev = maintainer
// workflows. Only "public" skills are bundled (scripts/prepare-public-build.js).
export type SkillVisibility = 'public' | 'personal' | 'dev';

export function normalizeSkillVisibility(value: unknown): SkillVisibility | undefined {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'public' || text === 'personal' || text === 'dev' ? text : undefined;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function inferResourceTypeForWrite(relPath: string): string {
  const top = String(relPath || '').replace(/\\/g, '/').split('/')[0]?.toLowerCase();
  if (top === 'templates') return 'template';
  if (top === 'schemas') return 'schema';
  if (top === 'examples') return 'example';
  if (top === 'assets') return 'asset';
  if (top === 'prompts' || top === 'prompt-fragments') return 'prompt-fragment';
  if (top === 'data' || top === 'fixtures') return 'data';
  return 'doc';
}

function sanitizeLedgerToken(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'skill_update';
}

function normalizeEvidence(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 20);
  }
  const value = String(raw || '').trim();
  return value ? [value] : [];
}

function inferSkillChangeType(relPath: string): string {
  const normalized = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (normalized.endsWith('skill.md') || normalized.endsWith('skill.md')) return 'instructions_update';
  if (normalized.includes('/examples/') || normalized.startsWith('examples/')) return 'example_update';
  if (normalized.includes('/templates/') || normalized.startsWith('templates/')) return 'template_update';
  if (normalized.includes('/schemas/') || normalized.startsWith('schemas/')) return 'schema_update';
  if (normalized.endsWith('skill.json')) return 'manifest_update';
  return 'resource_update';
}

function hashSkillDirectory(rootDir: string): string {
  try {
    if (!fs.existsSync(rootDir)) return '';
    const files: string[] = [];
    const stack = [rootDir];
    while (stack.length) {
      const current = stack.pop();
      if (!current) continue;
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
        if (rel.startsWith('.history/')) continue;
        if (!canReadSkillResource(rel) && path.basename(rel).toLowerCase() !== 'skill.json') continue;
        files.push(abs);
      }
    }
    const h = crypto.createHash('sha256');
    for (const abs of files.sort()) {
      const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
      h.update(rel);
      h.update('\0');
      h.update(fs.readFileSync(abs));
      h.update('\0');
    }
    return h.digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}
