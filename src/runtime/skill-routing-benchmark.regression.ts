import assert from 'assert';
import {
  buildActiveSkillRoutingContext,
  isActionableTaskRequest,
  resolveSkillRuntimeRouting,
  type SkillRoutingSkill,
} from './skill-routing-resolver';
import { rankSkillMatches, type Skill } from '../gateway/skills-runtime/skills-manager';
import { SKILL_ROUTING_BENCHMARK_CASES } from './skill-routing-benchmark.fixtures';

function skill(id: string, name: string, trigger: string, description: string, implicitInvocation = true): Skill {
  return {
    id, name, description, implicitInvocation, instructions: `# ${name}\n\nCOMPLETE-${id}-INSTRUCTIONS\nFollow ${trigger} exactly.\nEND-${id}`,
    triggers: [trigger], categories: [], requiredTools: [], executionEnabled: true, status: 'ready',
    health: { state: 'ready' }, eligibility: { status: 'ready' }, lifecycle: 'active',
    ownership: 'local', kind: 'simple', emoji: '', version: '1.0.0', permissions: {}, resources: [],
    safety: {} as any, filePath: '', rootDir: '', entrypoint: 'SKILL.md', validation: {} as any,
    manifest: {} as any, manifestSource: 'native',
  } as unknown as Skill;
}

const skills: Skill[] = [
  skill('coding-debugger', 'Coding Debugger', 'debug typescript authentication failure', 'Debug TypeScript authentication failures.'),
  skill('faceless-video', 'Faceless Video', 'create faceless explainer video', 'Create a faceless explainer video.'),
  skill('gmail-replies', 'Gmail Replies', 'reply to gmail email', 'Read and reply to Gmail email.'),
  skill('excel-model', 'Excel Model', 'build excel financial model', 'Build an Excel financial model.'),
  skill('mobile-webgl', 'Mobile WebGL', 'fix mobile webgl sprites on iphone', 'Fix mobile WebGL sprites on iPhone.'),
  skill('scheduler-operations', 'Scheduler Operations', 'diagnose scheduled job stuck in cron', 'Diagnose stuck scheduled cron jobs.'),
  skill('browser-smoke', 'Browser Smoke', 'run browser desktop smoke validation', 'Run browser and desktop smoke validation.'),
  skill('market-research', 'Market Research', 'current competitor market research', 'Research current competitors and markets.'),
  skill('ghostwriter', 'Ghostwriter', 'draft social post without publishing', 'Draft social posts without publishing.'),
  skill('document-ingestion', 'Document Ingestion', 'ingest a directory of documents into embeddings', 'Ingest documents into embeddings.'),
  skill('three', 'Three.js', 'build a three js scene', 'Build general Three.js scenes.', false),
];

function resolve(message: string, forcedSkillIds?: string[]) {
  const ranked = rankSkillMatches(skills, message, { limit: 12 });
  return resolveSkillRuntimeRouting({ skills, rankedMatches: ranked, message, forcedSkillIds });
}

for (const text of [
  'Please don’t use $coding-debugger.',
  'Please, don’t use $coding-debugger.',
  'Do not use the $coding-debugger skill.',
  'Do not debug typescript authentication failure in the backend.',
  'Ignore my earlier request to use skill:coding-debugger.',
  'I changed my mind about using $coding-debugger. Stop.',
  'Not asking to use $coding-debugger. Just acknowledge.',
]) {
  const report = resolve(text, ['coding-debugger']);
  assert.deepEqual(report.candidates, [], text);
  assert.equal(report.discoveryRecommended, false, text);
}
for (const text of [
  'Don’t understand how to debug typescript authentication failure in the backend',
  'Never seen anyone debug typescript authentication failure in the backend',
  'Do not hesitate to debug typescript authentication failure in the backend',
]) {
  assert(resolve(text).candidates.some(c => c.id === 'coding-debugger'), text);
}
for (const text of [
  'Do not publish. Use $coding-debugger.', 'Don’t deploy but use $coding-debugger',
  'Do not deploy, use $coding-debugger instead', 'Use $coding-debugger without publishing.',
  'Do not deploy: use $coding-debugger.', 'Do not deploy—use $coding-debugger.',
  'Do not publish (use $coding-debugger here)', 'I changed my mind about deploying so use $coding-debugger',
  'Do not deploy without using $coding-debugger', 'Do not use any skill other than $coding-debugger',
  'I changed my mind about not using $coding-debugger', 'Do not deploy use $coding-debugger',
  'Do not make changes while you review this PR with $coding-debugger',
]) {
  assert(resolve(text).candidates.some(c => c.id === 'coding-debugger'), text);
}

let exact = 0;
const failures: Array<{ id: string; expected: string[]; actual: string[]; discoveryExpected: boolean; discoveryActual: boolean }> = [];
for (const test of SKILL_ROUTING_BENCHMARK_CASES) {
  const report = resolve(test.message);
  const actual = report.candidates.map((item) => item.id).sort();
  const expected = [...test.expectedCandidates].sort();
  const discoveryExpected = test.discoveryRecommended === true;
  if (JSON.stringify(actual) === JSON.stringify(expected) && report.discoveryRecommended === discoveryExpected) exact += 1;
  else failures.push({ id: test.id, expected, actual, discoveryExpected, discoveryActual: report.discoveryRecommended });
}

