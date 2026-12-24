// A background agent's declared plan shows on the Tasks page and follows the run to its outcome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-plan-task-'));
for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'PROMETHEUS_WORKSPACE_DIR', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');

async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 300; i++) { const value = read(); if (value) return value; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('timed out');
}

async function main() {
  const config = require('../../config/config').getConfig(); config.getConfigDir = () => root; config.getWorkspacePath = () => root;
  const runner = require('./task-runner'); const sessions = require('../session');
  const plans = require('./planned-chat-runs'); const { projectTaskTurn } = require('./task-turn-public');
  const { continuePlannedChat } = require('./planned-chat-resume'); const { resolveTaskModelRef } = require('./task-model-ref');
  let gate!: () => void; const wait = () => new Promise<void>(resolve => { gate = resolve; });
  let run: (prompt: string, sid: string, send: any) => Promise<any> = async () => ({ text: '' });
  runner.setBackgroundAgentDeps({ broadcastWS() {}, handleChat: (prompt: string, sid: string, send: any) => run(prompt, sid, send) });
  const spawn = (prompt: string) => runner.backgroundSpawn({ prompt, workDir: root, spawnerSessionId: 'parent-chat', providerOverride: 'anthropic', modelOverride: 'claude-haiku-5-5', toolCategories: [] });
  const tool = (send: any, action: string, result: string) => { send('tool_call', { action, args: {} }); send('tool_result', { action, result }); };
  const rowFor = (id: string) => plans.listPlannedChatRuns().find((r: any) => r.backgroundAgent?.id === id);

  // No plan: nothing on the Tasks page.
  run = async (_p, _s, send) => { tool(send, 'web_search', 'ok'); return { text: 'done' }; };
  const plain = spawn('Quick lookup');
  await runner.backgroundJoin({ backgroundId: plain.id, joinPolicy: 'wait_all' });
  assert.equal(rowFor(plain.id), undefined, 'an unplanned agent stays off the Tasks page');

  // Running plan, eight steps (the bg_plan_declare maximum).
  const steps = Array.from({ length: 8 }, (_, i) => `Step ${i + 1}`);
  run = async (_p, sid, send) => {
    tool(send, 'bg_plan_declare', runner.bgPlanDeclare(sid, steps));
    tool(send, 'read_file', 'ok');
    tool(send, 'bg_plan_advance', runner.bgPlanAdvance(sid));
    await wait();
    return { text: 'All cars verified' };
  };
  const agent = spawn('Build the car interiors\nMore detail');
  const live = await until(() => { const r = rowFor(agent.id); return r?.runtimeProgress.activeIndex === 1 && r; }) as any;
  assert.equal(live.status, 'running'); assert.equal(live.title, 'Build the car interiors');
  assert.deepEqual(live.runtimeProgress.items.slice(0, 3).map((i: any) => i.status), ['completed', 'in_progress', 'pending']);
  assert.equal(live.runtimeProgress.items.length, 8);
  assert.equal(live.backgroundAgent.chatSessionId, 'parent-chat');
  assert.notEqual(live.sessionId, 'parent-chat', 'never mixes with the parent chat plan');
  assert.deepEqual(live.supportedActions, ['open_chat']);
  assert.equal(resolveTaskModelRef(live, { primaryModel: () => 'anthropic/other' }).model, 'claude-haiku-5-5');
  gate(); await runner.backgroundJoin({ backgroundId: agent.id, joinPolicy: 'wait_all' });
  const done = await until(() => { const r = rowFor(agent.id); return r?.status === 'completed' && r; }) as any;
  const turn = projectTaskTurn(plans.readActivityRun(done.runtimeId), sessions.getSession(done.sessionId).history);
  assert.equal(turn.rows[0].text, 'Build the car interiors\nMore detail');
  assert(turn.rows.some((r: any) => r.kind === 'tool' && r.text === 'read_file'));
  assert.match(turn.rows.at(-1).text, /All cars verified/);

  // Failure keeps the reason; continuing the agent carries the same plan on one card.
  run = async (_p, sid, send) => {
    tool(send, 'bg_plan_declare', runner.bgPlanDeclare(sid, ['Read', 'Write', 'Check']));
    tool(send, 'bg_plan_advance', runner.bgPlanAdvance(sid));
    send('error', { message: '429 rate limit' }); return { text: '' };
  };
  const flaky = spawn('Flaky work');
  await runner.backgroundJoin({ backgroundId: flaky.id, joinPolicy: 'wait_all' });
  const failed = await until(() => { const r = rowFor(flaky.id); return r?.status === 'failed' && r; }) as any;
  assert.match(failed.attentionMessage, /429/);
  assert.equal((await continuePlannedChat(failed.id)).success, false, 'never reopened as a main chat turn');
  run = async (_p, sid, send) => { tool(send, 'bg_plan_advance', runner.bgPlanAdvance(sid)); tool(send, 'bg_plan_advance', runner.bgPlanAdvance(sid)); return { text: 'Recovered' }; };
  assert.equal(runner.backgroundSteer(flaky.id, 'Continue').queued, true);
  const recovered = await until(() => { const r = rowFor(flaky.id); return r?.status === 'completed' && r; }) as any;
  assert.deepEqual(recovered.runtimeProgress.items.map((i: any) => i.status), ['completed', 'completed', 'completed']);
  assert.equal(plans.listPlannedChatRuns().filter((r: any) => r.backgroundAgent?.id === flaky.id).length, 1);

  // Stopping the agent.
  run = async (_p, sid, send) => { tool(send, 'bg_plan_declare', runner.bgPlanDeclare(sid, ['One', 'Two'])); await wait(); return { text: '' }; };
  const stopped = spawn('Stop me');
  await until(() => rowFor(stopped.id)?.status === 'running');
  runner.backgroundAbort(stopped.id); gate();
  await until(() => rowFor(stopped.id)?.status === 'cancelled');
  console.log('PASS background agent plans on the Tasks page: running, completed, failed, continued, stopped');
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
