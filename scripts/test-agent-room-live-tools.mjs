// Late join, not local send: start with tool activity at the gateway and no WS events.
// Every failure is reported with the step that was running; on GitHub Actions the
// report is also emitted as one ::error workflow command so the CI log shows it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const TITLE = 'agent-room-live-tools';
let step = 'imports';
const at = label => { step = label; };

function failureLine(error) {
  const message = String(error?.message ?? error);
  const stackLines = String(error?.stack ?? '').split('\n').slice(1, 4).map(line => line.trim());
  return [`step: ${step}`, message, ...stackLines].join(' | ').replace(/\r?\n/g, ' | ').slice(0, 1500);
}

let reported = false;
function fail(error) {
  if (reported) return;
  reported = true;
  console.error(`agent-room-live-tools failed at "${step}"`);
  console.error(error);
  if (process.env.GITHUB_ACTIONS) fs.writeSync(1, `::error title=${TITLE}::${failureLine(error)}\n`);
  process.exit(1);
}
process.on('unhandledRejection', fail);

async function main() {
  at('imports');
  const { chromium } = await import('playwright');
  const { agentChatLiveTools } = await import('../src/gateway/routes/agent-chat-live-tools.ts');
  const { roomProseFor, recordRoomProse } = await import('../src/gateway/chat/room-prose.ts');

  const agent = { id: 'reviewer', name: 'Reviewer', model: 'fixture' };
  const team = { id: 'review', name: 'Review team', subagentIds: [agent.id], status: 'active' };
  const startedAt = Date.now() - 3000;
  const row = (name, seq, type = 'tool') => ({ type, time: startedAt + seq, text: name, streamId: 'run-1', seq, extra: { action: name, toolCallId: `call-${name}`, event: type === 'tool' ? 'tool_call' : 'tool_result' } });
  const trace = [row('workspace_read', 1), row('workspace_read', 2, 'result')];
  const runtime = { id: 'r1', agentId: agent.id, teamId: team.id, taskId: 'run-1', kind: 'team_member', status: 'running', startedAt, checkpoint: { liveTraceEntries: trace }, recoveryData: { secret: 'never return this' } };
  const project = (collection, id) => agentChatLiveTools(null, [runtime, { ...runtime, id:'wrong', agentId:'other', teamId:'other' }, { ...runtime, status:'completed' }], r => r[collection === 'agents' ? 'agentId' : 'teamId'] === id);

  at('pure asserts');
  assert.equal(project('agents', agent.id).runs.length, 1);
  assert.equal(project('teams', 'missing').runs.length, 0);
  assert.ok(!JSON.stringify(project('teams', team.id)).includes('never return this'));
  const direct = {active:true, streamId:'direct', startedAt, events:[{type:'runtime_registered',data:{runtimeId:'r1'}},{type:'tool_call',seq:2,at:startedAt,data:{action:'skill_read',toolCallId:'abc'}},{type:'tool_call',data:{visibility:'private',action:'hidden'}}]};
  assert.equal(agentChatLiveTools(direct,[runtime],()=>true).runs.length, 1);
  assert.equal(agentChatLiveTools(direct,[runtime],()=>true).runs[0].entries.length, 1);
  assert.equal(agentChatLiveTools({...direct,active:false},[],()=>true).runs.length, 0);

  const web = path.resolve('web-ui');
  at('resolve vendor dompurify');
  const purifyFile = path.join(path.dirname(createRequire(import.meta.url).resolve('dompurify')), 'purify.min.js');
  if (!fs.existsSync(purifyFile)) throw new Error(`dompurify build not found at ${purifyFile}; run npm ci`);

  at('launch');
  const browser = await chromium.launch();
  try {
    for (const directMode of [false,true]) for (const [collection, owner] of [['agents',agent.id],['teams',team.id]]) {
      const label = `${collection} ${directMode ? 'direct' : 'delegated'}`;
      at(`${label}: open page`);
      runtime.status = 'running'; trace.splice(2);
      const page = await browser.newPage({viewport:{width:1440,height:900}});
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      let polls = 0, socket, connections=0, finished=false, offline=false;
      const retained={active:true,streamId:'run-1',startedAt,events:[{seq:1,type:'tool_call',at:startedAt,data:{action:'workspace_read',toolCallId:'call-workspace_read'}}]};
      const prose=roomProseFor(retained,'run-1');
      const record=(event,text,extra={})=>{const d={text,...extra};const seq=recordRoomProse(prose,event,d);return {d,seq};};
      record('agent_thought','Reading the patch.'); record('reasoning_summary_delta','Checking'); record('token','First');
      record('thinking_delta','PRIVATE_SENTINEL');record('reasoning_summary_delta','PRIVATE_SENTINEL',{visibility:'internal'});
      await page.routeWebSocket('**/*',ws=>{socket=ws;connections++;});
      const send=(event,text,extra={})=>{const {d,seq}=record(event,text,extra);const frame=directMode?{type:collection==='teams'?'team_chat_stream_event':'subagent_chat_stream_event',event,data:d,seq,streamId:'run-1'}: {type:collection==='teams'?'team_member_stream_event':'task_stream_event',eventType:event,data:{...d,roomProseSeq:seq},streamId:'run-1',taskId:'run-1'}; socket.send(JSON.stringify({...frame,agentId:agent.id,teamId:team.id})); return frame;};
      await page.route('**/*', async route => {
        if (new URL(route.request().url()).origin !== 'http://localhost:47282') return route.abort();
        if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) return route.fulfill({contentType:'text/html',body:'<!doctype html>'});
        const {pathname:p,searchParams:q} = new URL(route.request().url());
        if(p.endsWith('/vendor/dompurify/purify.min.js')) return route.fulfill({path:purifyFile});
        if (p.startsWith('/api/')) {
          let data = { success:true, authenticated:true, accountRequired:false, nextStep:'done', modelConnected:true, tasks:[], sessions:[], projects:[], items:[] };
          if (p === '/api/agents') data.agents = [agent];
          if (p === '/api/teams') data.teams = [team];
          if (p.includes('/chat/stream') && q.get('view') === 'live-tools') { polls++; if(offline) return route.abort(); data=agentChatLiveTools(directMode?retained:null,directMode?[]:[runtime],()=>true,()=>prose); }
          else if (p.endsWith('/chat')) data.messages = [{id:'prompt',role:'user',senderType:'user',content:'Review the current changes.',ts:startedAt-100,metadata:{source:'main_agent_dispatch',taskId:'run-1'}}];
          else if (p.endsWith('/runs')) data.runs=[];
          if(finished && p.endsWith('/chat')) data.messages.push({id:'answer',role:'agent',senderType:'agent',from:agent.id,content:'Canonical answer.',ts:Date.now(),metadata:{taskId:'run-1'}});
          return route.fulfill({json:data});
        }
        const file=path.resolve(web,'.'+(p==='/'?'/index.html':p));
        if(file.startsWith(web+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()) return route.fulfill({path:file});
        return route.fulfill({status:404,body:''});
      });
      at(`${label}: boot desktop`);
      await page.goto('http://localhost:47282/?desktop=1',{waitUntil:'domcontentloaded'});
      await page.waitForFunction(() => !document.body.classList.contains('auth-pending') && typeof window.openSession === 'function' && typeof window.setMode === 'function', null, {timeout:10000}).catch(e => {console.error('desktop boot',errors); throw e;});
      at(`${label}: open ${collection} chat`);
      await page.evaluate(async ({collection,owner}) => {
        const teams = collection==='teams';
        await window.setMode(teams?'teams':'subagents');
        await import(teams?'/src/pages/TeamsPage.js':'/src/pages/SubagentsPage.js');
        if (teams) { await window.refreshTeams(); await window.openTeamBoard(owner); await window.switchTeamTab('chat',owner); }
        else { await window.refreshSubagents(); await window.openSubagentDetail(owner); await window.switchSubagentTab('chat',owner); }
      },{collection,owner});
      const host = page.locator(collection==='teams'?'#team-chat-messages':'#subagent-chat-messages');
      const rows = host.locator('.tool-activity-entry');
      try {
        at(`${label}: mid-turn tools and narration`);
        const group = host.locator('details:has(.live-turn-tool-body)').first();
        await group.waitFor({state:'visible',timeout:10000});
        assert.ok(polls>0);
        await group.locator('summary').first().click();
        await rows.first().waitFor({state:'visible',timeout:4000});
        await host.getByText('First',{exact:true}).first().waitFor({state:'visible',timeout:3500});
        await host.getByText('Checking',{exact:true}).first().waitFor({state:'visible',timeout:3500});
        assert.ok((await host.innerText()).includes('Reading the patch.')); assert.ok(!(await host.innerHTML()).includes('PRIVATE_SENTINEL'));
        at(`${label}: retained skill_read tool`);
        trace.push({...row('skill_read',3),time:Date.now()}); retained.events.push({seq:6,type:'tool_call',at:Date.now(),data:{action:'skill_read',toolCallId:'call-skill_read'}});
        await page.waitForFunction(sel => {
          const h=document.querySelector(sel); if(!h) return false;
          for(const d of h.querySelectorAll('details:has(.live-turn-tool-body)')) if(!d.open) d.querySelector('summary')?.click();
          return /reading skill|skill_read/i.test(h.innerText);
        },collection==='teams'?'#team-chat-messages':'#subagent-chat-messages',{timeout:8000});
        if (!(await group.evaluate(g => g.open))) await group.locator('summary').first().click();
        if(process.env.ROOM_SHOTS){fs.mkdirSync(process.env.ROOM_SHOTS,{recursive:true}); await page.screenshot({path:path.join(process.env.ROOM_SHOTS,`${collection}.png`)});}
        at(`${label}: WS deltas while HTTP is offline`);
        offline=true; // No HTTP catch-up: these updates must come from the socket.
        send('reasoning_summary_delta',' scope'); send('token',' live');
        const visible = text=>host.getByText(text,{exact:true}).first().waitFor({state:'visible',timeout:6500});
        await visible('Checking scope'); await visible('First live');
        at(`${label}: WS reconnect`);
        const count=connections; await socket.close({code:4000,reason:'test interruption'});
        record('token',' missed'); record('reasoning_summary','Reconnected summary'); offline=false;
        await visible('First live missed'); await visible('Reconnected summary');
        assert.ok(connections>count,'desktop WS must actually reconnect');
        at(`${label}: live continuation offline`);
        offline=true; send('token',' after'); await visible('First live missed after');
        at(`${label}: canonical finish`);
        await socket.close({code:4000,reason:'finish offline'}); runtime.status='completed'; retained.active=false; finished=true; offline=false;
        await visible('Canonical answer.'); await group.waitFor({state:'detached',timeout:6500}); assert.ok(!(await host.innerText()).includes('First live missed'));
      } catch(e) { console.error({collection,directMode,polls,connections,errors,text:(await host.innerText().catch(()=>'' )).slice(-1800)}); throw e; }
      at(`${label}: page errors`);
      assert.deepEqual(errors,[]);
      console.log(`PASS ${collection} ${directMode?'direct':'delegated'}: mid-turn tools/narration/summary/reply; exact WS deltas; offline gap; live continuation; canonical finish offline`);
      await page.close();
    }
  } finally { await browser.close(); }
}

try {
  await main();
  process.exitCode = 0;
} catch (error) {
  fail(error);
}
