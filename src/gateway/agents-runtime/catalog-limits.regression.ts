import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-catalog-limits-'));
  const workspacePath = path.join(root, 'workspace');
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_APP_DATA_DIR = root;
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
  process.env.PROMETHEUS_WORKSPACE_DIR = workspacePath;
  fs.mkdirSync(workspacePath, { recursive: true });
  try {
    const { normalizeCreativeWrapperTool } = require('./wrapper-normalizers') as typeof import('./wrapper-normalizers');
    const { handleCreativeTool } = require('./handlers/creative') as typeof import('./handlers/creative');
    const { BUILTIN_CREATIVE_LIBRARY_PACKS } = require('../creative/custom-registries') as typeof import('../creative/custom-registries');
    async function list(offset: number, limit: number) {
      const routed = normalizeCreativeWrapperTool('creative_project', { action: 'list_library_packs', limit, offset })!;
      const reply = await handleCreativeTool({ name: routed.name, args: routed.args, workspacePath, deps: {}, sessionId: 'catalog-fixture' });
      assert.equal(reply.error, false);
      const parsed = JSON.parse(reply.result.slice(reply.result.indexOf('{')));
      assert.deepEqual(parsed, reply.data, 'no hidden duplicate catalogs or unrequested element payloads');
      return parsed;
    }
    const first = await list(0, 1);
    assert.equal(first.libraries.length, 1);
    assert.equal(first.nextOffset, 1);
    assert.equal(first.total, BUILTIN_CREATIVE_LIBRARY_PACKS.length);
    assert.equal('elements' in first.libraries[0], false);
    const rest = await list(first.nextOffset, 100);
    assert.equal(rest.nextOffset, null);
    assert.deepEqual([...first.libraries, ...rest.libraries].map(pack => pack.id), BUILTIN_CREATIVE_LIBRARY_PACKS.map(pack => pack.id));
    assert.deepEqual((await list(first.total, 1)).libraries, []);

    const { getConfig } = require('../../config/config') as typeof import('../../config/config');
    const { automationDashboardTool } = require('../scheduling/schedule-admin-tools') as typeof import('../scheduling/schedule-admin-tools');
    const { createManagedTeam } = require('../teams/managed-teams') as typeof import('../teams/managed-teams');
    getConfig().updateConfig({ agents: ['alice', 'bob'].map(id => ({ id, name: id, workspace: path.join(root, id) })) } as any);
    for (const id of ['alice', 'bob']) createManagedTeam({ name: id, description: '', subagentIds: [id], teamContext: '', managerSystemPrompt: '' });
    const dashboard = (extra: object) => automationDashboardTool({ getJobs: () => [] } as any, { include: ['agents', 'teams'], ...extra }).data as any;
    const small = dashboard({ limit: 1 });
    assert.equal(small.agents.length, 1);
    assert.equal(small.teams.length, 1);
    assert.equal(small.counts.agents, dashboard({}).agents.length, 'totals must describe all matches');
    assert.equal(small.counts.teams, 2);
    const focused = dashboard({ limit: 1, agent_id: 'bob' });
    assert.equal(focused.agents[0].id, 'bob');
    assert.equal(focused.teams, undefined);
    assert.equal(dashboard({ include: [] }).agents, undefined);
    console.log('Creative library pagination and automation roster limits: PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
