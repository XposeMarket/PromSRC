import { join } from 'node:path';
import { rankSkillMatches, type SkillsManager } from '../skills-runtime/skills-manager';
import { getSkillOverlayPath, validateSkillTriggers } from '../skills-runtime/skill-package';
import { readProfile } from './profile-commit';
import { digest, type Episode, type Case, type Operation } from './journal';
import type { Original } from './observe';
export interface RoutingDraft {
  id: string;
  before: string;
  after: string;
  beforeTriggers: string[];
  triggers: string[];
  positive: string[];
  negative: string[];
  proof: string;
  manifest: Record<string, unknown>;
  dependencies: string[];
}
function bundle(skill: NonNullable<ReturnType<SkillsManager['get']>>) {
  // Only the plain inert routing subtype. Other resources require separate proof.
  if (skill.manifest.resources?.length || skill.manifest.templates || skill.manifest.entrypoint !== 'SKILL.md')
    throw Error('Needs bundle evaluation');
  return digest([readProfile(skill.filePath), readProfile(join(skill.rootDir, 'skill.json'))]);
}
export function currentRouting(manager: SkillsManager, id: string) {
  const skill = manager.get(id);
  if (!skill) return '';
  return digest([skill.triggers, readProfile(getSkillOverlayPath(skill.rootDir, id)), bundle(skill)]);
}
// The first reviewed example proposes one phrase. Other lineages are never
// used to edit it. They must independently demonstrate transfer, preservation
// and exclusion. Missing proof is not a rejection, nor a 90-day suppression.
export function routeDraft(
  manager: SkillsManager,
  c: Case,
  events: Episode[],
  source: Original,
  prior?: Operation,
): RoutingDraft | undefined {
  const id = c.target!,
    skill = manager.get(id);
  if (
    !skill ||
    !skill.implicitInvocation ||
    skill.triggerPolicy?.present ||
    skill.promptSignals ||
    skill.eligibility.status !== 'ready'
  )
    return;
  const first = events.find((e) => e.id === c.sources[0]);
  if (!first?.labels?.[c.id]) return;
  const training = source(first);
  if (!training) return;
  const remove = first.labels[c.id] === 'irrelevant';
  if (
    !first.receipt ||
    first.receipt.routingUnknown ||
    remove !== first.receipt.offered.includes(id) ||
    (!remove && !first.receipt.read.includes(id))
  )
    return;
  const phrase = training
    .trim()
    .toLowerCase()
    .replace(/[.!]$/, '')
    .replace(/^(?:please |can you |could you )/, '');
  // Never export raw long queries, numeric identifiers, URLs or punctuation.
  if (
    /\b(?:passphrase|secret|password|token|address|private|login|credential|customer|client|key|personal|confidential)\b/.test(
      phrase,
    )
  )
    return;
  if (!/^[a-z]{3,20}(?: [a-z]{3,20}){1,3}$/.test(phrase)) return;
  const base = skill.triggers;
  const next = prior?.previous || (remove ? base.filter((t) => t !== phrase) : [...base, phrase]);
  const validation = validateSkillTriggers(next);
  if (validation.capped.length || validation.rejected.length || !validation.triggers.length) return;
  const triggers = validation.triggers;
  if (digest([...base].sort()) === digest([...triggers].sort())) return;
  const all = manager.getAll(),
    updated = all.map((s) => (s.id === id ? { ...s, triggers, manifest: { ...s.manifest, triggers } } : s));
  const positive: string[] = [],
    negative: string[] = [],
    dependencies: string[] = [];
  const seen = new Set<string>(),
    tasks = new Set<string>();
  let preserved = false,
    transfer = false,
    excluded = false;
  for (const e of events) {
    const label = e.labels?.[c.id];
    if (!label) continue;
    if (!e.receipt || e.receipt.routingUnknown) return;
    const text = source(e);
    if (
      !text ||
      text.length > 500 ||
      e.receipt?.partial ||
      tasks.has(e.task) ||
      seen.has(text.trim().toLowerCase())
    )
      return;
    seen.add(text.trim().toLowerCase());
    tasks.add(e.task);
    dependencies.push(e.id);
    const a = rankSkillMatches(all, text, { limit: 8 }),
      b = rankSkillMatches(updated, text, { limit: 8 });
    const was = a.some((m) => m.id === id && m.confidence !== 'low'),
      is = b.some((m) => m.id === id && m.confidence !== 'low');
    if (prior) {
      if (b[0]?.id === id && b[0].confidence === 'high') positive.push(text);
      else if (!is) negative.push(text);
      continue;
    }
    if (label === 'relevant') {
      if (b[0]?.id !== id || b[0].confidence !== 'high') return;
      positive.push(text);
      if (e !== first) {
        if (was) preserved = true;
        else transfer = true;
      }
    } else {
      if (is) return;
      negative.push(text);
      if (e !== first) {
        if (was) transfer = true;
        else excluded = true;
      }
    }
    if (a[0] && a[0].id !== id && a[0].confidence === 'high' && b[0]?.id !== a[0].id) return;
  }
  if (!prior && (!preserved || !transfer || !excluded)) return;
  if (!positive.length || !negative.length || positive.length > 12 || negative.length > 12) return;
  const before = currentRouting(manager, id);
  if (prior && prior.after !== before) return;
  const { emoji: unused, ...metadata } = skill.manifest as any;
  const manifest = {
    schemaVersion: 'prometheus-skill-bundle-v1',
    entrypoint: 'SKILL.md',
    ...metadata,
    triggers,
    id,
  };
  const after = digest([triggers, JSON.stringify(manifest, null, 2) + '\n', bundle(skill)]);
  return {
    id,
    before,
    after,
    beforeTriggers: base,
    triggers,
    positive,
    negative,
    dependencies,
    manifest,
    proof: digest([
      dependencies,
      positive,
      negative,
      all.map((s) => [s.id, s.triggers, s.promptSignals, s.triggerPolicy, s.implicitInvocation, s.eligibility]),
    ]),
  };
}
