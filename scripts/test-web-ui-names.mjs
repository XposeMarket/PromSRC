import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWebUiNames } from './check-web-ui-names.mjs';
import { readPageModuleWithHooks, readPageSource } from './lib/page-source.cjs';

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'web-ui-names-')));
try {
  const write = (name, text) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

  // The name check reports what would throw in the browser, and nothing else.
  const owner = write('owner.js', 'export let count = 0;\nexport function setCount(value) { return (count = value); }\nwindow.publishedHelper = () => {};\n');
  const good = write('good.js', `import { count, setCount } from './owner.js';
export function run({ item, other: renamed }) {
  const { deep = count } = item;
  publishedHelper(deep, renamed, document.title);
  if (typeof maybeMissing === 'function') return { count, key: item.key };
  outer: for (const x of [1]) { if (x) continue outer; }
  return setCount(count + 1);
}\n`);
  assert.deepEqual(checkWebUiNames([owner, good]).problems, []);
  const bad = write('bad.js', `import { count, gone } from './owner.js';
import { x } from './nowhere.js';
const fixed = 1;
export function run() { missingCall(gone, x); count = 2; fixed++; ({ count } = {}); return { absent }; }\n`);
  assert.deepEqual(checkWebUiNames([owner, bad]).problems.map((problem) => `${problem.line} ${problem.kind}: ${problem.name}`), [
    '1 missing export: gone', '2 missing module: ./nowhere.js', '4 undefined name: missingCall',
    '4 write to an imported binding: count', '4 write to a constant: fixed', '4 write to an imported binding: count', '4 undefined name: absent',
  ]);

  // Startup globals are available everywhere. A page loaded on demand only
  // provides its globals to files that import it, even if a startup file has a
  // private function of the same name.
  const startup = write('startup.js', 'function lateHelper() {}\nwindow.earlyHelper = lateHelper;\n');
  const late = write('late.js', 'window.lateHelper = () => {};\nexport {};\n');
  const user = write('user.js', "earlyHelper();\nif (typeof lateHelper === 'function') lateHelper();\nlateHelper();\nexport {};\n");
  const importer = write('importer.js', "import './late.js';\nlateHelper();\n");
  assert.deepEqual(checkWebUiNames([startup, late, user, importer], { startup: [startup], documents: [] }).problems.map((problem) => `${path.basename(problem.file)}:${problem.line} ${problem.name}`), ['user.js:3 lateHelper']);

  // A split page reads as one file, with state writes in their original form.
  const page = write('pages/ChatPage.js', "import { api } from '../api.js';\nimport { begin } from './chat/stream/run.js';\nimport './chat/state.js';\n\nbegin(api);\n");
  write('pages/chat/state.js', '// State.\n\nexport let active = 0;\n\n// Imports are read-only bindings, so other modules change this state through its owner.\nexport function setActive(value) { return (active = value); }\n');
  write('pages/chat/stream/run.js', "// Run.\nimport { api, log } from '../../../api.js';\nimport { active, setActive } from '../state.js';\n\nexport async function begin() {\n  setActive(active + 1);\n  await import('../../../lazy.js');\n}\n");
  const joined = readPageSource(page);
  assert.match(joined, /^import \{ api, log \} from '\.\.\/api\.js';$/m);
  assert.match(joined, /^let active = 0;$/m);
  assert.match(joined, /^async function begin\(\) \{\n  \(active = active \+ 1\);\n  await import\('\.\.\/lazy\.js'\);$/m);
  assert.doesNotMatch(joined, /setActive|state\.js|^export/m);
  assert.equal(readPageSource(owner), fs.readFileSync(owner, 'utf8'), 'other files are untouched');
  const hooks = { fixture: { begin: 'begin', getActive: '() => active' } };
  assert.match(readPageModuleWithHooks(path.join(dir, 'pages/chat/state.js'), hooks), /fixture \?\?= \{\}\)\.getActive = \(\) => active;/);
  assert.match(readPageModuleWithHooks(page, hooks), /window\.fixture = window\.__pending_fixture;/);
  console.log('web UI name check and split page reader passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
