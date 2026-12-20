import assert from 'node:assert/strict';
import { selectProjectProfile } from './project-profile';

const profile = [
  '## identity', 'Global preference', '## projects', '- [m:a] Aurora: active detail',
  `- [m:b] Borealis: ${'unrelated facts '.repeat(30)}`,
  '- [m:c] Borealis: never publish', '- [m:d] Borealis: linked to Aurora',
  '- [m:e] Borealis: multipart', '  continuation', '## other', '- [m:f] Borealis: outside',
].join('\n');
const scoped = selectProjectProfile(profile, 'fix Aurora', 'Aurora');
assert.ok(!scoped.includes('unrelated facts'));
for (const text of ['Global preference','active detail','never publish','linked to Aurora','multipart','continuation','outside','Borealis L5']) assert.ok(scoped.includes(text), text);
for (const query of ['fix it','compare Aurora and Borealis','remember Aurora','Aurora with Borealis','resume Aurora']) assert.equal(selectProjectProfile(profile,query,''),profile);
assert.equal(selectProjectProfile(profile,'fix Aurora','Borealis'),profile);
assert.equal(selectProjectProfile('', 'fix Aurora', ''), '');
console.log('project profile checks passed');
