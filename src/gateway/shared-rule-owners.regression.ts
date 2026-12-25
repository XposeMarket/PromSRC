/**
 * Rules that used to be copied into several files, and the one file that owns each now.
 * A second top-level definition means the next fix would have to be made twice.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { envInt } from '../runtime/env-number';
import { captureTeamStreamEvent, pushTeamProcessEntry, type TeamTurnTracker } from './teams/team-turn-tracker';

const OWNERS: Record<string, string> = {
  envInt: 'runtime/env-number.ts',
  normalizeScheduleSkillIds: 'gateway/scheduling/schedule-normalize.ts',
  setTaskPlanFromDeclaredSteps: 'gateway/tasks/task-run-mirror.ts',
  setTaskPlanFromProgress: 'gateway/tasks/task-run-mirror.ts',
  splitExecutorProviderRef: 'gateway/tasks/executor-provider-ref.ts',
  ACTIVE_TASK_STATUSES: 'gateway/tasks/task-status-groups.ts',
  SETTLED_TASK_STATUSES: 'gateway/tasks/task-status-groups.ts',
  SKILL_TOOL_NAMES: 'gateway/skills-runtime/skill-tool-names.ts',
  SKILL_TRIGGER_STOPWORDS: 'skills/trigger-stopwords.ts',
  stripSkillEmojiFrontmatter: 'gateway/skills-runtime/skill-frontmatter.ts',
  HEARTBEAT_SILENCE_RULE: 'gateway/agents-runtime/subagent-manager.ts',
  XAI_REALTIME_VOICE_IDS: 'gateway/voice/voice-provider-registry.ts',
  CREATIVE_LIBRARY_SECTIONS: 'gateway/creative/custom-registries.ts',
  SNAPSHOT_EXCLUDED_DIRECTORIES: 'workspace-history.ts',
  captureTeamStreamEvent: 'gateway/teams/team-turn-tracker.ts',
  persistTeamRuntimeCheckpoint: 'gateway/teams/team-turn-tracker.ts',
  parseTeamProviderModel: 'gateway/teams/team-turn-tracker.ts',
};

const srcRoot = path.join(__dirname, '..');
const found = new Map<string, string[]>(Object.keys(OWNERS).map((name) => [name, []]));
const walk = (dir: string): void => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { walk(file); continue; }
    if (!entry.name.endsWith('.ts') || entry.name.includes('.regression.')) continue;
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/^(?:export )?(?:async )?(?:function|const) (\w+)/gm)) {
      found.get(match[1])?.push(path.relative(srcRoot, file).replace(/\\/g, '/'));
    }
  }
};
walk(srcRoot);
for (const [name, owner] of Object.entries(OWNERS)) assert.deepEqual(found.get(name), [owner], `${name} has one owner`);

process.env.PROM_TEST_ENV_INT = '12.9';
assert.equal(envInt('PROM_TEST_ENV_INT', 5, 1, 100), 12, 'floors');
assert.equal(envInt('PROM_TEST_ENV_INT', 5, 1, 10), 10, 'clamps high');
assert.equal(envInt('PROM_TEST_ENV_INT', 5, 20, 100), 20, 'clamps low');
process.env.PROM_TEST_ENV_INT = 'abc';
assert.equal(envInt('PROM_TEST_ENV_INT', 5, 20, 100), 5, 'an unreadable value keeps the fallback as given');
delete process.env.PROM_TEST_ENV_INT;

const tracker: TeamTurnTracker = {
  streamId: 's', startedAt: 0, stepCount: 0, thinking: '', replyText: '', processEntries: [], liveTraceEntries: [], traceSeq: 0, visibleReasoningSummary: '',
};
captureTeamStreamEvent(tracker, 'token', { text: 'Hel' });
captureTeamStreamEvent(tracker, 'token', { text: 'lo' });
captureTeamStreamEvent(tracker, 'thinking_delta', { thinking: 'private' });
captureTeamStreamEvent(tracker, 'thinking', { thinking: 'hidden' });
captureTeamStreamEvent(tracker, 'agent_thought', { text: 'shown', visibility: 'user' });
captureTeamStreamEvent(tracker, 'tool_call', { action: 'read_file', args: { path: 'a.ts' } });
captureTeamStreamEvent(tracker, 'tool_result', { action: 'read_file', error: true, result: 'missing' });
pushTeamProcessEntry(tracker, 'info', '   ');
assert.equal(tracker.replyText, 'Hello');
assert.equal(tracker.stepCount, 1);
assert.equal(tracker.thinking, 'private\n\nhidden\n\nshown');
assert.equal(tracker.visibleReasoningSummary, 'shown', 'only user-visible thoughts reach the summary');
assert.deepEqual(tracker.processEntries.map((entry) => [entry.type, entry.content]), [
  ['think', 'shown'], ['tool', 'read_file {"path":"a.ts"}'], ['error', 'read_file => missing'],
]);
console.log(`shared-rule-owners: ${Object.keys(OWNERS).length} rules have one owner`);
