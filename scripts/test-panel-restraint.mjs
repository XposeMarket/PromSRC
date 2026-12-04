#!/usr/bin/env node
// Right panel + narrow composer restraint (Raul, Dec 2026, after the right-panel screenshots):
// 1. Design and the preview device picker are plain text buttons: no tinted chip fill, border
//    or glow; the selected device is accent text with an underline.
// 2. Next to a docked Canvas (narrow composer) the agent picker shows only its logo, so the
//    model name is not cut mid-word.
// 3. The terminal footer has no standing explainer text; the eye icon carries it as a tooltip.
// 4. Terminal tabs have no "YOU" badge; the icon color and tooltip show the owner.
// Static checks on the shipped CSS/JS (fail on the old code, no browser needed).
// usage: node scripts/test-panel-restraint.mjs [repoRoot]
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = process.argv[2] || process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// 1. Design + device buttons.
const rhythm = read('web-ui/src/styles/chat-panels-rhythm.css');
const plain = rhythm.match(/#canvas-panel :is\(\.canvas-preview-device-btn, \.rp-design-btn\[data-creative-mode-btn\]\) \{([^}]*)\}/);
assert.ok(plain, 'Design and device buttons share one plain-button rule');
for (const decl of ['border: 0 !important', 'background: transparent !important', 'box-shadow: none !important']) {
  assert.ok(plain[1].includes(decl), `plain-button rule has "${decl}"`);
}
const active = rhythm.match(/#canvas-panel :is\(\.canvas-preview-device-btn\.active, \.rp-design-btn\[data-active="true"\]\) \{([^}]*)\}/);
assert.ok(active && /inset 0 -2px 0 var\(--rp-gold\)/.test(active[1]) && !/background/.test(active[1]), 'selected device is an accent underline, not a fill');
const tabsCss = read('web-ui/src/styles/right-panel-tabs.css');
assert.doesNotMatch(tabsCss, /\.rp-design-btn\[data-creative-mode-btn\]\s*\{[^}]*background: color-mix/, 'Design button has no tinted fill in right-panel-tabs.css');
assert.doesNotMatch(tabsCss, /\.rp-design-btn\[data-active="true"\]\s*\{[^}]*background/, 'active Design button has no tinted fill');

// 2. Narrow composer: agent picker collapses to its logo.
const layout = read('web-ui/src/styles/desktop-browser-layout.css');
const narrow = layout.slice(layout.indexOf('@container desktop-chat (max-width: 620px)'));
assert.match(narrow.slice(0, narrow.indexOf('\n}\n')), /\.ea-switcher-btn > \.ea-switcher-name \{\s*display: none;/, 'narrow composer hides the agent name');
const ea = read('web-ui/src/chat/external-agent-desktop.js');
assert.equal((ea.match(/<span class="ea-switcher-name">/g) || []).length, 2, 'both agent picker states mark the name span');
assert.match(ea, /data-ea="toggle"[^>]*aria-label="Who runs this chat: /, 'logo-only picker keeps its name in the accessible label');

// 3. Terminal footer copy.
const tv = read('web-ui/src/features/right-panel/terminal-view.js');
assert.doesNotMatch(tv, /Ended terminals keep their scrollback/, 'no standing scrollback explainer in the footer');
assert.doesNotMatch(tv, /<\/svg>Prom can read this/, 'eye icon has no visible text next to it');
assert.match(tv, /class="rp-term-eye" role="img" aria-label="Prom can read this terminal" title="Prom can read this terminal from this chat only\. \$\{typing\}"/, 'eye tooltip carries the read/approval explanation');

// 4. Terminal tab owner.
const tabsJs = read('web-ui/src/features/right-panel/right-panel-tabs.js');
assert.doesNotMatch(tabsJs, /rp-you/, 'terminal tabs have no YOU badge');
assert.doesNotMatch(tabsCss, /\.rp-you\b/, 'YOU badge style removed');
assert.match(tabsJs, /is-term\$\{user \? '' : ' is-prom'\}/, "Prom's terminals get the is-prom icon class");
assert.match(tabsJs, /user \? 'Your terminal' : 'Started by Prom'/, 'tab tooltip names the owner');
assert.match(tabsCss, /#canvas-panel \.is-term\.is-prom \{ color: var\(--rp-gold\); \}/, "Prom's terminal icon uses the accent");

console.log('panel restraint: plain Design/device buttons, logo-only agent picker when narrow, terminal footer and tab owner without text badges: OK');
