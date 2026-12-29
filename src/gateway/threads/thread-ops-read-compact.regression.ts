import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// prometheus_thread_ops(action:"read") is compact by default. A 200-message
// read with per-message process/trace telemetry was ~770 KB (Dec 9 2026), far
// too heavy for "read the planning chat". verbose:true keeps the full shape.
// This seeds a real session in a temp data dir and reads it through the tool.

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-thread-read-compact-'));
process.env.PROMETHEUS_DATA_DIR = tempRoot;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tempRoot, 'workspace');

async function main(): Promise<void> {
  try {
    const sessionApi = await import('../session');
    const threadOps = await import('./thread-ops');

    const fileChanges = {
      summary: { fileCount: 1, insertions: 3, deletions: 1 },
      files: [{
        path: 'src/world/map.ts',
        displayPath: 'src/world/map.ts',
        status: 'modified',
        insertions: 3,
        deletions: 1,
        diffPreview: 'z'.repeat(5_000),
      }],
      generatedAt: 1_765_000_000_500,
    };
    const heavy = {
      role: 'assistant',
      content: 'telemetry heavy reply',
      timestamp: 1_765_000_000_000,
      messageKind: 'chat',
      processEntries: [{ kind: 'tool', detail: 'x'.repeat(5_000) }],
      liveTraceEntries: [{ kind: 'trace', detail: 'y'.repeat(5_000) }],
      toolLog: 'tool log',
      turnProviderUsage: { input: 1 },
      toolResultBudget: { used: 1 },
      thinking: 'private',
      fileChanges,
      generatedImages: [{ path: 'generated/a.png' }],
      artifacts: [],
    };

    const targetId = 'regression_thread_read_target';
    sessionApi.addMessage(targetId, { role: 'user', content: 'plan the world map', timestamp: 1_764_999_999_000 } as any);
    sessionApi.addMessage(targetId, heavy as any);
    sessionApi.flushSession(targetId);

    const read = async (extra: Record<string, unknown> = {}) => threadOps.executePrometheusThreadOps(
      'regression_thread_read_owner',
      { action: 'read', session_id: targetId, ...extra },
      {},
    );

    const compact = await read();
    const compactHistory = compact.session.history as any[];
    assert.equal(compactHistory.length, 2, 'read returns the seeded messages');
    const compactReply = compactHistory[1];
    assert.deepEqual(compactReply, {
      role: 'assistant',
      timestamp: 1_765_000_000_000,
      content: 'telemetry heavy reply',
      messageKind: 'chat',
      fileChanges: {
        summary: { fileCount: 1, insertions: 3, deletions: 1 },
        files: [{ path: 'src/world/map.ts', status: 'modified' }],
      },
      generatedImages: [{ path: 'generated/a.png' }],
    }, 'default read keeps who/when/what plus produced files/media, and drops empty arrays, diffs and telemetry');
    assert.ok(JSON.stringify(compactReply).length < 400, 'compact message stays small');

    const verbose = await read({ verbose: true });
    const verboseReply = (verbose.session.history as any[])[1];
    assert.equal(verboseReply.processEntries?.[0]?.detail?.length, 5_000, 'verbose:true keeps process telemetry');
    assert.equal(verboseReply.liveTraceEntries?.[0]?.detail?.length, 5_000, 'verbose:true keeps live trace');
    assert.equal(verboseReply.fileChanges?.files?.[0]?.diffPreview?.length, 5_000, 'verbose:true keeps full file changes');
    assert.ok(JSON.stringify(verbose).length > JSON.stringify(compact).length + 10_000, 'verbose read is the heavy shape');

    // A running chat's checkpoint holds the whole turn; status was ~2 MB (Dec 28 2026).
    // require() shares the registry instance thread-ops loaded; import() gets its own copy under tsx.
    const live = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
    const runtimeId = live.registerLiveRuntime({ kind: 'main_chat', label: 'Live turn', sessionId: targetId, recoveryData: { prompt: 'r'.repeat(50_000) } });
    live.updateLiveRuntimeCheckpoint(runtimeId, {
      event: 'tool_call', phase: 'tool', toolName: 'workspace_run', message: 'm'.repeat(5_000),
      processEntries: [{ kind: 'tool', detail: 'p'.repeat(100_000) }],
    }, { persist: false });
    for (const action of ['status', 'read']) {
      const running = await read({ action });
      assert.equal(running.session.runtime.id, runtimeId);
      assert.equal(running.session.runtime.status, 'running');
      assert.equal(running.session.runtime.checkpoint.toolName, 'workspace_run');
      assert.ok(JSON.stringify(running.session.runtime).length < 1_500, `${action} stays small while the chat runs`);
    }
    const verboseStatus = await read({ action: 'status', verbose: true });
    assert.equal(verboseStatus.session.runtime.checkpoint.processEntries[0].detail.length, 100_000, 'verbose:true keeps the journal');
    live.finishLiveRuntime(runtimeId);
    assert.equal((await read({ action: 'status' })).session.runtime, null, 'an idle chat has no runtime');

    // A big refactor turn lists at most COMPACT_FILE_CHANGES_LIMIT files plus
    // an omittedFiles count; a message at the limit has no omittedFiles key.
    const limit = threadOps.COMPACT_FILE_CHANGES_LIMIT;
    assert.equal(limit, 20);
    const manyFiles = Array.from({ length: 57 }, (_, index) => ({
      path: `src/big/file-${index}.ts`, status: 'modified', diffPreview: 'd'.repeat(200),
    }));
    const big = threadOps.compactThreadHistoryMessage({
      role: 'assistant', content: 'refactor', timestamp: 1, fileChanges: { summary: { fileCount: 57 }, files: manyFiles },
    });
    assert.equal(big.fileChanges.files.length, limit, 'file list is capped');
    assert.equal(big.fileChanges.omittedFiles, 57 - limit, 'omittedFiles counts the rest');
    assert.deepEqual(big.fileChanges.files[0], { path: 'src/big/file-0.ts', status: 'modified' });
    assert.deepEqual(big.fileChanges.summary, { fileCount: 57 }, 'summary still reports the full count');
    const atLimit = threadOps.compactThreadHistoryMessage({
      role: 'assistant', content: 'x', timestamp: 2, fileChanges: { files: manyFiles.slice(0, limit) },
    });
    assert.equal(atLimit.fileChanges.files.length, limit);
    assert.equal('omittedFiles' in atLimit.fileChanges, false, 'no omittedFiles when nothing was dropped');

    const root = path.resolve(__dirname, '../../..');
    const toolDefs = fs.readFileSync(path.join(root, 'src/gateway/tools/defs/agent-team-schedule.ts'), 'utf8');
    assert.match(toolDefs, /verbose: \{ type: 'boolean', description: 'read\/status\/list\/find:/, 'schema must advertise verbose for read');

    console.log('[thread-ops-read-compact.regression] compact default, capped file list and verbose opt-in passed');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
