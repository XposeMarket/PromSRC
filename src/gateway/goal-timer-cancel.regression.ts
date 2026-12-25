import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Storage is redirected through env BEFORE any gateway module loads:
// session.ts resolves SESSION_DIR once at import time, so patching
// getConfigDir afterwards wrote these test sessions into the real store.
function assertStrictlyInside(child: string, root: string, label: string): void {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  assert.ok(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)), `${label} escaped the temp root: ${child}`);
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-timer-cancel-'));
  const previousData = process.env.PROMETHEUS_DATA_DIR;
  const previousWorkspace = process.env.PROMETHEUS_WORKSPACE_DIR;
  process.env.PROMETHEUS_DATA_DIR = dir;
  process.env.PROMETHEUS_WORKSPACE_DIR = dir;
  try {
    // session before main-chat-goals: the two import each other, and loading
    // main-chat-goals first leaves it with an unfinished session binding.
    const { getConfig } = await import('../config/config');
    const { getMainChatGoal, setMainChatGoal, updateMainChatGoal, flushSession, getSessionStorageDirectory } = await import('./session');
    const { handleMainChatGoalCommand } = await import('./main-chat-goals');
    const { registerLiveRuntime, finishLiveRuntime } = await import('./live-runtime-registry');
    const { listMainChatTimers } = await import('./timers/timer-store');
    const { createMainChatTimer } = await import('./timers/timer-create');
    // Isolation guard, checked BEFORE the first goal/session write: exact
    // equality with <temp config dir>/sessions (not startsWith, which accepts
    // a sibling like <tmp>-other, and not session.ts's cwd fallback).
    const configDir = path.resolve(getConfig().getConfigDir());
    assertStrictlyInside(configDir, dir, 'config dir');
    const sessionDir = path.resolve(getSessionStorageDirectory());
    assert.equal(sessionDir, path.join(configDir, 'sessions'), `session dir is not the isolated temp store: ${sessionDir}`);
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
      assert.equal(path.resolve(getSessionStorageDirectory()), sessionDir, 'session dir changed during the test');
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
