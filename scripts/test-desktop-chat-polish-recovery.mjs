import assert from 'node:assert/strict';
import { latestStreamSteer, continuationFrames } from '../web-ui/src/features/chat/runtime/chat-steer-events.js';

import vm from 'node:vm';
import { chromium } from 'playwright';
import { isMobileReasoningSummaryEntry } from '../web-ui/src/mobile/mobile-reasoning-summary-fold.js';
import { agentAvatarHtml } from '../web-ui/src/components/provider-logo.js';
import { readPageSource } from './lib/page-source.cjs';
const read = p => readPageSource(p);
const chat = read('web-ui/src/pages/ChatPage.js');
const picker = read('web-ui/src/legacy-desktop-bootstrap.js');
const runtime = read('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js');
const extract = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};
// A desktop reconnect can see both checkpoints before a final answer exists.
// Exercise the real row renderer: no recovery text through Markdown, actions,
// or user formatting. Keep trace/file evidence and the original stored row.
{
  const empty = () => '';
  const ctx = {
    window: {}, collapseDuplicateAssistantMessageEntries: entries => entries,
    isInternalChatMessage: empty, isManualCompactStatusRow: empty, automationTriggerLabel: empty, peerChatMessageLabel: empty, goalCommandReplyText: String,
    workflowTransitionLabel: empty, isVoiceAgentWorkerHandoffMessage: empty, renderInlineApprovalRequest: empty,
    renderInlinePrometheusQuestion: empty, renderCapturedChatSteerTrace: empty, renderAssistantWorkTimer: empty,
    isManualCompactRow: empty, escHtml: String, renderWorkflowTransitionLabelHtml: empty, renderRichArtifacts: empty,
    renderProductCarousel: empty, renderAssistantGeneratedImages: empty, renderAssistantGeneratedVideos: empty,
    renderFilePills: empty, isAgentOwnedChatSession: empty, renderArtifacts: empty, renderReactSteps: empty,
    renderThreadLinkArtifacts: empty, renderGoalCompletionReport: empty, usagePauseHtml: empty,
    renderCompletedAssistantTraceDrawer: msg => msg.liveTraceEntries?.[0]?.text || '',
    renderFileChanges: changes => changes?.label || '', renderMessageActions: () => 'COPY_ACTION',
    renderAssistantContent: text => `ANSWER:${text}`, renderUserMessageContent: msg => {
      assert.equal(msg.role, 'user'); return `USER:${msg.content}`;
    },
  };
  vm.runInNewContext(['desktopRestartNotice','renderVisibleChatHistoryHtml'].map(n => extract(chat,n)).join('\n'), ctx);
  const render = msg => ctx.renderVisibleChatHistoryHtml([], {entries:[{msg, originalIndex:7, key:'turn', signature:'sig'}]});
  const header = '[Hot restart checkpoint: planned by this chat]';
  for (const [prefix, expected] of [
    [`${header}\nGateway Restart Initiated`, 'Planned gateway restart'],
    [`${header}\r\nGateway process restarted. App clients had not reconnected yet`, 'Gateway restarted.'],
    [`${header}\nGateway restart successful.`, 'Gateway restarted.'],
    ['[Interrupted by gateway restart]\nRuntime: Main chat', 'interrupted this turn'],
  ]) {
    const content = `${prefix}\nBackground agents spawned by this session: INTERNAL_RECEIPT`;
    const msg = Object.freeze({role:'assistant', content, liveTraceEntries:[{text:'TRACE_OK'}], fileChanges:{label:'FILES_OK'}});
    const html = render(msg);
    assert.ok(html.includes(expected)); assert.match(html,/data-restart-notice/);
    assert.doesNotMatch(html,/INTERNAL_RECEIPT|COPY_ACTION|ANSWER:|USER:/);
    assert.match(html,/TRACE_OK/); assert.match(html,/FILES_OK/); assert.equal(msg.content,content);
  }
  assert.match(render({role:'user',content:`${header}\nGateway Restart Initiated`}), /USER:.*Hot restart/);
  assert.match(render({role:'ai',messageKind:'restart_checkpoint',content:'The actual resumed answer'}), /ANSWER:The actual resumed answer/);
  assert.match(render({role:'assistant',content:`Example: ${header}`}), /ANSWER:Example/);
}

