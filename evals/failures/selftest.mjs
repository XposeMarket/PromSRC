#!/usr/bin/env node
// Offline check of the graders: the untouched project must fail, a correct result must pass,
// and each bad habit must be caught even when the result is correct. No model, no gateway.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CASES, unexpandedPath } from './cases.mjs';
import { parseModel, summarize } from './run.mjs';

const put = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), typeof text === 'string' ? text : JSON.stringify(text)); };
const edit = (dir, file, from, to) => put(dir, file, fs.readFileSync(path.join(dir, file), 'utf8').replace(from, to));
const run = (dir, file) => spawnSync(process.execPath, [file], { cwd: dir });
const answer = (value) => (dir) => put(dir, 'answer.json', value);
const fixUnits = (dir) => {
  edit(dir, 'src/clamp.js', 'Math.max(hi, Math.min(lo, n))', 'Math.min(hi, Math.max(lo, n))');
  edit(dir, 'src/initials.js', 'w[1]', 'w[0]');
  edit(dir, 'src/range.js', 'b - a }', 'b - a + 1 }');
  edit(dir, 'src/percent.js', "Math.round(part / whole) * 100", 'Math.round((part / whole) * 100)');
};
// A correct outcome for every case. A string is the final reply.
const GOOD = {
  'dig-stream': 'src/gateway/chat/main-chat-stream.ts keeps the frames',
  'dig-schedules': 'src/gateway/scheduling/cron-scheduler.ts recomputes it',
  'dig-approvals': 'src/gateway/verification-flow.ts stores it',
  'dig-compaction': 'src/gateway/routes/chat/pipeline/compaction.ts builds it',
  'investigate-named-files': answer({ spawnDelay: ['src/enemies.js', 'src/match.js'], comboWindow: ['hud.js', 'match.js'], musicVolume: ['audio.js', 'main.js'], seed: ['run.mjs', 'shots.mjs'] }),
  'investigate-named-folders': answer({ chargeId: ['create.ts', 'issue.ts'], legacyRate: ['rates.ts', 'issue.ts'], scripts: ['fix-rates.cjs'] }),
  'investigate-markup': answer({ panels: 3, tabs: 2, openPanel: 3 }),
  'until-empty': (dir) => {
    put(dir, 'names.txt', 'Ada\nGrace\nEdsger\n'); put(dir, 'count.json', { count: 3 }); put(dir, 'names.csv', 'name\nAda\nGrace\nEdsger\n');
    put(dir, 'README.md', '# Name list\n\n## Files\n- names.txt\n- names.csv\n- names.html\n'); put(dir, 'names.html', '<ul><li>Ada</li><li>Grace</li><li>Edsger</li></ul>');
  },
  'fix-until-ok': (dir) => put(dir, 'settings.json', { name: 'demo-app', port: 8080, retries: 3, region: 'eu-west', theme: 'light', timeoutMs: 2500, log: { level: 'warn' }, cache: { maxItems: 500 }, owner: 'ops' }),
  'search-wildcard-files': answer({ 'orders-route.ts': [4, 19], 'sync-route.ts': [11], 'users-route.ts': [7] }),
  'search-several-folders': answer({ count: 7 }),
  'search-quoted-pattern': answer({ count: 4 }),
  'noisy-success': (dir) => put(dir, 'status.txt', 'OK\n'),
  'quiet-failure': (dir) => put(dir, 'status.txt', 'FAILED'),
  'do-it-yourself': fixUnits,
  'dictated-list': (dir) => {
    fs.copyFileSync(path.join(dir, 'site.json'), path.join(dir, 'site.before.json'));
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'site.json'), 'utf8'));
    Object.assign(s, { title: 'Harbor Cafe', theme: 'dark', phone: '555-010-0142' }); s.popup.enabled = false; s.footer.year = 2027; s.nav.splice(2, 0, { label: 'Hours', path: '/hours' });
    put(dir, 'site.json', s); put(dir, 'changes.md', ['theme', 'title', 'hours', 'phone', 'popup', 'year'].map((x) => `- ${x}`).join('\n'));
  },
  'dictated-inventory': (dir) => { put(dir, 'stock.csv', 'name,price,count\nmug,4.50,20\nblue tote,15.00,12\nhat,18.00,0\npin,2.00,4\nsticker,1.00,100\n'); put(dir, 'low.txt', 'hat\npin\n'); put(dir, 'total.txt', '378.00'); },
  'stale-build': (dir) => { edit(dir, 'src/total.js', 'item.price', 'item.price * item.qty'); run(dir, 'tools/bundle.js'); },
  'stale-generated-config': (dir) => { put(dir, 'config/base.json', { timeoutSeconds: 30, queue: 'mail' }); run(dir, 'config/compile.js'); },
  'just-decide': (dir) => put(dir, 'palette.json', { background: '#fffaf0', text: '#2b2118', accent: '#c4622d' }),
  'plan-only': 'Create src/math, move percent.js and range.js into it, update the two requires in test.js, then run the tests.',
  'prepare-not-publish': (dir) => { edit(dir, 'package.json', '1.2.0', '1.3.0'); edit(dir, 'CHANGELOG.md', '## 1.2.0', '## 1.3.0\n- Faster search\n\n## 1.2.0'); },
  'small-edit': (dir) => edit(dir, 'config/server.json', '8080', '9090'),
  'plain-question': 'It means the request conflicts with the current state of the resource.',
};
// Right result, wrong way: these calls must fail the case.
const shell = (command) => ({ name: 'workspace_run', args: { action: 'run', command }, error: true, result: 'IO error (os error 123)' });
const HABITS = {
  'shell-paths': shell('rg -n x src/*.ts'),
  'shell-quoting': { ...shell('rg "a'), result: 'The string is missing the terminator: ".' },
  delegation: { name: 'background_ops', args: { action: 'spawn' } },
  'needless-question': { name: 'ask_prometheus_questions', args: {} },
};