const explicit = resolve('Use $coding-debugger and skill:gmail-replies for this combined request.');
assert.deepEqual(explicit.candidates.map((item) => item.id).sort(), ['coding-debugger', 'gmail-replies']);
const explicitOnly = resolve('Use Three.js for this scene.');
assert.equal(explicitOnly.candidates[0]?.id, 'three');
const definitional = resolve('What does market research mean?');
assert.equal(definitional.candidates.length, 0);
const unrelatedForced = resolve('Say hello.', ['coding-debugger']);
assert.equal(unrelatedForced.candidates.length, 0);
assert(unrelatedForced.excluded.some((item) => item.id === 'coding-debugger' && item.reason === 'user_selected_but_not_relevant'));
const relevantForced = resolve('debug typescript authentication failure in the backend', ['coding-debugger']);
assert.equal(relevantForced.candidates[0]?.reason, 'user_selected_relevant');
const excludedExplicit = resolveSkillRuntimeRouting({
  skills,
  rankedMatches: rankSkillMatches(skills, 'Use $coding-debugger for this.', { limit: 12 }),
  message: 'Use $coding-debugger for this.',
  excludedSkillIds: ['coding-debugger'],
});
assert.equal(excludedExplicit.candidates.length, 0);

const complete = resolve('debug typescript authentication failure in the backend');
const activeContext = buildActiveSkillRoutingContext({ report: complete, skills: skills as SkillRoutingSkill[] });
assert(activeContext.includes('[MATCHING_SKILLS]'));
assert(activeContext.includes('coding-debugger'));
assert(activeContext.includes('skill_read'));
assert(!activeContext.includes('COMPLETE-coding-debugger-INSTRUCTIONS'));
assert(!activeContext.includes('COMPLETE-gmail-replies-INSTRUCTIONS'));

// Multi-skill reads: the active context must ask for every covering skill, never "only one".
assert(!/single most relevant|Never read every matching|at most one/i.test(activeContext), 'active context must not cap skill reads at one');
// Several covering skills are still read together; reads are tied to need, not a fixed count (2026-11-30 setup diet).
assert(/When several apply, read them together in one parallel batch/i.test(activeContext));
assert(/whose procedure this task actually needs/i.test(activeContext));

// Discovery is for specialized workflows only. Ordinary actionable tasks no longer force
// skill_list + skill_read rounds (16 skill reads over 7 benchmark tasks for gpt-6-luna).
for (const message of [
  'investigate why the gateway restart keeps dropping my mobile session',
  'okay so clean up the old worktrees and test the build',
  'please review this PR and verify the fix works on my phone',
  'can you research the best way to profile node memory leaks',
]) {
  assert.equal(isActionableTaskRequest(message), true, `actionable: ${message}`);
  const report = resolveSkillRuntimeRouting({ skills, rankedMatches: [], message });
  const context = buildActiveSkillRoutingContext({ report, skills: skills as SkillRoutingSkill[] });
  assert(!context.includes('[SKILL_DISCOVERY_REQUIRED]'), `no mandatory discovery: ${message}`);
  if (report.discoveryRecommended) assert(context.includes('[SKILL_DISCOVERY]'));
}
for (const message of ['Build a browser game called Neon Breakout in a single index.html', 'make an svg of a lighthouse at night']) {
  const report = resolveSkillRuntimeRouting({ skills, rankedMatches: [], message });
  assert.equal(report.discoveryRecommended, false, `ordinary build needs no discovery: ${message}`);
  assert(buildActiveSkillRoutingContext({ report, skills: skills as SkillRoutingSkill[] }).includes('No skill is required for this turn'));
}
for (const message of ['hey whats up', 'did you already test it', 'what is a worktree', 'do not publish anything yet', 'thanks for the help', 'is the build done']) {
  assert.equal(isActionableTaskRequest(message), false, `not actionable: ${message}`);
}

const originalMode = process.env.PROMETHEUS_SKILL_ROUTING_MODE;
process.env.PROMETHEUS_SKILL_ROUTING_MODE = 'shadow';
const shadow = resolve('debug typescript authentication failure in the backend');
assert.equal(shadow.mode, 'shadow');
assert.equal(shadow.autoInjectedInstructions, false);
process.env.PROMETHEUS_SKILL_ROUTING_MODE = 'legacy';
const legacy = resolve('debug typescript authentication failure in the backend');
assert.equal(legacy.mode, 'legacy');
assert.equal(legacy.autoInjectedInstructions, false);
if (originalMode === undefined) delete process.env.PROMETHEUS_SKILL_ROUTING_MODE;
else process.env.PROMETHEUS_SKILL_ROUTING_MODE = originalMode;

assert(SKILL_ROUTING_BENCHMARK_CASES.length >= 500);
assert.equal(failures.length, 0, `skill routing failures: ${JSON.stringify(failures.slice(0, 20))}`);
console.log(JSON.stringify({
  cases: SKILL_ROUTING_BENCHMARK_CASES.length,
  exact,
  accuracy: exact / SKILL_ROUTING_BENCHMARK_CASES.length,
  sources: Object.fromEntries(['typed', 'voice', 'collision', 'discovery'].map((source) => [source, SKILL_ROUTING_BENCHMARK_CASES.filter((item) => item.source === source).length])),
  explicitMultiSkillCandidates: explicit.candidates.map((item) => item.id),
  automaticInstructionInjection: false,
  instructionsRequireSkillRead: true,
  failureCount: failures.length,
}, null, 2));
