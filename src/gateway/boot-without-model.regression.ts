/** A restart that finds no working model must still finish, and continue the Goal it interrupted. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-no-model-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.env.PROMETHEUS_APP_ROOT = root;
async function main(): Promise<void> {
  const goals: typeof import('./main-chat-goals') = require('./main-chat-goals');
  const lifecycle: typeof import('./lifecycle') = require('./lifecycle');
  const helpers: typeof import('./chat/chat-helpers') = require('./chat/chat-helpers');
  const { hookBus }: typeof import('./hooks') = require('./hooks');
  const { getSession }: typeof import('./session') = require('./session');
  const sid = 'mobile_test_boot';
  let modelTurns = 0;
  const resumed: string[][] = [];
  helpers.initChatHelpers({
    handleChat: async () => { modelTurns += 1; return { text: 'hello' }; }, telegramChannel: {}, makeBroadcastForTask: () => () => {},
    resumeMainChatGoalsAfterBoot: (ids) => { resumed.push(ids || []); return ids || []; },
  });
  goals.handleMainChatGoalCommand(sid, '/goal Finish the report');
  goals.recordMainChatGoalInterruptedForRestart(sid, 'gateway_restart');
  lifecycle.writeRestartContext({ reason: 'manual', title: 'Deploy', timestamp: Date.now(), previousSessionId: sid });
  // Nothing is connected in this empty data folder. A model check that times out at startup looks the same.
  await hookBus.fire({ type: 'gateway:startup', workspacePath: root });
  assert.equal(goals.snapshotMainChatGoal(sid)?.restartCheckpoint?.phase, 'boot_finalized', 'the restart was not finished');
  const notice = getSession(sid).history.find((message) => message.messageKind === 'restart_status');
  assert.equal(notice?.content, 'Gateway restart completed successfully.', 'a plain restart claimed that changes were deployed');
  assert.deepEqual(resumed, [[sid]], 'the Goal was not handed back to its runner exactly once');
  assert.equal(lifecycle.readRestartContext(), null);
  assert.equal(modelTurns, 0, 'a missing model was called');
  // The next start has nothing left to finish.
  await hookBus.fire({ type: 'gateway:startup', workspacePath: root });
  assert.deepEqual(resumed, [[sid], []]);
  assert.equal(modelTurns, 0);
  console.log('restart without a model regression passed');
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
