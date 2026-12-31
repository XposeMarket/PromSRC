// Desktop first paint: one composer for everyone, plus one icon size in the sidebar rail.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
// One composer layout, with or without a connected agent (Raul, Dec 30 2026): mounted before the
// agent list is asked for, never decided by it, and the project and computer sit under it.
const desktop = read('web-ui/src/chat/external-agent-desktop.js');
const mountAt = desktop.lastIndexOf('mountMinimalAgentComposer();');
assert.ok(mountAt > 0 && desktop.indexOf('loadExternalAgents().then(') > mountAt, 'the composer waits for the agent list');
assert.doesNotMatch(read('web-ui/src/chat/external-agent-composer.js'), /enabled|restore/, 'the old composer can come back');
const html = read('web-ui/index.html');
const dockAt = html.indexOf('id="chat-new-context-dock"');
assert.ok(dockAt > html.indexOf('id="send-btn"') && dockAt < html.indexOf('</main>'), 'project and computer are not under the composer');
assert.match(html.slice(dockAt, dockAt + 4000), /id="chat-new-context-trigger"[\s\S]*id="chat-new-computer-trigger"/);
assert.doesNotMatch(html, /Directed chat<\/small>/, 'the old selector card is back');

// One icon size in the rail: header buttons, Prom Bot and nav items are all 16px.
const themes = read('web-ui/src/styles/themes.css');
assert.match(themes, /\.sidebar-header-btn svg \{\s*width: 16px;\s*height: 16px;/);
assert.match(themes, /:is\(\.nav-item, \.more-popover-item, \.new-chat\) \.nav-icon svg,[^{]*\{\s*width: 16px !important;\s*height: 16px !important;/);
const promBot = read('web-ui/src/prom-bot.js');
assert.match(promBot, /#\$\{PROM_BOT_BUTTON_ID\} svg \{ width: 16px; height: 16px; \}/, 'Prom Bot toggle renders at the rail size');
assert.doesNotMatch(promBot, /#\$\{PROM_BOT_BUTTON_ID\} svg \{ width: 20px/, 'no upscaled robot glyph');

console.log('desktop first-paint checks passed');
