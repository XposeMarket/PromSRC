import assert from 'node:assert/strict';
import { formatCompactSkillList } from './skills-executor';

const first = { id: 'example-workflow', name: 'Example Workflow', health: { state: 'ready' }, triggers: [], eligibility: { status: 'ready' },
  description: 'Keep  spaces\nand "quotes"', categories: ['examples'], requiredTools: ['workspace_read'] };
const catalog = [first, { ...first, id: 'second' }, { ...first, id: 'disabled', executionEnabled: false }];
for (const args of [{}, { query: first.id, include_descriptions: true, include_match_details: true, limit: 1 }]) {
  const text = formatCompactSkillList(catalog, args);
  const data = JSON.parse(text);
  assert.equal(data.totalInstalled, 3);
  assert.equal(data.availableCount, 2);
  assert.equal(data.unavailableOmittedCount, 1);
  assert.equal(data.skills[0].id, first.id);
  assert.equal(data.skills[0].description, args.query ? first.description : undefined);
  assert.equal(data.returnedCount, args.limit ?? 2);
  assert.equal(data.skills.length, data.returnedCount);
  assert.equal(text, JSON.stringify(data), 'avoid whitespace overhead in skill discovery results');
}
console.log('PASS compact skill discovery and detailed lookup');
