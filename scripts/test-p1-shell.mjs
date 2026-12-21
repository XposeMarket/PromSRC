import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = file => readFileSync(new URL('../web-ui/'+file,import.meta.url),'utf8');
const html=read('index.html'), shell=read('src/legacy-desktop-bootstrap.js');
assert.match(html, /popovertarget="quick-system-stats"[^>]*>System<\/button>\s*<span id="quick-system-stats" popover>/);
assert.match(shell, /<button type="button" class="job-item-title"[^>]*aria-current=[^>]*><span class="sidebar-title-ink">\$\{escHtml\(s.title/);
assert.match(read('src/styles/components-sidebar.css'), /button\.job-item-title:focus-visible/);
assert.match(read('src/mobile/mobile-model-badge.js'), /advancedLabel: 'Switch model'/);
assert.ok(read('mobile.html').includes('/src/styles/mobile-chat-navigation.css'));
const css=read('src/styles/mobile-chat-navigation.css');
assert.match(css, /\.pm-drawer-brand \{ visibility: hidden/);
assert.match(css, /#pm-reasoning-advanced\s*\{[^}]*min-height: 44px/);
assert.match(css, /\.pm-session-title-line \.pm-session-title\s*\{[^}]*-webkit-line-clamp: 2/);


assert.doesNotMatch(html, /class="p1-name"/);
assert.match(html, /class="p1-ligature"[^>]*viewBox="0 0 55 46"/);
assert.match(read('src/styles/components-sidebar.css'), /\.p1-ligature\s*\{[^}]*transform: skewX\(-12deg\)/);
const headings = read('src/styles/components-sidebar.css').match(/#sidebar \.sidebar-section:is\([^)]+\) > \.section-title\s*\{([^}]*)\}/)?.[1];
assert.ok(headings?.includes('font-size: 13px'), 'Desktop section labels must remain readable');
assert.match(headings, /margin-block-end: 4px/, 'Keep one compact step between headings and rows');
assert.match(read('src/app.js'), /let _sidebarProjectsCollapsed = true/);
assert.match(html, /id="sidebar-projects-list"[^>]*hidden/);
for (const label of ['Pinned Chats', 'Projects', 'Sessions']) {
  assert.match(html, new RegExp(`class="section-title sidebar-section-(?:toggle|static)"[^>]*>\\s*<span>${label}</span>`));
}
console.log('PASS desktop section type, keyboard entry, optional telemetry, multiline drawer and touch switch');
