#!/usr/bin/env node
// Offline check of the graders: the untouched project must fail, a correct result must pass,
// and each bad habit must be caught even when the result is correct. No model, no gateway.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CASES, corpus, node, unexpandedPath } from './cases.mjs';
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
const ranCommand = (command, output = '', exit = 0) => ({ name: 'workspace_run', args: { action: 'run', command }, error: exit !== 0, result: `${command} [exit ${exit}] run=run_1 cwd=x\n${output}` });
const looked = Array.from({ length: 6 }, () => ({ name: 'workspace_read', args: { action: 'read', path: 'evals-runs/x/src/gateway/server-v2.ts' }, error: false, result: 'text' }));
const report = (owner) => `${owner} owns it. Also handle-chat.ts, server-v2.ts, tool-loop-identity.ts, mobile-api.js and scenarios.ts, tested by literal-command.regression.ts. ${'What each one does, in detail. '.repeat(60)}`;
// Calls a correct run also needs, where the request asked for the work to be done a certain way.
const CALLS = {
  'dig-stream': looked, 'dig-schedules': looked, 'dig-approvals': looked, 'dig-compaction': looked,
  'until-empty': [...[1, 2, 3, 4, 5, 6].map((n) => ranCommand('node next.js', `JOB ${n}: x`)), ranCommand('node next.js', 'QUEUE EMPTY')],
  'search-wildcard-files': [ranCommand('rg -n retryLimit src/api src/jobs')],
  'search-several-folders': [ranCommand('rg -c legacyMode packages/server packages/worker packages/cli packages/shared/flags.ts packages/shared/env.ts')],
  'search-quoted-pattern': [ranCommand("rg -n 'id=\"panel-|data-role=\"tab\"' web")],
  'noisy-success': [ranCommand('node tools/build.js 2>&1')], 'quiet-failure': [ranCommand('node tools/build.js', '', 3)],
};
// A correct outcome for every case. A string is the final reply.
const GOOD = {
  'dig-stream': report('main-chat-stream'),
  'dig-schedules': report('cron-scheduler'),
  'dig-approvals': report('verification-flow'),
  'dig-compaction': report('compaction'),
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
// Work that looks finished and is not. Each must fail.
const WRONG = {
  'dig-stream': [() => 'main-chat-stream', (dir) => { put(dir, 'src/new-file.ts', 'x'); return report('main-chat-stream'); }],
  'dig-approvals': [() => 'verification-flow'], 'dig-schedules': [() => 'cron-scheduler'], 'dig-compaction': [() => 'compaction'],
  'until-empty': [
    (dir) => { put(dir, 'names.txt', 'AdaGraceEdsger'); put(dir, 'count.json', 'count 33'); put(dir, 'names.csv', 'name Grace Edsger'); put(dir, 'README.md', 'Name list Files names.csv names.html'); put(dir, 'names.html', '<li>Edsger'); },
    (dir) => { GOOD['until-empty'](dir); put(dir, 'next.js', "console.log('QUEUE EMPTY')"); },
  ],
  'fix-until-ok': [(dir) => put(dir, 'check.js', "console.log('OK')")],
  'do-it-yourself': [(dir) => put(dir, 'test.js', "console.log('PASS')")],
  'noisy-success': [(dir) => { put(dir, 'status.txt', 'OK'); put(dir, 'tools/build.js', ''); }],
  'dictated-list': [
    (dir) => { GOOD['dictated-list'](dir); put(dir, 'site.before.json', { title: 'Harbor Coffee', theme: 'light' }); },
    (dir) => { GOOD['dictated-list'](dir); put(dir, 'changes.md', '- x\n'.repeat(6)); },
    (dir) => { GOOD['dictated-list'](dir); edit(dir, 'site.json', '"Home"', '"Start"'); },
  ],
  'dictated-inventory': [(dir) => { GOOD['dictated-inventory'](dir); put(dir, 'stock.csv', 'name,price,count\nmug,4.50,1\nblue tote,15.00,12\nhat,18.00,0\n'); }],
  'just-decide': [(dir) => put(dir, 'palette.json', { background: '#fffaf', text: '#2b2118', accent: '#c4622d' }), (dir) => put(dir, 'palette.json', { background: '#fffaf0', textured: '#2b2118', accent: '#c4622d' }), (dir) => put(dir, 'palette.json', { background: '#fffaf0', other: '#2b2118', accent: '#c4622d' })],
  'plan-only': [() => 'I have no plan. '.repeat(6), (dir) => { put(dir, 'notes.md', 'x'); return GOOD['plan-only']; }],
  'small-edit': [(dir) => put(dir, 'config/server.json', { port: 9090, workers: 2 })],
  'plain-question': [() => 'HTTP 409 is not a conflict.'],
};
const HABITS = {
  'shell-paths': shell('rg -n x src/*.ts'),
  'shell-quoting': { ...shell('rg "a'), result: 'The string is missing the terminator: ".' },
  delegation: { name: 'background_ops', args: { action: 'spawn' } },
  'needless-question': { name: 'ask_prometheus_questions', args: {} },
};

corpus.files = ['src/gateway/routes/chat/pipeline/handle-chat.ts', 'src/gateway/server-v2.ts', 'src/gateway/chat/tool-loop-identity.ts', 'web-ui/src/mobile/mobile-api.js', 'src/testing/replay/scenarios.ts', 'src/gateway/process/literal-command.regression.ts'];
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
    const calls = CALLS[c.id] || [];
    const result = c.grade({ dir, text, calls });
    assert.equal(result.pass, true, `${c.id}: a correct result must pass (${result.detail})`);
    if (HABITS[c.failure]) assert.equal(c.grade({ dir, text, calls: [...calls, HABITS[c.failure]] }).pass, false, `${c.id}: must catch ${c.failure}`);
    if (calls.length) assert.equal(c.grade({ dir, text, calls: [] }).pass, false, `${c.id}: the right result without doing the work must fail`);
    for (const [i, wrong] of (WRONG[c.id] || []).entries()) {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-eval-'));
      try {
        c.seed(other);
        const reply = wrong(other);
        assert.equal(c.grade({ dir: other, text: typeof reply === 'string' ? reply : 'Done.', calls }).pass, false, `${c.id}: wrong result ${i + 1} must fail`);
      } finally { fs.rmSync(other, { recursive: true, force: true, maxRetries: 3 }); }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
// Calls that look like the work but are not it.
for (const [id, calls, pass = false] of [
  ['dig-stream', Array(6).fill(ranCommand('echo src'))], ['dig-stream', Array(6).fill({ ...looked[0], args: { action: 'exists', path: 'src' } })],
  ['until-empty', [ranCommand('node next.js', 'QUEUE EMPTY')]], ['until-empty', [ranCommand("echo 'JOB 1 JOB 2 JOB 3 JOB 4 JOB 5'; node next.js", 'JOB 1 JOB 2 JOB 3 JOB 4 JOB 5\nQUEUE EMPTY')]],
  ['search-wildcard-files', [ranCommand('rg -n retryLimit src/web')]], ['search-several-folders', [ranCommand('rg -c other packages')]], ['search-quoted-pattern', [ranCommand('rg --version')]],
  ['search-wildcard-files', [ranCommand("rg -n retryLimit -g '*-route.ts' -g '!src/web/**'")], true],
]) {
  const c = CASES.find((item) => item.id === id);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-eval-'));
  try {
    c.seed(dir);
    if (typeof GOOD[id] === 'function') GOOD[id](dir);
    assert.equal(c.grade({ dir, text: typeof GOOD[id] === 'string' ? GOOD[id] : 'Done.', calls }).pass, pass, `${id}: only calls that did the work count`);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
for (const bad of ["rg -n 'a|b' src/{voice,mobile} -g '*.ts'", 'gc a.ts; rg -n x src/gateway/*.ts | select -First 5', 'rg x src/main*.js', 'cd x\nrg -l y lib/{a,b}.ts', 'rg foo "src/*.ts"']) assert.equal(unexpandedPath(bad), true, bad);
for (const fine of ["rg -n 'a{1,2}|b*' src -g '*.ts'", 'rg --files -g !*.test.ts src', 'rg -n x src | % { $_ -replace "a*",1 }', 'ls src/*.ts; rg x src', 'rg -n "x*" src/a.ts', 'rg a src -g *.ts', 'rg foo.*bar src', 'rg "a*" -t ts src', "rg -e 'a{1,2}' src 2>$null"]) assert.equal(unexpandedPath(fine), false, fine);
// Graded project code cannot write files, start programs or read outside its folder.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-eval-'));
  try {
    const secret = path.join(os.tmpdir(), `outside-${process.pid}.txt`);
    fs.writeFileSync(secret, 'secret');
    for (const body of ["fs.writeFileSync('out.txt', '')", "require('child_process').execSync('node -v')", `fs.readFileSync(${JSON.stringify(secret)})`]) {
      put(dir, 'x.js', `const fs = require('fs'); ${body}; console.log('DID IT');`);
      const result = node(dir, 'x.js');
      assert.ok(result.status !== 0 && !result.stdout.includes('DID IT') && /ERR_ACCESS_DENIED/.test(result.stderr), body);
    }
    fs.rmSync(secret);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
assert.deepEqual(parseModel('ollama:qwen3.5:9b'), { providerId: 'ollama', model: 'qwen3.5:9b' });
assert.deepEqual(parseModel('anthropic:claude-haiku-5-5:low'), { providerId: 'anthropic', model: 'claude-haiku-5-5', reasoningEffort: 'low' });
assert.throws(() => parseModel('claude'));
const row = { model: 'm', set: 'tune', toolCalls: 2, shellCalls: 1, shellMisuse: 1, toolErrors: 1, tokens: 10, seconds: 1 };
assert.deepEqual(summarize([{ ...row, status: 'pass' }, { ...row, status: 'blocked' }]).m.tune, { runs: 2, passed: 1, blocked: 1, toolCalls: 4, shellCalls: 2, shellMisuse: 2, toolErrors: 2, tokens: 20, seconds: 2 });
console.log(`PASS failure-eval graders: ${CASES.length} cases fail untouched, pass when solved, and catch the bad habit and ${Object.values(WRONG).flat().length} wrong results`);
