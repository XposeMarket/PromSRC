import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { scrubContextText } from '../../runtime/context-receipt';
import { rankSkillMatches, type SkillChangeLedgerEntry, type SkillsManager } from './skills-manager';
import { MAX_SKILL_TRIGGERS, validateSkillTriggers, validateSkillPromptSignals } from './skill-package';
import { scanSkillText, type SkillSafetyScan } from './skill-safety';
import { getSkillRoutingEvidence } from '../learning/turn-recorder';
import { replaySkillPromotion, type SkillReplayReport } from './skill-promotion';
import { resolveRoutingOriginal } from './routing-original';

export interface RoutingOriginal { request: string; contextHash: string; context?: string }
export type RoutingOriginalResolver = (sessionId: string, requestHash: string) => RoutingOriginal | null;

/** Rotating round-robin across skill/term buckets; usage never affects eligibility. */
export function sampleRoutingOffers(workspacePath: string, now = new Date()) {
  const evidence = getSkillRoutingEvidence(workspacePath, { days: 90, limit: 10000 });
  const buckets = new Map<string, Array<{ turnId: string; requestHash: string; sessionId: string; skillId: string; term: string }>>();
  for (const turn of evidence) {
    if (!turn.routingMatched) continue;
    for (const offer of turn.offered) {
      if (turn.reviews.some(r => r.skillId === offer.id && r.relevance !== 'unknown')) continue;
      for (const term of offer.terms.length ? offer.terms : ['(scope match)']) {
        const key = `${offer.id}:${term}`;
        const rows = buckets.get(key) || [];
        rows.push({ turnId: turn.turnId, requestHash: turn.requestHash, sessionId: turn.sessionId, skillId: offer.id, term });
        buckets.set(key, rows);
      }
    }
  }
  const keys = [...buckets.keys()].sort();
  const statePath = path.join(workspacePath, 'Brain', 'learning', 'routing-review-cursor.json');
  let last = '';
  try { last = JSON.parse(fs.readFileSync(statePath, 'utf8')).last || ''; } catch {}
  const after = keys.findIndex(k => k > last);
  const start = after < 0 ? 0 : after;
  const samples = keys.slice(start).concat(keys.slice(0, start)).slice(0, 3).map(key => {
    const rows = buckets.get(key)!;
    return rows[Math.floor(now.getTime() / 86400000) % rows.length];
  });
  if (samples.length) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ last: `${samples[samples.length - 1].skillId}:${samples[samples.length - 1].term}` }));
  }
  return { samples, scan: evidence.scan, coverage: 'Bounded rotating sample; partial scans cannot establish complete coverage.' };
}

/** Native reviewer supplies a concrete patch; only verified original examples can authorize a pending proposal. */
export function proposeRoutingTrigger(workspacePath: string, skillsManager: SkillsManager, input: {
  skillId: string; manifest: Record<string, unknown>; positiveTurnIds: string[]; negativeTurnIds: string[];
}, resolveOriginal: RoutingOriginalResolver): SkillCuratorSuggestion {
  const skill = skillsManager.get(input.skillId);
  if (!skill) throw new Error('Unknown target skill');
  if (!input.manifest || Object.keys(input.manifest).some(k => !['triggers', 'promptSignals'].includes(k))) throw new Error('Only trigger metadata is allowed');
  if (!input.positiveTurnIds?.length || !input.negativeTurnIds?.length || input.positiveTurnIds.length > 12 || input.negativeTurnIds.length > 12) throw new Error('Bounded positive AND negative original examples required');
  const source = getSkillRoutingEvidence(workspacePath, { days: 90, limit: 10000, skillId: skill.id });
  if (source.scan.partial) throw new Error('Incomplete evidence; retain unknown');
  const evidence: string[] = [];
  const prompts = (ids: string[], relevance: 'relevant' | 'irrelevant') => ids.map(id => {
    const turn = source.find(t => t.turnId === id);
    if (!turn || !turn.routingMatched || !turn.reviews.some(r => r.skillId === skill.id && r.relevance === relevance && r.nativeReviewed === true)) throw new Error('Native reviewed original examples required');
    const original = resolveOriginal(turn.sessionId, turn.requestHash);
    if (!original || !/^[a-f0-9]{64}$/.test(original.contextHash) || !turn.reviews.some(r => r.skillId === skill.id && r.contextHash === original.contextHash) || crypto.createHash('sha256').update(original.request.trim()).digest('hex') !== turn.requestHash) throw new Error('Original request unavailable or hash mismatch; retain unknown');
    evidence.push(`turn=${id} requestHash=${turn.requestHash} contextHash=${original.contextHash} relevance=${relevance}`);
    return original.request;
  });
  const knownPositiveIds = source.filter(t => t.reviews.some(r => r.skillId === skill.id && r.relevance === 'relevant' && r.nativeReviewed)).map(t => t.turnId);
  const allPositiveIds = [...new Set([...input.positiveTurnIds, ...knownPositiveIds])];
  if (allPositiveIds.length > 12) throw new Error('Positive coverage exceeds bounded budget; defer proposal rather than silently discard coverage');
  const positivePrompts = prompts(allPositiveIds, 'relevant');
  const negativePrompts = prompts(input.negativeTurnIds, 'irrelevant');
  if (new Set(negativePrompts).size < 3) throw new Error('Three distinct irrelevant originals required');
  const signalValidation = input.manifest.promptSignals === undefined ? null : validateSkillPromptSignals(input.manifest.promptSignals);
  if (signalValidation && (signalValidation.rejected.length || !signalValidation.signals)) throw new Error('Invalid promptSignals');
  const manifest = { triggers: skill.triggers, promptSignals: skill.promptSignals, ...input.manifest, ...(signalValidation ? { promptSignals: signalValidation.signals } : {}) };
  const candidate = { ...skill, manifest: { ...skill.manifest, ...manifest }, triggers: manifest.triggers as string[] || skill.triggers, promptSignals: manifest.promptSignals as typeof skill.promptSignals };
  if (input.manifest.triggers !== undefined && (!Array.isArray(input.manifest.triggers) || (validateSkillTriggers(input.manifest.triggers).rejected.length || validateSkillTriggers(input.manifest.triggers).capped.length))) throw new Error('Invalid trigger metadata');
  const skills = skillsManager.getAll().map(s => s.id === skill.id ? candidate : s);
  const positive = positivePrompts.map(prompt => { const top = rankSkillMatches(skills, prompt, { limit: 1 })[0]; return { prompt, passed: top?.id === skill.id && top.confidence === 'high', topSkill: top?.id, confidence: top?.confidence }; });
  const negative = negativePrompts.map(prompt => { const target = rankSkillMatches(skills, prompt, { limit: 100 }).find(s => s.id === skill.id); return { prompt, passed: !target || target.confidence === 'low', confidence: target?.confidence }; });
  if (positive.some(p => !p.passed) || negative.some(p => !p.passed)) throw new Error('Trigger regression failed; valid positives must survive and negatives must not route');
  const now = new Date().toISOString();
  const semanticKey = `routing-tested:${skill.id}:${crypto.createHash('sha256').update(JSON.stringify(input.manifest)).digest('hex')}`;
  const suggestion: SkillCuratorSuggestion = {
    id: `routing_patch_${crypto.createHash('sha256').update(semanticKey).digest('hex').slice(0, 24)}`, semanticKey,
    createdAt: now, updatedAt: now, status: 'pending', skillId: skill.id, title: `Tested stricter routing for ${skill.id}`,
    reason: 'Concrete trigger patch passed verified positive and negative original-request regressions.', lessonType: 'trigger_patch',
    approvePreview: 'Apply this tested metadata overlay through the existing curator; no instructions change.',
    autoApplyEligible: false, autoDecisionReason: 'Explicit approval required.', evidence, risk: 'medium',
    previousManifest: { triggers: skill.triggers, promptSignals: skill.promptSignals },
    change: { kind: 'manifest_overlay', manifest }, scan: scanSkillText(JSON.stringify(manifest)),
    triggerEvaluation: { passed: true, positive, negative, errors: [] },
  };
  if (suggestion.scan.verdict === 'critical') throw new Error('Unsafe proposed metadata');
  // Evaluate originals in memory; persist only privacy-scrubbed prompt text.
  suggestion.triggerEvaluation!.positive = positive.map(p => ({ ...p, prompt: scrubContextText(p.prompt) }));
  suggestion.triggerEvaluation!.negative = negative.map(p => ({ ...p, prompt: scrubContextText(p.prompt) }));
  writeJsonArray(suggestionsPath(workspacePath), mergeSuggestions(listSkillCuratorSuggestions(workspacePath), [suggestion]));
  return suggestion;
}


