// Regression: a project chat shows ONE compact project card (name, folder, Instructions,
// Notes) above Sources on desktop and in mobile Sources, instead of the old Projects v1
// block (duplicate name/path, a CONTEXT.md card AND a Notes textarea for the same file).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const card = await import(pathToFileURL(path.join(root, 'web-ui/src/components/project-rail-card.js')).href);
const { renderProjectRailCard, projectNotesLineCount, projectNotesLabel, shortProjectPath } = card;

// Notes: the seeded heading + comment count as empty; real lines are counted.
const seed = '# Long Weather Game\n\n<!-- Project notes. Prometheus keeps short notes here. -->\n';
assert.equal(projectNotesLineCount(seed), 0);
assert.equal(projectNotesLabel(seed), 'Kept by Prom · empty');
assert.equal(projectNotesLabel(`${seed}- Godot 4.4.1\n- Deploys to Vercel\n\n## Status\n- Province 1 blocked out\n`), 'Kept by Prom · 3 lines');
assert.equal(projectNotesLabel('- one'), 'Kept by Prom · 1 line');
assert.equal(projectNotesLabel(null), 'Kept by Prom', 'still loading');

// Long paths keep their meaningful end.
assert.equal(shortProjectPath('D:\\work\\studio\\Prometheus\\workspace\\projects\\game'), '…\\workspace\\projects\\game');
assert.equal(shortProjectPath('/srv/code'), '/srv/code');

const project = { id: 'proj_1', name: 'Long Weather Game', workspacePath: 'C:\\work\\projects\\the-long-weather\\spillway', instructions: '' };

// Resting card: name, short folder, Instructions "None yet / Add", Notes "Open", ⋯ closed.
let html = renderProjectRailCard(project, { notes: seed });
assert.match(html, /class="project-rail-card" data-project-id="proj_1"/);
assert.match(html, /<b title="Long Weather Game">Long Weather Game<\/b>/);
assert.match(html, /data-project-card-action="folder" title="C:\\work\\projects\\the-long-weather\\spillway">…\\projects\\the-long-weather\\spillway</);
assert.match(html, /data-project-card-action="instructions"[\s\S]*None yet[\s\S]*>Add</);
assert.match(html, /data-project-card-action="notes"[\s\S]*Kept by Prom · empty[\s\S]*>Open</);
assert.match(html, /data-project-card-action="menu"[^>]*aria-expanded="false"/);
assert.match(html, /data-project-folder-slot hidden/);
assert.doesNotMatch(html, /prc-menu|<textarea/);
assert.doesNotMatch(html, /CONTEXT\.md|complete living project context/i, 'no v1 wording');

// Instructions set: first line shown, action reads Edit.
html = renderProjectRailCard({ ...project, instructions: '\n  Godot 4 project.\nArt: Vice City palette.' });
assert.match(html, /title="Godot 4 project\.">Godot 4 project\.<\/span><span class="prc-a">Edit</);

