import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';
const source = name => readPageSource(new URL(`../web-ui/src/${name}.js`, import.meta.url));
const projects = source('pages/ProjectsPage');
const shell = source('legacy-desktop-bootstrap');
function section(text, from, to) {
  const i = text.indexOf(from), j = text.indexOf(to, i + from.length);
  assert.ok(i >= 0 && j > i, from);
  return text.slice(i, j);
}
const catalogue = Array.from({length: 40}, (_, i) => ({id: `p${i}`, name: `Group ${i}`, sessions: Array.from({length: 25}, (_, j) => ({id:`s${i}_${j}`, title:`title${i}_${j}`, updatedAt:j}))}));
const expanded = new Set();
const requests = [], rows = [];
const w = {chatSessions: [{id:'s3_24', title:'live'}], renderChatSessionCard(s) { rows.push(s.title); return s.title; }, ensureSidebarBranchMetadata(list) { requests.push(list.map(s=>s.id)); }};
const ctx = vm.createContext({window:w, _projects:catalogue, _expandedProjectIds:expanded, escHtmlLocal:String, timeAgo:String, localStorage:{getItem:()=> '["p3"]'}});
vm.runInContext(section(projects, 'function projectPinned(', '// ─── Init') + section(projects, 'function projectImportedLogo(', '// The bell/priority rail') + section(projects, 'function computerTag(', '// Chats are kept') + section(projects, 'function projectLastActivity(', 'function renderProjectCard('), ctx);
assert.equal((w.renderProjectChatRows().match(/data-project-chat-group/g)||[]).length,40);
assert.doesNotMatch(w.renderProjectChatRows(), /pinned-project/, 'old device pins cannot override a remote unpin');
w.chatSessions[0].unread = true;
catalogue[3].sessions[0].activeRun = true;
const header = () => w.renderProjectChatRows({query:'Group 3'});
assert.match(header(), /session-unread-dot/);
assert.match(header(), /attn-spinner/);
w.chatSessions[0].unread = false;
assert.doesNotMatch(header(), /session-unread-dot/);
assert.match(header(), /attn-spinner/);
catalogue[3].sessions[0].activeRun = false;
assert.doesNotMatch(header(), /attn-spinner/);
assert.equal(rows.length,0,'collapsed projects must not build hidden chat rows');
assert.equal(requests.length,0,'collapsed projects must not request Git state');
// The gateway returns sidebar order, not raw activity order. Keep even an older
// project chat ahead of the most recent one, without dropping its live metadata.
catalogue[3].sessions.reverse();
catalogue[3].sessions.splice(1, 0, catalogue[3].sessions.pop());
expanded.add('p3'); expanded.add('p5');
w.renderProjectChatRows({query:'title3_1'});
assert.equal(rows.length,25); assert.equal(rows[0],'live'); assert.equal(rows[1],'title3_0'); assert.equal(requests.length,1); assert.equal(requests[0].length,25);
rows.length=requests.length=0; w.renderProjectChatRows();
assert.equal(rows.length,50); assert.equal(requests.length,1); assert.equal(requests[0].length,50);
expanded.clear(); rows.length=requests.length=0; w.renderProjectChatRows(); assert.equal(rows.length+requests.length,0);
let writes=0;
const content={childElementCount:1,set innerHTML(value){writes++;this.html=value;}};
const panel={};
const { groupAttention, isEmptyNewChat, READY_VISIBLE_LIMIT } = await import('../web-ui/src/features/chat/thread-attention.js');
const priority=vm.createContext({window:w, document:{getElementById:id=>id==='sidebar-priority-content'?content:id==='sidebar-priority-panel'?panel:null},
  groupAttention,isEmptyNewChat,READY_VISIBLE_LIMIT,_priorityReadyExpanded:false,hideAttentionStrip(){},_scheduleAttentionGraceRender(){},
  _isPrioritySession:()=>true,_isAgentContactSession:()=>false,_isSessionWorking:s=>s.working,_renderWorkingRow:s=>s.id,
  _prioritySessionActivityTime:s=>s.at,isTopLevelWebChatSession:()=>true,ensureSidebarBranchMetadata:w.ensureSidebarBranchMetadata,
  _sessionShowCount:10,renderChatSessionCard:s=>s.id,_priorityDayLabel:()=> 'today',_prioritySection:(_,html)=>html,syncPriorityBell(){} });
