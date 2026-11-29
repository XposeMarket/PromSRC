/**
 * Role guards from the 2026-11-29 prompt-architecture follow-up:
 *  - item 5: named agents (subagents, team members, managers, direct subagent
 *    chats) cannot change the main chat model or the heartbeat;
 *  - item 4: team_collab_ops is a member's complete team surface (plan
 *    proposals and room posts included);
 *  - item 6: a timer turn is identified by an explicit flag, never by the
 *    "[Timer fired]" text a user could type.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NON_MAIN_AGENT_WITHHELD_TOOL_NAMES, isNonMainAgentRun, nonMainAgentToolRefusal } from './tool-dispatch-policy';
import { normalizeAgentTeamWrapperTool } from '../agents-runtime/wrapper-normalizers';

// Item 5: refusal matrix.
assert.deepEqual([...NON_MAIN_AGENT_WITHHELD_TOOL_NAMES], ['set_current_model', 'update_heartbeat']);
for (const mode of ['background_agent', 'team_subagent', 'team_manager']) {
  assert.equal(isNonMainAgentRun(mode, 'any'), true, `${mode} is a named-agent run`);
  for (const tool of NON_MAIN_AGENT_WITHHELD_TOOL_NAMES) {
    assert.match(String(nonMainAgentToolRefusal(tool, mode, 'any')), /Only main Prometheus can change/, `${tool} refused in ${mode}`);
  }
  assert.equal(nonMainAgentToolRefusal('web_search', mode, 'any'), null, 'other tools stay allowed');
}
assert.match(String(nonMainAgentToolRefusal('update_heartbeat', 'interactive', 'subagent_chat_forge_1')), /not run/, 'direct subagent chats are agents too');
for (const [mode, session] of [['interactive', 'mobile_abc'], ['cron', 'cron_job_1'], ['heartbeat', 'main'], ['background_task', 'task_1']]) {
  assert.equal(isNonMainAgentRun(mode, session), false, `${mode}/${session} is main-owned`);
  assert.equal(nonMainAgentToolRefusal('set_current_model', mode, session), null, `main-owned ${mode} keeps set_current_model`);
}

// Item 4: team_collab_ops covers plan proposals and room posts.
const goal = normalizeAgentTeamWrapperTool('team_collab_ops', { action: 'update_goal', message: 'Add a mobile QA pass', reason: 'QA found layout bugs' });
assert.equal(goal?.name, 'update_team_goal');
assert.equal(goal?.args.description, 'Add a mobile QA pass', 'message becomes the plan item description');
assert.equal(goal?.args.reason, 'QA found layout bugs');
const post = normalizeAgentTeamWrapperTool('team_collab_ops', { action: 'post_chat', message: 'Build is green', team_id: '' });
assert.equal(post?.name, 'post_to_team_chat');
assert.equal(post?.args.team_id, undefined, 'empty team_id is dropped so the handler infers the member\'s team');
const executorSrc = fs.readFileSync(path.join(__dirname, '../agents-runtime/capabilities/team-agent-executor.ts'), 'utf8');
assert.match(executorSrc, /args\?\.team_id \|\| inferTeamNoteContext\(sessionId\)\?\.teamId/, 'post_to_team_chat infers the member team');

// Item 6: timer identity is a flag, not message text.
const interactiveSrc = fs.readFileSync(path.join(__dirname, '../routes/chat/pipeline/interactive-turn.ts'), 'utf8');
assert.doesNotMatch(interactiveSrc, /\\\[Timer fired\\\]/, 'interactive-turn never routes on "[Timer fired]" text');
assert.match(interactiveSrc, /const isTimerTurn = flags\?\.syntheticTimer === true;/);
const timerSrc = fs.readFileSync(path.join(__dirname, '../timers/timer-runner.ts'), 'utf8');
assert.match(timerSrc, /\{ syntheticTimer: true \}/, 'the timer runner marks its turns');
const serverSrc = fs.readFileSync(path.join(__dirname, '../server-v2.ts'), 'utf8');
assert.match(serverSrc, /attachments, undefined, modelOverride, flags\)/, 'server wiring forwards the timer flag');

console.log('agent role guards regression: PASS');
