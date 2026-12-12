// Regression: mobile project chats were listed twice (under the project and in
// the plain chat list) because the session normalizer dropped projectId, and
// pinned project chats stayed inside their project group instead of Pinned.
// Executes the real functions extracted from the shipped source.
import fs from 'node:fs';
import assert from 'node:assert/strict';

function extractFunction(file, name) {
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in ${file}`);
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
}

// 1. Normalizer keeps project membership.
const normalize = new Function(`${extractFunction('web-ui/src/mobile/mobile-api.js', '_normalizeSessionSummary')}; return _normalizeSessionSummary;`)();
const projectChat = normalize({ id: 'a', title: 'x', projectId: 'proj_1', projectName: 'OUTSIDE DC' });
assert.equal(projectChat.projectId, 'proj_1');
assert.equal(projectChat.projectName, 'OUTSIDE DC');
const plainChat = normalize({ id: 'b', title: 'y' });
assert.equal(plainChat.projectId, null, 'non-project chat must not gain a project');

// 2. Main list filter (same predicate as _sessionPageHtml) hides project chats only.
const mainList = [projectChat, plainChat].filter((s) => !s?.projectId && s?.source !== 'project');
assert.deepEqual(mainList.map((s) => s.id), ['b']);

// 3. Project group rows skip pinned chats; unpinned ones stay.
const rowsSrc = extractFunction('web-ui/src/mobile/mobile-shell.js', '_projectSessionRows');
const makeRows = (pinnedIds) => new Function(
  '_drawerExpandedProjectIds', '_isPinned', '_hydrateDrawerSessionStates', '_sessionButtonHtml',
  `${rowsSrc}; return _projectSessionRows;`,
)(new Set(['proj_1']), (id) => pinnedIds.includes(id), (rows) => rows, (s) => `[${s.id}]`);
const project = { id: 'proj_1', name: 'OUTSIDE DC', sessions: [{ id: 'p1' }, { id: 'p2' }] };
const pinnedHtml = makeRows(['p1'])(project);
assert.ok(!pinnedHtml.includes('[p1]'), 'pinned project chat must leave the project group');
assert.ok(pinnedHtml.includes('[p2]'));
const unpinnedHtml = makeRows([])(project);
assert.ok(unpinnedHtml.includes('[p1]') && unpinnedHtml.includes('[p2]'), 'unpinned chat returns to its project');

console.log('test-mobile-project-chat-drawer: PASS');

// Catalog is ready before Projects. Use exactly the same membership for
// collapsed headers, expanded rows and filtering, even for off-page runs.
const shell = 'web-ui/src/mobile/mobile-shell.js';
const view = new Function('targetNamespacedId', `${extractFunction(shell, '_projectView')}; return _projectView;`)((g, id) => `${g}::${id}`);
const page = { sessions: [{ ...projectChat, id: 'gw_a::a', targetSessionId: 'a', gatewayId: 'gw_a' }, { ...projectChat, gatewayId: 'gw_b', projectId: 'remote' }], projectRuns: new Map([['gw_a', new Set(['a','p1'])]]) };
const cold = view([], page, 'gw_a');
assert.deepEqual(cold.map(p => p.name), ['OUTSIDE DC']);
assert.equal(cold[0].sessions[0].id, 'a');
assert.equal(cold[0].sessions[0].drawerId, 'gw_a::a');
const card = new Function('_sessionStateMeta','_drawerExpandedProjectIds','_isProjectPinned','escapeHtml','ICONS','_projectSessionRows', `${extractFunction(shell, '_drawerRowMeta')}; ${extractFunction(shell, '_projectButtonHtml')}; return _projectButtonHtml;`)(s => ({activeRun:s.activeRun,stateLabel:'[spinner]'}), new Set(), () => false, String, {folder:''}, () => '');
for (const ids of [['a','p1'],['p1'],[]]) {
  page.projectRuns.set('gw_a', new Set(ids));
  const [p] = view([project], page, 'gw_a');
  assert.equal((card(p).match(/\[spinner\]/g) || []).length, ids.length ? 1 : 0);
  assert.ok(!makeRows(['gw_a::p1'])(p).includes('[p1]'));
}
assert.deepEqual(project.sessions, [{id:'p1'},{id:'p2'}]);
assert.equal(view([project], {...page,projectsResolved:true}, 'gw_a')[0].sessions.length,2,'authoritative detach wins');
assert.deepEqual(view([], {...page,projectsResolved:true}, 'gw_a'), [], 'deleted project cannot be resurrected');
const load = new Function('mobileGatewayFetch','console', `async ${extractFunction(shell,'_loadDrawerProjects')}; return _loadDrawerProjects;`);
for (const [data,expected] of [[{},null],[{projects:[]},[]],[[],[]],[[{id:'bad',sessions:{}}],null]]) assert.deepEqual(await load(async()=>data,console)(),expected);
assert.equal(await load(async()=>{throw Error('offline')},{warn(){}})(),null);
console.log('Project first paint, scoped membership, retention and working states: PASS');