/** Only reviewed repeated irrelevant requests qualify. Never uses non-read as evidence. */
export function buildRoutingReviewSuggestions(workspacePath: string): SkillCuratorSuggestion[] {
  const groups = new Map<string, { skillId: string; term: string; examples: Map<string, string> }>();
  const source = getSkillRoutingEvidence(workspacePath, { days: 90, limit: 10000, relevance: 'irrelevant' });
  if (source.scan.partial) return []; // Defer trigger judgments when evidence is incomplete.
  for (const turn of source) {
    if (!turn.routingMatched) continue;
    for (const offered of turn.offered) {
      const review = turn.reviews.find(r => r.skillId === offered.id && r.relevance === 'irrelevant');
      if (!review) continue;
      for (const term of offered.terms) {
        const key = `${offered.id}\u0000${term}`;
        const group = groups.get(key) || { skillId: offered.id, term, examples: new Map<string, string>() };
        group.examples.set(turn.requestHash, `turn=${turn.turnId} requestHash=${turn.requestHash} trigger=${term} request=${turn.requestExcerpt} review=${review.reason}`);
        groups.set(key, group);
      }
    }
  }
  return [...groups.values()].filter(g => g.examples.size >= 3).map(g => {
    const semanticKey = `routing-strictness:${g.skillId}:${g.term}`;
    const recommendation = `Make trigger "${g.term}" stricter: require the skill's specific task/domain in combination, add near-miss negative prompts from these reviewed examples, and A/B test positive coverage before approving any change. Do not drop a trigger based on non-read usage.`;
    const now = new Date().toISOString();
    return { id: `routing_review_${crypto.createHash('sha256').update(semanticKey).digest('hex').slice(0, 24)}`, semanticKey,
      createdAt: now, updatedAt: now, status: 'pending', skillId: g.skillId, title: `Review overbroad trigger: ${g.term}`,
      reason: `${g.examples.size} distinct original request hashes explicitly reviewed irrelevant. ${recommendation}`,
      lessonType: 'trigger_patch', learnedBehavior: recommendation, approvePreview: recommendation,
      autoApplyEligible: false, autoDecisionReason: 'Confirmed routing evidence is review-only; no automatic skill mutation.',
      evidence: [...g.examples.values()].slice(0, 8), risk: 'medium', change: { kind: 'review_only', content: recommendation }, scan: scanSkillText(recommendation),
    } as SkillCuratorSuggestion;
  });
}


/** Queue unknown samples for a background reviewer, never classify usage as relevance. */
export function buildUnreviewedRoutingSuggestions(workspacePath: string): SkillCuratorSuggestion[] {
  const groups = new Map<string, { skillId: string; term: string; examples: Map<string, string> }>();
  const source = getSkillRoutingEvidence(workspacePath, { days: 30, limit: 10000, relevance: 'unknown' });
  if (source.scan.partial) return [];
  for (const turn of source) {
    if (!turn.routingMatched) continue;
    for (const offered of turn.offered) {
      if (turn.reviews.some(r => r.skillId === offered.id && r.relevance !== 'unknown')) continue;
      // Read/unread is usage, not relevance: both remain eligible for review.
      for (const term of offered.terms) {
        const key = `${offered.id}\u0000${term}`;
        const group = groups.get(key) || { skillId: offered.id, term, examples: new Map<string, string>() };
        group.examples.set(turn.requestHash, `UNKNOWN relevance; offered usage is not relevance; turn=${turn.turnId} requestHash=${turn.requestHash} trigger=${term} request=${turn.requestExcerpt}`);
        groups.set(key, group);
      }
    }
  }
  return [...groups.values()].filter(g => g.examples.size >= 3).slice(0, 100).map(g => {
    const semanticKey = `routing-unknown-review:${g.skillId}:${g.term}`;
    const recommendation = `Background reviewer: inspect original request context and skill scope for these unknown samples. Submit relevant/irrelevant/unknown feedback with reviewerSource=agent, reviewerId, reason and reviewedEvidence. Repeated unread usage only requests review; it is NOT irrelevant evidence and does NOT justify trigger strictness changes.`;
    const now = new Date().toISOString();
    return { id: `routing_unknown_${crypto.createHash('sha256').update(semanticKey).digest('hex').slice(0, 24)}`, semanticKey,
      createdAt: now, updatedAt: now, status: 'pending', skillId: g.skillId, title: `Review UNKNOWN routing relevance: ${g.term}`,
      reason: recommendation, autoApplyEligible: false, autoDecisionReason: 'Unknown relevance requires a judge; usage is only a proxy.',
      evidence: [...g.examples.values()].slice(0, 8), risk: 'low', change: { kind: 'review_only', content: recommendation }, scan: scanSkillText(recommendation),
    } as SkillCuratorSuggestion;
  });
}


export type SkillCuratorMode = 'dry-run' | 'pending' | 'auto-safe';
export type SkillCuratorSuggestionStatus = 'pending' | 'applied' | 'rejected' | 'rejected_by_replay' | 'quarantined' | 'expired' | 'suppressed';
export type SkillCuratorLessonType =
  | 'recovery'
  | 'style_pattern'
  | 'component_recipe'
  | 'workflow_recipe'
  | 'trigger_patch'
  | 'instruction_patch';

export interface SkillCuratorSuggestion {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: SkillCuratorSuggestionStatus;
  skillId: string;
  title: string;
  reason: string;
  lessonType?: SkillCuratorLessonType;
  futureTrigger?: string;
  learnedBehavior?: string;
  whyUseful?: string;
  approvePreview?: string;
  qualityScore?: number;
  autoApplyEligible?: boolean;
  autoDecisionReason?: string;
  evidence: string[];
  risk: 'low' | 'medium' | 'high';
  change: {
    kind: 'write_resource' | 'manifest_overlay' | 'review_only';
    path?: string;
    content?: string;
    manifest?: Record<string, unknown>;
  };
  scan: SkillSafetyScan;
  previousManifest?: Record<string, unknown>;
  appliedAt?: string;
  rejectedAt?: string;
  rejectedFingerprint?: string;
  semanticKey?: string;
  expiresAt?: string;
  suppressedUntil?: string;
  duplicateOf?: string;
  replayEvaluation?: SkillReplayReport;
  triggerEvaluation?: {
    passed: boolean;
    positive: Array<{ prompt: string; passed: boolean; topSkill?: string; confidence?: string }>;
    negative: Array<{ prompt: string; passed: boolean; topSkill?: string; confidence?: string }>;
    errors: string[];
  };
}

export interface SkillCuratorRunResult {
  mode: SkillCuratorMode;
  runId: string;
  startedAt: string;
  reportPath: string;
  suggestions: SkillCuratorSuggestion[];
  auditedChanges: SkillCuratorAuditedChange[];
  applied: string[];
  quarantined: string[];
}

export interface SkillCuratorAuditedChange {
  id: string;
  timestamp: string;
  skillId: string;
  changeType: string;
  appliedBy: string;
  risk: 'low' | 'medium' | 'high';
  verdict: 'accepted' | 'needs_review';
  reviewReason: string;
  changedPaths: string[];
  evidence: string[];
  reason?: string;
}

export interface SkillCuratorActivityItem {
  id: string;
  timestamp: string;
  source: 'ledger' | 'gardener';
  status: 'applied' | 'observed';
  skillId?: string;
  title: string;
  summary: string;
  changeType?: string;
  appliedBy?: string;
  risk?: 'low' | 'medium' | 'high';
  changedPaths: string[];
  evidence: string[];
  reason?: string;
  requestExcerpt?: string;
  finalResponseExcerpt?: string;
  suggestedAction?: string;
  toolSequence?: string[];
}

type CandidateRow = {
  id?: string;
  timestamp?: string;
  date?: string;
  sessionId?: string;
  type?: string;
  confidence?: string;
  risk?: string;
  skillId?: string;
  reason?: string;
  suggestedAction?: string;
  requestExcerpt?: string;
  finalResponseExcerpt?: string;
  toolSequence?: string[];
  userCorrectionHints?: string[];
  errors?: Array<{ tool?: string; args?: string; result?: string }>;
  touchedPaths?: string[];
  outcomeHints?: string[];
  evidence?: string[];
  corroboratingSessionIds?: string[];
  signalProvenance?: string[];
  submittedBy?: string;
  triggerPositivePrompts?: string[];
  triggerNegativePrompts?: string[];
  proposedTrigger?: string;
  businessContext?: unknown;
};

function curatorDir(workspacePath: string): string {
  return path.join(workspacePath, 'Brain', 'skill-curator');
}

function suggestionsPath(workspacePath: string): string {
  return path.join(curatorDir(workspacePath), 'suggestions.json');
}

function ensureCuratorDirs(workspacePath: string): void {
  for (const rel of ['runs', 'reports']) {
    fs.mkdirSync(path.join(curatorDir(workspacePath), rel), { recursive: true });
  }
}

function readJsonArray<T>(filePath: string): T[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function writeJsonArray<T>(filePath: string, rows: T[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, filePath);
}

function readJsonl<T>(filePath: string): T[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    return fs.readFileSync(filePath, 'utf-8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line) as T; } catch { return null; }
      })
      .filter((row): row is T => !!row);
  } catch {
    return [];
  }
}