// Explicitly opening the live group must not eagerly build historical bodies.
{
  const groups = ['old', 'current'].map(id => ({id,kind:'tools',entries:[{id,type:'tool',activity:{kind:'operation'}}]}));
  const ctx = { liveTraceGroups:()=>groups, foldMobileReasoningSummaryGroups:g=>g, mobileReasoningSummaryTitle:()=>'', isMobileReasoningSummaryEntry,
    desktopTraceProgressSummary:()=>'', liveTraceCurrentToolLabel:()=> 'Working', liveTraceToolSummary:()=> 'Earlier',
    liveTraceSummaryKey:s=>s, isDesktopMutableProgressTraceEntry:()=>false, isDesktopTraceReasoningSummaryType:()=>false,
    escHtml:s=>String(s), renderToolActivityIcon:()=>'', renderThinkingState:s=>s, waitCountdownHtml:()=>'',
    rememberLazyTraceBody:entries=>entries[0].id, renderLiveTraceList:entries=>`<b>${entries[0].id} body</b>` };
  vm.runInNewContext(extract(chat,'renderLiveTurnTrace'),ctx);
  const html = ctx.renderLiveTurnTrace([], {streaming:true,openLiveCurrent:true});
  assert.match(html,/data-lazy-trace="old"/,'old groups remain lazy while current is open');
  assert.doesNotMatch(html,/<b>old body<\/b>/);
  assert.match(html,/<b>current body<\/b>/,'explicit current group is expanded');
}

