import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'planned-resume-'));
for (const key of ['PROMETHEUS_APP_DATA_DIR','PROMETHEUS_DATA_DIR','PROMETHEUS_WORKSPACE_DIR','APPDATA','USERPROFILE','HOME']) process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
const sleep = () => new Promise(r => setTimeout(r, 20));
async function main() {
 const config = require('../../config/config').getConfig(); config.getConfigDir = () => root; config.getWorkspacePath = () => root;
 const plans = require('./planned-chat-runs'); const sessions = require('../session'); const resume = require('./planned-chat-resume');
 const sid = 'mobile_resume_fixture'; sessions.getSession(sid); sessions.addMessage(sid, { role: 'user', content: 'Do the original work', timestamp: Date.now() });
 for(let i=0;i<100 && !sessions.sessionExists(sid);i++) await sleep();
 const progress = { source: 'declared', taskSummary: 'Recovery fixture', activeIndex: 1, items: [{text:'Done work',status:'done'},{text:'Remaining work',status:'in_progress'}] };
 // Hold the second atomic rename: after owner retirement, list() can infer paused
 // from the *first* checkpoint even though the next step and finish are queued.
 const io: typeof import('node:fs/promises') = require('node:fs/promises');
 const rename = io.rename;
 let releaseWrite!: () => void, entered!: () => void, writes = 0;
 const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
 const held = new Promise<void>(resolve => { entered = resolve; });
 const deadline = setTimeout(() => { console.error('held checkpoint test stalled'); process.exit(1); }, 15000);
 io.rename = async (from, to) => {
   if (path.dirname(String(to)) === path.join(root, 'planned-chat-runs') && ++writes === 2) { entered(); await gate; }
   await rename(from, to);
 };
 const readFile = io.readFile;
 let releaseLate!: () => void;
 const late = new Promise<void>(resolve => { releaseLate = resolve; });
 const missingFile = createHash('sha256').update('missing-predecessor').digest('hex') + '.json';
 io.readFile = (async (...args: Parameters<typeof readFile>) => {
   if (path.basename(String(args[0])) === missingFile) await late;
   return readFile(...args);
 }) as typeof readFile;
 let calls=0; let release!:()=>void; let emit:any; let receivedContext='';
 const run = async (message:string, target:string, send:any, _pins:any, _signal:any, context:string) => { calls++; receivedContext=context; assert.equal(target,sid); assert.match(message,/Continue/); emit=send; await new Promise<void>(r=>release=r); return {type:'chat',text:'done'}; };
 try {
   plans.recordPlannedChatProgress('old', sid, { ...progress, activeIndex: 0, items: [{text:'Done work',status:'in_progress'},{text:'Remaining work',status:'pending'}] }, 'Recovery fixture');
   plans.recordPlannedChatProgress('old', sid, progress, 'Recovery fixture'); plans.finishPlannedChatRun('old','failed');
   await held;
   assert.equal(plans.getPlannedChatRunDetail('old').runtimeProgress.activeIndex, 0, 'fixture has a stale first checkpoint');
   for (const text of ['Continue','Resume the plan.', 'Continue the paused plan.']) assert.equal(plans.findResumableChatPlan(sid, text)?.runtimeId, 'old');
   const saving = /plan is still saving; try again in a moment/i;
   const startedAt = performance.now();
   const [, refused] = await Promise.all([assert.rejects(plans.resolveResumableChatPlan(sid,'Continue'),saving), resume.continuePlannedChat('chat-plan:old',run)]);
   assert.equal(refused.success,false); assert.match(refused.error,saving);
   assert(performance.now()-startedAt < 6500,'checkpoint refusal exceeded the five-second wait plus scheduling margin');
   assert.equal(calls,0,'timeout must not start step 0');
   console.log('PASS stuck checkpoint refuses recovery without running step 0');
   let early = false;
   const typed = plans.resolveResumableChatPlan(sid,'Continue').then((row: unknown) => { early = true; return row; });
   const action = resume.continuePlannedChat('chat-plan:old',run);
   // This same-session writer is queued after the click. Keep it pending until
   // the action returns; its missing predecessor leaves no extra task card.
   plans.resumePlannedChatRun('missing-predecessor','late',sid);
   assert.equal(await plans.resolveResumableChatPlan('other','Continue'),undefined);
   assert.equal(await plans.resolveResumableChatPlan(sid,'Start a new assignment'),undefined);
   await new Promise<void>(resolve => setImmediate(resolve));
   assert.equal(early,false,'no recovery path may consume the intermediate row');
   releaseWrite();
   assert.equal((await typed).runtimeProgress.activeIndex,1);
   const started = await action;
   assert.equal(started.success,true,'Tasks Resume must not wait for writes queued after the click: '+started.error);
   assert.match(receivedContext,/1\. \[done\] Done work\n2\. \[in_progress\] Remaining work/,'injected turn must receive step 1');
   console.log('PASS held checkpoint: Continue and Tasks ordered, independent prompts unaffected');
 } finally { releaseWrite(); releaseLate(); io.readFile = readFile; io.rename = rename; clearTimeout(deadline); }
 for (const text of ['Continue writing the email, not the deployment', 'Resume editing the memo', 'Pick up groceries']) assert.equal(plans.findResumableChatPlan(sid, text), undefined);

 assert.equal((await resume.continuePlannedChat('chat-plan:old',run)).success,false,'duplicate blocked');
 assert.equal(calls,1);
 for(let i=0;i<100 && plans.listPlannedChatRuns()[0]?.runtimeId==='old';i++) await sleep();
 assert.equal(plans.listPlannedChatRuns().length,1,'single logical task');
 emit('progress_state',{...progress,items:progress.items.map((x:any)=>({...x,status:'done'}))}); release();
 for(let i=0;i<100 && plans.listPlannedChatRuns()[0]?.status!=='completed';i++) await sleep();
 assert.equal(plans.listPlannedChatRuns()[0].status,'completed');
 assert.equal((await resume.continuePlannedChat(plans.listPlannedChatRuns()[0].id,run)).success,false,'completed immutable');
 assert.equal((await resume.continuePlannedChat('chat-plan:missing',run)).success,false);
 const registry = require('../live-runtime-registry');
 for (const [reason, expected] of [['operator_abort','cancelled'],['gateway_shutdown','paused']]) {
   const id = `seed-${reason}`; plans.recordPlannedChatProgress(id,sid,progress,''); plans.finishPlannedChatRun(id,'failed');
   for(let i=0;i<100 && plans.getPlannedChatRunDetail(id)?.status!=='paused';i++) await sleep();
   assert.equal((await resume.continuePlannedChat(id,run)).success,true);
   for(let i=0;i<100 && plans.listPlannedChatRuns()[0]?.runtimeId===id;i++) await sleep();
   const active = registry.listLiveRuntimes().find((r:any)=>r.sessionId===sid);
   registry.abortLiveRuntime(active.id,reason); release();
   for(let i=0;i<100 && plans.listPlannedChatRuns()[0]?.status!==expected;i++) await sleep();
   assert.equal(plans.listPlannedChatRuns()[0].status,expected);
 }
 // A gateway restart replays the original request, not a typed "Continue".
 const items = [{text:'Build',status:'done'},{text:'Deploy',status:'done'},{text:'Verify restart',status:'in_progress'}];
 const checkpoint = { ...progress, items, activeIndex:2 };
 plans.recordPlannedChatProgress('pre-restart',sid,checkpoint,'Deploy');
 plans.finishPlannedChatRun('pre-restart','interrupted');
 for(let i=0;i<100 && !plans.getPlannedChatRunDetail('pre-restart');i++) await sleep();
 const restored = plans.findResumableChatPlan(sid,'Deploy it please','pre-restart');
 assert.deepEqual(restored?.runtimeProgress.items.map(({text,status}:any)=>({text,status})),items,'restart must restore the exact checklist without a resume phrase');
 assert.equal(restored.runtimeProgress.activeIndex,2);
 assert.equal(plans.findResumableChatPlan('another_chat','Continue','pre-restart'),undefined);
 assert.equal(plans.findResumableChatPlan(sid,'Continue','missing-runtime'),undefined,'must not fall back to a different plan');
 // Real chat loop with a scripted local model; no live gateway, network or real tasks.
 const {SkillsManager} = require('../skills-runtime/skills-manager');
 require('../routes/chat.router').initChatRouter({skillsManager:new SkillsManager(root),telegramChannel:null,cronScheduler:null});
 const client = require('../../agents/ollama-client').getOllamaClient();
 const {handleChat} = require('../routes/chat/pipeline/handle-chat');
 for (const finish of [true,false]) {
   const events: Array<[string,any]> = []; let passes=0;
   client.chatWithThinking = async (_messages:any, _role:any, opts:any) => {
     assert(++passes < 24,'finalization retries are bounded');
     if (passes === 1) assert.ok(opts.tools.some((tool:any) => tool.function?.name === 'complete_plan_step'), 'the continuation must actually advertise step advancement');
     if (finish && passes===2) return {message:{role:'assistant',content:'',tool_calls:[{id:'step3',type:'function',function:{name:'complete_plan_step',arguments:{note:'Verified restarted instance is healthy.'}}}]}};
     const content = finish && passes>2 ? 'Verification complete.' : 'PREMATURE SUCCESS';
     opts.onToken?.(content); return {message:{role:'assistant',content}};
   };
   const answer = await handleChat('Deploy it please',sid,(e:string,p:any)=>events.push([e,p]),undefined,undefined,undefined,undefined,'interactive',undefined,undefined,undefined,undefined,undefined,{predecessorRuntimeId:'pre-restart'});
   assert(events.some(([e,p])=>e==='progress_state' && p.activeIndex===2 && p.items[2]?.status==='in_progress'));
   assert(!events.some(([e,p])=>e==='token' && String(p.text).includes('PREMATURE SUCCESS')));
   assert.match(answer.text,finish?/Verification complete/:/paused.*Verify restart/i);
   assert.equal(events.some(([e,p])=>e==='progress_state' && p.items[2]?.status==='done'),finish);
 }
 // A real provider cutoff after plan work, followed by a typed Continue four days later.
 const usageSid='mobile_usage_cutoff'; const realNow=Date.now; const t0=realNow();
 const runUsage=(msg:string,id:string,events:Array<[string,any]>)=>handleChat(msg,usageSid,(e:string,p:any)=>{
   events.push([e,p]); if(e==='progress_state') plans.recordPlannedChatProgress(id,usageSid,p,msg,undefined,msg);
 },undefined,undefined,undefined,undefined,'interactive',undefined,undefined,undefined,undefined,undefined,{runtimeId:id,mainChatUsageNotice:true});
 const tool=(name:string,args:any)=>({message:{role:'assistant',content:'',tool_calls:[{id:name,type:'function',function:{name,arguments:args}}]}});
 // Exercise the real finalization and duplicate guards without a restart or image provider.
 const { setToolExecutionOverrideForTesting } = require('../agents-runtime/subagent-executor');
 const wakeStore = require('../timers/timer-store');
 const wake = require('../timers/timer-create').createMainChatTimer({sessionId:sid,instruction:'Check result',dueAt:new Date(Date.now()+60000),origin:{processRunId:'fixture'}});
 let imageReads = 0;
 setToolExecutionOverrideForTesting((name:string,args:any) => {
   if (name === 'workspace_run' || name === 'process_wait') return {name,args,error:false,result:'Waiting.',extra:{wakeTimerId:wake.id}};
   if (name === 'gateway_restart') return { name, args, error: false, result: 'Queued.', extra: { restartQueued: true } };
   if (name === 'analyze_image') { imageReads++; return { name, args, error: false, result: 'Image delivered.' }; }
   return null;
 });
 try {
   sessions.setActivatedToolCategories(sid, ['runtime_admin']);
   let passes = 0;
   client.chatWithThinking = async () => ++passes === 1 ? tool('gateway_restart', { reason: 'fixture' }) : { message: { role: 'assistant', content: 'Wait for restart.' } };
   const handoff = await handleChat('Check the restart',sid,()=>{},undefined,undefined,undefined,undefined,'interactive',undefined,undefined,undefined,undefined,undefined,{runtimeId:'before-queue',predecessorRuntimeId:'pre-restart'});
   assert.equal(passes, 2, 'successful queue ends the turn without a plan nudge');
   assert.match(handoff.text, /Restart queued.*continue/);
   passes = 0;
   client.chatWithThinking = async () => ++passes === 1 ? tool('workspace_run',{action:'wait',runId:'fixture'}) : {message:{role:'assistant',content:'PREMATURE SUCCESS'}};
   const waiting = await handleChat('Check result',sid,()=>{},undefined,undefined,undefined,undefined,'interactive',undefined,undefined,undefined,undefined,undefined,{runtimeId:'wait-turn',predecessorRuntimeId:'pre-restart'});
   assert.equal(passes,2,'armed wake avoids both plan retry guards');
   assert.match(waiting.text,/resume this plan.*Verify restart/);
   assert.equal(wakeStore.listMainChatTimers({sessionId:sid}).find((t:any)=>t.id===wake.id)?.origin.predecessorRuntimeId,'wait-turn');
   wakeStore.cancelMainChatTimer(wake.id);
   assert.equal(wakeStore.bindPlanWakes(sid,'wait-turn',new Set([wake.id])),false);
   // Timer turns own their runtime; unlike HTTP, there is no outer plan writer.
   const timerSid = 'mobile_timer_resume';
   sessions.getSession(timerSid);
   plans.recordPlannedChatProgress('timer-prior',timerSid,checkpoint,'Deploy',undefined,'Original deployment');
   plans.finishPlannedChatRun('timer-prior','interrupted');
   await plans.waitForPlannedChatResume('timer-prior');
   passes = 0;
   client.chatWithThinking = async () => ++passes === 1 ? tool('complete_plan_step',{note:'Boot verified.'}) : {message:{role:'assistant',content:'Boot verified.'}};
   await require('../routes/chat.router').runInteractiveTurn('[Timer fired] Verify restart',timerSid,()=>{},undefined,{aborted:false,signal:new AbortController().signal},undefined,undefined,undefined,undefined,undefined,{syntheticTimer:true,predecessorRuntimeId:'timer-prior'});
   const timerRows = () => plans.listPlannedChatRuns().filter((r:any) => r.sessionId === timerSid);
   for (let i=0;i<150 && timerRows()[0]?.status!=='completed';i++) await sleep();
   assert.equal(timerRows().length,1);
   assert.equal(timerRows()[0]?.resumedFromRuntimeId,'timer-prior');
   assert.equal(timerRows()[0]?.status,'completed');
   assert.equal(timerRows()[0]?.originalAssignment,'Original deployment');
   assert.equal(await plans.resolveResumableChatPlan(timerSid,'Continue'), undefined, 'timer finished before manual continuation');
   assert.equal(await plans.resolveResumableChatPlan(timerSid,'Check again','timer-prior'), undefined, 'duplicate timer');
   assert.equal(await plans.resolveResumableChatPlan(timerSid,'Check again',timerRows()[0].runtimeId), undefined, 'finished checklist');

   const manualSid = 'mobile_manual_first';
   sessions.getSession(manualSid);
   plans.recordPlannedChatProgress('queued',manualSid,checkpoint,'Deploy');
   plans.finishPlannedChatRun('queued','interrupted');
   assert.equal((await plans.resolveResumableChatPlan(manualSid,'Continue')).runtimeId,'queued');
   plans.resumePlannedChatRun('queued','manual',manualSid);
   assert.equal(await plans.resolveResumableChatPlan(manualSid,'Verify','queued','late-timer'),undefined,'wait for pending successor');
   assert.equal((await plans.resolveResumableChatPlan(manualSid,'Verify','queued','manual')).runtimeId,'queued','own crash-recovery link');
   plans.recordPlannedChatProgress('manual',manualSid,{...checkpoint,items:items.map(item=>({...item,status:'done'}))},'Deploy','queued');
   plans.finishPlannedChatRun('manual','completed');
   const reasons: string[] = [];
   client.chatWithThinking = async () => ({message:{role:'assistant',content:'Restart confirmed.'}});
   const followUp = await require('../routes/chat.router').runInteractiveTurn('[Timer fired] Verify restart',manualSid,
     (event:string, data:{reason:string}) => { if(event === 'progress_state') reasons.push(data.reason); },
     undefined,{aborted:false,signal:new AbortController().signal},undefined,undefined,undefined,undefined,undefined,{syntheticTimer:true,predecessorRuntimeId:'queued'});
   assert.match(followUp.text,/Restart confirmed/);
   assert(!reasons.includes('plan_resumed'),'late timer cannot restore the old checklist');
   assert.deepEqual(plans.listPlannedChatRuns().filter((r:{sessionId:string})=>r.sessionId===manualSid).map((r:{runtimeId:string})=>r.runtimeId),['manual']);

   const imageSid = 'mobile_repeat_image';
   sessions.setActivatedToolCategories(imageSid, ['media_assets']);
   const args = { file_path: 'fixture.png', prompt: 'Compare' };
   passes = 0;
   client.chatWithThinking = async (_m:any, _r:any, opts:any) => {
     if (++passes === 7) {
       assert.ok(opts.tools.some((t:any) => t.function?.name === 'tool_loop_continue'));
       assert.equal(imageReads, 5, 'sixth read is gated');
       return tool('tool_loop_continue', { tool_name:'analyze_image', args: { prompt: args.prompt, file_path: args.file_path }, reason:'Reinspect a pruned image for comparison' });
     }
     return passes <= 9 ? tool('analyze_image', args) : { message: { role:'assistant', content:'Compared.' } };
   };
   await handleChat('Compare the images with analyze_image',imageSid,()=>{},undefined,undefined,undefined,undefined,'interactive');
   assert.equal(passes, 10);
   assert.equal(imageReads, 6, 'acknowledgement restores one read, not unlimited replay');
 } finally { setToolExecutionOverrideForTesting(null); }

 let rounds=0; const usageEvents:Array<[string,any]>=[];
 client.chatWithThinking=async(messages:any[])=>{
   // Every tool round must preserve the user's literal assignment, not a secondary advisor's rewrite.
   assert.ok(messages.some(m => m.role === 'user' && String(m.content).includes('Build and verify the release')), 'literal user request must reach the model');
   assert.ok(!messages.some(m => m.role === 'assistant' && String(m.content).includes('execute this objective and preserve literal values')), 'no synthetic advisor acknowledgement');
   if(++rounds===1)return tool('declare_plan',{task_summary:'Release',steps:['Build release','Verify release']});
   if(rounds===2)return tool('complete_plan_step',{note:'Build verified'});
   throw new Error('anthropic API error 429: {"error":{"type":"rate_limit_error","message":"This request would exceed your account limit"}}');
 };
 const cutoff=await runUsage('Build and verify the release','usage-old',usageEvents);
 assert.match(cutoff.text,/^Usage limit reached\. Reset time unavailable\.\n\nType `continue` to resume\.$/);
 assert.equal(cutoff.usageLimitPaused,true); assert(usageEvents.some(([e,p])=>e==='progress_state' && p.reason==='usage_limit_paused' && p.activeIndex===1));
 assert.equal(rounds,3,'no extra provider call to summarize a usage cutoff'); assert(cutoff.toolResults?.length);
 plans.finishPlannedChatRun('usage-old','completed'); // A final chat reply is not a finished checklist.
 // No wait: exercise immediate continuation, not the derived paused status.
 try {
   Date.now=()=>t0+4*86400000; const events:Array<[string,any]>=[]; let calls=0;
   client.chatWithThinking=async(_m:any,_r:any,opts:any)=>{
     if(++calls===1)return tool('declare_plan',{task_summary:'Replacement',steps:['Wrong one','Wrong two']});
     if(calls===2)return tool('complete_plan_step',{note:'Release verified'});
     assert(calls<8);return {message:{role:'assistant',content:'Verified release.'}};
   };
   await runUsage('Continue','usage-new',events);
   const snapshots=events.filter(([e,p])=>e==='progress_state'&&p.source==='declared').map(([,p])=>p);
   assert.equal(snapshots[0]?.activeIndex,1); assert.deepEqual(snapshots[0]?.items.map((i:any)=>i.status),['done','in_progress']);
   assert(!snapshots.some(p=>p.items.some((i:any)=>i.text==='Wrong one')),'typed Continue must protect the original plan just like a restart');
   assert(snapshots.some(p=>p.items[1]?.text==='Verify release' && p.items[1].status==='done'));
   for(let i=0;i<100 && !plans.getPlannedChatRunDetail('usage-new');i++)await sleep();
   const linked=plans.getPlannedChatRunDetail('usage-new'); assert.equal(linked?.resumedFromRuntimeId,'usage-old');
   assert.equal(linked?.originPrompt,'Build and verify the release','Continue must not replace the assignment');
 } finally {Date.now=realNow;}
 // Background tools sometimes use interactive mode: without main-chat opt-in they still see failure.
 client.chatWithThinking=async()=>{throw new Error('anthropic API error 429: rate_limit_error');};
 const worker=await handleChat('Analyze this task','worker-usage',()=>{},undefined,undefined,undefined,undefined,'interactive');
 assert.match(worker.text,/^Error:/); assert.equal(worker.usageLimitPaused,undefined); assert.doesNotMatch(worker.text,/Type `continue`/);
 const {buildNeedsYouItems}=require('../needs-you');
 const pending=buildNeedsYouItems({proposals:[{id:'approval',status:'pending',requiresSrcEdit:true,sourceSessionId:sid}]});
 assert.equal(pending[0].sessionId,sid,'sourceSessionId normalized before resume guard');
 assert(!plans.listPlannedChatRuns(pending).find((r:any)=>r.sessionId===sid).supportedActions.includes('resume'),'pending approval hides Resume');
 console.log('PASS original-thread Resume, saved context, one card, duplicate/terminal/missing guards, Stop cancellation, shutdown pause, normalized approval guard');
}
process.exitCode = 1; // A stranded promise is not a pass.
main().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)});
