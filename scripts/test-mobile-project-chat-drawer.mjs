// Regression: mobile project chats were listed twice (under the project and in
// the plain chat list) because the session normalizer dropped projectId, and
// pinning must keep project membership visible just like desktop.
// Executes the real functions extracted from the shipped source.
import fs from 'node:fs';
import assert from 'node:assert/strict';

function extractFunction(file, name) {
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in ${file}`);
  let depth = 0;
  let i = src.indexOf('{', src.indexOf(')', start));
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

// 3. Pinning adds a shortcut without changing the project list.
const rowsSrc = extractFunction('web-ui/src/mobile/mobile-shell.js', '_projectSessionRows');
const makeRows = (pinnedIds) => new Function(
  '_drawerExpandedProjectIds', '_isPinned', '_hydrateDrawerSessionStates', '_sessionButtonHtml',
  `${rowsSrc}; return _projectSessionRows;`,
)(new Set(['proj_1', 'gw_a::proj_1']), (id) => pinnedIds.includes(id), (rows) => rows, (s) => `[${s.id}]`);
const project = { id: 'proj_1', name: 'OUTSIDE DC', sessions: [{ id: 'p1' }, { id: 'p2' }] };
const pinnedHtml = makeRows(['p1'])(project);
assert.ok(pinnedHtml.includes('[p1]'), 'pinned chat stays in its project');
assert.ok(pinnedHtml.includes('[p2]'));
const unpinnedHtml = makeRows([])(project);
assert.equal(unpinnedHtml, pinnedHtml, 'unpinning does not change project rows');

console.log('test-mobile-project-chat-drawer: PASS');

// Catalog is ready before Projects. Use exactly the same membership for
// collapsed headers, expanded rows and filtering, even for off-page runs.
const shell = 'web-ui/src/mobile/mobile-shell.js';
const scopedId = extractFunction('web-ui/src/mobile/mobile-gateway-catalog.js', 'targetNamespacedId');
const view = new Function(`${scopedId}; ${extractFunction('web-ui/src/mobile/mobile-drawer-projects.js', 'projectView')}; return projectView;`)();
const summary = g => ({ ...projectChat, id: `${g}::a`, targetSessionId: 'a', gatewayId: g });
const page = { sessions: [summary('gw_a'), summary('gw_b')], projectRuns: new Map([['gw_a', new Set(['a','p1'])]]) };
const cold = view([], page, 'gw_a');
assert.deepEqual(cold.map(p => p.name), ['OUTSIDE DC']);
assert.equal(cold[0].id, 'gw_a::proj_1');
assert.equal(cold[0].sessions[0].id, 'gw_a::a');
assert.equal(cold[0].sessions[0].targetSessionId, 'a');
const [remote] = view([project], page, 'gw_b');
assert.equal(remote.id, 'gw_b::proj_1');
assert.deepEqual(remote.sessions.map(s => s.id), ['gw_b::p1','gw_b::p2','gw_b::a']);
assert.ok(!remote.sessions.some(s => s.activeRun), 'runs do not leak between computers');
assert.equal(view([project], {sessions:[]}, '')[0].sessions[0].id, 'p1', 'legacy single computer uses plain IDs');
// Agent folders belong to the open chat's gateway: all of them when it is chosen, else only what the list has.
const agentChats = (chosen, active = 'gw_a') => new Function('window', 'isMobileGatewayCatalogEnabled', 'getGateway', 'filterGatewayEntries', `${extractFunction(shell, '_agentChatsShown')}; return _agentChatsShown;`)({ __pmMobileActiveGatewayId: active }, () => true, id => id ? { gatewayId: id } : null, () => chosen)([{ gatewayId: 'gw_a', targetSessionId: 'a' }, { gatewayId: 'gw_b', targetSessionId: 'b' }]);
assert.equal(agentChats([{ gatewayId: 'gw_a' }]), undefined);
assert.equal(agentChats([{ gatewayId: 'gw_b' }], ''), undefined);
assert.deepEqual([...agentChats([{ gatewayId: 'gw_a', computers: ['pc'] }])], ['a']);
assert.deepEqual([...agentChats([{ gatewayId: 'gw_c', computers: ['pc'] }])], ['a']);
// A list for one computer keeps the project's order and leaves out what the list does not have.
const listed = { sessions: ['p2', 'p1'].map(id => ({ id: `gw_a::${id}`, targetSessionId: id, gatewayId: 'gw_a', projectId: 'proj_1' })), projectsResolved: new Set(['gw_a']) };
const wholeProjects = [{ ...project, sessions: [{ id: 'p1' }, { id: 'p0' }, { id: 'p2' }] }, { id: 'proj_2', name: 'Other', sessions: [{ id: 'x' }] }];
assert.deepEqual(view(wholeProjects, listed, 'gw_a', [], true).map(p => [p.id, p.sessions.map(s => s.targetSessionId)]), [['gw_a::proj_1', ['p1', 'p2']]]);
const card = new Function('_sessionStateMeta','_drawerExpandedProjectIds','_isProjectPinned','escapeHtml','ICONS','_projectSessionRows', `${extractFunction(shell, '_drawerRowMeta')}; ${extractFunction(shell, '_projectButtonHtml')}; return _projectButtonHtml;`)(s => ({activeRun:s.activeRun, unread:s.mobileUnread, stateLabel:s.activeRun ? '[spinner]' : 'Unread'}), new Set(), () => false, String, {folder:''}, () => '');
const running = {activeRun:true}, unseen = {mobileUnread:true};
for (const sessions of [[running, unseen, unseen], [unseen, running], [unseen], [running], []]) {
  const html = card({sessions});
  assert.equal(html.includes('is-unread'), sessions.includes(unseen));
  assert.equal((html.match(/\[spinner\]/g) || []).length, Number(sessions.includes(running)));
}
const pinnedProject = new Function('_getPinnedProjectIds', `${extractFunction(shell, '_isProjectPinned')}; return _isProjectPinned;`)(() => ['stale']);
assert.equal(pinnedProject({id:'stale'}), false, 'a remote unpin wins over a legacy local pin');
assert.equal(pinnedProject({id:'current', pinnedAt:42}), true);
for (const ids of [['a','p1'],['p1'],[]]) {
  page.projectRuns.set('gw_a', new Set(ids));
  const [p] = view([project], page, 'gw_a');
  assert.equal((card(p).match(/\[spinner\]/g) || []).length, ids.length ? 1 : 0);
  assert.ok(makeRows(['gw_a::p1'])(p).includes('[gw_a::p1]'));
}
assert.deepEqual(project.sessions, [{id:'p1'},{id:'p2'}]);
const helpers = 'web-ui/src/mobile/mobile-drawer-projects.js';
const payload = new Function(`${extractFunction(helpers, 'projectOrderPayload')}; return projectOrderPayload;`)();
const apply = new Function(`${extractFunction(helpers, 'applyProjectOrder')}; return applyProjectOrder;`)();
const parse = id => { const [gatewayId,targetId] = id.split('::'); return { gatewayId,targetId }; };
const move = payload(['gw_b::p2','gw_b::p1'], remote.id, 'gw_b', parse);
assert.deepEqual(move, { ids:['p2','p1'], projectId:project.id });
assert.throws(() => payload(['gw_b::p1','gw_a::p1'], remote.id, 'gw_b', parse));
const snapshot = [structuredClone(project), {id:'other'}];
apply(snapshot, move);
apply(snapshot, {ids:['other',project.id]});
assert.deepEqual(snapshot.map(p => p.id), ['other',project.id]);
assert.deepEqual(view(snapshot, page, 'gw_b')[1].sessions.slice(0,2).map(s => s.id), ['gw_b::p2','gw_b::p1']);

// A compatibility mouse event during touch auto-scroll must not move or release the lift.
const listeners = {}, positions = [], lift = { pointerDown:true, reordering:true, mouse:false };
new Function('document', '_sessLift', '_moveDrawerSessionReorder', `let _sessLiftGlobalInstalled = false;
  ${extractFunction('web-ui/src/mobile/mobile-shell.js', '_installSessLiftGlobalHandlers')}
  _installSessLiftGlobalHandlers();`)({ addEventListener: (name, fn) => { listeners[name] = fn; } }, lift, y => positions.push(y));
listeners.touchmove({ touches:[{ clientX:150, clientY:750 }] });
listeners.pointermove({ pointerType:'mouse', clientX:150, clientY:480 });
listeners.pointerup({ pointerType:'mouse' });
assert.deepEqual(positions, [750]);
assert.equal(lift.pointerDown, true);
lift.mouse = true;
listeners.pointermove({ pointerType:'mouse', clientX:150, clientY:500 });
assert.deepEqual(positions, [750,500]);

page.projectsResolved = new Set(['gw_a']);
assert.equal(view([project], page, 'gw_a')[0].sessions.length,2,'authoritative detach wins');
assert.deepEqual(view([], page, 'gw_a'), [], 'deleted project cannot be resurrected');
assert.equal(view([], page, 'gw_b').length, 1, 'one computer cannot resolve another computer’s snapshot');
const [fromPin] = view([], {sessions:[]}, 'gw_a', [summary('gw_a')]);
assert.equal(fromPin.sessions[0].id, 'gw_a::a', 'older pin belongs to the correct project on first paint');
const load = new Function('mobileGatewayFetch','console', `async ${extractFunction(shell,'_loadDrawerProjects')}; return _loadDrawerProjects;`);
for (const [data,expected] of [[{},null],[{projects:[]},[]],[[],[]],[[{id:'bad',sessions:{}}],null]]) assert.deepEqual(await load(async()=>data,console)(),expected);
assert.equal(await load(async()=>{throw Error('offline')},{warn(){}})(),null);
console.log('Project first paint, scoped membership, retention and working states: PASS');
