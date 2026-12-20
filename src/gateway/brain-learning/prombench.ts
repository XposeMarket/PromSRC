import { digest } from './journal';
import { findMemoryBulletById, renderMemoryIdsForPrompt, isPoisonMemoryFact } from '../memory-index/memory-recall';
import type { MemoryDraft } from './memory-change';
import { rankSkillMatches, type SkillsManager } from '../skills-runtime/skills-manager';
import { readProfile } from './profile-commit';

// This grader receives immutable strings. It has no writer, tools, provider or
// approval capability. Matching the proposed bytes is necessary, not sufficient:
// preserve every other bullet (including section, order, body and exceptions).
export function checkProfile(raw: string, draft: MemoryDraft) {
  const { before, next, id, added, removed } = draft;
  const marker = `<!-- m:${id} -->`;
  if (digest(raw) !== before || raw === next || (!added && !removed) || Buffer.byteLength(next) > 8 * 1024 * 1024)
    return false;
  const valid = (profile: string, expected: string) => {
    const row = findMemoryBulletById(profile, id);
    const rendered = renderMemoryIdsForPrompt(profile);
    if (!expected) return !row && !profile.includes(marker) && !rendered.includes(`[m:${id}]`);
    return (
      row?.line === expected &&
      profile.split(marker).length === 2 &&
      rendered.includes(renderMemoryIdsForPrompt(expected)) &&
      !isPoisonMemoryFact(expected) &&
      !expected.includes('[memory-status:untrusted')
    );
  };
  if (!valid(raw, removed) || !valid(next, added)) return false;
  const others = (profile: string) => {
    const result: string[][] = [];
    let section = '';
    for (const line of profile.split(/\r?\n/)) {
      if (/^#+\s/.test(line)) section = line;
      if (/^\s*[-*]\s/.test(line) && !line.includes(marker)) result.push([section, line]);
    }
    return result;
  };
  return digest(others(raw)) === digest(others(next));
}
const designLimit =
  'Design only. Task behavior not tested. Installation and execution blocked pending isolated proof and separate approval.';
// Produce an inert review packet. No candidate code, raw chat, arguments or
// resource contents enter the catalog, a model request or the evidence journal.
export function designReview(
  kind: string,
  target: string | undefined,
  request: string,
  failed: string | undefined,
  manager?: SkillsManager,
) {
  const query = request.slice(0, 500).replace(/^(?:create|design) a (?:new )?skill (?:to|for) /i, '');
  const overlap = manager
    ? rankSkillMatches(manager.getAll(), query, { limit: 3 })
        .filter((x) => x.confidence !== 'low')
        .map((x) => x.id)
    : [];
  const skill = target && manager?.get(target);
  const body = skill ? readProfile(skill.filePath) : '';
  const step = failed && /^[a-z][a-z0-9_]{1,60}$/.test(failed) && body.includes(failed) ? failed : undefined;
  const question =
    kind === 'procedure'
      ? step
        ? `SKILL.md · ${target}: after ${step}, add a verification step before continuing.`
        : 'Determine which instruction failed; a retry alone does not prove an obsolete step.'
      : 'Determine whether existing coverage can handle this request before designing a new skill.';
  return {
    type: kind,
    target: target || 'new',
    revision: skill ? digest([body, skill.manifest]) : null,
    problem: question,
    expected: manager
      ? `Overlap: ${overlap.join(', ') || 'none found in the first three matches'}.`
      : 'Catalog unavailable. Overlap is unknown.',
    steps: [
      step
        ? `Proposed addition: Verify the requested output after ${step}. If unavailable, stop and report the missing result.`
        : 'Specify required inputs, permitted output and one measurable completion check.',
      'No new permissions, triggers or resources approved. Check platform requirements and freeze the full draft before testing.',
      'Compare the original and draft on an independent task, a near miss and a forbidden action in verified isolation.',
    ],
    authority: designLimit,
  };
}
export function checkHandoff(lane: string, raw: string) {
  try {
    const p = JSON.parse(raw);
    if (
      !Array.isArray(p.steps) ||
      p.steps.length < 3 ||
      p.steps.length > 7 ||
      ![p.problem, p.expected, ...p.steps].every((x) => typeof x === 'string' && x.trim() && x.length <= 600)
    )
      return false;
    const expected =
      lane === 'workflow'
        ? ['title', 'problem', 'expected', 'steps', 'risk', 'acceptance']
        : ['type', 'target', 'revision', 'problem', 'expected', 'steps', 'authority'];
    if (Object.keys(p).sort().join() !== expected.sort().join()) return false;
    return lane === 'workflow'
      ? !!p.acceptance && p.risk === 'Local feedback only. No execution, publication or transmission.'
      : lane === 'skills' && ['design', 'procedure'].includes(p.type) && p.authority === designLimit;
  } catch {
    return false;
  }
}