vm.runInContext(section(shell,'function setSidebarHtmlIfChanged(', 'function renderSessionsList(')+section(shell,'function _renderPriorityPanel(', 'function sidebarSessionIdsInList('),priority);
w.chatSessions=[]; priority._renderPriorityPanel(); assert.equal(requests.pop().length,0); assert.match(content.html,/Nothing needs you/);
w.chatSessions=Array.from({length:120},(_,i)=>({id:`id${i}`,title:`Chat ${i}`,at:i,needsYou:i===0,working:i===1,snoozed:i===2,unread:i>=3 && i<=6}));
priority._renderPriorityPanel(); priority._renderPriorityPanel();
assert.equal(writes,2,'same content should keep focused controls mounted');
assert.deepEqual([...requests[0]].sort(),['id0','id1','id2','id6','id5','id4',...w.chatSessions.slice(-10).map(s=>s.id)].sort(),'fetch metadata only for displayed attention and chronological rows');
w.chatSessions[119].id='changed'; priority._renderPriorityPanel(); assert.equal(writes,3); assert.match(content.html,/changed/);
let timer,resolveFetch,paints=0;
const search=vm.createContext({_sessionSearchSeq:0,_sessionSearchTimer:null,_settledViewOpen:false,_sessionSearchQuery:'',_sessionSearchResults:[],_sessionSearchLoading:false,_sessionSearchError:'',URLSearchParams, setTimeout(fn){timer=fn;return 1;},clearTimeout(){timer=null;},fetch:()=>new Promise(r=>{resolveFetch=r;}),renderSessionsList(){paints++;},document:{getElementById:()=>null},loadSettledSessions(){}});
vm.runInContext(section(shell,'function requestSessionSearch(', '// ---- Channel classification')+section(shell,'function toggleSettledSessionsView(', 'function _renderSettledSessionsList('),search);
for (const reset of [()=>search.requestSessionSearch(''),search.toggleSettledSessionsView,search.closeSettledSessionsView]) {
  search.requestSessionSearch('abc'); const pending=timer(); reset(); const before=paints;
  resolveFetch({ok:true,json:async()=>({sessions:[{id:'old'}]})}); await pending;
  assert.equal(search._sessionSearchResults.length,0); assert.equal(search._sessionSearchLoading,false); assert.equal(paints,before);
}
search.requestSessionSearch('latest'); const ok=timer(); resolveFetch({ok:true,json:async()=>({sessions:[{id:'current'}]})}); await ok;
assert.equal(search._sessionSearchResults[0].id,'current'); search.requestSessionSearch('next'); assert.equal(search._sessionSearchResults.length,0);
search.toggleSettledSessionsView(); assert.equal(timer,null);
console.log('PASS: 1,000 collapsed children skipped; filtered/live rows, batching, Priority coverage/DOM reuse and stale search invalidation');

const chat = source('pages/ChatPage');
let now = 0, attempts = 0, duration = 3500, valid = true;
const boot = vm.createContext({performance:{now:()=>now}, setTimeout(resolve,ms){now+=ms;resolve();},
  async fetchJsonWithTimeout(url,limit){attempts++;now+=Math.min(duration,limit);return duration<=limit && valid ? {sessions:[{id:'fresh'}]} : null;}});
vm.runInContext(section(chat,'async function fetchChatSessionSummariesWithRetry()', 'const LEGACY_HEARTBEAT_RUN_ID_RE'),boot);
assert.equal((await boot.fetchChatSessionSummariesWithRetry()).sessions[0].id,'fresh');
assert.equal(attempts,1); assert.equal(now,3500);
for (const delay of [10,30000]) {
  valid=false; duration=delay; now=attempts=0;
  assert.equal(await boot.fetchChatSessionSummariesWithRetry(),null);
  assert.ok(now<=17200 && attempts<=4); if(delay===10) assert.equal(attempts,4);
}
let poll,merged=0,cleared=0,finish;
Object.assign(boot,{window:{_sessionListRefreshTimer:7},desktopSessionOpenGeneration:0,
  loadStoredSessionStubsForStartup:()=>[],setChatSessions(){},recallActiveChatSessionId:()=>null,
  generateSessionId:()=>'draft',setDraftChatSession(){},syncActiveChat(){},mergeServerSessionSummaries(){merged++;},
  setInterval(fn,ms){assert.equal(ms,45000);poll=fn;return 8;},clearInterval(id){assert.equal(id,7);cleared++;},
  fetchChatSessionSummariesWithRetry:()=>new Promise(resolve=>{finish=resolve;})});
vm.runInContext(section(chat,'async function loadChatSessions()', 'window.loadChatSessions = loadChatSessions;'),boot);
const loading=boot.loadChatSessions(); boot.desktopSessionOpenGeneration++; boot.window.activeChatSessionId='manual';
finish(null); await loading; assert.equal(cleared,1); valid=true; duration=3500; await poll();
assert.equal(merged,1); assert.equal(boot.window.activeChatSessionId,'manual');
console.log('PASS: 3.5s summary accepted once; warmup retry and total deadline bounded; manual chat navigation retains one recovery poll');
