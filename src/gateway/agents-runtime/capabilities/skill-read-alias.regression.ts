import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillsManager } from '../../skills-runtime/skills-manager';
import { skillsCapabilityExecutor } from './skills-executor';

// Dec 9 2026 tool_audit: skill_read({"name":"pr-pipeline"}) failed 4 times with "id is required".
async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-read-alias-'));
  try {
    const manager = new SkillsManager(path.join(root, 'skills'));
    manager.createBundle({ id: 'deploy', name: 'Software deployment', description: 'Build and deploy software.', instructions: '# Deployment\n\nDEPLOY_BODY_MARKER' } as any);
    const read = (args: any) => skillsCapabilityExecutor.execute({ name: 'skill_read', args, sessionId: 'alias_test', workspacePath: root, deps: { skillsManager: manager } as any });

    for (const args of [{ id: 'deploy' }, { skill_id: 'deploy' }, { name: 'deploy' }, { name: ' deploy ' }]) {
      const result = await read(args);
      assert.equal(result.error, false, JSON.stringify(args));
      assert.match(String(result.result), /DEPLOY_BODY_MARKER/, JSON.stringify(args));
    }
    const idWins = await read({ id: 'deploy', name: 'other' });
    assert.equal(idWins.error, false, 'explicit id takes precedence over name');
    const missing = await read({ name: 'nope' });
    assert.equal(missing.error, true);
    assert.match(String(missing.result), /not found/);
    const empty = await read({});
    assert.equal(empty.error, true);
    assert.match(String(empty.result), /id is required/);

    // The legacy handler path (handlers/memory.ts) resolves the same alias.
    const legacy = fs.readFileSync(path.join(__dirname, '..', 'handlers', 'memory.ts'), 'utf8');
    const at = legacy.indexOf("case 'skill_read': {");
    assert.ok(at > 0, 'legacy skill_read case exists');
    assert.match(legacy.slice(at, at + 400), /args\.id \|\| args\.skill_id \|\| args\.name/);
    console.log('skill-read-alias: passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