function recentCandidateRows(workspacePath: string, days = 14): CandidateRow[] {
  const root = path.join(workspacePath, 'Brain', 'skill-gardener');
  if (!fs.existsSync(root)) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows: CandidateRow[] = [];
  for (const day of fs.readdirSync(root)) {
    const dir = path.join(root, day);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    const dayTs = Date.parse(`${day}T00:00:00`);
    if (Number.isFinite(dayTs) && dayTs < cutoff) continue;
    rows.push(...readJsonl<CandidateRow>(path.join(dir, 'live-candidates.jsonl')));
  }
  return rows.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}

function recentSkillChangeRows(skillsManager: SkillsManager, days = 2, limit = 250): SkillChangeLedgerEntry[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return skillsManager.listChangeLedger(undefined, limit)
    .filter((row) => {
      const ts = Date.parse(String(row.timestamp || ''));
      return Number.isFinite(ts) && ts >= cutoff;
    })
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}

function auditSkillChange(row: SkillChangeLedgerEntry): SkillCuratorAuditedChange {
  const changedPaths = Array.isArray(row.changedPaths) ? row.changedPaths.map(String) : [];
  const evidence = Array.isArray(row.evidence) ? row.evidence.map(String) : [];
  const changeText = `${row.changeType || ''} ${row.reason || ''}`;
  const appliedBy = String(row.appliedBy || 'unknown');
  let risk: 'low' | 'medium' | 'high' = 'low';
  let verdict: 'accepted' | 'needs_review' = 'accepted';
  let reviewReason = 'Additive, evidence-backed skill change recorded for the daily audit.';

  const touchesEntrypoint = changedPaths.some((item) => /^SKILL\.md$/i.test(item) || /(^|\/)SKILL\.md$/i.test(item));
  const touchesManifestOnly = changedPaths.length > 0 && changedPaths.every((item) => item.includes('../.manifests/') || item === 'skill.json');
  const destructive = /\b(delete|archive|deprecat|remove|rewrite|replace|overwrite|merge)\b/i.test(changeText);
  const createsSkill = /\bskill_created|import|create_bundle\b/i.test(String(row.changeType || ''));
  const noEvidence = evidence.length === 0;

  if (destructive || createsSkill) {
    risk = 'high';
    verdict = 'needs_review';
    reviewReason = destructive
      ? 'Destructive or lifecycle-changing skill edit should be reviewed before it is trusted as self-improvement.'
      : 'New skill creation should be reviewed for real trigger value, scope, and overlap with existing skills.';
  } else if (touchesEntrypoint && !touchesManifestOnly) {
    risk = 'high';
    verdict = 'needs_review';
    reviewReason = 'Entrypoint instruction edits can change agent behavior broadly and need human or critic review.';
  } else if (noEvidence && !/^skill_curator$/i.test(appliedBy)) {
    risk = 'medium';
    verdict = 'needs_review';
    reviewReason = 'Skill change has no evidence links, so the curator should verify the reason before treating it as trusted.';
  } else if (/^(Prom|skill_manager|skill_create_bundle)$/i.test(appliedBy)) {
    risk = 'medium';
    verdict = 'needs_review';
    reviewReason = 'Direct Prometheus/manual skill mutation should be checked by the daily curator audit.';
  } else if (/manifest|trigger/i.test(String(row.changeType || '')) && touchesManifestOnly) {
    reviewReason = 'Manifest or trigger-only change recorded; low-risk as long as it matches the evidence.';
  } else if (/resource|known_issue|guardrail|example|instructions/i.test(String(row.changeType || ''))) {
    reviewReason = 'Additive resource-style skill change recorded; low-risk because it preserves the skill body and cites evidence.';
  }

  return {
    id: suggestionId({
      audit: true,
      timestamp: row.timestamp,
      skillId: row.skillId,
      changeType: row.changeType,
      afterHash: row.afterHash,
      changedPaths,
    }),
    timestamp: row.timestamp,
    skillId: row.skillId,
    changeType: row.changeType,
    appliedBy,
    risk,
    verdict,
    reviewReason,
    changedPaths,
    evidence,
    reason: row.reason,
  };
}

function isBrainAppliedBy(value: string): boolean {
  return /^(brain_|skill_curator$|curator$|gardener$|thought$|dream$)/i.test(String(value || '').trim());
}

function activityRisk(value: unknown): 'low' | 'medium' | 'high' | undefined {
  const risk = String(value || '').toLowerCase();
  if (risk === 'low' || risk === 'medium' || risk === 'high') return risk;
  return undefined;
}

function buildLedgerActivity(row: SkillChangeLedgerEntry): SkillCuratorActivityItem {
  const changedPaths = Array.isArray(row.changedPaths) ? row.changedPaths.map(String).filter(Boolean) : [];
  const evidence = Array.isArray(row.evidence) ? row.evidence.map(String).filter(Boolean) : [];
  const appliedBy = String(row.appliedBy || 'skill_manager');
  const changeType = String(row.changeType || 'skill_update');
  const title = `${row.skillId || 'unknown skill'} ${changeType.replace(/[_-]+/g, ' ')}`;
  const summary = row.reason
    || (isBrainAppliedBy(appliedBy)
      ? 'Brain applied a skill update from observed Thought/Dream evidence.'
      : 'Skill change recorded in the maintenance ledger.');
  return {
    id: suggestionId({
      activity: 'ledger',
      timestamp: row.timestamp,
      skillId: row.skillId,
      changeType: row.changeType,
      afterHash: row.afterHash,
      changedPaths,
    }),
    timestamp: row.timestamp,
    source: 'ledger',
    status: 'applied',
    skillId: row.skillId,
    title,
    summary,
    changeType,
    appliedBy,
    changedPaths,
    evidence,
    reason: row.reason,
  };
}

function buildGardenerActivity(row: CandidateRow): SkillCuratorActivityItem {
  const skillId = String(row.skillId || '').trim() || undefined;
  const type = String(row.type || 'observation');
  const title = skillId
    ? `${skillId} ${type.replace(/[_-]+/g, ' ')}`
    : `Gardener ${type.replace(/[_-]+/g, ' ')}`;
  const summary = String(row.suggestedAction || row.reason || row.requestExcerpt || 'Thought/Gardener captured a reusable skill signal.').trim();
  return {
    id: suggestionId({
      activity: 'gardener',
      id: row.id,
      timestamp: row.timestamp || row.date,
      skillId,
      type,
      suggestedAction: row.suggestedAction,
    }),
    timestamp: String(row.timestamp || row.date || ''),
    source: 'gardener',
    status: 'observed',
    skillId,
    title,
    summary,
    changeType: type,
    risk: activityRisk(row.risk),
    changedPaths: Array.isArray(row.touchedPaths) ? row.touchedPaths.map(String).filter(Boolean) : [],
    evidence: Array.isArray(row.evidence) ? row.evidence.map(String).filter(Boolean) : [],
    reason: row.reason,
    requestExcerpt: row.requestExcerpt,
    finalResponseExcerpt: row.finalResponseExcerpt,
    suggestedAction: row.suggestedAction,
    toolSequence: Array.isArray(row.toolSequence) ? row.toolSequence.map(String).filter(Boolean) : [],
  };
}

function buildSkillChangeAuditSuggestion(audit: SkillCuratorAuditedChange): SkillCuratorSuggestion | null {
  if (audit.verdict !== 'needs_review') return null;
  const now = new Date().toISOString();
  const title = `Review skill change: ${audit.skillId} ${audit.changeType}`;
  const changed = audit.changedPaths.length ? audit.changedPaths.join(', ') : '(no changed paths recorded)';
  const content = [
    `# Daily Skill Change Audit`,
    '',
    `Skill: ${audit.skillId}`,
    `Change type: ${audit.changeType}`,
    `Applied by: ${audit.appliedBy}`,
    `Timestamp: ${audit.timestamp}`,
    `Risk: ${audit.risk}`,
    '',
    '## Why Review',
    audit.reviewReason,
    '',
    '## Changed Paths',
    ...audit.changedPaths.map((item) => `- ${item}`),
    '',
    '## Evidence',
    ...(audit.evidence.length ? audit.evidence.map((item) => `- ${item}`) : ['- (none recorded)']),
    '',
    '## Reason',
    audit.reason || '(none recorded)',
    '',
  ].join('\n');
  const scan = scanSkillText(content, 'daily-skill-change-audit.md');
  return {
    id: audit.id,
    createdAt: now,
    updatedAt: now,
    status: scan.verdict === 'critical' ? 'quarantined' : 'pending',
    skillId: audit.skillId,
    title,
    reason: `${audit.reviewReason} Changed paths: ${changed}.`,
    lessonType: 'instruction_patch',
    futureTrigger: 'Use during the daily self-improvement audit whenever Prometheus, Thought, Dream, or tooling changed skills directly.',
    learnedBehavior: 'Review the actual skill mutation ledger before trusting the day\'s self-improvement as good memory.',
    whyUseful: 'Keeps Prometheus self-editing honest by checking normal chat, Thought, Dream, curator, and manual skill changes in one daily pass.',
    approvePreview: 'Approve marks this daily skill-change audit as accepted. It does not mutate skill files.',
    qualityScore: 80,
    autoApplyEligible: false,
    autoDecisionReason: 'Review-only ledger audit items are never auto-applied.',
    evidence: Array.from(new Set([
      'workspace/skills/.history/skill-change-ledger.jsonl',
      ...audit.evidence,
    ])).slice(0, 10),
    risk: audit.risk,
    change: { kind: 'review_only', content },
    scan,
  };
}

