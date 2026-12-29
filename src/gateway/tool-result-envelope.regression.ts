import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-tool-result-envelope-'));
process.env.PROMETHEUS_DATA_DIR = tempRoot;

async function main(): Promise<void> {
  const {
    GATEWAY_TOOL_RESULT_INLINE_MAX_CHARS,
    envelopeOversizedToolResult,
    readRawToolResult,
    readRawToolResultRange,
  } = await import('./tool-result-envelope');
  const { createToolObservation } = await import('./tool-observations');

  for (const size of [100_000, 600_000, 1_000_000]) {
    const secret = `secret-${size}`;
    const raw = JSON.stringify({
      api_key: secret,
      rows: 'x'.repeat(size),
      tail: `tail-${size}`,
    });
    const original = {
      name: 'connector_fixture',
      args: { page: 1 },
      result: raw,
      error: false,
      extra: { keep: true, telemetry: { resultChars: raw.length, resultBytes: Buffer.byteLength(raw) } },
      data: { cursor: 'next' },
      artifacts: [{ type: 'file', path: `fixture-${size}.json` }],
    };
    const bounded = await envelopeOversizedToolResult(original, { sessionId: 'session/envelope', toolName: original.name });
    const metadata = bounded.extra?.toolResultEnvelope;

    assert.equal(metadata?.bounded, true);
    assert.equal(metadata?.rawPersistence, 'stored');
    assert.equal(metadata?.originalChars, raw.length);
    assert.equal(metadata?.originalBytes, Buffer.byteLength(raw));
    assert.equal(metadata?.sha256, crypto.createHash('sha256').update(raw).digest('hex'));
    assert.match(String(metadata?.rawRef || ''), /^tool-result-raw:session_envelope-[a-f0-9]{16}\//);
    assert.ok(bounded.result.length <= GATEWAY_TOOL_RESULT_INLINE_MAX_CHARS);
    assert.ok(!bounded.result.includes(secret), 'bounded preview must scrub secret-shaped values');
    assert.deepEqual(bounded.data, original.data);
    assert.deepEqual(bounded.artifacts, original.artifacts);
    assert.equal(bounded.extra.keep, true);
    assert.equal(bounded.extra.telemetry.resultChars, raw.length);
    assert.equal(await readRawToolResult(String(metadata.rawRef)), raw);
    const firstRange = await readRawToolResultRange({
      rawRef: String(metadata.rawRef),
      sessionId: 'session/envelope',
      maxChars: 1_000,
    });
    assert.ok(firstRange.content.length <= 1_000);
    assert.ok(Number(firstRange.nextOffsetBytes) > 0);
    assert.equal(firstRange.totalBytes, Buffer.byteLength(raw));
    await assert.rejects(() => readRawToolResultRange({
      rawRef: String(metadata.rawRef),
      sessionId: 'different/session',
    }), /does not belong to the current session/);
    const observation = createToolObservation({
      sessionId: 'session/envelope',
      turnId: 'turn-envelope',
      stepNum: 1,
      toolName: original.name,
      result: bounded.result,
      extra: bounded.extra,
    });
    assert.equal(observation.resultRawRef, metadata.rawRef, 'observation persistence must reuse the early raw reference');
    assert.equal(observation.tokenEstimate?.resultChars, raw.length, 'original telemetry must survive early bounding');
  }

  const skillText = 's'.repeat(100_000);
  const skill = { name: 'skill_read', args: {}, result: skillText, error: false };
  assert.strictEqual(await envelopeOversizedToolResult(skill, { sessionId: 'skill', toolName: 'skill_read' }), skill);

  const small = { name: 'small_tool', args: {}, result: 'small', error: false };
  assert.strictEqual(await envelopeOversizedToolResult(small, { sessionId: 'small' }), small);

  const large = 'a'.repeat(50000) + 'middle-sentinel' + '🌎'.repeat(25000);
  for (const action of ['read', 'batch_read', 'tree']) {
    const original = { name: 'workspace_read', args: { action }, result: large, error: false };
    const options = { sessionId: 'file-limits', maxChars: 457503 };
    assert.equal(await envelopeOversizedToolResult(original, options), original, 'no new default file ceiling');
    for (const tokens of [200, 1000]) {
      const bounded = await envelopeOversizedToolResult(original, { ...options, args: { action, max_result_tokens: tokens } });
      assert.ok(bounded.result.length <= tokens * 4);
      assert.ok(!bounded.result.includes('middle-sentinel'));
      assert.equal(await readRawToolResult(String(bounded.extra?.toolResultEnvelope?.rawRef)), large);
    }
    const inline = { ...options, args: { action, inline: true } };
    assert.equal(await envelopeOversizedToolResult(original, inline), original);
    assert.ok((await envelopeOversizedToolResult(original, { ...inline, maxChars: 3000 })).result.length <= 3000);
  }

  const activeContextSizedRaw = 'm'.repeat(20_000);
  const activeContextSized = await envelopeOversizedToolResult(
    { name: 'workspace_read', args: {}, result: activeContextSizedRaw, error: false },
    { sessionId: 'active-context-sized', toolName: 'workspace_read', maxChars: 12_000 },
  );
  assert.ok(activeContextSized.result.length <= 12_000, 'preview must respect the selected route budget');
  assert.equal(activeContextSized.extra?.toolResultEnvelope?.rawPersistence, 'stored');
  assert.match(String(activeContextSized.extra?.toolResultEnvelope?.rawRef || ''), /^tool-result-raw:/);
  assert.ok(activeContextSized.result.includes('Use tool_result_read'));
  assert.equal(await readRawToolResult(String(activeContextSized.extra?.toolResultEnvelope?.rawRef)), activeContextSizedRaw);

  const unicode = ('a'.repeat(255) + '\u{1F680}' + 'middle').repeat(400);
  const pages = await envelopeOversizedToolResult({ name: 'workspace_read', args: {}, result: unicode, error: false }, { sessionId: 'unicode' });
  let offset = 0, recovered = '';
  do {
    const page = await readRawToolResultRange({ rawRef: pages.extra!.toolResultEnvelope.rawRef, sessionId: 'unicode', offsetBytes: offset, maxChars: 256 });
    recovered += page.content; offset = page.nextOffsetBytes ?? -1;
  } while (offset >= 0);
  assert.equal(recovered, unicode);
  const { ProcessRunStore } = await import('./process/store');
  const store = new ProcessRunStore(path.join(tempRoot, 'processes'));
  fs.writeFileSync(store.combinedPath('run_fixture'), unicode, 'utf8');
  offset = 0; recovered = '';
  do { const page = store.readCombinedPage('run_fixture', offset, 256); recovered += page.text; offset = page.next ?? -1; } while (offset >= 0);
  assert.equal(recovered, unicode);
  console.log('PASS: exact UTF-8 round trip through both raw and process-log byte cursors');
  const { getConfig } = await import('../config/config');
  const rawParent = path.join(getConfig().getConfigDir(), 'tool-results');
  fs.rmSync(rawParent, { recursive: true, force: true });
  fs.writeFileSync(rawParent, 'intentional regression fixture', 'utf8');
  try {
    const validResult = { name: 'persistence_failure_fixture', args: {}, result: 'z'.repeat(100_000), error: false };
    const degraded = await envelopeOversizedToolResult(validResult, { sessionId: 'failure-fixture' });
    assert.equal(degraded.error, false, 'raw persistence failure must not fail a valid source tool');
    assert.equal(degraded.extra?.toolResultEnvelope?.rawPersistence, 'failed');
    assert.equal(degraded.extra?.toolResultEnvelope?.rawRef, undefined);
    assert.ok(degraded.result.includes('raw_ref=unavailable'));
    assert.ok(degraded.result.length <= GATEWAY_TOOL_RESULT_INLINE_MAX_CHARS);
  } finally {
    fs.rmSync(rawParent, { force: true });
  }

  await assert.rejects(() => readRawToolResult('tool-result-raw:../escape.txt'));
  console.log('tool-result envelope regression: ok');
}

main()
  .finally(() => fs.rmSync(tempRoot, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
