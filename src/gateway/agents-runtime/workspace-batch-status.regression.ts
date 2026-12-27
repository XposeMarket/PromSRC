import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-batch-status-'));
  const workspace = path.join(root, 'workspace');
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  fs.mkdirSync(workspace);
  try {
    fs.writeFileSync(path.join(workspace, 'ok.txt'), 'fixture content');
    const { executeTool } = await import('../chat/chat-helpers');
    const read = (paths: string[], limit = paths.length) => executeTool('workspace_read', {
      action: 'batch_read', paths, max_files: limit,
    }, workspace, {}, 'batch-status-test');

    const ok = await read(['ok.txt']);
    assert.equal(ok.error, false, ok.result);
    assert.match(ok.result, /fixture content/);
    assert.deepEqual(ok.extra?.batchRead, { succeeded: 1, failed: 0, omitted: 0 });

    const partial = await read(['ok.txt', 'missing.txt', 'not-attempted.txt'], 2);
    assert.equal(partial.error, false, partial.result);
    assert.match(partial.result, /1 of 2 attempted file\(s\), 1 failed/);
    assert.match(partial.result, /fixture content/);
    assert.deepEqual(partial.extra?.batchRead, { succeeded: 1, failed: 1, omitted: 1 });

    const allMissing = await read(['src/nonexistent-batch-fixture.ts', 'web-ui/nonexistent-batch-fixture.js', 'missing.txt']);
    assert.equal(allMissing.error, true, allMissing.result);
    assert.deepEqual(allMissing.extra?.batchRead, { succeeded: 0, failed: 3, omitted: 0 });

    // search/grep accept one file as the path, not only a directory.
    fs.mkdirSync(path.join(workspace, 'dist'));
    fs.writeFileSync(path.join(workspace, 'dist', 'one.js'), 'first\nneedle here\n');
    fs.writeFileSync(path.join(workspace, 'dist', 'two.js'), 'needle elsewhere\n');
    const find = (action: string, target: string, extra: Record<string, unknown> = {}) => executeTool('workspace_read', {
      action, path: target, pattern: 'needle', ...extra,
    }, workspace, {}, 'batch-status-test');
    for (const action of ['search', 'grep']) {
      const one = await find(action, 'dist/one.js');
      assert.equal(one.error, false, one.result);
      assert.match(one.result, /dist\/one\.js[\s\S]*needle here/);
      assert.doesNotMatch(one.result, /needle elsewhere/, 'neighbouring files are not searched');
    }
    assert.match((await find('search', path.join(workspace, 'dist', 'one.js'))).result, /needle here/, 'absolute file path');
    assert.match((await find('search', 'dist')).result, /needle elsewhere/, 'directories still search every file');
    const missing = await find('search', 'dist/none.js');
    assert.equal(missing.error, true);
    assert.match(missing.result, /not found/);
    const outside = await find('search', path.join(root, '..', 'outside.js'));
    assert.equal(outside.error, true);
    assert.match(outside.result, /outside allowed directories/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().then(() => { console.log('Workspace batch status passed'); process.exit(0); })
  .catch(error => { console.error(error); process.exit(1); });
