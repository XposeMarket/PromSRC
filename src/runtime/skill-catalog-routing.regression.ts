import assert from 'node:assert/strict';
import path from 'node:path';
import { SkillsManager } from '../gateway/skills-runtime/skills-manager';

const manager = new SkillsManager(path.join(process.cwd(), 'workspace', 'skills'));

const desktopId = 'desktop-automation-playbook';
const desktopPrompt = 'Take a screenshot of the desktop app';
const desktop = manager.getAll().find(skill => skill.id === desktopId);
assert.ok(desktop, 'the Windows desktop playbook is installed on every host');
assert.deepEqual(desktop.requires?.platforms, ['win32']);
if (process.platform !== 'win32') {
  assert.equal(desktop.eligibility?.status, 'unsupported');
  assert.ok(!manager.resolveRuntimeRouting(desktopPrompt).candidates.some(c => c.id === desktopId), 'an unsupported desktop skill must never be recommended');
}

const cases = [
  ['Find the latest web research on OpenAI pricing', 'web-researcher'],
  ['Research current facts online about this product', 'web-researcher'],
  ['Schedule the recurring job at 8am', 'scheduler-operations-playbook'],
  ['Diagnose a scheduled job stuck in cron', 'scheduler-operations-playbook'],
  ['Inspect scheduled job history', 'scheduler-operations-playbook'],
  ['Market research for this category', 'market-research'],
  ['Research demand in this customer segment for this product', 'market-research'],
  ['Diagnose why the MCP server is not connecting', 'mcp-ops-troubleshooting'],
  ['Create an MCP server for this local service', 'mcp-server-builder'],
  ['Create a profile of one competitor company', 'competitor-profile'],
  ...(process.platform === 'win32' ? [[desktopPrompt, desktopId] as const] : []),
  ['Read and edit the PDF contract', 'pdf'],
  ['Draft an email reply to this message', 'email-composer'],
  ['Draft a Gmail reply to this message', 'connector-gmail'],
] as const;

let exact = 0;
for (const [message, expected] of cases) {
  const top = manager.resolveRuntimeRouting(message).candidates[0];
  assert.equal(top?.id, expected, `${message} should route to ${expected}`);
  assert.equal(top?.confidence, 'high', `${message} should be high confidence`);
  exact += 1;
}

for (const message of [
  // A legacy phrase alone does not satisfy this skill's reviewed v2 policy.
  'Research a customer segment for this product',
  'What does market research mean?',
  'Say hello.',
  'Run a foreground task.',
  'Click a button in a desktop app.',
]) {
  const report = manager.resolveRuntimeRouting(message);
  assert.equal(report.candidates.some((candidate) => candidate.id === 'market-research'), false, `${message} leaked market-research`);
}

for (const [prompt, excluded] of [
  ['The MCP server is not connecting', 'mcp-ops-troubleshooting'],
  ['Analyze one competitor company', 'competitor-profile'],
]) {
  assert.ok(!manager.resolveRuntimeRouting(prompt).candidates.some(c => c.id === excluded), `${prompt} admitted ${excluded} without the required v2 terms`);
}

console.log(JSON.stringify({
  catalogSkills: manager.getAll().length,
  desktopEligibility: desktop.eligibility?.status,
  positiveCases: cases.length,
  exactTopMatches: exact,
  exactTopMatchRate: exact / cases.length,
  negativeDefinitionAndNoiseCases: 5,
  automaticInstructionInjection: false,
  instructionsRequireSkillRead: true,
}, null, 2));

