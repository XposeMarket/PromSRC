/** complete_goal gets one independent look: refusals keep the Goal running, and the check can never trap it. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-completion-check-'));
  for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[key] = root;
  process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  process.env.PROMETHEUS_APP_ROOT = root;
  try {
    const cm = require('../config/config').getConfig();
    assert.ok(cm.getConfigDir().startsWith(root), 'isolated config');
    const sessions: typeof import('./session') = require('./session');
    const g: typeof import('./main-chat-goals') = require('./main-chat-goals');
    const { SkillsManager } = require('./skills-runtime/skills-manager');
    require('./routes/chat.router').initChatRouter({ skillsManager: new SkillsManager(root), telegramChannel: null, cronScheduler: null });
    const client = require('../agents/ollama-client').getOllamaClient();
    const { handleChat } = require('./routes/chat/pipeline/handle-chat');
    const setPolicy = (mainChatGoals: any) => {
      const cfg = cm.getConfig();
      cfg.session = { ...(cfg.session || {}), mainChatGoals };
    };

    const checks: Array<{ record: string; options: any }> = [];
    /** Runs one Goal turn that keeps calling complete_goal until `closeAttempts` is used up. */
    async function run(key: string, closeAttempts: number, answers: Array<string | Error>, during?: () => void) {
      checks.length = 0;
      const owner = g.handleMainChatGoalCommand(key, '/goal Build the page and add a dark mode').goal!;
      g.recordMainChatGoalTurnPlanProgress(key, { source: 'declared', items: [{ text: 'Build page' }, { text: 'Add dark mode' }] }, owner.id);
      let attempts = 0;
      client.chatWithThinking = async (messages: any[], _role: string, options: any) => {
        if (options?.usageContext?.agentId === 'main_chat_goal_checker') {
          checks.push({ record: String(messages[1].content), options });
          during?.();
          const answer = answers[checks.length - 1];
          if (answer instanceof Error) throw answer;
          return { message: { role: 'assistant', content: answer || '' } };
        }
        if (attempts >= closeAttempts) return { message: { role: 'assistant', content: 'Finished checks.' } };
        attempts++;
        return { message: { role: 'assistant', content: '', tool_calls: [{ id: `close_${attempts}`, type: 'function', function: {
          name: 'complete_goal', arguments: { note: `Built the page, attempt ${attempts}`, steps_taken: ['Wrote page.html'] } } }] } };
      };
      const result = await handleChat(g.buildMainChatGoalContinuationPrompt(owner), key, () => {},
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { goalOwner: { id: owner.id, goal: owner.goal } });
      return { goal: g.snapshotMainChatGoal(key)!, results: (result.toolResults || []) as any[] };
    }
    const refuse = '```json\n{"complete": false, "missing": ["Dark mode was never added"], "reason": "One requested feature is absent"}\n```';
    const pass = '{"complete": true, "missing": [], "reason": "Covered"}';

    // Refused once: the Goal stays open, the worker sees what is missing, and a fixed retry closes it.
    const fixed = await run('goal_check_fix', 2, [refuse, pass]);
    assert.equal(fixed.goal.status, 'done');
    assert.equal(fixed.goal.completionRejections, 1);
    assert.equal(fixed.results[0].error, true);
    assert.match(fixed.results[0].result, /Goal not closed[\s\S]*Dark mode was never added/);
    assert.match(checks[0].record, /add a dark mode[\s\S]*Built the page, attempt 1[\s\S]*Wrote page\.html/);

    // Refused and the turn ends: still active, and the next Goal turn is told what is open, after a reload too.
    const open = await run('goal_check_open', 1, [refuse]);
    assert.equal(open.goal.status, 'active');
    const boundary = g.recordMainChatGoalContinuationBoundary('goal_check_open', open.goal.id, { successfulToolCalls: 1, meaningfulToolCalls: 1, failedToolCalls: 0 });
    assert.match(g.buildMainChatGoalContinuationPrompt(boundary.goal!), /independent check refused your last complete_goal[\s\S]*Dark mode was never added/);
    sessions.flushSession('goal_check_open');
    const saved = JSON.parse(fs.readFileSync(path.join(cm.getConfigDir(), 'sessions', 'goal_check_open.json'), 'utf8')).mainChatGoal;
    assert.equal(sessions.normalizeMainChatGoalHistory([saved], 'goal_check_open')[0]?.completionRejections, 1);
    const revised = g.handleMainChatGoalCommand('goal_check_open', '/goal revise Only build the page').goal!;
    assert.equal(revised.completionRejections, 0, 'a new objective starts with a clean check history');

    // It can never loop forever: the third closeout is accepted with the dispute on record.
    const disputed = await run('goal_check_limit', 3, [refuse, refuse, refuse]);
    assert.equal(disputed.goal.status, 'done');
    assert.deepEqual(disputed.goal.lastVerificationGaps, ['Dark mode was never added']);
    assert.match(disputed.results.at(-1).result, /still disputes these points[\s\S]*Dark mode was never added/);

    // A broken or vague check never blocks a Goal.
    for (const [name, answer] of [['error', new Error('provider down')], ['prose', 'Looks fine to me'], ['vague', '{"complete": false, "missing": []}'],
      ['malformed', '{"complete": false, "missing": [null, 3, {}, "  "]}']] as const) {
      assert.equal((await run(`goal_check_${name}`, 1, [answer])).goal.status, 'done', name);
    }

    // Stopping around a check that breaks leaves nothing unhandled, and a stopped check never calls the model.
    const { checkMainChatGoalCompletion } = require('./goal-completion-check');
    const unhandled: unknown[] = [];
    process.on('unhandledRejection', (error) => unhandled.push(error));
    let calls = 0;
    client.chatWithThinking = () => { calls++; throw new Error('provider threw synchronously'); };
    const stop = new AbortController();
    const request = { sessionId: 'goal_check_error', goal: disputed.goal, note: 'n', stepsTaken: [], toolResults: [], signal: stop.signal };
    assert.equal((await checkMainChatGoalCompletion(request)).verdict, 'unavailable');
    assert.equal((await checkMainChatGoalCompletion({ ...request, toolResults: null })).verdict, 'unavailable');
    stop.abort();
    assert.equal((await checkMainChatGoalCompletion(request)).verdict, 'unavailable');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    assert.deepEqual(unhandled, []);

    // Revising the Goal during the check wins over the closeout.
    const raced = await run('goal_check_race', 1, [pass], () => g.handleMainChatGoalCommand('goal_check_race', '/goal revise Something else'));
    assert.equal(raced.goal.status, 'active');
    assert.equal(raced.goal.completionRejections, 0);

    // Default: this chat's model. A chosen model is used with its own provider. Off means no call.
    await run('goal_check_default', 1, [pass]);
    assert.ok(checks[0].options.model, 'the default check runs on a real model');
    assert.ok(!String(checks[0].options.model).includes('/'));
    setPolicy({ verifierModel: 'anthropic/claude-haiku-5-5', verifierReasoning: 'low' });
    await run('goal_check_model', 1, [pass]);
    assert.equal(checks[0].options.model, 'claude-haiku-5-5');
    assert.equal(checks[0].options.provider?.id, 'anthropic');
    assert.equal(checks[0].options.think, 'low');
    setPolicy({ completionVerificationEnabled: false });
    assert.equal((await run('goal_check_off', 1, [refuse])).goal.status, 'done');
    assert.equal(checks.length, 0);
    console.log('goal completion check regression: PASS');
  } finally { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* a log file can still be open on Windows */ } }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
