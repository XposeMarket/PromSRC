#!/usr/bin/env node
// Runs the recurring-failure cases (cases.mjs) against real models through a real
// gateway, so the assembled system prompt, tool schemas and skills are the ones
// users get. See README.md in this folder.
//
//   node evals/failures/run.mjs --gateway http://127.0.0.1:18804 --workspace <its workspace> \
//     --model anthropic:claude-haiku-5-5:low --repeats 3 --label baseline
//   node evals/failures/run.mjs --report evals/results/failures-baseline.json,evals/results/failures-final.json
//
// The workspace must contain a file named .eval-sandbox. That keeps this runner off a
// gateway someone uses: turns here run unattended and write files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CASES, shellMisuse } from './cases.mjs';
import { runTurn } from '../run-gateway-evals.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Changes whenever a case or grader does, so scores from different suites are never mixed.
const suite = crypto.createHash('sha256').update(fs.readFileSync(path.join(here, 'cases.mjs'), 'utf8').replaceAll('\r\n', '\n')).digest('hex').slice(0, 12);
const arg = (name, fallback) => {
  const values = process.argv.flatMap((value, i, list) => (value === `--${name}` ? [list[i + 1]] : []));
  return values.length ? values : [fallback];
};

export function parseModel(spec) {
  const [providerId, ...rest] = String(spec || '').split(':');
  const reasoningEffort = /^(none|minimal|low|medium|high|xhigh)$/.test(rest.at(-1) || '') ? rest.pop() : undefined;
  const model = rest.join(':');
  if (!providerId || !model) throw new Error(`--model needs provider:model[:effort], got "${spec}"`);
  return { providerId, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export function summarize(rows) {
  const out = {};
  for (const row of rows) {
    const s = ((out[row.model] ||= {})[row.set] ||= { runs: 0, passed: 0, blocked: 0, toolCalls: 0, shellCalls: 0, shellMisuse: 0, toolErrors: 0, tokens: 0, seconds: 0 });
    s.runs += 1;
    s.passed += row.status === 'pass' ? 1 : 0;
    s.blocked += row.status === 'blocked' ? 1 : 0;
    s.toolCalls += row.toolCalls;
    s.shellCalls += row.shellCalls;
    s.shellMisuse += row.shellMisuse;
    s.toolErrors += row.toolErrors;
    s.tokens += row.tokens || 0;
    s.seconds += row.seconds;
  }
  return out;
}

function report(files) {
  const runs = files.map((file) => ({ file, ...JSON.parse(fs.readFileSync(file, 'utf8')) }));
  const cell = (rows) => (rows.length ? `${rows.filter((r) => r.status === 'pass').length}/${rows.length}` : '-');
  const models = [...new Set(runs.flatMap((r) => r.rows.map((row) => row.model)))];
  for (const model of models) {
    console.log(`\n${model}\n| Case | Set | ${runs.map((r) => r.label).join(' | ')} |\n|---|---|${runs.map(() => '---:').join('|')}|`);
    for (const c of CASES) {
      const cells = runs.map((r) => cell(r.rows.filter((row) => row.model === model && row.id === c.id)));
      if (cells.some((value) => value !== '-')) console.log(`| ${c.id} | ${c.set} | ${cells.join(' | ')} |`);
    }
    for (const run of runs) {
      for (const [set, s] of Object.entries(run.summary[model] || {})) {
        const per = (value) => (value / s.runs).toFixed(1);
        console.log(`${run.label} ${set}: ${s.passed}/${s.runs} passed, ${s.blocked} blocked, ${s.shellMisuse}/${s.shellCalls} shell commands refused, per run ${per(s.toolCalls)} tools, ${per(s.toolErrors)} tool errors, ${Math.round(s.tokens / s.runs)} tokens, ${per(s.seconds)}s`);
      }
    }
  }
}

async function main() {
  const reportFiles = arg('report', '')[0];
  if (reportFiles) return report(reportFiles.split(','));
  const gateway = arg('gateway', '')[0].replace(/\/$/, '');
  const workspace = arg('workspace', '')[0];
  if (!gateway || !workspace) throw new Error('--gateway and --workspace are required');
  if (!fs.existsSync(path.join(workspace, '.eval-sandbox'))) throw new Error(`Refusing to run: ${workspace} has no .eval-sandbox file. Use a throwaway gateway, never one in use.`);
  const label = arg('label', 'run')[0];
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(label)) throw new Error('--label may only use letters, numbers, - and _');
  const code = arg('code', '')[0]; // commit the gateway runs, kept with the scores
  const repeats = Number(arg('repeats', '1')[0]);
  const timeoutMs = Number(arg('timeout-ms', '300000')[0]);
  const models = arg('model', undefined).filter(Boolean);
  if (!models.length) throw new Error('--model is required');
  models.forEach(parseModel);
  const only = arg('cases', '')[0].split(',').filter(Boolean);
  const sets = arg('sets', 'tune,heldout,control')[0].split(',');
  const cases = CASES.filter((c) => (only.length ? only.includes(c.id) : sets.includes(c.set)));
  if (!cases.length || only.some((id) => !CASES.some((c) => c.id === id))) throw new Error('Unknown case or set');
  const api = async (method, route, body) => {
    const res = await fetch(gateway + route, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${route}: HTTP ${res.status}`);
    return res.json();
  };
  const status = await api('GET', '/api/status');
  if (fs.realpathSync(status.workspace) !== fs.realpathSync(workspace)) throw new Error('--workspace is not the workspace this gateway uses');

  const out = path.resolve(arg('out', path.join(here, '..', 'results'))[0]);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `failures-${label}.json`);
  // Resume: rows already on disk for this label are kept, so an interrupted run costs nothing twice.
  const earlier = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { rows: [] };
  if (earlier.rows.length && (earlier.suite !== suite || earlier.code !== code)) throw new Error(`${file} was scored with other cases or other code. Use a new --label.`);
  const rows = earlier.rows;
  const save = () => fs.writeFileSync(file, `${JSON.stringify({ suite, code, label, summary: summarize(rows), rows }, null, 2)}\n`);

  // A linked folder could point the runner, and its cleanup, at someone's real files.
  const runsRoot = path.join(fs.realpathSync(workspace), 'evals-runs');
  fs.mkdirSync(runsRoot, { recursive: true });
  const inPlace = (folder) => fs.existsSync(folder) && !fs.lstatSync(folder).isSymbolicLink() && fs.realpathSync(folder) === folder;
  if (!inPlace(runsRoot)) throw new Error(`Refusing to run: ${runsRoot} is a link`);

  for (let repeat = 1; repeat <= repeats; repeat++) for (const c of cases) for (const spec of models) {
    if (rows.some((r) => r.id === c.id && r.model === spec && r.repeat === repeat)) continue;
    const sessionId = `eval_${crypto.randomUUID().replaceAll('-', '')}`;
    const relDir = `evals-runs/${sessionId.slice(5, 13)}`;
    const dir = path.join(runsRoot, path.basename(relDir));
    fs.mkdirSync(dir); // fails if it exists
    c.seed(dir);
    const calls = [];
    let tokens = 0;
    const onEvent = (ev) => {
      if (ev.type === 'tool_call') calls.push({ id: ev.toolCallId, name: String(ev.action || ev.name || ''), args: ev.args || {}, error: false, result: '' });
      if (ev.type === 'tool_result') {
        const name = String(ev.action || ev.name || '');
        const call = calls.find((item) => !item.done && (ev.toolCallId && item.id ? item.id === ev.toolCallId : item.name === name)) || calls[calls.push({ name, args: {} }) - 1];
        Object.assign(call, { done: true, error: ev.error === true, result: String(ev.result || '') });
      }
      // Nobody is here to answer a question card; the grader decides whether asking was wrong.
      if (calls.at(-1)?.name === 'ask_prometheus_questions') return 'asked_user';
    };
    const started = Date.now();
    let run;
    let verdict;
    try {
      const route = await api('PUT', `/api/sessions/${sessionId}/model-route`, parseModel(spec));
      if (route.chatModelRoute?.availability !== 'ready') throw new Error('model route not ready');
      run = await runTurn({ gateway, sessionId, timeoutMs, api, onEvent, message: c.bare ? c.prompt : `The project is in ${relDir}. Everything you read or write for this is inside that folder.\n\n${c.prompt}` });
      verdict = run.error && run.error !== 'asked_user' ? { blocked: true, detail: run.error } : c.grade({ dir, text: run.text, calls });
      const usage = (await api('GET', `/api/sessions/${sessionId}`))?.session?.history?.filter((m) => m.turnProviderUsage).at(-1)?.turnProviderUsage;
      tokens = usage?.totalTokens || 0;
    } catch (error) {
      verdict ||= { blocked: true, detail: String(error?.message || error) };
    }
    const row = {
      id: c.id, set: c.set, failure: c.failure, model: spec, repeat,
      status: verdict.blocked ? 'blocked' : verdict.pass ? 'pass' : 'fail', detail: String(verdict.detail).slice(0, 200),
      toolCalls: calls.length, shellCalls: calls.filter((call) => call.name === 'workspace_run').length, shellMisuse: shellMisuse(calls).length, toolErrors: calls.filter((call) => call.error).length, tokens, seconds: Math.round((Date.now() - started) / 100) / 10,
    };
    rows.push(row);
    save();
    if (process.argv.includes('--trace')) fs.writeFileSync(path.join(out, `trace-${label}-${c.id}-${spec.replace(/\W/g, '_')}-${repeat}.json`), JSON.stringify({ row, text: run?.text, calls }, null, 2));
    console.log(`${row.status.padEnd(7)} ${spec} ${c.id} #${repeat} ${row.seconds}s tools=${row.toolCalls} errors=${row.toolErrors} tokens=${tokens} ${row.detail}`);
    // A turn that may still be running could write into the next case, so the whole run ends here.
    if (run?.error && !run.stop?.confirmed) throw new Error(`The turn could not be confirmed stopped. Kept ${dir}`);
    if (inPlace(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  report([file]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
