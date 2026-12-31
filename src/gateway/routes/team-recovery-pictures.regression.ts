// A picture sent in team chat to a stuck team task reaches the model, with and without streaming.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-team-recovery-pictures-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function main(): Promise<void> {
  const teams: typeof import('../teams/managed-teams') = require('../teams/managed-teams');
  const tasks: typeof import('../tasks/task-store') = require('../tasks/task-store');
  const taskRouter: typeof import('../tasks/task-router') = require('../tasks/task-router');
  const { router } = require('./teams.router');
  let lastTurn: any[] = [];
  taskRouter.initTaskRouter({
    handleChat: async (...args: any[]) => { lastTurn = args; return { type: 'text', text: 'ok' }; },
    telegramChannel: null,
    makeBroadcastForTask: () => () => {},
    cronScheduler: null,
  });
  const team = teams.createManagedTeam({ name: 'Pictures', description: 'x', subagentIds: [] } as any);
  const task = tasks.createTask({
    title: 'Stuck', prompt: 'x', sessionId: 'task_stuck', channel: 'web',
    teamSubagent: { teamId: team.id, agentId: 'member' },
    plan: [{ index: 0, description: 'x', status: 'pending' }],
  } as any);
  tasks.updateTaskStatus(task.id, 'needs_assistance');

  for (const route of ['/api/teams/:id/chat', '/api/teams/:id/chat/stream']) {
    lastTurn = [];
    const { handle } = router.stack.find((layer: any) => layer.route?.path === route && layer.route.methods.post).route.stack[0];
    const res: any = { setHeader() {}, on() {}, write() {}, end() { this.writableEnded = true; }, status() { return this; }, json() { return this; } };
    const body = { message: 'What does this error mean?', attachmentPreviews: [{ name: 'screen.png', mimeType: 'image/png', dataUrl: PNG }] };
    await handle({ params: { id: team.id }, body, on() {} }, res);
    assert.equal(lastTurn[9]?.length, 1, `${route} dropped the picture`);
  }
  console.log('PASS: team chat pictures reach the reply about a stuck task');
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