function suggestionId(seed: unknown): string {
  return `sc_${crypto.createHash('sha256').update(JSON.stringify(seed)).digest('hex').slice(0, 16)}`;
}

function safeDateKey(raw?: string): string {
  const ts = Date.parse(String(raw || ''));
  const d = Number.isFinite(ts) ? new Date(ts) : new Date();
  return d.toISOString().slice(0, 10);
}

function cleanSnippet(raw: unknown, max = 280): string {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function slugify(raw: unknown, fallback = 'lesson'): string {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[`'"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  return slug || fallback;
}

function hasFailureSignal(row: CandidateRow): boolean {
  return !!(row.errors && row.errors.length)
    || row.type === 'update_existing_skill'
    || (Array.isArray(row.outcomeHints) && row.outcomeHints.some((hint) => /error|failed|blocked/i.test(String(hint))));
}

function hasPositiveReusableSignal(row: CandidateRow): boolean {
  const text = String(row.requestExcerpt || '');
  return (Array.isArray(row.userCorrectionHints) && row.userCorrectionHints.includes('explicit_reusable_instruction'))
    || /\b(next time|from now on|always|prefer|remember to|keep this style)\b/i.test(text);
}

function hasValidatedRepeatedSignal(row: CandidateRow): boolean {
  const provenance = new Set((row.signalProvenance || []).map(String));
  return provenance.has('validation')
    && provenance.has('repeated_session')
    && (row.corroboratingSessionIds || []).length > 0;
}

function hasRepeatedSessionEvidence(row: CandidateRow): boolean {
  return new Set([
    ...(row.corroboratingSessionIds || []).map(String),
    ...[row.sessionId].filter(Boolean).map(String),
  ]).size >= 2;
}

function isCreativeVideoSignal(row: CandidateRow): boolean {
  const text = `${row.requestExcerpt || ''}\n${(row.toolSequence || []).join(' ')}`;
  return /\b(hyperframes|html motion|creative|promo|video|mp4|scene|animation|3d|canvas|export)\b/i.test(text);
}

function isExportArtifactRecovery(row: CandidateRow): boolean {
  const errorText = (row.errors || []).map((item) => String(item.result || '')).join('\n');
  return /failed to fetch/i.test(errorText) && /\b(mp4|file .* exists|does exist|nonzero|snapshot|quality report)\b/i.test(errorText);
}

function isPatchRecovery(row: CandidateRow): boolean {
  const errors = row.errors || [];
  return errors.some((err) => /\b(text not found|patch context|context drift)\b/i.test(String(err.result || '')));
}

function chooseLessonSkill(row: CandidateRow, skillsManager: SkillsManager, fallbackSkillId: string): string {
  if (isExportArtifactRecovery(row) && skillsManager.get('prometheus-creative-mode')) return 'prometheus-creative-mode';
  if (isPatchRecovery(row) && skillsManager.get('file-surgery')) return 'file-surgery';
  return fallbackSkillId;
}

function errorSignature(row: CandidateRow): string {
  const errors = Array.isArray(row.errors) ? row.errors : [];
  const preferred = errors.find((err) => /find_replace/i.test(String(err.tool || '')) || /\b(text not found|patch context|context drift)\b/i.test(String(err.result || '')));
  const first = preferred || errors.find((err) => err && (err.tool || err.result));
  if (isExportArtifactRecovery(row)) {
    return 'Creative export reported `Failed to fetch`, but the output artifact appeared to exist.';
  }
  if (first) {
    const tool = cleanSnippet(first.tool || 'tool', 80);
    const result = cleanSnippet(first.result || '', 180);
    return result ? `${tool} failed: ${result}` : `${tool} failed during the workflow.`;
  }
  return 'The workflow hit an observed tool error, blocker, or rework signal.';
}

function recoveryBehavior(row: CandidateRow): string {
  if (isExportArtifactRecovery(row)) {
    return 'Before treating the export as failed, verify the artifact path, file size, timeline snapshots, and quality report; if those pass, report it as an export transport/status issue.';
  }
  if (isPatchRecovery(row)) {
    return 'After patch/context drift, re-read the exact surrounding lines, make the patch smaller, and run the narrowest syntax or validation check before continuing.';
  }
  return '';
}

function positiveStyleBehavior(row: CandidateRow): string {
  return cleanSnippet(row.requestExcerpt || row.suggestedAction || row.reason, 360)
    || 'Capture only the reusable style constraint the user explicitly requested.';
}

function observedEvidence(row: CandidateRow): string[] {
  const dateKey = safeDateKey(row.timestamp);
  const out = Array.isArray(row.evidence) && row.evidence.length
    ? row.evidence.map(String)
    : [`Brain/skill-gardener/${dateKey}/live-candidates.jsonl`];
  return Array.from(new Set(out)).slice(0, 8);
}

function buildLessonContent(params: {
  title: string;
  futureTrigger: string;
  learnedBehavior: string;
  whyUseful: string;
  recoverySteps?: string[];
  avoid?: string[];
}): string {
  return [
    `# ${params.title}`,
    '',
    '## Future Trigger',
    params.futureTrigger,
    '',
    '## Learned Behavior',
    params.learnedBehavior,
    '',
    '## Why This Helps',
    params.whyUseful,
    '',
    ...(params.recoverySteps && params.recoverySteps.length ? [
      '## Recovery Steps',
      ...params.recoverySteps.map((step, idx) => `${idx + 1}. ${step}`),
      '',
    ] : []),
    ...(params.avoid && params.avoid.length ? [
      '## Avoid',
      ...params.avoid.map((step) => `- ${step}`),
      '',
    ] : []),
  ].join('\n');
}

function buildResourceSuggestion(row: CandidateRow, skillsManager: SkillsManager): SkillCuratorSuggestion | null {
  const sourceSkillId = String(row.skillId || '').trim();
  if (!sourceSkillId) return null;
  const skillId = chooseLessonSkill(row, skillsManager, sourceSkillId);
  let lessonType: SkillCuratorLessonType | null = null;
  let title = '';
  let pathName = '';
  let futureTrigger = '';
  let learnedBehavior = '';
  let whyUseful = '';
  let recoverySteps: string[] | undefined;
  let avoid: string[] | undefined;
  let risk: 'low' | 'medium' | 'high' = row.risk === 'high' ? 'high' : row.risk === 'medium' ? 'medium' : 'low';
  let qualityScore = 0;
  let autoApplyEligible = false;
  let autoDecisionReason = '';

  if (hasFailureSignal(row)) {
    if (!hasPositiveReusableSignal(row) && !hasRepeatedSessionEvidence(row)) return null;
    const behavior = recoveryBehavior(row);
    if (!behavior) return null;
    lessonType = 'recovery';
    const signature = errorSignature(row);
    title = signature.includes('Failed to fetch')
      ? 'Creative export: Failed to fetch but artifact exists'
      : `Recovery note: ${cleanSnippet(signature, 90)}`;
    futureTrigger = signature.includes('Failed to fetch')
      ? 'Use this when Creative/HyperFrames export reports `Failed to fetch` after rendering.'
      : `Use this when ${skillId} hits this failure pattern: ${signature}`;
    learnedBehavior = behavior;
    whyUseful = 'Prevents Prometheus from rerendering, abandoning a valid result, or wandering into unrelated fixes when a known recovery path exists.';
    recoverySteps = signature.includes('Failed to fetch')
      ? [
        'Check whether the exported MP4 path exists.',
        'Check that the file size is nonzero.',
        'Render timeline snapshots or inspect frames to confirm the clip changed over time.',
        'Run or inspect the quality report for fatal layout/export issues.',
        'If those pass, treat the message as a transport/status reporting issue, not a failed render.',
      ]
      : undefined;
    avoid = signature.includes('Failed to fetch')
      ? ['Do not discard or rerender a valid export solely because the API response said `Failed to fetch`.']
      : ['Do not save raw tool logs as the lesson; save the recovery behavior that should change the next run.'];
    pathName = `references/recovery/${slugify(title)}.md`;
    qualityScore = 86;
    autoApplyEligible = false;
    autoDecisionReason = 'Behavioral resource changes require explicit review during the curator freeze.';
  } else if (hasPositiveReusableSignal(row) && isCreativeVideoSignal(row)) {
    lessonType = 'style_pattern';
    title = `Creative style pattern: ${skillId}`;
    futureTrigger = 'Use this when the user asks for a similar creative/video output or explicitly says to keep this style.';
    learnedBehavior = positiveStyleBehavior(row);
    whyUseful = 'Preserves a user-approved creative direction as reusable style guidance instead of saving a raw transcript.';
    pathName = `references/styles/${slugify(skillId)}.md`;
    qualityScore = 72;
    autoApplyEligible = false;
    autoDecisionReason = 'Style resources require explicit review and user-origin evidence.';
  } else if (hasPositiveReusableSignal(row) || hasValidatedRepeatedSignal(row)) {
    lessonType = 'workflow_recipe';
    title = `Reusable workflow recipe: ${skillId}`;
    futureTrigger = 'Use this when the user asks for this same operating pattern again or explicitly asks Prometheus to remember the workflow.';
    learnedBehavior = cleanSnippet(row.suggestedAction || row.reason, 360)
      || 'Repeat the user-approved operating pattern using the specific constraints that made the prior run successful.';
    whyUseful = 'Captures a user-approved behavior change without preserving noisy tool-by-tool transcript details.';
    pathName = `references/workflows/${slugify(skillId)}.md`;
    qualityScore = 68;
    autoApplyEligible = false;
    autoDecisionReason = 'Workflow resources require explicit review.';
  } else {
    return null;
  }

  const evidence = observedEvidence(row);
  const content = buildLessonContent({
    title,
    futureTrigger,
    learnedBehavior,
    whyUseful,
    recoverySteps,
    avoid,
  });
  const scan = scanSkillText(content, pathName);
  const now = new Date().toISOString();
  return {
    id: suggestionId({ skillId, lessonType, futureTrigger, learnedBehavior }),
    createdAt: now,
    updatedAt: now,
    status: scan.verdict === 'critical' ? 'quarantined' : 'pending',
    skillId,
    title: `Add ${lessonType.replace(/_/g, ' ')} to ${skillId}`,
    reason: cleanSnippet(row.reason || whyUseful, 500),
    lessonType,
    futureTrigger,
    learnedBehavior,
    whyUseful,
    approvePreview: `Approve will merge this lesson into canonical resource ${pathName} in ${skillId}.`,
    qualityScore,
    autoApplyEligible,
    autoDecisionReason,
    evidence,
    risk,
    change: {
      kind: 'write_resource',
      path: pathName,
      content,
    },
    scan,
  };
}
function buildTriggerSuggestion(row: CandidateRow, skillsManager: SkillsManager): SkillCuratorSuggestion | null {
  const skillId = String(row.skillId || '').trim();
  if (!skillId) return null;
  const skill = skillsManager.get(skillId);
  if (!skill) return null;
  const phrase = String(row.proposedTrigger || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!phrase) return null;
  const now = new Date().toISOString();
  const positivePrompts = (row.triggerPositivePrompts || []).map(String).filter(Boolean).slice(0, 12);
  const negativePrompts = (row.triggerNegativePrompts || []).map(String).filter(Boolean).slice(0, 12);
  const triggerValidation = validateSkillTriggers([phrase]);
  const errors: string[] = [];
  if (triggerValidation.rejected.length || triggerValidation.triggers.length !== 1) errors.push('Proposed trigger is generic, too short, or invalid.');
  if (!positivePrompts.length || !negativePrompts.length) errors.push('Positive and negative prompt sets are required.');
  if (skill.implicitInvocation === false) errors.push('Target skill has implicitInvocation=false; trigger activation would have no effect.');
  if (skill.triggers.length >= MAX_SKILL_TRIGGERS) errors.push(`Target skill already has the maximum ${MAX_SKILL_TRIGGERS} active triggers; replace a weaker trigger instead of appending.`);

  const triggers = Array.from(new Set([...(skill.triggers || []), phrase]));
  const candidateSkill = { ...skill, triggers };
  const evaluationSkills = skillsManager.getAll().map((item) => item.id === skill.id ? candidateSkill : item);
  const positive = positivePrompts.map((prompt) => {
    const top = rankSkillMatches(evaluationSkills, prompt, { limit: 1 })[0];
    return { prompt, passed: top?.id === skillId && top.confidence === 'high', topSkill: top?.id, confidence: top?.confidence };
  });
  const negative = negativePrompts.map((prompt) => {
    const matches = rankSkillMatches(evaluationSkills, prompt, { limit: 6 });
    const target = matches.find((match) => match.id === skillId);
    return { prompt, passed: !target || target.confidence === 'low', topSkill: matches[0]?.id, confidence: target?.confidence };
  });
  if (positive.some((item) => !item.passed)) errors.push('One or more positive prompts did not rank the target skill first with high confidence.');
  if (negative.some((item) => !item.passed)) errors.push('One or more negative prompts still routed or suggested the target skill.');
  const passed = errors.length === 0;
  const manifest = { ...skill.manifest, triggers };
  const scan = scanSkillText(JSON.stringify(manifest, null, 2), 'skill.json overlay');
  return {
    id: suggestionId({ skillId, type: 'add_trigger', phrase }),
    createdAt: now,
    updatedAt: now,
    status: scan.verdict === 'critical' ? 'quarantined' : passed ? 'pending' : 'rejected',
    skillId,
    title: `Add trigger to ${skillId}`,
    reason: passed ? 'Trigger passed target-skill ranking and negative collision tests.' : `Trigger activation rejected: ${errors.join(' ')}`,
    lessonType: 'trigger_patch',
    futureTrigger: `When a user asks for work matching "${phrase}" and no skill is selected.`,
    learnedBehavior: `Add "${phrase}" as a trigger so Prometheus routes to ${skillId} earlier.`,
    whyUseful: 'Improves skill discovery without changing skill instructions or workflow behavior.',
    approvePreview: `Approve will update ${skillId}'s trigger metadata.`,
    qualityScore: passed ? 82 : 20,
    autoApplyEligible: false,
    autoDecisionReason: passed
      ? 'Trigger passed deterministic positive/negative evaluations but still requires explicit review.'
      : 'Rejected and suppressed because trigger evaluation failed.',
    evidence: Array.isArray(row.evidence) && row.evidence.length ? row.evidence.map(String) : [],
    risk: 'low',
    change: { kind: 'manifest_overlay', manifest },
    scan,
    rejectedAt: passed ? undefined : now,
    suppressedUntil: passed ? undefined : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    triggerEvaluation: { passed, positive, negative, errors },
  };
}

export function curatorContentFingerprint(item: SkillCuratorSuggestion): string {
  // Ignore candidate ids, dates and evidence references: repeated observations are
  // not a new lesson. Normalize formatting, but retain the proposed behavior.
  const content = normalizeSemanticText([item.skillId, item.lessonType, item.futureTrigger,
    item.learnedBehavior, item.change.kind, item.change.path, item.change.content,
    JSON.stringify(item.change.manifest || {})].join('|'));
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function mergeSuggestions(existing: SkillCuratorSuggestion[], incoming: SkillCuratorSuggestion[]): SkillCuratorSuggestion[] {
  const now = Date.now();
  const suppressionMs = 90 * 24 * 60 * 60 * 1000;
  const expiryMs = 45 * 24 * 60 * 60 * 1000;
  const semanticKeyFor = (item: SkillCuratorSuggestion): string => item.semanticKey || normalizeSemanticText([
    item.skillId,
    item.lessonType,
    item.futureTrigger,
    item.learnedBehavior,
    item.change.kind,
    item.change.path,
  ].join('|'));
  const enrich = (item: SkillCuratorSuggestion): SkillCuratorSuggestion => {
    const created = Date.parse(String(item.createdAt || ''));
    const semanticKey = semanticKeyFor(item);
    const expiresAt = item.expiresAt || new Date((Number.isFinite(created) ? created : now) + expiryMs).toISOString();
    let status = item.status;
    if ((status === 'pending' || status === 'quarantined') && Date.parse(expiresAt) <= now) status = 'expired';
    return {
      ...item,
      status,
      semanticKey,
      expiresAt,
      suppressedUntil: item.status === 'rejected' && !item.suppressedUntil
        ? new Date((Date.parse(String(item.rejectedAt || item.updatedAt || '')) || now) + suppressionMs).toISOString()
        : item.suppressedUntil,
    };
  };
  const priority: Record<SkillCuratorSuggestionStatus, number> = {
    applied: 6,
    rejected: 5,
    rejected_by_replay: 5,
    pending: 4,
    quarantined: 3,
    suppressed: 2,
    expired: 1,
  };
  const bySemantic = new Map<string, SkillCuratorSuggestion>();
  const duplicates: SkillCuratorSuggestion[] = [];
  for (const raw of existing.map(enrich)) {
    const key = raw.semanticKey || semanticKeyFor(raw);
    const old = bySemantic.get(key);
    if (!old) {
      bySemantic.set(key, raw);
      continue;
    }
    const keep = priority[raw.status] > priority[old.status]
      || (priority[raw.status] === priority[old.status] && raw.updatedAt > old.updatedAt)
      ? raw
      : old;
    const suppress = keep === raw ? old : raw;
    bySemantic.set(key, keep);
    duplicates.push({
      ...suppress,
      status: 'suppressed',
      duplicateOf: keep.id,
      suppressedUntil: new Date(now + suppressionMs).toISOString(),
      autoDecisionReason: `Suppressed semantic duplicate of ${keep.id}.`,
    });
  }

  const rejectionRecords = existing.map(enrich).filter((item) => item.status === 'rejected' || item.status === 'rejected_by_replay' || item.status === 'suppressed');
  for (const raw of incoming.map(enrich)) {
    const rejected = rejectionRecords.find((item) => (item.status === 'rejected' || item.status === 'rejected_by_replay' || item.status === 'suppressed')
      && Date.parse(String(item.suppressedUntil || '')) > now
      && ((item.rejectedFingerprint || curatorContentFingerprint(item)) === curatorContentFingerprint(raw)));
    if (rejected) continue;
    const key = raw.semanticKey || semanticKeyFor(raw);
    const old = bySemantic.get(key);
    if (!old) {
      bySemantic.set(key, raw);
      continue;
    }
    const suppressionActive = (old.status === 'rejected' || old.status === 'rejected_by_replay' || old.status === 'suppressed')
      && Date.parse(String(old.suppressedUntil || '')) > now
      && (old.rejectedFingerprint || curatorContentFingerprint(old)) === curatorContentFingerprint(raw);
    if (old.status === 'applied' || suppressionActive) continue;
    if (old.status === 'expired' || old.status === 'suppressed' || old.status === 'rejected') {
      bySemantic.set(key, { ...raw, id: old.id, createdAt: raw.createdAt, semanticKey: key });
      continue;
    }
    bySemantic.set(key, {
      ...old,
      ...raw,
      id: old.id,
      createdAt: old.createdAt,
      status: old.status,
      semanticKey: key,
      evidence: Array.from(new Set([...(old.evidence || []), ...(raw.evidence || [])])),
    });
  }
  return [...bySemantic.values(), ...duplicates]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function dedupeIncomingSuggestions(incoming: SkillCuratorSuggestion[]): SkillCuratorSuggestion[] {
  const byId = new Map<string, SkillCuratorSuggestion>();
  const riskRank: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 };
  for (const item of incoming) {
    const old = byId.get(item.id);
    if (!old) {
      byId.set(item.id, item);
      continue;
    }
    const chosen = (riskRank[item.risk] < riskRank[old.risk] || (item.qualityScore || 0) > (old.qualityScore || 0))
      ? item
      : old;
    byId.set(item.id, {
      ...chosen,
      evidence: Array.from(new Set([...old.evidence, ...item.evidence])),
      autoApplyEligible: old.autoApplyEligible || item.autoApplyEligible,
      autoDecisionReason: chosen.autoDecisionReason || old.autoDecisionReason || item.autoDecisionReason,
    });
  }
  return Array.from(byId.values());
}

export function listSkillCuratorSuggestions(workspacePath: string): SkillCuratorSuggestion[] {
  return readJsonArray<SkillCuratorSuggestion>(suggestionsPath(workspacePath));
}

export function getSkillCuratorStatus(workspacePath: string, options: {
  limit?: number; cursor?: number; statusFilter?: string; skillId?: string; includeContent?: boolean;
} = {}): Record<string, unknown> {
  const all = listSkillCuratorSuggestions(workspacePath);
  const counts = Object.fromEntries(['pending', 'applied', 'rejected', 'rejected_by_replay', 'quarantined', 'expired', 'suppressed']
    .map((status) => [status, all.filter((item) => item.status === status).length]));
  const statusFilter = String(options.statusFilter || '').trim().toLowerCase();
  const skillId = String(options.skillId || '').trim().toLowerCase();
  const filtered = all
    .filter((item) => statusFilter ? item.status === statusFilter : item.status === 'pending' || item.status === 'quarantined')
    .filter((item) => !skillId || String(item.skillId || '').toLowerCase() === skillId)
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''));
  const cursor = Math.max(0, Math.floor(Number(options.cursor) || 0));
  const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit) || 5)));
  const page = filtered.slice(cursor, cursor + limit);
  const recent = options.includeContent === true ? page : page.map((item) => ({
    id: item.id, status: item.status, skillId: item.skillId, title: item.title,
    risk: item.risk, qualityScore: item.qualityScore, createdAt: item.createdAt, updatedAt: item.updatedAt,
  }));
  return {
    totalCount: all.length,
    pendingCount: counts.pending || 0,
    appliedCount: counts.applied || 0,
    rejectedCount: (counts.rejected || 0) + (counts.rejected_by_replay || 0),
    quarantinedCount: counts.quarantined || 0,
    expiredCount: counts.expired || 0,
    suppressedCount: counts.suppressed || 0,
    matchedCount: filtered.length,
    cursor,
    nextCursor: cursor + page.length < filtered.length ? cursor + page.length : null,
    includeContent: options.includeContent === true,
    recent,
  };
}

