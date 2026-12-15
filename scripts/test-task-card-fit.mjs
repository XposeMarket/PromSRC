// Desktop board sizing contract. Run with node scripts/test-task-card-fit.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = file => readFileSync(new URL('../web-ui/src/' + file, import.meta.url), 'utf8');
const css = read('styles/pages.css');
const tasks = read('pages/TasksPage.js');
assert.ok(read('styles/desktop-entry.css').includes("@import './desktop-question-card.css'"), 'Production desktop must include question controls');

assert.match(tasks, /key:\s*['"]needs_assistance['"]/);
assert.ok(tasks.includes('data-bgt-drop-status="${col.key}"'));
assert.match(css, /\.bgt-col\s*\{[^}]*min-width:\s*min\(100%, 264px\)/);
assert.match(css, /\.bgt-col:has\(> \[data-bgt-drop-status="needs_assistance"\]\)\s*\{[^}]*min-width:\s*min\(100%, 352px\)/);
assert.match(css, /\.bgt-ny-entry \.pq-kicker\s*\{[^}]*white-space:\s*nowrap/);
for (const part of ['pq-head','pq-footer','chat-approval-actions']) {
  assert.match(css, new RegExp(`\\.bgt-ny-entry :is\\([^)]*\\.${part}\\b[^)]*\\)\\s*\\{[^}]*flex-wrap:\\s*wrap`));
}
assert.match(css, /#bgt-board \.bgt-ny-entry \.chat-question-card\s*\{[^}]*box-shadow: none/);
assert.match(css, /\.bgt-ny-entry-title, & \.bgt-ny-entry-kind \{ display: none/);
assert.match(css, /\.bgt-ny-entry \.pq-write \{ flex-basis: 100%/);
console.log('PASS Tasks lane sizing and inline form wrapping');
