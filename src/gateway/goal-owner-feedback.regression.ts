import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-owner-feedback-'));
  for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[key] = root;
  process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  try {
    process.env.PROMETHEUS_APP_ROOT = root;
    const sessionsConfig = (await import('../config/config')).getConfig();
    const dir = sessionsConfig.getConfigDir();
    assert.ok(dir.startsWith(root), `Not an isolated test directory: ${dir}`);
    // Use the same CommonJS module graph as the gateway's internal session import.
    const sessions: typeof import('./session') = require('./session');
    const g: typeof import('./main-chat-goals') = require('./main-chat-goals');
    const source = fs.readFileSync(path.join(__dirname, 'routes/chat/pipeline/handle-chat.ts'), 'utf8');
    const feedback = source.slice(source.indexOf('const planActiveBehavior'), source.indexOf('messages.push(', source.indexOf('const planActiveBehavior')));
    assert.match(feedback, /turnOwnsActiveGoal && isHandleChatGoalContinuation\s*\? ' Once the Goal objective is verified, call complete_goal.*steps_taken.*block_goal.*\s*: ' Finish only after every step is complete\.'/);
    assert.ok(source.includes('if (!note || !stepsTaken.length)'));
    assert.ok(source.includes('!missingRequirement || !attemptedAlternatives.length'));
    assert.ok(source.includes('!goalLifecycleClosed && progressState.manualStepAdvance'));
    assert.equal(source.match(/turnOwnsActiveGoal \? goalPlanReminder/g)?.length,2);
    assert.ok(source.includes("goalLifecycleClosed = blocked?.status === 'blocked'"));
    assert.match(source,/if \(completion.accepted\) \{\s*goalLifecycleClosed = true;/);
    const sid = 'goal_owner_test';
    const id = g.handleMainChatGoalCommand(sid, '/goal Verify test artifact').goal!.id;
    const { SkillsManager } = require('./skills-runtime/skills-manager');
    require('./routes/chat.router').initChatRouter({ skillsManager: new SkillsManager(root), telegramChannel: null, cronScheduler: null });
    const client = require('../agents/ollama-client').getOllamaClient();
    const { handleChat } = require('./routes/chat/pipeline/handle-chat');
    const calls = [
      ['declare_plan', { steps: ['Check artifact digest', 'Check artifact size'] }],
      ['complete_plan_step', { note: 'Digest verified' }],
      ['complete_plan_step', { note: 'Size verified' }],
    ] as const;
    let round = 0;
    client.chatWithThinking = async () => {
      const call = calls[round++];
      return call ? { message: { role: 'assistant', content: '', tool_calls: [{ id: `call_${round}`, type: 'function', function: { name: call[0], arguments: call[1] } }] } }
        : { message: { role: 'assistant', content: 'Artifact checks finished.' } };
    };
    await handleChat('Check the artifact digest and size', sid, () => {});
    assert.ok(sessions.flushSession(sid));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', sid + '.json'), 'utf8')).mainChatGoal;
    assert.deepEqual(saved.turnPlans[0].steps.map(({ id, status, note }: any) => [id, status, note]), [
      ['p1', 'done', 'Digest verified'], ['p2', 'done', 'Size verified'],
    ]);
    assert.equal(g.recordMainChatGoalDeniedAction(sid,{toolName:'fixture',reason:'Denied fixture',safeAlternative:'Read local artifact'})?.deniedActions?.at(-1)?.toolName,'fixture');
    for (let n=0;n<2;n++) {
      const boundary = g.recordMainChatGoalContinuationBoundary(sid,id,{successfulToolCalls:1,meaningfulToolCalls:1,failedToolCalls:0});
      assert.ok(boundary.shouldContinue);
      assert.equal(g.findResumableGoalTurnPlan(boundary.goal!), null, 'completed plan must not reopen');
    }
    assert.ok(source.includes('note: item.note') && source.includes('note: step.note'));
    const attempt = {note:'Artifact verified',stepsTaken:['Checked digest']};
    assert.equal((await g.completeMainChatGoalFromOwner(sid,'wrong',attempt)).accepted,false);
    assert.equal(g.blockMainChatGoalFromOwner(sid,'wrong',{reason:'Missing fixture',missingRequirement:'Fixture',attemptedAlternatives:['Local copy']})?.status,'active');
    const result = await g.completeMainChatGoalFromOwner(sid,id,attempt);
    assert.equal(result.accepted,true);
    assert.equal(result.goal?.status,'done');
    assert.deepEqual(result.goal?.turnPlans?.[0].steps.map(s=>s.status),['done','done']);
    assert.equal((await g.completeMainChatGoalFromOwner(sid,id,attempt)).accepted,false);
    assert.ok(sessions.flushSession(sid));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'sessions',sid+'.json'),'utf8')).mainChatGoal.status,'done');
    const other = 'goal_blocked_test';
    const otherId = g.handleMainChatGoalCommand(other,'/goal Verify remote fixture').goal!.id;
    const blocker = g.blockMainChatGoalFromOwner(other,otherId,{reason:'Fixture server unavailable',missingRequirement:'Server access',attemptedAlternatives:['No local copy']});
    assert.equal(blocker?.status,'blocked');
    assert.match(blocker?.blockedReason || '',/Server access.*No local copy/);
    assert.equal(g.recordMainChatGoalContinuationBoundary(other,otherId,{successfulToolCalls:1,meaningfulToolCalls:1,failedToolCalls:0}).shouldContinue,false);
    assert.equal(g.snapshotMainChatGoal(sid)?.status,'done');
    sessions.flushSession(other);
    for (const mode of ['replace', 'revise', 'mixed', 'pasted', 'valid']) {
      const key = `goal_owner_${mode}`;
      const owner = g.handleMainChatGoalCommand(key, '/goal Verify artifact').goal!;
      let sent = false;
      client.chatWithThinking = async () => {
        if (sent) return { message: { role: 'assistant', content: 'Finished checks.' } };
        sent = true;
        if (mode === 'replace') g.handleMainChatGoalCommand(key, '/goal New objective');
        if (mode === 'revise') g.handleMainChatGoalCommand(key, '/goal revise Different objective');
        const close = { id: 'close', type: 'function', function: { name: 'complete_goal', arguments: { note: 'Verified', steps_taken: ['Read digest'] } } };
        const block = { id: 'block', type: 'function', function: { name: 'block_goal', arguments: { reason: 'Missing required remote access', missing_requirement: 'Access', attempted_alternatives: ['Local cache'] } } };
        return { message: { role: 'assistant', content: '', tool_calls: mode === 'mixed' ? [close, block] : [mode === 'revise' ? block : close] } };
      };
      const result = await handleChat(g.buildMainChatGoalContinuationPrompt(owner), key, () => {},
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        mode === 'pasted' ? {} : { goalOwner: { id: owner.id, goal: owner.goal } });
      assert.equal(g.snapshotMainChatGoal(key)?.status, mode === 'valid' ? 'done' : 'active', mode);
      if (mode === 'replace' || mode === 'revise') assert.equal(result.toolResults?.length, 0, mode);
      else assert.equal(result.toolResults?.[0]?.error === true, mode !== 'valid', mode);
    }
    console.log('goal owner feedback, denial record, isolation, stale ID, completion persistence and blocker: PASS');
  } finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:5}); }
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