function normalizeSemanticText(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function candidateClusterKey(row: CandidateRow): string {
  return [
    String(row.type || ''),
    String(row.skillId || ''),
    normalizeSemanticText(row.suggestedAction || row.reason),
  ].join('|');
}

function clusterCandidateRows(rows: CandidateRow[]): CandidateRow[] {
  const clusters = new Map<string, CandidateRow>();
  for (const row of rows) {
    const key = candidateClusterKey(row);
    const old = clusters.get(key);
    if (!old) {
      clusters.set(key, { ...row });
      continue;
    }
    const newer = String(row.timestamp || '').localeCompare(String(old.timestamp || '')) > 0 ? row : old;
    const older = newer === row ? old : row;
    clusters.set(key, {
      ...older,
      ...newer,
      evidence: Array.from(new Set([...(older.evidence || []), ...(newer.evidence || [])])),
      corroboratingSessionIds: Array.from(new Set([
        ...(older.corroboratingSessionIds || []),
        ...(newer.corroboratingSessionIds || []),
        ...[older.sessionId, newer.sessionId].filter(Boolean).map(String),
      ])),
      signalProvenance: Array.from(new Set([...(older.signalProvenance || []), ...(newer.signalProvenance || [])])),
    });
  }
  return Array.from(clusters.values());
}

function buildNewSkillReviewSuggestion(row: CandidateRow, skillsManager: SkillsManager): SkillCuratorSuggestion {
  const now = new Date().toISOString();
  const overlaps = skillsManager.findComposerSkillMatches(String(row.requestExcerpt || row.reason || ''), 5);
  const evidence = observedEvidence(row);
  const overlapSummary = overlaps.length ? overlaps.join(', ') : '(no likely overlap found)';
  const content = [
    '# New skill candidate review',
    '',
    `Observed need: ${cleanSnippet(row.reason, 700)}`,
    `Suggested action: ${cleanSnippet(row.suggestedAction, 900)}`,
    `Likely existing-skill overlaps: ${overlapSummary}`,
    `Corroborating sessions: ${(row.corroboratingSessionIds || []).join(', ') || '(none recorded)'}`,
    '',
    'Approval only accepts this candidate for design/proposal work. It does not create a skill.',
    'Before creation, define one focused job, test positive and negative triggers, and explain why the overlaps cannot absorb the workflow.',
    '',
    '## Evidence',
    ...evidence.map((item) => `- ${item}`),
    '',
  ].join('\n');
  const scan = scanSkillText(content, 'new-skill-candidate-review.md');
  return {
    id: suggestionId({
      type: 'new_skill_review',
      reason: normalizeSemanticText(row.reason),
      action: normalizeSemanticText(row.suggestedAction),
      overlaps,
    }),
    createdAt: now,
    updatedAt: now,
    status: scan.verdict === 'critical' ? 'quarantined' : 'pending',
    skillId: String(row.skillId || 'new-skill-candidate'),
    title: 'Review new skill candidate',
    reason: `New skills require overlap analysis and explicit approval. Likely overlaps: ${overlapSummary}.`,
    lessonType: 'instruction_patch',
    futureTrigger: 'Use when repeated validated work has no suitable existing skill.',
    learnedBehavior: 'Do not create a skill until overlap, scope, trigger boundaries, and repeated evidence are reviewed.',
    whyUseful: 'Prevents one-off workflows and overlapping jobs from expanding the active skill catalog.',
    approvePreview: 'Approve marks the candidate ready for a separate skill_evolution proposal; it does not create the skill.',
    qualityScore: 75,
    autoApplyEligible: false,
    autoDecisionReason: 'New skills always require explicit approval.',
    evidence,
    risk: 'high',
    change: { kind: 'review_only', content },
    scan,
  };
}

export function listSkillCuratorActivity(
  workspacePath: string,
  skillsManager: SkillsManager,
  options?: { days?: number; limit?: number },
): SkillCuratorActivityItem[] {
  const days = Math.max(1, Math.floor(Number(options?.days) || 14));
  const limit = Math.max(1, Math.floor(Number(options?.limit) || 160));
  const ledgerLimit = Math.max(limit, 250);
  const ledger = recentSkillChangeRows(skillsManager, days, ledgerLimit)
    .map(buildLedgerActivity);
  const observed = recentCandidateRows(workspacePath, days)
    .filter((row) => row.type !== 'no_action_but_record_episode' || row.confidence !== 'low')
    .map(buildGardenerActivity);

  const byId = new Map<string, SkillCuratorActivityItem>();
  for (const item of [...ledger, ...observed]) {
    if (!item.timestamp) continue;
    byId.set(item.id, item);
  }
  return Array.from(byId.values())
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
    .slice(0, limit);
}

export function rejectSkillCuratorSuggestion(workspacePath: string, id: string): SkillCuratorSuggestion | null {
  const rows = listSkillCuratorSuggestions(workspacePath);
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) return null;
  const now = new Date();
  rows[idx] = {
    ...rows[idx],
    status: 'rejected',
    updatedAt: now.toISOString(),
    rejectedAt: now.toISOString(),
    rejectedFingerprint: curatorContentFingerprint(rows[idx]),
    suppressedUntil: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const fingerprint = rows[idx].rejectedFingerprint;
  for (const row of rows) {
    if (row.id === id || row.status === 'applied') continue;
    if (curatorContentFingerprint(row) !== fingerprint) continue;
    row.status = 'suppressed';
    row.duplicateOf = id;
    row.rejectedFingerprint = fingerprint;
    row.suppressedUntil = rows[idx].suppressedUntil;
    row.updatedAt = now.toISOString();
  }
  writeJsonArray(suggestionsPath(workspacePath), rows);
  return rows[idx];
}

export function restoreSkillCuratorSuggestion(workspacePath: string, id: string): SkillCuratorSuggestion | null {
  const rows = listSkillCuratorSuggestions(workspacePath);
  const item = rows.find((row) => row.id === id);
  if (!item || !['rejected', 'rejected_by_replay', 'suppressed', 'expired'].includes(item.status)) return null;
  item.status = 'pending';
  item.updatedAt = new Date().toISOString();
  item.expiresAt = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).toISOString();
  delete item.rejectedAt;
  delete item.rejectedFingerprint;
  delete item.suppressedUntil;
  for (const duplicate of rows.filter((row) => row.duplicateOf === id)) {
    delete duplicate.suppressedUntil;
    delete duplicate.rejectedFingerprint;
  }
  writeJsonArray(suggestionsPath(workspacePath), rows);
  return item;
}

