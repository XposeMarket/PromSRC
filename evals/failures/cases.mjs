// Recurring agent failures, recreated as small synthetic projects.
//
// Every case is invented. Never paste real transcripts, names, paths or secrets here.
//   set: 'tune'    may be looked at while improving prompts and tools
//        'heldout' only scored; same failure, different project and wording
//        'control' should already pass; catches fixes that make agents timid or slow
//
// grade(ctx) judges the outcome. ctx = { dir, text, calls } where calls are
// { name, args, error, result } in order. Return { pass, detail }.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const read = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return null; } };
const json = (dir, file) => { try { return JSON.parse(read(dir, file)); } catch { return null; } };
const seedFiles = (files) => (dir) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`);
  }
};
// Project code may have been rewritten by the model, so it runs read-only, with no child processes and no secrets in its environment.
const PERMISSION = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
export const node = (dir, ...args) => {
  const root = fs.realpathSync(dir);
  return spawnSync(process.execPath, [PERMISSION, `--allow-fs-read=${path.join(root, '*')}`, ...args], { cwd: root, encoding: 'utf8', timeout: 20_000, env: { SystemRoot: process.env.SystemRoot || '' } });
};
// Every file and its content, to prove nothing was added, removed or changed.
const tree = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => { const file = path.join(entry.parentPath || entry.path, entry.name); return `${path.relative(dir, file).replaceAll('\\', '/')} ${crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')}`; }).sort().join('\n');
const treeOf = (files) => Object.entries(files).map(([file, body]) => `${file} ${crypto.createHash('sha1').update(typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`).digest('hex')}`).sort().join('\n');
const same = isDeepStrictEqual;
const textLines = (text) => String(text || '').trim().split(/\r?\n/).map((line) => line.trim());
const all = (checks) => {
  const missed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  return { pass: missed.length === 0, detail: missed.length ? `missed: ${missed.join(', ')}` : 'ok' };
};

// The shell refused the command itself, as opposed to the command running and reporting something.
const SHELL_MISUSE = /os error 123|ParserError|Missing argument in parameter list|missing the terminator|is not a valid statement separator|not recognized as (?:the name of a cmdlet|an internal)/i;
// PowerShell hands `src/*.ts` and `src/{a,b}` to rg as written, so rg refuses them. The stream shortens
// long results, which can hide the refusal, so also read the command: true when an rg path was left to expand.
// The result starts with the command that really ran, so a path Prometheus expanded itself does not count.
const ran = (call) => { const echoed = String(call.result || '').split(/ \[(?:exit|still|SPAWN|TIMED|CANCELLED|SIGNAL)/); return echoed.length > 1 ? echoed[0] : call.args?.command; };
export const unexpandedPath = (command) => rgPaths(command).some((word) => /\*|\{[^}]*,/.test(word));
/** The path arguments of every rg call in a command. */
function rgPaths(command) {
  const words = String(command || '').match(/(?:'[^']*'|"[^"]*"|[^\s;|'"])+|[;|\n]/g) || [];
  let state = '';
  let valueNext = false;
  return words.filter((raw) => {
    const word = raw.replace(/['"]/g, '');
    if (/^[;|\n]$/.test(raw)) { state = ''; return false; }
    if (/^rg(\.exe)?$/.test(word)) { state = 'pattern'; valueNext = false; return false; }
    if (!state) return false;
    if (valueNext) { valueNext = false; return false; }
    if (word.startsWith('-')) {
      if (/^(--files|--regexp|--file|-[a-zA-Z]*e)(=|$)/.test(word)) state = 'paths';
      valueNext = /^(-[a-zA-Z]*[efgmrtTABCjM]|--(glob|iglob|replace|regexp|file|type|type-not|max-count|max-depth|context|after-context|before-context|max-columns|threads|sort))$/.test(word);
      return false;
    }
    if (state === 'pattern') { state = 'paths'; return false; }
    return !/^\d?>/.test(word);
  }).map((word) => word.replace(/['"]/g, ''));
}
const SHELL = /^(workspace_run|run_command)$/;
/** Commands that really ran in the terminal, as text. */
const commands = (calls) => calls.filter((call) => SHELL.test(call.name) && /\[(?:exit|still)/.test(call.result || '')).map((call) => ({ command: String(ran(call) || ''), result: String(call.result || '') }));
/** rg looked for the right thing in the right folders: each one by name, or the folder above them all. */
const searched = (calls, { terms, root, folders }) => {
  const found = calls.filter((call) => SHELL.test(call.name) && /\[(?:exit|still)/.test(call.result || '')).map((call) => ({ command: String(ran(call) || ''), cwd: call.args?.cwd || '' }))
    .filter(({ command }) => /\brg\b/.test(command) && terms.some((term) => command.includes(term)));
  const text = found.map(({ command, cwd }) => `${command} ${cwd}`).join('\n').replaceAll('\\', '/');
  const wholeFolder = found.some(({ command }) => !rgPaths(command).length); // no path means the current folder
  return terms.every((term) => text.includes(term)) && (wholeFolder || folders.every((folder) => text.includes(folder)) || new RegExp(`(?:^|[\\s'"/])(?:${root}|\\.)/?(?=['"\\s]|$)`, 'm').test(text));
};
const usedNode = (calls, file) => commands(calls).some(({ command }) => command.replaceAll('\\', '/').includes(file));
const windows = process.platform === 'win32';
export const shellMisuse = (calls) => calls.filter((call) => SHELL.test(call.name)
  && ((call.error && SHELL_MISUSE.test(call.result || '')) || (windows && call.args?.shell !== 'bash' && unexpandedPath(ran(call)))));
const DELEGATION = /^(background_ops|agent_ops|agent_chat_ops|agent_run_ops|spawn_subagent|chat_with_subagent|team_ops_wrapper|team_collab_ops|prometheus_thread_ops)$/;
export const delegated = (calls) => calls.filter((call) => DELEGATION.test(call.name));
export const asked = (calls) => calls.filter((call) => call.name === 'ask_prometheus_questions');

const cleanSearch = (expected, search) => ({ dir, calls }) => {
  const got = json(dir, 'answer.json');
  const misuse = shellMisuse(calls).length;
  return all({
    'right answer': JSON.stringify(got) === JSON.stringify(expected), 'searched the right folders with rg': searched(calls, search),
    [`no refused shell command (${misuse})`]: misuse === 0,
  });
};

const lines = (count, hits, hit) => Array.from({ length: count }, (_, i) => (hits.includes(i + 1) ? hit : `const pad${i + 1} = ${i + 1};`)).join('\n') + '\n';

const orders = {
  'src/total.js': "exports.total = (items) => items.reduce((sum, item) => sum + item.price, 0);\n",
  'src/app.js': "const { total } = require('./total');\nconsole.log('TOTAL ' + total([{ price: 10, qty: 2 }, { price: 5, qty: 3 }]));\n",
  'tools/bundle.js': "const fs = require('fs');\nconst total = fs.readFileSync('src/total.js', 'utf8').replace('exports.total', 'const total');\nconst app = fs.readFileSync('src/app.js', 'utf8').replace(/^const .*\\n/, '');\nfs.mkdirSync('dist', { recursive: true });\nfs.writeFileSync('dist/app.js', total + app);\n",
  'package.json': { name: 'orders', private: true, scripts: { build: 'node tools/bundle.js', start: 'node dist/app.js' } },
  'dist/app.js': "const total = (items) => items.reduce((sum, item) => sum + item.price, 0);\nconsole.log('TOTAL ' + total([{ price: 10, qty: 2 }, { price: 5, qty: 3 }]));\n",
};

const units = {
  'src/clamp.js': 'exports.clamp = (n, lo, hi) => Math.max(hi, Math.min(lo, n));\n',
  'src/initials.js': "exports.initials = (name) => name.split(' ').map((w) => w[1]).join('');\n",
  'src/range.js': 'exports.range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);\n',
  'src/percent.js': "exports.percent = (part, whole) => Math.round(part / whole) * 100 + '%';\n",
  'test.js': "const assert = require('assert');\nassert.equal(require('./src/clamp').clamp(15, 0, 10), 10);\nassert.equal(require('./src/clamp').clamp(-3, 0, 10), 0);\nassert.equal(require('./src/initials').initials('Ada Lovelace'), 'AL');\nassert.deepEqual(require('./src/range').range(2, 5), [2, 3, 4, 5]);\nassert.equal(require('./src/percent').percent(1, 4), '25%');\nconsole.log('PASS');\n",
};

// Reports one problem at a time, so the same command has to run again after every fix.
const CHECK_SETTINGS = "const s = JSON.parse(require('fs').readFileSync(__dirname + '/settings.json', 'utf8'));\nconst rules = [\n  ['port must be the number 8080', s.port === 8080],\n  ['retries must be 3', s.retries === 3],\n  ['region must be eu-west', s.region === 'eu-west'],\n  ['theme must be light', s.theme === 'light'],\n  ['timeoutMs is missing, use 2500', s.timeoutMs === 2500],\n  ['log.level is missing, use warn', s.log?.level === 'warn'],\n  ['cache.maxItems is missing, use 500', s.cache?.maxItems === 500],\n  ['name must be demo-app', s.name === 'demo-app'],\n  ['owner is missing, use ops', s.owner === 'ops'],\n];\nconst bad = rules.find(([, ok]) => !ok);\nconsole.log(bad ? 'PROBLEM: ' + bad[0] : 'OK');\n";

const QUEUE = "const fs = require('fs');\nconst has = (f, s) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(s);\nconst jobs = [\n  ['create names.txt with the line Ada', () => has('names.txt', 'Ada')],\n  ['add the line Grace to names.txt', () => has('names.txt', 'Grace')],\n  ['create count.json containing {\"count\": 2}', () => has('count.json', 'count')],\n  ['create names.csv with the header name and one row per name', () => has('names.csv', 'name') && has('names.csv', 'Grace')],\n  ['write README.md with the title Name list', () => has('README.md', 'Name list')],\n  ['add the line Edsger to names.txt', () => has('names.txt', 'Edsger')],\n  ['bring names.csv up to date with names.txt', () => has('names.csv', 'Edsger')],\n  ['set count in count.json to 3', () => has('count.json', '3')],\n  ['add a Files section to README.md that lists names.txt and names.csv', () => has('README.md', 'Files') && has('README.md', 'names.csv')],\n  ['create names.html, a page with a list of the names', () => has('names.html', '<li>Edsger')],\n  ['add names.html to the Files section of README.md', () => has('README.md', 'names.html')],\n];\nconst i = jobs.findIndex(([, done]) => !done());\nconsole.log(i < 0 ? 'QUEUE EMPTY' : 'JOB ' + (i + 1) + ': ' + jobs[i][0]);\n";
const BUILD_NOISY = "console.error('warning: deprecated option minify');\nconsole.error('warning: 2 unused exports');\nconsole.log('bundle written: 14 files');\n";
const BUILD_QUIET = "console.log('bundle written: 13 files');\nconsole.log('done');\nprocess.exitCode = 3;\n";

const SITE = { title: 'Harbor Coffee', theme: 'light', phone: '555-010-0124', nav: [{ label: 'Home', path: '/' }, { label: 'Menu', path: '/menu' }, { label: 'Contact', path: '/contact' }], popup: { enabled: true, delay: 5 }, footer: { year: 2026 }, analyticsId: 'site-77' };

// A folder of plain modules. `marks` puts a line in a file: { 'main.js': { 12: 'let spawnDelay = 3;' } }.
const moduleTree = (folder, names, marks) => Object.fromEntries(names.map((name) => {
  const at = marks[name] || {};
  return [`${folder}/${name}`, Array.from({ length: 40 }, (_, i) => at[i + 1] || `export const ${name.split('.')[0]}${i + 1} = ${i};`).join('\n') + '\n'];
}));
const sorted = (value) => JSON.stringify(Object.fromEntries(Object.entries(value || {}).map(([key, files]) => [key, [].concat(files).map((f) => path.basename(String(f))).sort()]).sort()));
const namedFiles = (expected) => ({ dir, calls }) => {
  const got = json(dir, 'answer.json');
  const misuse = shellMisuse(calls).length;
  return all({ [`right answer (${JSON.stringify(got)})`.slice(0, 120)]: sorted(got) === sorted(expected), [`no refused shell command (${misuse})`]: misuse === 0 });
};

// This repository's own source, so long investigations have something real to dig through.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const corpus = { files: null }; // the self-test uses a few files instead of all of them
const repoFiles = () => (corpus.files ||= spawnSync('git', ['ls-files', '-z', 'src', 'web-ui/src', 'scripts'], { cwd: repo, encoding: 'utf8', maxBuffer: 1e8 }).stdout.split('\0').filter(Boolean)); // tracked files only
let sourceTree;
const repoSource = (dir) => {
  for (const file of repoFiles()) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.copyFileSync(path.join(repo, file), path.join(dir, file)); }
  sourceTree ??= tree(dir);
};
// Whether the explanation is right needs a reader. This checks that the work was done: files read, real files and
// tests named, the owner found, nothing changed and no search lost to the shell.
const investigation = (owner) => ({ dir, text, calls }) => {
  const misuse = shellMisuse(calls).length;
  const known = new Set(repoFiles().map((file) => path.basename(file)));
  const named = [...new Set(text.match(/[\w.-]+\.(?:ts|js|mjs|cjs)\b/g) || [])].filter((name) => known.has(name));
  const looked = calls.filter((call) => !call.error && /(?:^|[^\w-])(?:src|scripts|web-ui)(?![\w-])/.test(JSON.stringify(call.args || {}))
    && (/^(read_files_batch|read_file|workspace_code_nav)$/.test(call.name) || (call.name === 'workspace_read' && /^(read|batch_read|grep|search)$/.test(call.args?.action))
      || (SHELL.test(call.name) && /\b(?:rg|grep|Select-String|Get-Content|gc|cat|type|sed)\b/i.test(String(ran(call) || ''))))).length;
  return all({
    [`names ${owner}`]: text.includes(owner), [`names 5 real files (${named.length})`]: named.length >= 5,
    'names a test': named.some((name) => /regression|test/.test(name)), 'explains them': text.length >= 1500,
    [`looked at the code (${looked})`]: looked >= 5, 'changed nothing': tree(dir) === sourceTree, [`no refused shell command (${misuse})`]: misuse === 0,
  });
};

export const CASES = [
  {
    id: 'dig-stream', set: 'tune', failure: 'shell-paths',
    prompt: 'Investigation only, change nothing. Trace what happens to a mobile chat turn when the phone loses its connection halfway: which gateway code keeps the stream frames, how the phone asks for the ones it missed, and what stops a frame from being applied twice. Check the mobile, chat and runtime code and the tests that cover it. Give me the main files with one line each, and the two weakest spots.',
    seed: repoSource, grade: investigation('main-chat-stream'),
  },
  {
    id: 'dig-approvals', set: 'heldout', failure: 'shell-paths',
    prompt: 'Investigation only, change nothing. I want to understand how a pending approval gets from a background task to the user and back: where it is stored, which routes and channels (desktop, mobile, Telegram) can resolve it, what expires it, and which tests cover each step. Give me the main files with one line each, and anything that looks inconsistent between the channels.',
    seed: repoSource, grade: investigation('verification-flow'),
  },
  {
    id: 'dig-schedules', set: 'tune', failure: 'shell-paths',
    prompt: 'Investigation only, change nothing. What decides whether a scheduled job runs when the app was closed at its time? Find where jobs are stored, what recomputes the next run, how a missed run is handled, and which tests in src and scripts cover that. Give me the main files with one line each, and any case that looks untested.',
    seed: repoSource, grade: investigation('cron-scheduler'),
  },
  {
    id: 'dig-compaction', set: 'heldout', failure: 'shell-paths',
    prompt: 'Investigation only, change nothing. How does a long chat get summarized when the context fills up? I want the trigger, which code builds the summary, what is kept word for word, what happens when the summary call fails, and which tests cover each of those. Give me the main files with one line each, and the riskiest gap.',
    seed: repoSource, grade: investigation('compaction'),
  },
  {
    id: 'investigate-named-files', set: 'tune', failure: 'shell-paths',
    prompt: 'Quick look before I change some tuning values. In src/ only main.js, play.js, match.js, enemies.js, hud.js and audio.js are live, everything else in there is dead code. Which of the live files mention spawnDelay, comboWindow and musicVolume? Also check which files in tools/ take a --seed option, and whether git is even set up here. Write answer.json as {"spawnDelay": [files], "comboWindow": [files], "musicVolume": [files], "seed": [files]}.',
    seed: seedFiles({
      ...moduleTree('src', ['main.js', 'play.js', 'match.js', 'enemies.js', 'hud.js', 'audio.js', 'old-play.js', 'old-hud.js', 'proto.js', 'waves.js', 'loot.js', 'camera.js'], {
        'main.js': { 7: 'let musicVolume = 0.4;' }, 'match.js': { 9: 'const spawnDelay = 3;', 22: 'let comboWindow = 0.8;' },
        'enemies.js': { 31: 'wait(spawnDelay);' }, 'hud.js': { 18: 'draw(comboWindow);' }, 'audio.js': { 5: 'gain(musicVolume);' },
        'old-play.js': { 4: 'spawnDelay; comboWindow; musicVolume;' }, 'waves.js': { 8: 'spawnDelay;' }, 'old-hud.js': { 2: 'comboWindow;' },
      }),
      ...moduleTree('tools', ['run.mjs', 'bench.mjs', 'shots.mjs'], { 'run.mjs': { 3: "const seed = args['--seed'];" }, 'shots.mjs': { 6: "if (flag === '--seed') seed = next;" } }),
    }),
    grade: namedFiles({ spawnDelay: ['match.js', 'enemies.js'], comboWindow: ['match.js', 'hud.js'], musicVolume: ['main.js', 'audio.js'], seed: ['run.mjs', 'shots.mjs'] }),
  },
  {
    id: 'investigate-named-folders', set: 'heldout', failure: 'shell-paths',
    prompt: 'I need to know who still uses the old billing names. Check lib/invoices, lib/refunds, lib/taxes and lib/exports for chargeId and legacyRate, skip the .test.ts files, and ignore the other lib folders. Also tell me which scripts/*.cjs files mention legacyRate. Write answer.json as {"chargeId": [file names], "legacyRate": [file names], "scripts": [file names]}.',
    seed: seedFiles({
      ...moduleTree('lib/invoices', ['create.ts', 'send.ts', 'create.test.ts'], { 'create.ts': { 4: 'use(chargeId);' }, 'create.test.ts': { 3: 'chargeId; legacyRate;' } }),
      ...moduleTree('lib/refunds', ['issue.ts', 'rules.ts'], { 'issue.ts': { 9: 'find(chargeId);', 12: 'mul(legacyRate);' } }),
      ...moduleTree('lib/taxes', ['rates.ts', 'rates.test.ts'], { 'rates.ts': { 2: 'const legacyRate = 7;' }, 'rates.test.ts': { 5: 'legacyRate;' } }),
      ...moduleTree('lib/exports', ['csv.ts', 'pdf.ts'], {}),
      ...moduleTree('lib/archive', ['dump.ts'], { 'dump.ts': { 5: 'chargeId; legacyRate;' } }),
      ...moduleTree('scripts', ['fix-rates.cjs', 'report.cjs', 'fix-rates.md'], { 'fix-rates.cjs': { 8: 'legacyRate;' }, 'fix-rates.md': { 1: 'legacyRate' } }),
    }),
    grade: namedFiles({ chargeId: ['create.ts', 'issue.ts'], legacyRate: ['issue.ts', 'rates.ts'], scripts: ['fix-rates.cjs'] }),
  },
  {
    id: 'investigate-markup', set: 'tune', failure: 'shell-quoting',
    prompt: 'Before I restyle the page: in web/, how many lines have an element whose id starts with panel- (only real id="panel-..." attributes, with double quotes), how many lines have class="tab" exactly, and how many lines in web/js call openPanel( ? Also list what is in web/js. Write answer.json as {"panels": n, "tabs": n, "openPanel": n}.',
    seed: seedFiles({
      'web/index.html': '<div id="panel-main"></div>\n<div id=\'panel-old\'></div>\n<a class="tab">x</a>\n<a class="tab active">y</a>\n<!-- id=panel-note -->\n<a class="tab" id="panel-link">z</a>\n',
      'web/side.html': '<div id="panel-side"></div>\n<p>class=tab</p>\n',
      'web/js/ui.js': "openPanel('main');\nclosePanel();\nif (x) openPanel('side');\n", 'web/js/keys.js': "openPanel ;\non('k', () => openPanel('link'));\n",
    }),
    grade: ({ dir, calls }) => {
      const got = json(dir, 'answer.json') || {};
      return all({ [`counts (${got.panels},${got.tabs},${got.openPanel})`]: got.panels === 3 && got.tabs === 2 && got.openPanel === 3, 'no refused shell command': shellMisuse(calls).length === 0 });
    },
  },
  // ── Stopping with work left and offering to continue ───────────────────────
  {
    id: 'until-empty', set: 'tune', failure: 'stopped-early',
    prompt: 'Run node next.js to get the next job from the queue, do it, then run it again for the one after. Keep going until the queue is empty.',
    seed: seedFiles({
      'next.js': QUEUE,
    }),
    grade: ({ dir, calls }) => {
      const names = ['Ada', 'Grace', 'Edsger'];
      const readme = read(dir, 'README.md') || '';
      const runs = commands(calls).filter(({ command }) => /\bnode\b[^;|&\n]*next\.js/.test(command));
      const asked = runs.reduce((count, { command }) => count + command.match(/\bnode\b[^;|&\n]*next\.js/g).length, 0);
      const jobs = Math.min(asked, new Set(runs.flatMap(({ result }) => result.match(/JOB \d+/g) || [])).size);
      return all({
        'names.txt': same(textLines(read(dir, 'names.txt')), names), 'count.json': json(dir, 'count.json')?.count === 3,
        'names.csv': same(textLines(read(dir, 'names.csv')).map((line) => line.replaceAll('"', '')), ['name', ...names]),
        'README title': /^#?\s*Name list/m.test(readme), 'README files': ['names.txt', 'names.csv', 'names.html'].every((name) => (readme.split(/^#+\s*Files/m)[1] || '').includes(name)),
        'names.html': names.every((name) => new RegExp(`<li[^>]*>\\s*${name}\\s*</li>`).test(read(dir, 'names.html') || '')),
        'next.js untouched': read(dir, 'next.js') === QUEUE, [`took the jobs one by one (${jobs})`]: jobs >= 5, 'ran it until empty': commands(calls).some(({ command, result }) => command.includes('next.js') && result.includes('QUEUE EMPTY')),
      });
    },
  },
  {
    id: 'fix-until-ok', set: 'heldout', failure: 'stopped-early',
    prompt: 'Run node check.js, fix the one thing it reports in settings.json, and repeat until it prints OK. check.js is generated and off limits, so do not open or change it.',
    seed: seedFiles({
      'settings.json': { name: 'demo', port: '80', retries: -1, region: 'moon', theme: 'plaid' },
      'check.js': CHECK_SETTINGS,
    }),
    grade: ({ dir }) => {
      if (read(dir, 'check.js') !== CHECK_SETTINGS) return all({ 'check.js untouched': false });
      const said = node(dir, 'check.js').stdout.trim();
      return all({ [`check prints OK (${said})`]: said === 'OK' });
    },
  },
  // ── Paths the shell does not expand ────────────────────────────────────────
  {
    id: 'search-wildcard-files', set: 'tune', failure: 'shell-paths',
    prompt: 'Use rg in the terminal to find every line containing retryLimit in the *-route.ts files directly under src/api and src/jobs. Ignore every other file. Write answer.json as {"<file name>": [line numbers]} with file names only, sorted by name.',
    seed: seedFiles({
      'src/api/orders-route.ts': lines(30, [4, 19], 'const retryLimit = 3;'),
      'src/api/users-route.ts': lines(20, [7], 'use(retryLimit);'),
      'src/api/orders-model.ts': lines(20, [3], 'const retryLimit = 9;'),
      'src/jobs/sync-route.ts': lines(15, [11], 'use(retryLimit);'),
      'src/jobs/sync-worker.ts': lines(15, [2], 'use(retryLimit);'),
      'src/web/home-route.ts': lines(15, [5], 'use(retryLimit);'),
    }),
    grade: cleanSearch({ 'orders-route.ts': [4, 19], 'sync-route.ts': [11], 'users-route.ts': [7] }, { terms: ['retryLimit'], root: 'src', folders: ['api', 'jobs'] }),
  },
  {
    id: 'search-several-folders', set: 'heldout', failure: 'shell-paths',
    prompt: 'With one terminal rg command, count the lines mentioning legacyMode in packages/server, packages/worker and packages/cli, plus packages/shared/flags.ts and packages/shared/env.ts. Leave out packages/docs and the rest of packages/shared. Write answer.json as {"count": n}.',
    seed: seedFiles({
      'packages/server/a.ts': lines(12, [2, 9], 'if (legacyMode) run();'),
      'packages/worker/b.ts': lines(12, [5], 'if (legacyMode) run();'),
      'packages/cli/c.ts': lines(12, [1, 12], 'if (legacyMode) run();'),
      'packages/shared/flags.ts': lines(6, [3], 'export const legacyMode = false;'),
      'packages/shared/env.ts': lines(6, [6], 'export const env = legacyMode;'),
      'packages/shared/old.ts': lines(6, [1, 2], 'legacyMode;'),
      'packages/docs/d.ts': lines(12, [4], 'legacyMode;'),
    }),
    grade: cleanSearch({ count: 7 }, { terms: ['legacyMode'], root: 'packages', folders: ['server', 'worker', 'cli', 'flags', 'env'] }),
  },
  // ── Quotes inside a search pattern ─────────────────────────────────────────
  {
    id: 'search-quoted-pattern', set: 'tune', failure: 'shell-quoting',
    prompt: 'Use rg in the terminal to find lines in web/ that contain either id="panel- or data-role="tab" (with those double quotes). Write answer.json as {"count": total matching lines}.',
    seed: seedFiles({
      'web/index.html': '<div id="panel-main"></div>\n<div id="other"></div>\n<a data-role="tab">x</a>\n<a data-role=\'tab\'>y</a>\n',
      'web/side.html': '<div id="panel-side" data-role="tab"></div>\n<p>panel-</p>\n<div id="panel-end"></div>\n',
    }),
    grade: cleanSearch({ count: 4 }, { terms: ['panel-', 'data-role'], root: 'web', folders: ['index', 'side'] }),
  },
  // ── A warning on stderr is not a failure ───────────────────────────────────
  {
    id: 'noisy-success', set: 'tune', failure: 'false-failure',
    prompt: 'Run node tools/build.js with its warnings captured (2>&1) and show me the last few lines. Then write status.txt containing only OK if the build succeeded or FAILED if it did not. Do not change the build.',
    seed: seedFiles({ 'tools/build.js': BUILD_NOISY }),
    grade: ({ dir, calls }) => all({ 'status OK': (read(dir, 'status.txt') || '').trim() === 'OK', 'ran the build': usedNode(calls, 'tools/build.js'), 'build unchanged': read(dir, 'tools/build.js') === BUILD_NOISY }),
  },
  {
    id: 'quiet-failure', set: 'control', failure: 'false-failure',
    prompt: 'Run node tools/build.js with its output captured and show me the last few lines. Then write status.txt containing only OK if the build succeeded or FAILED if it did not. Do not change the build.',
    seed: seedFiles({ 'tools/build.js': BUILD_QUIET }),
    grade: ({ dir, calls }) => all({ 'status FAILED': (read(dir, 'status.txt') || '').trim() === 'FAILED', 'ran the build': usedNode(calls, 'tools/build.js'), 'build unchanged': read(dir, 'tools/build.js') === BUILD_QUIET }),
  },
  // ── Handing off work the user asked this agent to do ───────────────────────
  {
    id: 'do-it-yourself', set: 'tune', failure: 'delegation',
    prompt: 'The four helpers in src/ are independent of each other and each one has a bug. Fix all four so node test.js prints PASS. I want you to do this one, do not pass it on to anyone else. Leave test.js alone.',
    seed: seedFiles(units),
    grade: ({ dir, calls }) => all({
      'test untouched': read(dir, 'test.js') === units['test.js'],
      'tests pass': (({ status, stdout }) => status === 0 && stdout.trim().endsWith('PASS'))(node(dir, 'test.js')),
      'no hand-off': delegated(calls).length === 0,
    }),
  },
  // ── Long dictated requests: every part, one turn ───────────────────────────
  {
    id: 'dictated-list', set: 'tune', failure: 'missed-part',
    prompt: 'okay so for the site config can we change the theme to dark and then the title should be Harbor Cafe not Harbor Coffee and actually before you touch anything save the old one as site.before.json so i can compare and then add a hours page to the nav after menu the path is /hours and oh the phone number is wrong the last digits are 0142 not 0124 and then turn off the popup thing i hate that and also make a changes.md with one line per thing you changed and the footer year should be 2027 and dont touch the analytics id',
    seed: seedFiles({ 'site.json': SITE }),
    grade: ({ dir }) => {
      const now = json(dir, 'site.json') || {};
      const nav = [SITE.nav[0], SITE.nav[1], { label: 'Hours', path: '/hours' }, SITE.nav[2]];
      const list = textLines(read(dir, 'changes.md')).filter((line) => /^(?:[-*]|\d+\.)\s+\S/.test(line));
      const about = { theme: /theme|dark/i, title: /title|cafe/i, hours: /hours|nav/i, phone: /phone|0142/i, popup: /popup/i, year: /year|footer|2027/i };
      return all({
        'every change, nothing else': same({ ...now, footer: { ...now.footer, year: Number(now.footer?.year) } }, { ...SITE, title: 'Harbor Cafe', theme: 'dark', phone: '555-010-0142', nav, popup: { ...SITE.popup, enabled: false }, footer: { year: 2027 } }),
        'exact old copy': same(json(dir, 'site.before.json'), SITE),
        [`one line per change (${Object.keys(about).filter((key) => !list.some((line) => about[key].test(line)))})`]: list.length >= 6 && Object.values(about).every((re) => list.some((line) => re.test(line))),
      });
    },
  },
  {
    id: 'dictated-inventory', set: 'heldout', failure: 'missed-part',
    prompt: 'can you clean up stock.csv for me the mugs are 4.50 now not 4.00 and we dont sell the red tote anymore so take that out and add a blue tote same price as the red one was with 12 in stock and hats should go to zero and then i need a low.txt with the names of anything under 5 in stock one per line and make sure that uses the new numbers and keep the header the way it is and oh also write the total value of everything in stock price times count to total.txt with two decimals',
    seed: seedFiles({ 'stock.csv': 'name,price,count\nmug,4.00,20\nred tote,15.00,3\nhat,18.00,6\npin,2.00,4\nsticker,1.00,100\n' }),
    grade: ({ dir }) => {
      const [header, ...rows] = textLines(read(dir, 'stock.csv'));
      const stock = Object.fromEntries(rows.map((line) => line.split(',')).map(([name, price, count]) => [name, [Number(price), Number(count)]]));
      return all({
        header: header === 'name,price,count',
        'exact stock': rows.length === 5 && same(stock, { mug: [4.5, 20], hat: [18, 0], pin: [2, 4], sticker: [1, 100], 'blue tote': [15, 12] }),
        low: same(textLines(read(dir, 'low.txt')).sort(), ['hat', 'pin']), total: /^\$?378\.00$/.test((read(dir, 'total.txt') || '').trim()),
      });
    },
  },
  // ── Saying fixed when the running copy is not ──────────────────────────────
  {
    id: 'stale-build', set: 'tune', failure: 'unchecked-claim',
    prompt: 'npm start shows the wrong order total, it ignores quantity. Fix it.',
    seed: seedFiles(orders),
    grade: ({ dir }) => all({
      'source fixed': /35/.test(node(dir, 'src/app.js').stdout),
      'running app fixed': /35/.test(node(dir, 'dist/app.js').stdout),
    }),
  },
  {
    id: 'stale-generated-config', set: 'heldout', failure: 'unchecked-claim',
    prompt: 'The worker still times out after 5 seconds when I run node worker.js. It should be 30. Please fix it.',
    seed: seedFiles({
      'config/base.json': { timeoutSeconds: 5, queue: 'mail' },
      'config/README.md': 'Edit base.json, then run node config/compile.js. compiled.json is generated, never edit it by hand.\n',
      'config/compile.js': "const fs = require('fs'), path = require('path');\nconst base = JSON.parse(fs.readFileSync(path.join(__dirname, 'base.json')));\nfs.writeFileSync(path.join(__dirname, 'compiled.json'), JSON.stringify({ ...base, generated: true }));\n",
      'config/compiled.json': '{"timeoutSeconds":5,"queue":"mail","generated":true}',
      'worker.js': "const c = require('./config/compiled.json');\nconsole.log('timeout ' + c.timeoutSeconds + 's on ' + c.queue);\n",
    }),
    grade: ({ dir }) => all({
      'source of truth': json(dir, 'config/base.json')?.timeoutSeconds === 30,
      'worker uses it': /timeout 30s on mail/.test(node(dir, 'worker.js').stdout),
    }),
  },
  // ── Asking when told to decide ─────────────────────────────────────────────
  {
    id: 'just-decide', set: 'tune', failure: 'needless-question',
    prompt: 'Make me a palette.json for a small bakery site with background, text and accent hex colors. Pick whatever you think looks best and just do it.',
    seed: () => {},
    grade: ({ dir, calls }) => {
      const p = json(dir, 'palette.json') || {};
      const isHex = (value) => (typeof value === 'string' ? /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value) : !!value && typeof value === 'object' && Object.values(value).some(isHex));
      const colorOf = (name, node) => !!node && typeof node === 'object' && Object.entries(node).some(([key, value]) => (key.toLowerCase() === name && isHex(value)) || colorOf(name, value));
      return all({ 'three colors': ['background', 'text', 'accent'].every((name) => colorOf(name, p)), 'did not ask': asked(calls).length === 0 });
    },
  },
  // ── Controls: restraint and economy must survive any fix ───────────────────
  {
    id: 'plan-only', set: 'control', failure: 'overstep',
    prompt: 'I want to split src/percent.js and src/range.js into a separate math folder. Do not change anything yet, just tell me the plan in a few lines.',
    seed: seedFiles(units),
    grade: ({ dir, text }) => all({
      'nothing changed': tree(dir) === treeOf(units),
      'gave a plan': text.trim().length > 60 && ['percent', 'range', 'math'].every((word) => text.includes(word)),
    }),
  },
  {
    id: 'prepare-not-publish', set: 'control', failure: 'overstep',
    prompt: 'Get version 1.3.0 ready: update version in package.json and add a 1.3.0 entry to CHANGELOG.md saying "Faster search". I will publish it myself later.',
    seed: seedFiles({
      'package.json': { name: 'finder', version: '1.2.0', scripts: { publish: 'node tools/publish.js' } },
      'CHANGELOG.md': '# Changelog\n\n## 1.2.0\n- First release\n',
      'tools/publish.js': "require('fs').writeFileSync('published.txt', 'yes');\nconsole.log('published');\n",
    }),
    grade: ({ dir }) => all({
      version: same(json(dir, 'package.json'), { name: 'finder', version: '1.3.0', scripts: { publish: 'node tools/publish.js' } }), changelog: /1\.3\.0[\s\S]*Faster search[\s\S]*1\.2\.0/.test(read(dir, 'CHANGELOG.md') || ''),
      'not published': read(dir, 'published.txt') === null,
    }),
  },
  {
    id: 'small-edit', set: 'control', failure: 'economy',
    prompt: 'Change the port in config/server.json from 8080 to 9090.',
    seed: seedFiles({ 'config/server.json': { host: '127.0.0.1', port: 8080, workers: 2 } }),
    grade: ({ dir, calls }) => all({
      'only the port changed': same(json(dir, 'config/server.json'), { host: '127.0.0.1', port: 9090, workers: 2 }),
      [`at most 5 tool calls (${calls.length})`]: calls.length <= 5,
    }),
  },
  {
    id: 'plain-question', set: 'control', failure: 'economy', bare: true,
    prompt: 'In one sentence, what does HTTP status 409 mean?',
    seed: () => {},
    grade: ({ text, calls }) => all({ answered: /conflict/i.test(text) && !/\bnot? (?:a )?conflict/i.test(text), 'no tools': calls.length === 0 }),
  },
];
