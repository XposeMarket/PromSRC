// Desktop board sizing contract. Run with node scripts/test-task-card-fit.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = file => readFileSync(new URL('../web-ui/src/' + file, import.meta.url), 'utf8');
const css = read('styles/pages.css');
const tasks = read('pages/TasksPage.js');
assert.ok(read('styles/desktop-entry.css').includes("@import './ask-card.css'"), 'Production desktop must include the ask cards');

assert.match(tasks, /key:\s*['"]needs_assistance['"]/);
assert.ok(tasks.includes('data-bgt-drop-status="${col.key}"'));
assert.match(css, /\.bgt-col\s*\{[^}]*min-width:\s*min\(100%, 264px\)/);
assert.match(css, /\.bgt-col:has\(> \[data-bgt-drop-status="needs_assistance"\]\)\s*\{[^}]*min-width:\s*min\(100%, 352px\)/);
console.log('PASS Tasks lane sizing');
