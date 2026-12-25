import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = f => readFileSync(new URL('../web-ui/src/' + f, import.meta.url), 'utf8');
const js = read('mobile/mobile-drawer-branches.js');
assert.ok(read('legacy-desktop-bootstrap.js').includes(js.match(/const glyph = '(.*)';/)[1]));
assert.match(read('mobile/mobile-shell.js'), /_syncDrawerBranches\(\);\s+_drawerEl.querySelectorAll/);
const { createDrawerBranches } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
let io, calls = [], current = 'a', icons = [];
globalThis.IntersectionObserver = class { constructor(fn) { io = this; this.fn = fn; } observe() {} disconnect() {} };
globalThis.document = { createElement: () => ({ setAttribute(k,v) { this[k] = v; } }), querySelector: () => null };
const css = read('styles/mobile-drawer-branches.css');
assert.match(css, /\.pm-session-time:has\(> \.pm-branch-mark\)[^{]+\{[^}]*align-items: center; gap: 4px/);
assert.doesNotMatch(css, /margin-right: 44px|margin: -40px/);
// 15px mark + 21px left + 4px right = 40px wide; 15px mark + 12.5px top + 12.5px bottom = 40px tall; right extension stays within the 4px gap before the timestamp.
assert.match(css, /\.pm-branch-mark::before \{\s*content: ''; position: absolute; inset: -12\.5px -4px -12\.5px -21px;/);
// 15px inline-start margin reserves the space the 21px left hit extension would otherwise cover over the title.
assert.match(css, /\.pm-drawer \.pm-branch-mark \{[^}]*margin-inline-start: 15px/);
// The dialog is appended to body, outside .pm-app, so it must set the app font itself.
assert.match(css, /dialog\.pm-branch-detail \{[^}]*font: [^;]*var\(--pm-font\)/);
assert.match(css, /\.pm-branch-detail code \{[^}]*font: inherit/);
const marks = [];
const rows = ['one','two','remote::one','hidden'].map(sessionId => ({ dataset: {sessionId}, querySelector: selector => selector === '.pm-session-time' ? { prepend: mark => marks.push(mark.className) } : null, after: icon => { assert.equal(icon.type,'button'); assert.equal(icon['aria-haspopup'],'dialog'); icons.push([sessionId,icon['aria-label']]); } }));
const root = { querySelectorAll: s => s.includes('data-session') ? rows : [], contains: () => true };
const run = () => io.fn(rows.map((target,i) => ({ target, isIntersecting: i < 3 })), io);
const tick = () => new Promise(r => setImmediate(r));
const controls = createDrawerBranches({ scope: () => current, parseTargetNamespacedId: id => id.includes('::') && { gatewayId:'remote', targetId:'one' }, getGateway: () => ({execution:{enabled:true}}),
  mobileGatewayFetch: async path => { calls.push(decodeURIComponent(path)); return { sessions: [{sessionId:'one',connected:true,branch:'local'}, {sessionId:'two',connected:false,branch:'stale'}] }; },
  gatewayFetchJson: async (_, path) => { calls.push(path); return { sessions: [{sessionId:'one',connected:true,branch:'remote'}] }; } });
controls.observe(root); run(); run(); await tick();
assert.deepEqual(calls, ['/api/coding/session-metadata?sessionIds=one,two','/api/coding/session-metadata?sessionIds=one']);
assert.deepEqual(marks, ['pm-branch-mark','pm-branch-mark']);
assert.deepEqual(icons,[['one','Working on Workspace, branch local'],['remote::one','Working on Workspace, branch remote']]);
run(); await tick(); assert.equal(calls.length,2);
controls.reset(); icons = []; controls.observe(root); run(); current = 'b'; await tick(); assert.equal(icons.length,0);
console.log('PASS mobile drawer branch parity, visibility, batching, isolation, negative cache and stale reads');