// Run the real local SSE reasoning branches: summary packets paint immediately;
// private provider thinking stays private and does not become a visible trace.
for (const type of ['thinking_delta', 'reasoning_summary', 'reasoning_summary_delta']) {
  const marker = type === 'thinking_delta' ? "case 'thinking_delta': {" : "case 'reasoning_summary_delta': {";
  const start = runtime.indexOf(marker) + marker.length;
  const body = runtime.slice(start, runtime.indexOf('break;', start));
  for (const visibility of ['summary', 'private']) {
    const ctx = { event: {type, text:'Inspecting', thinking:'Inspecting', visibility}, streamState:{}, thisSessionId:'s', window:{activeChatSessionId:'s'}, pendingThinkingBurst:'', paints:0, traces:0,
      chatProgressVisibility:e=>e.visibility, appendLiveTrace:()=>{}, renderIfViewingThisSession:()=>{},
      setDesktopLiveProgressNarration:()=>ctx.traces++, scheduleStreamingRenderFor:()=>ctx.paints++ };
    vm.runInNewContext(body, ctx);
    const visible = type !== 'thinking_delta' || visibility === 'summary';
    assert.equal(ctx.paints, visible ? 1 : 0, `${type}/${visibility} schedules correctly`);
    assert.equal(ctx.traces, visible ? 1 : 0);
  }
}
// Effort is the final selection; a failed save must leave the picker open.
for (const failure of [false, true]) {
  let click, closed = 0, errors = 0;
  const button = {getAttribute:()=> 'high', addEventListener:(_t,fn)=>{click=fn;}};
  const controller = {sessionId:'s', detail:{querySelectorAll:()=>[button]}};
  const ctx = { EFFORT_CAPABLE_PROVIDERS:new Set(['openai_codex']), _effortLevelsForProvider:()=>[{v:'high',label:'High'}], escHtml:s=>s,
    _desktopSwitcherShowDetail:()=>{}, _desktopSwitcherOption:()=>'', _closeModelSwitcher:c=>{assert.equal(c,controller);closed++;},
    setActiveChatModelRoute:async()=>{if(failure)throw new Error('offline');}, showToast:()=>errors++ };
  vm.runInNewContext(extract(picker,'_renderDesktopSwitcherEffort'),ctx);
  ctx._renderDesktopSwitcherEffort({provider:'openai_codex',model:'gpt-6-astra'},controller);
  await click(); assert.equal(closed,failure?0:1);assert.equal(errors,failure?1:0);
}
// A new window with only a saved cursor must request its missing visible prefix.
for (const hydrated of [false, true]) {
  const urls=[];let renders=0;const frames=[];const state={liveTraceEntries:hydrated?[{text:'old'}]:[]};
  const ctx={window:{activeChatSessionId:'s',_mainChatStreamActiveIdBySession:{s:'stream'},_sessionThinking:{}},Number,String,Math,desktopSessionHasLocalSseTurn:()=>false,
    _isMainChatStreamCatchupSessionVisible:()=>true,_loadSessionFromServer:async()=>{},readDesktopActiveChatRun:()=>({streamId:'stream',lastSeq:50}),getMainChatStreamLastSeq:()=>0,
    getSessionStreamState:()=>state,resetMainChatStreamCursor:()=>{},fetchJsonWithTimeout:async u=>{urls.push(u);return {events:[{seq:4,type:'tool_call'},{seq:50,type:'tool_result'},{seq:51,type:'reasoning_summary_delta'}],stream:{streamId:'stream',lastSeq:51}};},
    latestStreamSteer, continuationFrames,
    getChatSessionById:()=>({history:[4,50].map(workflowBoundarySeq=>({role:'user',workflowPart:'interruption',workflowStreamId:'stream',workflowBoundarySeq}))}),applyMainChatStreamFrame:(_s,f,o)=>frames.push({...o,seq:f.seq}),applyStreamStateToWindow:()=>{},syncActiveSessionRunState:()=>{},renderProgressPanel:()=>{},renderStreamingChatUpdate:()=>renders++,rememberDesktopActiveChatRun:()=>{} };
  vm.runInNewContext('async '+extract(chat,'catchUpMainChatStream'),ctx);
  await ctx.catchUpMainChatStream('s',{recovery:true});
  assert.match(urls[0],hydrated?/after=50$/:/after=0$/);
  assert.deepEqual(frames.map(f=>f.seq),[51]);
  assert.equal(frames[0].suppressRender,true);assert.equal(renders,1);
}
const browser=await chromium.launch({headless:true});
try {
  const page=await browser.newPage({viewport:{width:1000,height:720}});
  const css=['base','components','themes','surfaces-polish'].map(n=>read(`web-ui/src/styles/${n}.css`)).join('\n');
  await page.setContent(`<html data-theme="dark"><style>${css}</style><body><div class="chat-input-area"><button data-add-secret>obsolete</button></div><div class="background-spawn-dock has-many" style="width:400px">${['anthropic','openai_codex','xai'].map(providerId=>`<section class="background-spawn-lane"><button class="background-spawn-summary"><span class="background-spawn-avatar">${agentAvatarHtml({providerId},'Agent')}</span><span class="background-spawn-main"><strong>Agent</strong><em>Processing</em></span><span class="background-spawn-status">Running</span></button></section>`).join('')}</div><div id="model-switcher-popover" class="model-switcher-popover"><div class="model-switcher-panel">Settings</div><div class="model-switcher-panel">Effort</div></div><div id="timeline"></div></body></html>`);
  const geometry=await page.evaluate(()=>{const dock=document.querySelector('.background-spawn-dock'),card=dock.querySelector('section'),menu=document.querySelector('#model-switcher-popover');return {width:card.getBoundingClientRect().width,height:card.getBoundingClientRect().height,scrollbar:getComputedStyle(dock).scrollbarWidth,background:getComputedStyle(menu).backgroundColor,secret:getComputedStyle(document.querySelector('[data-add-secret]')).display,providers:[...document.querySelectorAll('[data-provider]')].map(e=>e.dataset.provider)};});
  assert.ok(geometry.width===232 && geometry.height<=38,JSON.stringify(geometry));assert.equal(geometry.scrollbar,'none');assert.equal(geometry.background,'rgba(0, 0, 0, 0)');assert.equal(geometry.secret,'none');assert.deepEqual(geometry.providers,['anthropic','openai','xai']);
  await page.evaluate(source=>{window.eval(`const liveTraceRenderedMarkup = new WeakMap();\n${source}`);},['getLiveTraceDisclosureKey','captureLiveTraceDisclosureState','restoreLiveTraceDisclosureState','syncLiveTraceNodeAttributes','directLiveTraceChild','reconcileLiveTraceChildren','patchLiveTraceEntries','patchLiveTraceGroup','patchLiveTraceTimelineNode'].map(n=>extract(chat,n)).join('\n'));
  const mutations=await page.evaluate(()=>{const root=document.querySelector('#timeline');root.innerHTML='<div data-live-trace-group="stable"><details open><summary>Tool</summary><pre data-command-terminal-output>output</pre></details></div>';const current=root.firstElementChild,next=current.cloneNode(true);patchLiveTraceTimelineNode(current,next);current.querySelector('details').open=false;const observer=new MutationObserver(()=>{});observer.observe(root,{subtree:true,attributes:true,childList:true,characterData:true});for(let i=0;i<50;i++)patchLiveTraceTimelineNode(current,next);const n=observer.takeRecords().length;observer.disconnect();return {n,open:current.querySelector('details').open};});
  assert.equal(mutations.n,0,'unchanged trace generates zero DOM mutations');assert.equal(mutations.open,false,'reader disclosure choice survives');
  // Generate a fresh key on every paint, just as the real renderer does.
  const lazy = await page.evaluate(source => {
    window.eval(`const LAZY_TRACE_BODY_MAX=6000, lazyTraceBodies=new Map(); let lazyTraceBodySeq=0;
      function renderLiveTraceList(rows) { return '<div class="live-turn-trace"><span>'+rows[0].text+'</span></div>'; }
      ${source}\nwindow.lazyCount=()=>lazyTraceBodies.size;`);
    const root=document.querySelector('#timeline');
    function stage(text) {
      const group=document.createElement('details'); group.className='live-turn-tool-group'; group.dataset.liveTraceGroup='same';
      group.innerHTML=`<summary>Same summary</summary><div class="live-turn-tool-body" data-lazy-trace="${rememberLazyTraceBody([{text}])}"></div>`;
      return group;
    }
    const older=stage('other chat'), current=stage('original'); root.replaceChildren(older,current);
    patchLiveTraceTimelineNode(current,stage('warm'));
    const observer=new MutationObserver(()=>{}); observer.observe(root,{subtree:true,attributes:true,childList:true,characterData:true});
    for(let i=0;i<250;i++) patchLiveTraceTimelineNode(current,stage('changed '+i));
    const n=observer.takeRecords().length; observer.disconnect(); const slots=lazyCount();
    hydrateLazyTraceBody(older.lastElementChild); current.open=true; hydrateLazyTraceBody(current.lastElementChild);
    const last=current.lastElementChild.textContent;
    patchLiveTraceTimelineNode(current,stage('open update'));
    return {n,slots,last,older:older.lastElementChild.textContent,open:current.open,updated:current.lastElementChild.textContent,remaining:lazyCount()};
  },['rememberLazyTraceBody','reuseLazyTraceBody','hydrateLazyTraceBody','getLiveTraceNodeKey'].map(n=>extract(chat,n)).join('\n'));
  assert.deepEqual(lazy,{n:0,slots:2,last:'changed 249',older:'other chat',open:true,updated:'open update',remaining:0});
  console.log('PASS desktop repair: local reasoning paints, private visibility, effort close/error, cold-cursor recovery, replay batching, compact provider cards, transparent picker, no secret button, stable disclosure DOM');
} finally {await browser.close();}
