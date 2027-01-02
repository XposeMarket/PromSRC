import { quickRestartPool, vaultWarmupWorkers } from '../vault-warmup';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Right after a restart the composer's plugin list derived one vault key per
// saved sign-in on the main thread and froze the gateway.
assert.deepEqual([2, 4, 8, 16].map(cpu => vaultWarmupWorkers(cpu, 4)), [1, 2, 3, 3]);
assert.deepEqual([1, 2, 3, 4, 16, NaN].map(pool => vaultWarmupWorkers(12, pool)), [1, 1, 2, 3, 6, 1]);
assert.deepEqual(quickRestartPool(true, undefined, 12), { UV_THREADPOOL_SIZE: '8' });
assert.deepEqual(quickRestartPool(true, '4', 12), {});
assert.deepEqual(quickRestartPool(false, undefined, 12), {});
assert.deepEqual(quickRestartPool(true, undefined, 11), {});
assert.equal(vaultWarmupWorkers(12, 8), 6);
assert.equal(vaultWarmupWorkers(8, 8), 3);
const seed = process.argv[2] === 'seed';
const root = seed ? process.env.PROMETHEUS_DATA_DIR! : fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-list-cold-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
const keys = ['connector.one', 'connector.two', 'connector.three'];

async function main(): Promise<void> {
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  const { getVault } = require('../../security/vault') as typeof import('../../security/vault');
  const vault = getVault(getConfig().getConfigDir());
  if (seed) { for (const key of keys) vault.set(key, `value of ${key}`, 'test'); return; }
  try {
    // Another process writes the entries, so this one starts with cold keys.
    execFileSync(process.execPath, ['--import', 'tsx', __filename, 'seed'], { env: process.env, stdio: ['ignore', 'ignore', 'inherit'] });
    const { listPluginReferences } = require('./plugin-references') as typeof import('./plugin-references');
    const { MCPManager } = require('../mcp-manager') as typeof import('../mcp-manager');
    const manager = Object.create(MCPManager.prototype);
    const calls: string[] = [];
    manager.configs = ['a', 'b', 'c', 'd', 'e', 'busy', 'ready', 'off'].map(id => ({ id, enabled: id !== 'off' }));
    manager.sessions = new Map([['busy', { status: 'connecting' }], ['ready', { status: 'connected' }]]);
    manager.getStatus = () => [];
    manager.connect = async (id: string) => {
      calls.push(id);
      await new Promise(resolve => setImmediate(resolve));
      if (id === 'a') throw new Error('test failure');
    };
    await manager.startEnabledServers({ startup: true });
    assert.deepEqual(calls.sort(), ['a', 'b', 'c', 'd', 'e']);
    calls.length = 0;
    await manager.startEnabledServers();
    assert.deepEqual(calls.sort(), ['a', 'b', 'busy', 'c', 'd', 'e', 'ready']);
    const { deferredMcpStartup } = await import('../mcp-startup');
    let launches = 0;
    const start = deferredMcpStartup(async () => { launches++; }, 1);
    start.listen();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(launches, 0, 'wait for vault');
    start.pause();
    start.warmed();
    assert.equal(launches, 0, 'no launch during drain');
    start.resume();
    start.resume();
    assert.equal(launches, 1, 'resume once after failed handoff');
    const stop = deferredMcpStartup(async () => { launches++; }, 1);
    stop.warmed();
    stop.listen();
    stop.pause();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(launches, 1, 'shutdown cancels pending launch');
    const original = crypto.pbkdf2Sync;
    let onMainThread = 0;
    (crypto as any).pbkdf2Sync = (...args: any[]) => { onMainThread += 1; return (original as any)(...args); };
    try {
      const plugins = await listPluginReferences();
      assert.ok(Array.isArray(plugins));
      for (const key of keys) assert.equal(vault.get(key, 'test')?.expose(), `value of ${key}`);
      assert.equal(onMainThread, 0, 'no key is derived on the main thread');
    } finally { (crypto as any).pbkdf2Sync = original; }
    (vault as any).prewarmDerivedKeysAsync = async () => { throw new Error('warm-up failed'); };
    assert.ok(Array.isArray(await listPluginReferences()), 'a failed warm-up still returns the list');
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'settings.router.ts'), 'utf8');
    assert.match(route, /'\/api\/chat\/plugin-references'[\s\S]{0,250}listPluginReferences\(\)/, 'the route uses it');
    console.log('PASS the plugin list waits for the vault warm-up');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