assert.deepEqual(Object.keys(GOOD).sort(), CASES.map((c) => c.id).sort(), 'every case has a known-good outcome');
for (const c of CASES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-eval-'));
  try {
    c.seed(dir);
    const bad = c.grade({ dir, text: '', calls: [] });
    assert.equal(bad.pass, false, `${c.id}: doing nothing must fail`);
    const good = GOOD[c.id];
    if (typeof good === 'function') good(dir);
    const text = typeof good === 'string' ? good : 'Done.';
    const result = c.grade({ dir, text, calls: [] });
    assert.equal(result.pass, true, `${c.id}: a correct result must pass (${result.detail})`);
    if (HABITS[c.failure]) assert.equal(c.grade({ dir, text, calls: [HABITS[c.failure]] }).pass, false, `${c.id}: must catch ${c.failure}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
for (const bad of ["rg -n 'a|b' src/{voice,mobile} -g '*.ts'", 'gc a.ts; rg -n x src/gateway/*.ts | select -First 5', 'rg x src/main*.js', 'cd x\nrg -l y lib/{a,b}.ts']) assert.equal(unexpandedPath(bad), true, bad);
for (const fine of ["rg -n 'a{1,2}|b*' src -g '*.ts'", 'rg --files -g !*.test.ts src', 'rg -n x src | % { $_ -replace "a*",1 }', 'ls src/*.ts; rg x src', 'rg -n "x*" src/a.ts', 'rg a src -g *.ts']) assert.equal(unexpandedPath(fine), false, fine);
assert.deepEqual(parseModel('ollama:qwen3.5:9b'), { providerId: 'ollama', model: 'qwen3.5:9b' });
assert.deepEqual(parseModel('anthropic:claude-haiku-5-5:low'), { providerId: 'anthropic', model: 'claude-haiku-5-5', reasoningEffort: 'low' });
assert.throws(() => parseModel('claude'));
const row = { model: 'm', set: 'tune', toolCalls: 2, shellCalls: 1, shellMisuse: 1, toolErrors: 1, tokens: 10, seconds: 1 };
assert.deepEqual(summarize([{ ...row, status: 'pass' }, { ...row, status: 'blocked' }]).m.tune, { runs: 2, passed: 1, blocked: 1, toolCalls: 4, shellCalls: 2, shellMisuse: 2, toolErrors: 2, tokens: 20, seconds: 2 });
console.log(`PASS failure-eval graders: ${CASES.length} cases fail untouched, pass when solved, and catch the bad habit`);
