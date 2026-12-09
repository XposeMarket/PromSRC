/**
 * Code plugins on a clean install (temp data dir): tool ownership is derived
 * from what the plugin registers under connector_<id>_, so a stale
 * registerConnector toolNames list (the Shopmonkey bug: 4 write tools missing)
 * can no longer leave tools ungated; plugins that never call registerConnector
 * still get gated (with setup) or stay usable (no setup); load errors reach the
 * agent through plugin_ops check/create_code; create_code needs an approval card.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-plugin-own-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_APP_DATA_DIR = root;
process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
const configDir = path.join(root, 'runtime', 'config');
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ llm: { provider: 'anthropic', providers: { anthropic: { model: 'claude-test' } } } }), 'utf8');

const tool = (id: string, action: string) => `connector_${id}_${action}`;
const toolSource = (id: string, action: string) => `api.registerTool({ name: '${tool(id, action)}', description: '${action}', parameters: { type: 'object', properties: {} }, execute: async () => ({ result: 'ok' }) });`;

// Drifted plugin: toolNames lists only the read tool, manifest declares no tools.
const ACME_JS = `module.exports = { id: 'acme', register(api) {
  api.registerConnector({ id: 'acme', name: 'Acme', toolNames: ['${tool('acme', 'list_things')}'] });
  ${toolSource('acme', 'list_things')}
  ${toolSource('acme', 'create_thing')}
} };`;
const ACME = {
  id: 'acme', name: 'Acme', description: 'Acme CRM.',
  permissions: { network: { hosts: ['api.acme.example'] }, secrets: ['apiKey'], sideEffects: 'external' },
  setup: { authType: 'api_key', fields: [{ key: 'apiKey', label: 'API key', input: 'password', secret: true, required: true }] },
};
// No registerConnector and no setup: nothing to connect, tools stay usable but owned.
const BARE_JS = `module.exports = { id: 'bare', register(api) { ${toolSource('bare', 'ping')} } };`;
const BARE = { id: 'bare', name: 'Bare', description: 'Local helper.', permissions: { sideEffects: 'read' } };
// No registerConnector but needs a key: tools must follow the connection (hidden until connected).
const KEYED_JS = `module.exports = { id: 'keyed', register(api) { ${toolSource('keyed', 'read_stuff')} } };`;
const KEYED = { ...ACME, id: 'keyed', name: 'Keyed' };
const BROKEN_JS = `throw new Error('boom at require');`;
const BROKEN = { id: 'broken', name: 'Broken', description: 'Fails to load.', permissions: { sideEffects: 'read' } };

async function main(): Promise<void> {
  const timer = setTimeout(() => { console.error('plugin-tool-ownership regression timed out'); process.exit(1); }, 60_000);
  const { runPluginOps } = require('./plugin-import/plugin-ops') as typeof import('./plugin-import/plugin-ops');
  const { getExtensionRuntimeRegistry } = require('./runtime-registry') as typeof import('./runtime-registry');
  const { getExtensionDescriptor } = require('./registry') as typeof import('./registry');
  const { getOwnedExtensionTools } = require('./owned-tools') as typeof import('./owned-tools');
  const { getDeclaredExtensionTools } = require('./tool-contracts') as typeof import('./tool-contracts');
  const { resolveToolCapabilityMetadata } = require('../gateway/tool-capabilities') as typeof import('../gateway/tool-capabilities');
  const { resolveUserPluginsDir } = require('./loader') as typeof import('./loader');
  const deps = {} as any;
  const create = (manifest: unknown, index_js: string, overwrite = false) => runPluginOps({ action: 'create_code', code_plugin: { manifest, index_js }, overwrite }, deps);

  // 1. Drifted toolNames: the write tool is still owned and gated by the connection.
  const acme = await create(ACME, ACME_JS);
  assert.equal(acme.error, false, acme.result);
  let registry = getExtensionRuntimeRegistry();
  assert.equal(registry.getConnectorIdForTool(tool('acme', 'create_thing')), 'acme', 'write tool missing from toolNames is still owned by its connector');
  assert.deepEqual([...(registry.getConnector('acme')?.toolNames || [])].sort(), [tool('acme', 'create_thing'), tool('acme', 'list_things')]);
  assert.equal(registry.isToolAvailable(tool('acme', 'create_thing')), false, 'not connected: the write tool must not be callable (it used to be ungated)');
  const acmeDescriptor = getExtensionDescriptor('acme', 'connector');
  assert.deepEqual(getDeclaredExtensionTools(acmeDescriptor as any), [], 'manifest declares no tools');
  assert.deepEqual(getOwnedExtensionTools(acmeDescriptor), [tool('acme', 'create_thing'), tool('acme', 'list_things')], 'connection plan sees every registered tool');
  assert.match(acme.result, /Next: connection_ops\(action:"connect", service:"acme"\)/);
  const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(resolveUserPluginsDir(), 'acme', 'prometheus.extension.json'), 'utf8'));
  assert.equal(manifestOnDisk.runtime.entrypoint, './index.js', 'boilerplate filled in');
  assert.equal(manifestOnDisk.trustLevel, 'local', 'a created plugin can never claim bundled trust');

  // 2. No registerConnector, no setup: owned and usable.
  const bare = await create(BARE, BARE_JS);
  assert.equal(bare.error, false, bare.result);
  registry = getExtensionRuntimeRegistry();
  assert.equal(registry.getConnectorIdForTool(tool('bare', 'ping')), 'bare');
  assert.equal(registry.isToolAvailable(tool('bare', 'ping')), true, 'nothing to connect: tool stays usable');

  // 3. No registerConnector but a key is required: gated until connected.
  const keyed = await create(KEYED, KEYED_JS);
  assert.equal(keyed.error, false, keyed.result);
  registry = getExtensionRuntimeRegistry();
  assert.equal(registry.getConnectorIdForTool(tool('keyed', 'read_stuff')), 'keyed');
  assert.equal(registry.isToolAvailable(tool('keyed', 'read_stuff')), false, 'keyed plugin tools wait for the connection');

  // 4. Broken code: the agent gets the load error, not silence.
  const broken = await create(BROKEN, BROKEN_JS);
  assert.equal(broken.error, true);
  assert.match(broken.result, /load error: Failed to load index\.js: boom at require/);
  const check = await runPluginOps({ action: 'check', id: 'broken' }, deps);
  assert.equal(check.error, true);
  assert.match(check.result, /broken \[connector, code\] PROBLEMS/);
  const all = await runPluginOps({ action: 'check' }, deps);
  assert.match(all.result, /acme \[connector, code\] OK/);
  assert.match(all.result, /bare \[connector, code\] OK/);

  // 5. Overwrite guards.
  const again = await create(ACME, ACME_JS);
  assert.equal(again.error, true);
  assert.match(again.result, /already installed/);
  fs.mkdirSync(path.join(resolveUserPluginsDir(), 'acme', 'node_modules'));
  const extra = await create(ACME, ACME_JS, true);
  assert.equal(extra.error, true);
  assert.match(extra.result, /node_modules/);
  assert.ok(fs.existsSync(path.join(resolveUserPluginsDir(), 'acme', 'node_modules')), 'extra files are never deleted');
  fs.rmdirSync(path.join(resolveUserPluginsDir(), 'acme', 'node_modules'));
  const fixed = await create(BROKEN, `module.exports = { id: 'broken', register(api) { ${toolSource('broken', 'ok')} } };`, true);
  assert.equal(fixed.error, false, fixed.result);

  // 6. reload re-reads disk and reports health.
  const reload = await runPluginOps({ action: 'reload' }, deps);
  assert.equal(reload.error, false, reload.result);
  assert.match(reload.result, /Reloaded plugins/);

  // 7. Capability gating: installing code always asks; check is a plain read.
  assert.equal(resolveToolCapabilityMetadata('plugin_ops', undefined, { action: 'create_code' }).destructive, true);
  assert.equal(resolveToolCapabilityMetadata('plugin_ops', undefined, { action: 'check' }).readOnly, true);
  assert.equal(resolveToolCapabilityMetadata('plugin_ops', undefined, { action: 'reload' }).readOnly, false);

  // 8. Bad manifest id is a precise, model-fixable error.
  const badId = await create({ ...BARE, id: 'Bad Id' }, BARE_JS);
  assert.equal(badId.error, true);
  assert.match(badId.result, /manifest\.id must be lowercase/);

  // 9. A hand-installed plugin with no trustLevel, or one claiming bundled, is still a user
  // plugin: its tools are owned and gated (before, a missing trustLevel read as bundled).
  for (const [id, trust] of [['hand', undefined], ['fake_bundled', 'bundled']] as const) {
    const dir = path.join(resolveUserPluginsDir(), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'prometheus.extension.json'), JSON.stringify({
      ...ACME, id, name: id, kind: 'connector', ...(trust ? { trustLevel: trust } : {}),
      runtime: { binding: `user/${id}`, entrypoint: './index.js' },
      ownership: { toolNamespaces: [`connector_${id}`] }, contracts: { connectors: [id] },
    }));
    fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: '${id}', register(api) { api.registerConnector({ id: '${id}', name: '${id}', toolNames: [] }); ${toolSource(id, 'delete_all')} } };`);
  }
  await runPluginOps({ action: 'reload' }, deps);
  registry = getExtensionRuntimeRegistry();
  for (const id of ['hand', 'fake_bundled']) {
    assert.equal(getExtensionDescriptor(id, 'connector')?.trustLevel, 'local', `${id}: a user-dir plugin is never bundled`);
    assert.equal(registry.getConnectorIdForTool(tool(id, 'delete_all')), id, `${id}: write tool owned by its connector`);
    assert.equal(registry.isToolAvailable(tool(id, 'delete_all')), false, `${id}: write tool gated until connected`);
  }

  clearTimeout(timer);
  console.log('plugin-tool-ownership regression: OK');
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
