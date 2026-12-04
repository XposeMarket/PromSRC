#!/usr/bin/env node
// Desktop sidebar unread/working restraint (Raul, Dec 4 2026): unread chats show only a
// plain dot (no tinted fill, gradient ring or halo) in the chat list, priority mode and
// Prom Bot mode; working rows keep their ring but lose the outer glow. Static checks on
// the shipped CSS/JS so this runs without a browser.
// usage: node scripts/test-sidebar-unread-dot.mjs [repoRoot]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const fails = [];
const check = (ok, msg) => { if (!ok) fails.push(msg); };
const css = read('web-ui/src/styles/desktop-rhythm.css').replace(/\/\*[\s\S]*?\*\//g, '');
const index = read('web-ui/index.html');
const rule = (needle) => {
  const re = /([^{}]+)\{([^{}]*)\}/g; let m;
  while ((m = re.exec(css))) if (m[1].includes(needle)) return { sel: m[1], body: m[2] };
  return null;
};

// desktop-rhythm.css must load after themes.css so these overrides are last.
check(index.indexOf('desktop-rhythm.css') > index.indexOf('themes.css'), 'desktop-rhythm.css must load after themes.css');

// Two ids (#sidebar + :is(#jobs-list, div)) so the rules beat the per-theme !important ones.
const unread = rule('.unread:not(.active):not(.is-working) ');
check(unread && /#sidebar :is\(#jobs-list, div\)/.test(unread.sel), 'unread row rule must be scoped with two ids');
check(unread && /background:\s*transparent !important/.test(unread.body) && /box-shadow:\s*none !important/.test(unread.body) && /border-color:\s*transparent !important/.test(unread.body), 'unread rows: no fill, border or shadow');
for (const cls of ['.job-item', '.priority-chat-card', '.project-chat-session-card']) check(unread && unread.sel.includes(cls), `unread rule must cover ${cls}`);
const ring = rule('.unread:not(.is-working)::before');
check(ring && /display:\s*none !important/.test(ring.body), 'unread rows: gradient ring (::before) removed');
const working = rule('.prom-bot-active-row).is-working');
check(working && /box-shadow:\s*none !important/.test(working.body), 'working rows: no outer glow');
check(!/\.is-working::before[^{]*\{[^}]*display:\s*none/.test(css), 'working rows must keep their ring');
const dot = rule('.priority-chat-unread.is-dot)');
check(dot && /box-shadow:\s*none !important/.test(dot.body) && /border-radius:\s*50%/.test(dot.body), 'unread dot: flat circle, no halo');
check(dot && dot.sel.includes('.session-unread-dot'), 'dot rule must cover .session-unread-dot');

// Priority and Prom Bot rows draw the dot, not the word.
const boot = read('web-ui/src/legacy-desktop-bootstrap.js');
check(/priority-chat-unread is-dot"[^>]*aria-label="Unread"><\/span>/.test(boot), 'priority card: unread is an empty dot with aria-label');
check(!/priority-chat-unread">Unread</.test(boot), 'priority card must not print the word Unread');
const roster = read('web-ui/src/prom-bot-roster.js');
check(/classList\.add\('priority-chat-unread', 'is-dot'\)/.test(roster), 'Prom Bot roster: unread uses the dot');
check(!/textContent = 'unread'/.test(roster), 'Prom Bot roster must not print the word unread');

// Prom Bot toolbar sits on the rows' 8px edge with a theme (transparent) search surface.
const tb = rule('.prom-bot-roster-toolbar');
check(tb && /padding:\s*0 0 8px/.test(tb.body), 'Prom Bot toolbar: no side inset (rows edge)');
const search = rule('.prom-bot-roster-search {') || rule('.prom-bot-roster-search');
check(search && /background:\s*transparent/.test(search.body), 'Prom Bot search: theme surface, not a fixed color');

// The dot must keep its shape below 901px, so its rule has to exist outside the desktop media query.
const outside = (() => {
  let s = css; let at;
  while ((at = s.indexOf('@media')) !== -1) {
    const open = s.indexOf('{', at);
    let depth = 0, end = -1;
    for (let i = open; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) break;
    s = s.slice(0, at) + s.slice(end);
  }
  return s;
})();
check(/\.priority-chat-unread\.is-dot\s*\{[^}]*width:\s*7px[^}]*border-radius:\s*50%/.test(outside), 'unread dot must keep its shape below 901px (rule outside the desktop media query)');

if (fails.length) { console.error(`[test-sidebar-unread-dot] ${fails.length} problem(s):\n - ${fails.join('\n - ')}`); process.exit(1); }
console.log('[test-sidebar-unread-dot] passed: unread = plain dot, working keeps its ring without glow, priority + Prom Bot modes included');