// Editing: textarea with the draft, Save/Cancel; saving disables Save.
html = renderProjectRailCard(project, { editing: true, draft: 'Use <b>pnpm</b> & "tabs"' });
assert.match(html, /<textarea class="prc-textarea" data-project-card-instructions[^>]*>Use &lt;b&gt;pnpm&lt;\/b&gt; &amp; &quot;tabs&quot;<\/textarea>/);
assert.match(html, /data-project-card-action="cancel-instructions"/);
assert.match(html, /data-project-card-action="save-instructions">Save</);
assert.doesNotMatch(html, /data-project-card-action="instructions"/);
assert.doesNotMatch(html, /<textarea[^>]*readonly/, 'editable while not saving');
html = renderProjectRailCard(project, { editing: true, saving: true });
assert.match(html, /save-instructions" disabled>Saving…</);
assert.match(html, /<textarea class="prc-textarea" data-project-card-instructions[^>]* readonly>/, 'text typed mid-save would be lost');

// Menu with a folder: open, change, unlink. Without a folder: link only.
html = renderProjectRailCard(project, { menuOpen: true });
assert.match(html, /aria-expanded="true"/);
for (const action of ['open-folder', 'change-folder', 'unlink-folder']) assert.match(html, new RegExp(`role="menuitem"[^>]*data-project-card-action="${action}"`));
html = renderProjectRailCard({ ...project, workspacePath: '' }, { menuOpen: true });
assert.match(html, /prc-path is-empty" data-project-card-action="change-folder">No folder linked · Link one</);
assert.match(html, />Link a folder…</);
assert.doesNotMatch(html, /open-folder|unlink-folder/);

// Mobile: no ⋯ menu. No project id: no card. Names are escaped.
assert.doesNotMatch(renderProjectRailCard(project, { menu: false, menuOpen: true }), /data-project-card-action="menu"|prc-menu/);
assert.equal(renderProjectRailCard({ name: 'x' }), '');
assert.equal(renderProjectRailCard(null), '');
assert.doesNotMatch(renderProjectRailCard({ ...project, name: '<img src=x onerror=alert(1)>' }), /<img/);

// Desktop wiring: the old block is gone and the card host + CSS are in place.
const indexHtml = read('web-ui/index.html');
for (const gone of ['proj-instructions-ta', 'proj-memory-ta', 'project-context-card', 'rp-context-tab', 'Project workspace', 'complete living project context']) {
  assert.ok(!indexHtml.includes(gone), `index.html still has ${gone}`);
}
assert.match(indexHtml, /<div id="project-session-section"[^>]*>\s*<div id="project-rail-card-host"><\/div>\s*<\/div>/);
assert.match(indexHtml, /href="src\/styles\/project-rail-card\.css/);
const projectsPage = read('web-ui/src/pages/ProjectsPage.js');
assert.match(projectsPage, /import \{ renderProjectRailCard \} from '\.\.\/components\/project-rail-card\.js'/);
assert.match(projectsPage, /canvasPresentFile\(filePath, 'CONTEXT\.md'\)/, 'Notes opens the real file so Canvas saves write it');
assert.ok(!/proj-memory-ta|saveProjectMemorySnapshot|toggleProjectEditor/.test(projectsPage), 'old editors removed');

// Sources Overview doesn't repeat the project's name/path (shared by desktop + mobile).
assert.match(read('web-ui/src/components/desktop-sources-renderers.js'), /<section class="proj">\$\{state\.project\?\.id \? '' :/);

// Mobile: Sources shows the card and opens the settings sheet / CONTEXT.md.
const mobilePanel = read('web-ui/src/mobile/mobile-sources-panel.js');
assert.match(mobilePanel, /overview: \(\) => projectCard\(\) \+ scope/);
assert.match(mobilePanel, /closest\('\[data-project-card-action\]'\)/);
assert.match(mobilePanel, /window\.__pmOpenProjectSettings\(project\)/);
assert.match(mobilePanel, /\/context`, d => \{ projectNotes = /);
assert.match(read('web-ui/src/mobile/mobile-shell.js'), /window\.__pmOpenProjectSettings = function\(project\) \{ _openProjectSettingsSheet\(project\); \};/);
assert.match(read('web-ui/src/styles/mobile-sources-panel.css'), /@import '\.\/project-rail-card\.css';/);

// An opened chat tells mobile which project it belongs to (membership lives on the project).
assert.match(read('src/gateway/routes/chat/sessions.ts'), /return sessionLocation\(session\);/);
assert.match(read('src/gateway/computers/chat-location.ts'), /const project = findProjectBySessionId\(session\.id\);[\s\S]*?project \? \{ projectId: project\.id, projectName: project\.name \} : \{\}/);

// Gateway hands out the real CONTEXT.md path.
assert.match(read('src/gateway/routes/projects.router.ts'), /path: getProjectContextFilePath\(req\.params\.id\), content/);

console.log('project-rail-card regression: ok');

// Desktop theme coherence: themes.css paints #project-session-section var(--bg) with !important,
// so the Sources dock must list it with the other panel parts on the shared --sources-surface.
{
  const dock = read('web-ui/src/styles/desktop-sources-dock.css');
  const rule = dock.split('\n').find((line) => line.includes('#right-panel:not(.canvas-open) :is(#source-panel-shell'));
  assert.ok(rule, 'Sources dock surface override rule exists');
  assert.match(rule, /:is\([^)]*#project-session-section[^)]*\)/, 'project card section shares the Sources surface');
  assert.match(rule, /background:var\(--sources-surface,var\(--panel\)\) !important/);
}
console.log('project card section uses the Sources surface: ok');
