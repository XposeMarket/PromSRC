import assert from 'node:assert/strict';
import { bootReplayHarness } from './harness';

async function main(): Promise<void> {
  const h = await bootReplayHarness();
  try {
    for (const [name, args, message] of [
      ['workspace_read', { action: 'read', path: 'fixture.txt' }, 'Read fixture.txt.'],
      ['workspace_run', { action: 'run', command: 'echo fixture' }, 'Run echo fixture.'],
      ['memory', { action: 'search', query: 'fixture' }, 'Search memory for fixture.'],
    ] as const) {
      const run = await h.runTurn({
        message, toolFilter: [name], approvals: 'approve',
        tools: { [name]: () => ({ result: 'fixture evidence' }) },
        script: [
          request => {
            assert.ok(request.toolNames.includes(name), `${name} missing from initial request`);
            return { toolCalls: [{ name, args }] };
          },
          { text: 'Fixture complete.' },
        ],
      });
      assert.equal(run.error, null);
      assert.equal(run.timedOut, false);
      assert.equal(run.result?.text, 'Fixture complete.');
      assert.equal(run.provider.requests.length, 2);
      assert.equal(run.dispatchedCalls.length, 1);
      const tokens = run.provider.requests.reduce((sum, request) => sum + request.schemaTokens, 0);
      assert.ok(tokens > 0);
      console.log(`SCHEMA_REPLAY ${name} rounds=2 discovery=0 schemaTokens=${tokens}`);
    }
  } finally { h.shutdown(); }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
