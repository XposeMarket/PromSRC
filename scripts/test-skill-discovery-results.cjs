// Run with node --require tsx/cjs. Exercise the capability that callers actually use.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-discovery-results-'));
  try {
    process.env.PROMETHEUS_DATA_DIR = root;
    process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
    fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR);
    const { skillsCapabilityExecutor } = require('../src/gateway/agents-runtime/capabilities/skills-executor.ts');
    const base = { name: 'Layout', triggers: [], categories: [], requiredTools: [], description: '', health: { state: 'ready' }, eligibility: { status: 'ready' } };
    const fixtures = [{ ...base, id: 'layout' }, { ...base, id: 'hidden-layout', executionEnabled: false }, { ...base, id: 'blocked-layout', status: 'blocked' }];
    let refreshes = 0;
    async function list(skills, args) {
      const skillsManager = { refreshSkillsIfChanged: () => refreshes++, getAll: () => skills };
      const result = await skillsCapabilityExecutor.execute({ name: 'skill_list', args, deps: { skillsManager } });
      assert.equal(result.error, false);
      return result.result;
    }
    assert.match(await list([], {}), /No skills installed/);
    for (const args of [{}, { query: 'Layout' }, { query: 'layout', include_match_details: true }]) {
      const result = JSON.parse(await list(fixtures, args));
      assert.equal(result.availableCount, 1);
      assert.equal(result.unavailableOmittedCount, 2);
      assert.deepEqual(result.skills.map(s => s.id), ['layout']);
      if (args.query) assert.equal(result.strongMatchCount, 1);
    }
    assert.deepEqual(JSON.parse(await list(fixtures, { query: 'unrelated quasar' })).skills, []);
    assert.equal(refreshes, 5);
    console.log('PASS skill_list: empty, unfiltered, exact name, exact id, unrelated; disabled and blocked omitted');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
