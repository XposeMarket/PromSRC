import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// prometheus_thread_ops(action:"read") is compact by default. A 200-message
// read with per-message process/trace telemetry was ~770 KB (Dec 9 2026), far
// too heavy for "read the planning chat". verbose:true keeps the full shape.

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-thread-read-compact-'));
process.env.PROMETHEUS_DATA_DIR = tempRoot;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tempRoot, 'workspace');

async function main(): Promise<void> {
  try {
    const threadOps = await import('./thread-ops');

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
      generatedImages: [{ path: 'generated/a.png' }],
      artifacts: [],
    };
    const compact = threadOps.compactThreadHistoryMessage(heavy);
    assert.deepEqual(compact, {
      role: 'assistant',
      timestamp: 1_765_000_000_000,
      content: 'telemetry heavy reply',
      messageKind: 'chat',
      generatedImages: [{ path: 'generated/a.png' }],
    }, 'compact history keeps who/when/what plus produced media, and drops empty arrays and telemetry');
    assert.ok(JSON.stringify(compact).length < 200);

    const root = path.resolve(__dirname, '../../..');
    const source = fs.readFileSync(path.join(root, 'src/gateway/threads/thread-ops.ts'), 'utf8');
    const toolDefs = fs.readFileSync(path.join(root, 'src/gateway/tools/defs/agent-team-schedule.ts'), 'utf8');
    assert.match(source, /sessionSnapshot\(targetSessionId,[^\n]*args\?\.verbose === true\)/, 'read/status must pass verbose through');
    assert.match(source, /recent && !verbose\s*\?\s*recent\.map\(compactThreadHistoryMessage\)/, 'non-verbose read must use the compact shape');
    assert.match(toolDefs, /verbose: \{ type: 'boolean', description: 'read\/status\/list\/find:/, 'schema must advertise verbose for read');

    console.log('[thread-ops-read-compact.regression] compact default and verbose opt-in passed');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