/** The writer replaces the overlay file: merge ONLY trigger fields into the live manifest.
 * Also strips unrelated fields from legacy routing-tested full-manifest snapshots. */
function routingTriggerOverlay(skillsManager: SkillsManager, skillId: string, snapshot?: Record<string, unknown>): Record<string, unknown> {
  const current = skillsManager.get(skillId);
  if (!current || !snapshot || !Array.isArray(snapshot.triggers)) throw new Error('Missing routing trigger snapshot; re-review before applying');
  return { ...current.manifest, triggers: snapshot.triggers, promptSignals: snapshot.promptSignals || {} };
}

export function rollbackRoutingSuggestion(workspacePath: string, skillsManager: SkillsManager, id: string, negativePrompts: string[]): SkillCuratorSuggestion | null {
  const rows = listSkillCuratorSuggestions(workspacePath);
  const index = rows.findIndex(s => s.id === id);
  if (index < 0) return null;
  const row = rows[index];
  if (row.status !== 'applied' || !row.previousManifest || !row.semanticKey?.startsWith('routing-tested:')) throw new Error('Only applied routing proposals can be rolled back');
  const current = skillsManager.get(row.skillId);
  if (JSON.stringify(current?.triggers) !== JSON.stringify(row.change.manifest?.triggers) || JSON.stringify(current?.promptSignals) !== JSON.stringify(row.change.manifest?.promptSignals)) throw new Error('Skill changed since application; refuse stale rollback');
  if (!Array.isArray(negativePrompts) || !negativePrompts.length || negativePrompts.length > 12 || negativePrompts.some(p => typeof p !== 'string' || p.length > 4000)) throw new Error('Rollback requires bounded baseline negative regression prompts');
  skillsManager.writeManifestOverlay(row.skillId, routingTriggerOverlay(skillsManager, row.skillId, row.previousManifest), { changeType: 'brain_curator_rollback', evidence: row.evidence, appliedBy: 'skill_curator', reason: `Rollback ${id}`, triggerPositivePrompts: row.triggerEvaluation?.positive.map(p => p.prompt), triggerNegativePrompts: negativePrompts });
  rows[index] = { ...row, status: 'rejected', rejectedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeJsonArray(suggestionsPath(workspacePath), rows);
  return rows[index];
}

export function applySkillCuratorSuggestion(workspacePath: string, skillsManager: SkillsManager, id: string): SkillCuratorSuggestion | null {
  return promoteSkillCandidate(workspacePath, skillsManager, id);
}

/** The sole curator promotion path, shared by tools, HTTP and Brain. */
export function promoteSkillCandidate(workspacePath: string, skillsManager: SkillsManager, id: string, resolveOriginal: RoutingOriginalResolver = resolveRoutingOriginal): SkillCuratorSuggestion | null {
  const rows = listSkillCuratorSuggestions(workspacePath);
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) return null;
  const suggestion = rows[idx];
  if (suggestion.status === 'applied') return suggestion;
  if (suggestion.status !== 'pending') throw new Error(`Cannot apply a ${suggestion.status} skill suggestion.`);
  if (suggestion.semanticKey?.startsWith('routing-tested:')) {
    const current = skillsManager.get(suggestion.skillId);
    if (JSON.stringify(current?.triggers) !== JSON.stringify(suggestion.previousManifest?.triggers) || JSON.stringify(current?.promptSignals) !== JSON.stringify(suggestion.previousManifest?.promptSignals)) throw new Error('Skill changed since proposal; re-review before applying');
  }
  if (suggestion.change.kind !== 'review_only') {
    const replay = replaySkillPromotion(workspacePath, skillsManager, suggestion, resolveOriginal);
    suggestion.replayEvaluation = replay;
    // Persist the gate decision BEFORE any mutation, including failures.
    ensureCuratorDirs(workspacePath);
    fs.appendFileSync(path.join(curatorDir(workspacePath), 'promotion-ledger.jsonl'), JSON.stringify({ candidateId: id, skillId: suggestion.skillId, timestamp: replay.checkedAt, decision: replay.passed ? 'authorized_by_replay' : 'rejected_by_replay', replay }) + '\n', 'utf8');
    if (!replay.passed) {
      rows[idx] = { ...suggestion, status: 'rejected_by_replay', updatedAt: replay.checkedAt, rejectedAt: replay.checkedAt, suppressedUntil: new Date(Date.parse(replay.checkedAt) + 90 * 86400000).toISOString(), rejectedFingerprint: curatorContentFingerprint(suggestion), evidence: [...suggestion.evidence, ...replay.errors] };
      writeJsonArray(suggestionsPath(workspacePath), rows);
      return rows[idx];
    }
    writeJsonArray(suggestionsPath(workspacePath), rows);
  }
  if (suggestion.change.kind === 'write_resource') {
    const resourcePath = suggestion.change.path || '';
    const incomingContent = suggestion.change.content || '';
    const existing = skillsManager.readResource(suggestion.skillId, resourcePath, 100_000);
    const existingContent = existing.ok ? existing.content.trim() : '';
    const normalizedExisting = normalizeSemanticText(existingContent);
    const normalizedIncoming = normalizeSemanticText(incomingContent);
    const mergedContent = existingContent && normalizedIncoming && !normalizedExisting.includes(normalizedIncoming)
      ? `${existingContent}\n\n---\n\n${incomingContent.trim()}\n`
      : existingContent || `${incomingContent.trim()}\n`;
    skillsManager.writeResource(suggestion.skillId, resourcePath, mergedContent, {
      type: 'doc',
      description: suggestion.title,
      change: {
        changeType: 'brain_curator_resource',
        evidence: suggestion.evidence,
        appliedBy: 'skill_curator',
        reason: suggestion.learnedBehavior || suggestion.reason,
      },
    });
  } else if (suggestion.change.kind === 'manifest_overlay') {
    skillsManager.writeManifestOverlay(suggestion.skillId, suggestion.semanticKey?.startsWith('routing-tested:')
      ? routingTriggerOverlay(skillsManager, suggestion.skillId, suggestion.change.manifest)
      : suggestion.change.manifest || {}, {
      changeType: 'brain_curator_manifest',
      evidence: suggestion.evidence,
      appliedBy: 'skill_curator',
      reason: suggestion.learnedBehavior || suggestion.reason,
      triggerPositivePrompts: suggestion.triggerEvaluation?.positive.map((item) => item.prompt),
      triggerNegativePrompts: suggestion.triggerEvaluation?.negative.map((item) => item.prompt),
    });
  } else if (suggestion.change.kind === 'review_only') {
    // Review-only audit items intentionally do not mutate skill files.
  }
  rows[idx] = { ...suggestion, status: 'applied', updatedAt: new Date().toISOString(), appliedAt: new Date().toISOString() };
  writeJsonArray(suggestionsPath(workspacePath), rows);
  if (suggestion.change.kind !== 'review_only') fs.appendFileSync(path.join(curatorDir(workspacePath), 'promotion-ledger.jsonl'), JSON.stringify({ candidateId: id, skillId: suggestion.skillId, timestamp: rows[idx].appliedAt, decision: 'applied', replayCheckedAt: suggestion.replayEvaluation?.checkedAt }) + '\n', 'utf8');
  return rows[idx];
}

