#!/usr/bin/env node
// Button restraint (Dec 2026, Raul): no tinted text pills or glows on action buttons, and the
// desktop sidebar shows chats only (no Chats/Skills toggle, no skills loading or listing there).
// Static checks on the shipped markup/CSS/JS so they run without a browser.
// usage: node scripts/test-button-restraint.mjs [repoRoot]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readPageSource(path.join(root, p));
const fails = [];
const check = (ok, msg) => { if (!ok) fails.push(msg); };

// Every CSS rule whose selector list contains `sel` exactly (not as a prefix of a longer class).
function rules(css, sel) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g; let m;
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hit = new RegExp(`(^|[\\s,>])${esc}(?![\\w-])`);
  while ((m = re.exec(clean))) if (hit.test(m[1].trim())) out.push({ sel: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
  return out;
}
const PILL = /border-radius:\s*(999|9999)px/;
const TINT = /background(-color)?:\s*(?!transparent|none|color-mix\(in srgb, (var\(--text\)|var\(--pm-text\)|currentColor) \d+%, transparent\))(color-mix|rgba|var\(--pm-(orange-soft|pop-tint)\))/;
const GLOW = /box-shadow:[^;]*\b0 0 (1\d|[2-9]\d|[4-9])px/;

const css = {
  components: read('web-ui/src/styles/components.css'),
  mobile: read('web-ui/src/styles/mobile.css'),
  surfaces: read('web-ui/src/styles/mobile-surfaces.css'),
  themes: read('web-ui/src/styles/themes.css'),
};

// 1. Undo this turn: icon-only ghost button on both surfaces.
for (const [file, sel] of [['components', '.file-change-restore-btn'], ['mobile', '.pm-file-change-restore-btn']]) {
  const rs = rules(css[file], sel).filter((r) => !/:disabled/.test(r.sel));
  check(rs.length > 0, `${sel}: no rules found`);
  for (const r of rs) {
    check(!PILL.test(r.body), `${sel}: pill radius in "${r.sel}"`);
    check(!TINT.test(r.body), `${sel}: tinted fill in "${r.sel}"`);
    check(!/color:\s*#fff/.test(r.body), `${sel}: solid-fill hover in "${r.sel}"`);
  }
}
const chat = read('web-ui/src/pages/ChatPage.js');
const desk = /function renderWorkspaceCheckpointAction[\s\S]*?\n}/.exec(chat)?.[0] || '';
check(/<svg/.test(desk) && /aria-label=/.test(desk) && !/>Undo<\/button>/.test(desk), 'desktop Undo button must be an icon with an aria-label, not the word "Undo"');
const mob = /function _renderMobileWorkspaceCheckpointAction[\s\S]*?\n}/.exec(read('web-ui/src/mobile/mobile-pages.js'))?.[0] || '';
check(/<svg/.test(mob) && /aria-label=/.test(mob) && !/>Restore<\/button>/.test(mob), 'mobile Restore button must be an icon with an aria-label, not the word "Restore"');

// 2. Same family elsewhere: text action buttons drawn as tinted pills.
for (const [file, sel] of [['components', '.pm-banked-reset-btn'], ['mobile', '.pm-banked-reset-btn'], ['components', '.pm-brc-actions button'], ['mobile', '.pm-brc-actions button'], ['mobile', '.pm-mobile-goal-actions button'], ['surfaces', '.pm-mobile-goal-actions button']]) {
  for (const r of rules(css[file], sel)) {
    check(!PILL.test(r.body), `${file}.css ${sel}: pill radius`);
    check(!/background:\s*(rgba\(255,\s*255,\s*255|var\(--pm-pop-tint\))/.test(r.body), `${file}.css ${sel}: tinted fill`);
  }
}

// 3. No outer glow on top-bar / toggle buttons.
for (const r of [...rules(css.themes, '.panel-toggle-btn.active'), ...rules(css.themes, '.icon-btn'), ...rules(css.components, '#side-chats-toggle-btn.active')]) {
  check(!GLOW.test(r.body) && !/box-shadow:\s*0 0 0 1px/.test(r.body), `glow on "${r.sel.slice(0, 90)}"`);
}

// 4. Sidebar: chats only.
const html = read('web-ui/index.html');
check(!/id="segTabs"/.test(html), 'index.html still has the Chats/Skills toggle (#segTabs)');
check(!/id="sidebar-skills"/.test(html) && !/id="skills-list"/.test(html), 'index.html still has the sidebar skills panel');
check(!/id="session-search"[^>]*placeholder="[^"]*skills/i.test(html), 'sidebar search placeholder must not mention skills');
const app = read('web-ui/src/app.js');
const seg = /export function setSidebarSegTab[\s\S]*?\n}/.exec(app)?.[0] || '';
check(seg && !/loadInstalledSkills/.test(seg), 'setSidebarSegTab must not load skills');
check(!/setSidebarTab[\s\S]{0,400}loadInstalledSkills/.test(/function setSidebarTab[\s\S]*?\n}/.exec(chat)?.[0] || ''), 'ChatPage setSidebarTab must not load skills');
const legacy = read('web-ui/src/legacy-desktop-bootstrap.js');
check(!/setSidebarSegTab\('skills'\)/.test(legacy), 'sidebar search must not list skills');
check(!/tab === 'skills' && typeof loadInstalledSkills/.test(legacy), 'legacy setSidebarTab must not load skills');
// Regression (Dec 4 2026): removing the toggle hid Pinned + Projects, because renderSessionsList
// gated them on a [data-tab="chats"] button that no longer exists (window.sidebarTab boots as 'jobs').
const renderList = /function renderSessionsList\(\)[\s\S]*?\r?\n}\r?\n/.exec(legacy)?.[0] || '';
check(renderList, 'renderSessionsList not found');
check(!/onChatsTab|data-tab="chats"|window\.sidebarTab/.test(renderList), 'renderSessionsList must not gate Pinned/Projects on a chats tab (the toggle is gone)');
check(/if \(pinned\.length\) \{/.test(renderList) && /if \(projectRows\) \{/.test(renderList), 'Pinned and Projects must show whenever they have rows');

if (fails.length) {
  console.error(`FAIL button-restraint (${fails.length})`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log('PASS button-restraint: icon-only undo (desktop + mobile), no tinted pills/glows on the reviewed buttons, sidebar is chats only');
