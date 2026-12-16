import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Storage is redirected through env BEFORE any gateway module loads:
// session.ts resolves SESSION_DIR once at import time, so patching
// getConfigDir afterwards wrote these test sessions into the real store.
async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-timer-cancel-'));
  const previousData = process.env.PROMETHEUS_DATA_DIR;
  const previousWorkspace = process.env.PROMETHEUS_WORKSPACE_DIR;
  process.env.PROMETHEUS_DATA_DIR = dir;
  process.env.PROMETHEUS_WORKSPACE_DIR = dir;
  try {
    // session before main-chat-goals: the two import each other, and loading
    // main-chat-goals first leaves it with an unfinished session binding.
    const { getMainChatGoal, setMainChatGoal, updateMainChatGoal, flushSession, getSessionStorageDirectory } = await import('./session');
    const { handleMainChatGoalCommand } = await import('./main-chat-goals');
    const { registerLiveRuntime, finishLiveRuntime } = await import('./live-runtime-registry');
    const { createMainChatTimer, listMainChatTimers } = await import('./timers/timer-store');
    const sessionDir = getSessionStorageDirectory();
    assert.ok(path.resolve(sessionDir).startsWith(path.resolve(dir)), `session dir escaped the temp root: ${sessionDir}`);
    for (const status of ['done', 'cleared', 'failed', 'removed'] as const) {
      const sessionId = `timer-cancel-${status}-${Date.now()}`;
      const started = handleMainChatGoalCommand(sessionId, '/goal Verify changes');
      const runtimeId = registerLiveRuntime({ kind: 'main_chat_goal', sessionId, label: 'Goal timer regression', abortSignal: { aborted: false } });
      const owned = createMainChatTimer({ sessionId, instruction: 'Final verify', fromGoalTurn: true, dueAt: new Date(0) });
      assert.equal(owned.origin?.goalId, started.goal!.id);
      const reminder = createMainChatTimer({ sessionId, instruction: 'User reminder', dueAt: new Date(0) });
      finishLiveRuntime(runtimeId);
      const continuedTurn = createMainChatTimer({ sessionId, instruction: 'Goal turn without live runtime', fromGoalTurn: true, dueAt: new Date(0) });
      assert.equal(continuedTurn.origin?.goalId, started.goal!.id);
      if (status === 'removed') setMainChatGoal(sessionId, null);
      else updateMainChatGoal(sessionId, goal => goal ? { ...goal, status } : null);
      const timers = listMainChatTimers({ sessionId, includeDone: true });
      assert.equal(timers.find(timer => timer.id === owned.id)?.status, 'cancelled', `${status} must cancel goal-owned timers immediately`);
      assert.equal(timers.find(timer => timer.id === continuedTurn.id)?.status, 'cancelled');
      assert.match(timers.find(timer => timer.id === owned.id)?.error || '', /goal (completed|cleared|failed)/);
      assert.equal(timers.find(timer => timer.id === reminder.id)?.status, 'pending', 'Unowned reminders must survive');
      assert.equal(getMainChatGoal(sessionId)?.status || 'removed', status);
      flushSession(sessionId);
      assert.ok(fs.existsSync(path.join(sessionDir, `${sessionId}.json`)), 'test session must be written to the temp store');
    }
    console.log('goal-timer-cancel regression passed');
  } finally {
    if (previousData === undefined) delete process.env.PROMETHEUS_DATA_DIR; else process.env.PROMETHEUS_DATA_DIR = previousData;
    if (previousWorkspace === undefined) delete process.env.PROMETHEUS_WORKSPACE_DIR; else process.env.PROMETHEUS_WORKSPACE_DIR = previousWorkspace;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
