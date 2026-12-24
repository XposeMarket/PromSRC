import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A team member resumed after a manager reply runs as task_<id>. Team tools could
// not tell which team that session belonged to and refused every call.
async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-team-member-context-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
  try {
    const { createManagedTeam, getManagedTeam } = await import('../teams/managed-teams');
    const { createTask, listTaskSummaries, loadTask, updateTaskStatus } = await import('../tasks/task-store');
    const { setRuntimeActorContext } = await import('../runtime-actor');
    const { teamAgentCapabilityExecutor } = await import('./capabilities/team-agent-executor');
    const helpers = await import('./capabilities/team-agent-helpers');
    const support = await import('./team-tool-support');
    assert.equal(support.inferTeamNoteContext, helpers.inferTeamNoteContext, 'one team lookup, not two');

    const team = createManagedTeam({
      name: 'Fixture', description: '', subagentIds: ['ada'], teamContext: '', managerSystemPrompt: '',
    });
    const resume = (agentId: string) => {
      const task = createTask({
        title: 'Resumed work', prompt: 'x', sessionId: 'team_member_original', channel: 'web',
        plan: [{ index: 0, description: 'x', status: 'pending' }],
        teamSubagent: { teamId: team.id, agentId, agentName: agentId },
      });
      updateTaskStatus(task.id, 'running');
      const sessionId = `task_${task.id}`;
      setRuntimeActorContext(sessionId, { kind: 'agent', surface: 'team_dispatch', agentId, teamId: team.id });
      return { taskId: task.id, sessionId };
    };
    const call = (sessionId: string, name: string, args: any) => teamAgentCapabilityExecutor.execute({
      name, args, sessionId, workspacePath: root, deps: { broadcastWS() {}, broadcastTeamEvent() {} } as any,
    });

    const member = resume('ada');
    const cards = listTaskSummaries().length;
    for (const [name, args] of [
      ['update_my_status', { phase: 'running', current_task: 'Checking numbers' }],
      ['update_team_goal', { description: 'Check the numbers' }],
      ['talk_to_manager', { message: 'Halfway there' }],
    ] as const) {
      const out = await call(member.sessionId, name, args);
      assert.equal(out.error, false, `${name}: ${out.result}`);
    }
    assert.equal(listTaskSummaries().length, cards, 'a resumed member keeps its own card, no duplicate');
    assert.equal(loadTask(member.taskId)?.status, 'running');
    assert.match(JSON.stringify(getManagedTeam(team.id)?.pendingManagerMessages), /Halfway there/);

    const asked = await call(member.sessionId, 'talk_to_manager', { message: 'Which file?', wait_for_reply: true });
    assert.match(String(asked.result), /This task is paused/);
    assert.equal(loadTask(member.taskId)?.status, 'awaiting_user_input', 'waiting for a reply pauses the resumed task');
    assert.equal(loadTask(member.taskId)?.pendingClarificationQuestion, 'Which file?');

    const helped = resume('ada');
    await call(helped.sessionId, 'request_manager_help', { message: 'Stuck' });
    assert.equal(loadTask(helped.taskId)?.status, 'awaiting_user_input');

    // An agent that is not on the team, and an unknown session, are still refused.
    for (const sessionId of [resume('stranger').sessionId, 'task_unknown', 'mobile_chat']) {
      assert.equal((await call(sessionId, 'update_my_status', { phase: 'running' })).error, true, sessionId);
    }
    console.log('team-member-context regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
