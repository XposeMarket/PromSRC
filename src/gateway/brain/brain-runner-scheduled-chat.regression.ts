import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  // Session persistence and recall indexing outlive a scheduled turn. The parent
  // owns cleanup, so no child timer or SQLite handle can race fixture removal.
  if (!process.argv.includes('--scheduled-chat-fixture')) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-brain-scheduled-chat-'));
    try {
      const result = spawnSync(process.execPath, [...process.execArgv, __filename, '--scheduled-chat-fixture'], {
        env: { ...process.env, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: path.join(root, 'workspace') },
        stdio: 'inherit', timeout: 60_000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, 'scheduled runner and assertions must finish successfully');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    return;
  }
  const root = process.env.PROMETHEUS_DATA_DIR || '';
  assert.equal(path.dirname(root), os.tmpdir());
  assert.match(path.basename(root), /^prom-brain-scheduled-chat-[a-zA-Z0-9]+$/);
  const workspace = path.join(root, 'workspace');
  assert.equal(process.env.PROMETHEUS_WORKSPACE_DIR, workspace);
  {
    const { BrainRunner, createBrainHandleChatAdapter } = await import('./brain-runner');
    const forwardedChatArgs: any[][] = [];

    const bridge = createBrainHandleChatAdapter(async (...args: any[]) => {
      forwardedChatArgs.push(args);

      return { type: 'chat', text: '', toolResults: [] };
    });
    const runner = new BrainRunner({
      workspacePath: workspace,
      broadcast: () => undefined,
      handleChat: bridge,
    });
    const date = '2026-09-03';
    const windowEnd = new Date('2026-09-03T12:00:00.000Z');
    const windowStart = new Date(windowEnd.getTime() - 6 * 60 * 60 * 1000);

    // Invoke the same scheduled runner methods used by the 15-minute ticker.
    // The fake router intentionally returns no artifacts: this test is about
    // the BrainRunner -> adapter -> handleChat runtime contract, not provider
    // output or artifact verification.
    await (runner as any)._runThought(windowStart, windowEnd, '2099-01-01', 1, { allowForeground: true });
    await (runner as any)._runDream(date, 0, { allowForeground: true });
    await (runner as any)._runDreamCleanup(date, { allowForeground: true });

    assert.equal(forwardedChatArgs.length, 3, 'Thought, Dream, and Dream cleanup must each reach handleChat');
    const [thought, dream, cleanup] = forwardedChatArgs;
    // Check the prompts reaching the actual router, not a private builder name.
    assert.match(thought[0], /THOUGHT RUN 1 — Observation \+ Seed Capture/);
    assert.match(dream[0], /BRAIN DREAM - Nightly Synthesis \+ Execution/);
    assert.match(dream[0], /Thoughts available: 0/);
    assert.match(dream[0], /next-day continuity decisions/);
    assert.ok(dream[8].includes('memory'), 'the exact-update guidance requires the unified memory tool');
    assert.match(dream[0], /memory\(action="update"[^\n]*id="m:xxxxx"/, 'nightly Dream must teach stable-id correction');
    assert.match(dream[0], /previous_content="exact current bullet text"/, 'nightly Dream must describe the exact-text fallback');
    assert.doesNotMatch(dream[0], /\bEdit (?:USER|SOUL|MEMORY)\.md/i, 'Dream must not direct raw edits to managed memory files');
    assert.match(dream[0], /memory\(action="write"/, 'new durable facts must use the unified memory writer');
    for (const file of ['user', 'soul', 'memory']) assert.ok(dream[0].includes(`file="${file}"`), `route new facts to ${file}`);
    const { MEMORY_ROUTING_GUIDE } = await import('../memory/memory-routing');
    assert.ok(dream[0].includes(MEMORY_ROUTING_GUIDE), 'the rendered Dream prompt carries the shared routing rule');
    assert.match(cleanup[0], /second Brain Dream pass: the memory solidifier and skill curator critic/);
    assert.doesNotMatch(cleanup[0], /BRAIN DREAM - Nightly Synthesis \+ Execution/);
    assert.equal(thought[7], 'cron');
    const { getLocalDateStr, getWindowLabel, getThoughtArtifactKey } = await import('./brain-state');
    assert.equal(thought[1], `brain_thought_${getLocalDateStr(windowStart)}_${getWindowLabel(windowStart)}`, 'session date and name must use the same local window start even when caller date differs');
    assert.equal(getThoughtArtifactKey(windowStart).file, `thoughts/${getLocalDateStr(windowStart)}/${getWindowLabel(windowStart)}-thought.md`);
    const previousTZ = process.env.TZ;
    for (const tz of ['America/Los_Angeles', 'Asia/Tokyo']) {
      process.env.TZ = tz;
      const instant = new Date('2026-10-11T01:30:00Z');
      const key = getThoughtArtifactKey(instant);
      assert.equal(key.date, getLocalDateStr(instant));
      assert.equal(key.label, getWindowLabel(instant));
      assert.equal(key.file, `thoughts/${key.date}/${key.label}-thought.md`);
    }
    if (previousTZ === undefined) delete process.env.TZ; else process.env.TZ = previousTZ;
    assert.ok(dream[8].includes('skill_curator'), 'Dream must expose the curator action tool');
    assert.ok(cleanup[8].includes('skill_curator'), 'cleanup must expose the curator action tool');
    const { buildTools } = await import('../tool-builder');
    const surface = buildTools({ getMCPManager: () => null, skipDynamicExtensionTools: true }, new Set(['skills']), { allowNativeWorkspaceTools: true });
    const curatorTool = surface.find((tool: any) => tool.function?.name === 'skill_curator');
    assert.ok(curatorTool, 'skills category must actually build a model-visible curator tool, not just allowlist it');
    assert.ok(curatorTool.function.parameters.properties.action.enum.includes('restore'));
    assert.equal(dream[7], 'cron');
    assert.equal(cleanup[7], 'cron');
    assert.equal(thought[13]?.brainThoughtRuntime, true, 'Thought must opt into the Brain thought runtime');
    assert.equal(thought[13]?.allowNativeWorkspaceTools, true, 'Thought must receive native workspace tools');
    assert.equal(dream[13]?.brainThoughtRuntime, undefined, 'Dream must not use the Thought-only runtime flag');
    assert.equal(dream[13]?.allowNativeWorkspaceTools, true, 'Dream must receive native workspace tools');
    assert.equal(cleanup[13]?.brainThoughtRuntime, undefined, 'Dream cleanup must not use the Thought-only runtime flag');
    assert.equal(cleanup[13]?.allowNativeWorkspaceTools, true, 'Dream cleanup must receive native workspace tools');
    for (const [name, args] of [['Thought', thought], ['Dream', dream], ['Dream cleanup', cleanup]] as const) {
      assert.ok(String(args[13]?.runtimeId || '').trim(), `${name} must forward its registered runtime id`);
    }
    assert.deepEqual(dream[13]?.brainRunBudget, {}, 'Dream must opt into the hard shared run budget');
    assert.deepEqual(cleanup[13]?.brainRunBudget, {}, 'Dream cleanup must opt into the hard shared run budget');
    assert.equal(new Set([thought[13]?.runtimeId, dream[13]?.runtimeId, cleanup[13]?.runtimeId]).size, 3, 'scheduled runs must not share runtime ids');

    runner.stop('regression_complete');
    console.log('brain scheduled chat integration regression: ok');
  }
}

// A pending promise with an empty event loop must not count as a pass.
process.exitCode = 1;
main().then(() => { process.exitCode = 0; }).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
