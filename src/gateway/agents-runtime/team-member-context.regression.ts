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
    // require, not import(): the tools and the runner must share one set of module instances.
    const { createManagedTeam, drainManagerMessages, getManagedTeam }: typeof import('../teams/managed-teams') = require('../teams/managed-teams');
    const { createTask, listTaskSummaries, loadTask, updateTaskStatus }: typeof import('../tasks/task-store') = require('../tasks/task-store');
    const { setRuntimeActorContext }: typeof import('../runtime-actor') = require('../runtime-actor');
    const { BackgroundTaskRunner }: typeof import('../tasks/background-task-runner') = require('../tasks/background-task-runner');
    const { teamAgentCapabilityExecutor }: typeof import('./capabilities/team-agent-executor') = require('./capabilities/team-agent-executor');
    const helpers: typeof import('./capabilities/team-agent-helpers') = require('./capabilities/team-agent-helpers');
    const support: typeof import('./team-tool-support') = require('./team-tool-support');
    const { getConfig }: typeof import('../../config/config') = require('../../config/config');
    getConfig().updateConfig({ agents: [{ id: 'ada', name: 'Ada', description: 'fixture', workspace: path.join(root, 'ada') }] } as any);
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
    const call = (sessionId: string, name: string, args: any, deps: any = {}) => teamAgentCapabilityExecutor.execute({
      name, args, sessionId, workspacePath: root, deps: { broadcastWS() {}, broadcastTeamEvent() {}, ...deps } as any,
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

    for (const name of ['request_manager_help', 'request_context']) {
      const helped = resume('ada');
      await call(helped.sessionId, name, { message: 'Stuck' });
      assert.equal(loadTask(helped.taskId)?.status, 'awaiting_user_input', name);
    }

    // Through the real runner: whatever ends the round, the question keeps the task
    // paused, is asked once, and the round is not run again.
    let waiting = '';
    for (const ending of ['Which file should I use? Please confirm.', 'Error: invalid response', 'throw']) {
      drainManagerMessages(team.id);
      const { taskId } = resume('ada');
      let rounds = 0;
      await new BackgroundTaskRunner(taskId, (async (_prompt: string, sessionId: string) => {
        rounds += 1;
        await call(sessionId, 'talk_to_manager', { message: 'Which file?', wait_for_reply: true });
        if (ending === 'throw') throw new Error('socket closed');
        return { type: 'text', text: ending };
      }) as any, () => {}, null).start();
      const paused = loadTask(taskId);
      assert.equal(paused?.status, 'awaiting_user_input', ending);
      assert.equal(paused?.pendingClarificationQuestion, 'Which file?', ending);
      assert.equal(getManagedTeam(team.id)?.pendingManagerMessages?.length, 1, `${ending}: asked once`);
      assert.equal(rounds, 1, `${ending}: not run again`);
      waiting = taskId;
    }

    // The manager's answer resumes that same task, and its team tools work there.
    const resumed = new Promise<{ sessionId: string; context: string; status: any }>((resolve) => {
      void call('team_coord_x', 'talk_to_subagent', { agent_id: 'ada', message: 'Use report.csv' }, {
        handleChat: async (...turn: any[]) => {
          const sessionId = String(turn[1]);
          // The answer arrives in the caller context (6th argument), not the prompt.
          const context = String(turn[5]);
          const status = await call(sessionId, 'update_my_status', { phase: 'running', current_task: 'Reading' });
          updateTaskStatus(waiting, 'complete');
          resolve({ sessionId, context, status });
          return { type: 'text', text: 'Done.' };
        },
      });
    });
    const answered = await resumed;
    assert.equal(answered.sessionId, `task_${waiting}`);
    assert.match(answered.context, /Use report\.csv/);
    assert.equal(answered.status.error, false, answered.status.result);

    // An agent that is not on the team, and an unknown session, are still refused.
    for (const sessionId of [resume('stranger').sessionId, 'task_unknown', 'mobile_chat']) {
      assert.equal((await call(sessionId, 'update_my_status', { phase: 'running' })).error, true, sessionId);
    }
    console.log('team-member-context regression: ok');
  } finally {
    // A locked temp file must not hide the real failure.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
}

// If a runner never settles, node drains and exits quietly; that must count as a failure.
process.exitCode = 1;
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