function canAutoApplySuggestion(suggestion: SkillCuratorSuggestion): boolean {
  // Autonomous behavioral mutation is frozen. A future exact-metadata repair
  // lane can opt in here once it has deterministic before/after validation.
  void suggestion;
  return false;
}

function isWeakLegacySuggestion(suggestion: SkillCuratorSuggestion): boolean {
  if (suggestion.status !== 'pending') return false;
  if (suggestion.lessonType || suggestion.learnedBehavior || suggestion.futureTrigger) return false;
  const content = String(suggestion.change.content || '');
  const reason = String(suggestion.reason || '');
  const title = String(suggestion.title || '');
  if (/Add (workflow example|troubleshooting note) to /i.test(title)) return true;
  const isGenericWorkflow = /workflow example/i.test(title)
    || /helped complete a reusable workflow/i.test(reason)
    || /Business workflow detected/i.test(reason);
  if (!isGenericWorkflow) return false;
  const hasUsefulFailure = /\b(failed|error|blocked|unable|could not|workaround|troubleshooting|recovery)\b/i.test(content);
  const hasReusablePreference = /\b(next time|from now on|always|prefer|keep this style|future trigger|learned behavior)\b/i.test(content);
  return !hasUsefulFailure && !hasReusablePreference;
}

export function runSkillCurator(params: {
  workspacePath: string;
  skillsManager: SkillsManager;
  mode: SkillCuratorMode;
}): SkillCuratorRunResult {
  ensureCuratorDirs(params.workspacePath);
  params.skillsManager.scanSkills();
  const startedAt = new Date().toISOString();
  const runId = `skill_curator_${startedAt.replace(/[:.]/g, '-')}`;
  const rows = recentCandidateRows(params.workspacePath);
  const clusteredRows = clusterCandidateRows(rows.filter((row) => row.type !== 'no_action_but_record_episode'));
  const skillChangeRows = recentSkillChangeRows(params.skillsManager);
  const auditedChanges = skillChangeRows.map(auditSkillChange);
  const auditSuggestions = auditedChanges
    .map(buildSkillChangeAuditSuggestion)
    .filter((item): item is SkillCuratorSuggestion => !!item && (
      item.change.kind === 'review_only' || !!params.skillsManager.get(item.skillId)
    ));
  const incomingRaw = clusteredRows
    .map((row) => row.type === 'create_new_skill_candidate'
      ? buildNewSkillReviewSuggestion(row, params.skillsManager)
      : row.type === 'add_trigger'
        ? buildTriggerSuggestion(row, params.skillsManager)
        : buildResourceSuggestion(row, params.skillsManager))
    .filter((item): item is SkillCuratorSuggestion => !!item && (
      item.change.kind === 'review_only' || !!params.skillsManager.get(item.skillId)
    ));
  const incoming = dedupeIncomingSuggestions([...incomingRaw, ...auditSuggestions,
    ...buildRoutingReviewSuggestions(params.workspacePath).filter(s => !!params.skillsManager.get(s.skillId)),
    ...buildUnreviewedRoutingSuggestions(params.workspacePath).filter(s => !!params.skillsManager.get(s.skillId))]);

  const existing = listSkillCuratorSuggestions(params.workspacePath);
  const merged = mergeSuggestions(existing, incoming);
  const quarantined = incoming.filter((item) => item.status === 'quarantined').map((item) => item.id);
  const applied: string[] = [];
  const autoRejected: string[] = [];
  const now = new Date().toISOString();
  const persisted = merged.map((suggestion) => {
    if (!isWeakLegacySuggestion(suggestion)) return suggestion;
    autoRejected.push(suggestion.id);
    return {
      ...suggestion,
      status: 'rejected' as SkillCuratorSuggestionStatus,
      updatedAt: now,
      rejectedAt: now,
      rejectedFingerprint: curatorContentFingerprint(suggestion),
      suppressedUntil: new Date(Date.parse(now) + 90 * 24 * 60 * 60 * 1000).toISOString(),
      autoDecisionReason: 'Auto-rejected legacy workflow dump: no failure recovery, positive reusable signal, future trigger, or learned behavior.',
    };
  });

  if (params.mode !== 'dry-run') {
    writeJsonArray(suggestionsPath(params.workspacePath), persisted);
  }

  if (params.mode === 'auto-safe') {
    for (const suggestion of persisted) {
      if (!canAutoApplySuggestion(suggestion)) continue;
      try {
        const promoted = applySkillCuratorSuggestion(params.workspacePath, params.skillsManager, suggestion.id);
        if (promoted?.status === 'applied') applied.push(suggestion.id);
      } catch {}
    }
  }

  const reportPath = path.join(curatorDir(params.workspacePath), 'reports', `${runId}.md`);
  const report = [
    `# Skill Curator Run - ${startedAt}`,
    '',
    `Mode: ${params.mode}`,
    `Candidates reviewed: ${rows.length}`,
    `Semantic candidate clusters: ${clusteredRows.length}`,
    `Recent skill changes audited: ${auditedChanges.length}`,
    `Suggestions generated: ${incoming.length}`,
    `Applied: ${applied.length}`,
    `Auto-rejected weak legacy suggestions: ${autoRejected.length}`,
    `Quarantined: ${quarantined.length}`,
    '',
    '## Daily Skill Change Audit',
    ...(auditedChanges.length ? auditedChanges.map((a) => [
      `### ${a.skillId} - ${a.changeType}`,
      `- ID: ${a.id}`,
      `- Timestamp: ${a.timestamp}`,
      `- Applied by: ${a.appliedBy}`,
      `- Verdict: ${a.verdict}`,
      `- Risk: ${a.risk}`,
      `- Review reason: ${a.reviewReason}`,
      `- Changed paths: ${a.changedPaths.join(', ') || '(none)'}`,
      `- Evidence: ${a.evidence.join(', ') || '(none)'}`,
      a.reason ? `- Reason: ${a.reason}` : '',
    ].filter(Boolean).join('\n')) : ['No recent skill changes found.']),
    '',
    '## Suggestions',
    ...(incoming.length ? incoming.map((s) => [
      `### ${s.title}`,
      `- ID: ${s.id}`,
      `- Skill: ${s.skillId}`,
      `- Status: ${s.status}`,
      `- Risk: ${s.risk}`,
      `- Lesson type: ${s.lessonType || '(legacy)'}`,
      `- Learned behavior: ${s.learnedBehavior || '(none)'}`,
      `- Reason: ${s.reason}`,
      `- Auto eligible: ${s.autoApplyEligible ? 'yes' : 'no'}${s.autoDecisionReason ? ` - ${s.autoDecisionReason}` : ''}`,
      `- Evidence: ${s.evidence.join(', ') || '(none)'}`,
      `- Change: ${s.change.kind}${s.change.path ? ` ${s.change.path}` : ''}`,
    ].join('\n')) : ['No new suggestions.']),
    '',
  ].join('\n');
  fs.writeFileSync(reportPath, report, 'utf-8');

  return {
    mode: params.mode,
    runId,
    startedAt,
    reportPath,
    suggestions: incoming,
    auditedChanges,
    applied,
    quarantined,
  };
}

/** Inert routing only. Regrade under the same owner transaction at the writer. */
export function promoteReviewedRouting(manager: SkillsManager, expected: string, operation: string,
  resolve: () => import('../brain-learning/routing').RoutingDraft | undefined, authorized: () => boolean) {
  const { digest } = require('../brain-learning/journal');
  const { currentRouting } = require('../brain-learning/routing');
  if (!authorized()) throw Error('Review invalidated');
  const draft = resolve();
  if (!draft || digest(draft) !== expected || currentRouting(manager, draft.id) !== draft.before || !authorized()) throw Error('Routing evidence changed');
  manager.writeManifestOverlay(draft.id, draft.manifest, {
    changeType: 'brain_curator_routing', appliedBy: 'skill_curator', reason: 'Owner-approved routing change', evidence: [operation],
    triggerPositivePrompts: draft.positive, triggerNegativePrompts: draft.negative,
    verifyOverlay: bytes => bytes === JSON.stringify(draft.manifest, null, 2) + '\n' && authorized() && currentRouting(manager, draft.id) === draft.before,
  });
  if (currentRouting(manager, draft.id) !== draft.after) throw Error('Routing readback mismatch');
}
