import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('web-ui/src/onboarding/meet-panel.js','utf8');
let poll, removed = 0, ok = false, completed = 0;
const buttons = {};
const root = {style:{},remove(){},querySelector(key){return buttons[key] = {addEventListener(_,fn){this.click=fn;}};}};
const context = vm.createContext({AbortSignal, console, document:{body:{appendChild(){}},createElement:()=>root},
  window:{addEventListener(){},removeEventListener(){removed++;}},
  setInterval(fn){poll=fn;},clearInterval(){poll=null;},setTimeout(){},clearTimeout(){},
  fetch:async url=>{if(url.endsWith('complete'))completed++;return {ok,json:async()=>({sessionId:'meet'})};}});
const draft = new Map();
context.sessionStorage = {setItem:(k,v)=>draft.set(k,v), getItem:k=>draft.get(k), removeItem:k=>draft.delete(k)};
vm.runInContext(source.replaceAll('export function','function'),context);
const first=context.showMeetPanel();
await buttons['[data-skip]'].click();
assert.match(buttons['[data-skip]'].textContent,/Retry/);
assert.equal(buttons['[data-start]'].disabled,false);
ok=true;
await buttons['[data-skip]'].click();
assert.equal(await first,null);
const second=context.showMeetPanel();
const click=buttons['[data-start]'].click();
await new Promise(resolve=>setImmediate(resolve));
context.window.activeChatSessionId='other'; poll();
await assert.rejects(second,/did not finish/); await click;
assert.equal(removed,1); assert.equal(poll,null); assert.equal(completed,2);
console.log('Meet: failed skip, retry, leave without completion and cleanup passed');

for (const status of [{userId:'A'}, {}]) {
  const {userId} = status;
  const requests = [];
  let completeOk = false;
  context.fetch = async (url, init) => {
    requests.push([url, init.method, init.body]);
    return {ok: !url.endsWith('complete') || completeOk, json:async()=>({sessionId:'meet'})};
  };
  const interview = context.showMeetPanel({userId});
  interview.catch(()=>{}); // A failed completion POST must not reject the interview.
  const started = buttons['[data-start]'].click();
  await new Promise(resolve=>setImmediate(resolve));
  context.window.chatSessions[0].history.push({role:'assistant',content:'[ONBOARDING_COMPLETE]{"name":"Ada"}[/ONBOARDING_COMPLETE]'});
  poll(); await started;
  const expected = {userId:userId ?? 'local', sessionId:'meet', profile:{name:'Ada'}};
  assert.deepEqual(JSON.parse(draft.get('prom.onboarding.meet.profile') ?? 'null'), expected, 'persist interview after failed save');
  assert.equal(context.window.__promOnboardingProfile?.profile.name,'Ada');
  assert.equal(context.readMeetDraft('B'),null,'do not offer another user the in-memory draft');
  assert.match(buttons['[data-start]'].textContent,/Retry save/i);
  assert.equal(buttons['[data-skip]'].disabled,true);
  delete context.window.__promOnboardingProfile; // Reload: only session storage survives.
  assert.equal(context.readMeetDraft('B'),null,'do not restore another user’s stored draft');
  assert.equal(context.readMeetDraft(userId)?.name,'Ada');
  completeOk = true;
  await buttons['[data-start]'].click();
  assert.equal((await interview).name,'Ada');
  assert.equal(context.readMeetDraft(userId,'another'),null,'a new interview cannot inherit an old draft');
  const resumed=context.showMeetPanel({userId,sessionId:'meet'});
  await buttons['[data-start]'].click();
  assert.equal((await resumed).name,'Ada');
  assert.deepEqual(requests, ['start','complete','complete','complete'].map(step=>[`/api/onboarding/meet/${step}`, 'POST', JSON.stringify({userId:userId ?? 'local', ...(step==='start'?{}:{sessionId:'meet',skipped:false})})]));
  context.clearMeetDraft(); assert.equal(draft.size,0);
}
console.log('Meet: failed completion preserves named and local profiles; retry and reload do not restart interview');

const requests = [];
const identity = { userId: 'A', sessionId: 'meet' };
let receipt = {};
context.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  requests.push(body);
  return { ok: true, json: async () => body.dryRun
    ? { plans: ['USER.md','MEMORY.md'].map(path => ({ path, changed: true, proposedContent: 'Ada' })) }
    : { userId: 'A', ...receipt } };
};
const dev = context.showMeetPanel({ devTest: true });
const devStart = buttons['[data-start]'].click();
context.window.chatSessions[0].history.push({role:'assistant',content:'[ONBOARDING_COMPLETE]{"name":"Test"}[/ONBOARDING_COMPLETE]'});
poll(); await devStart; assert.equal((await dev).name, 'Test');
assert.equal(requests.length, 0); assert.equal(draft.size, 0);
vm.runInContext(fs.readFileSync('web-ui/src/onboarding/memory-confirm.js','utf8').replaceAll('export function','function'),context);
root.querySelector = key => buttons[key] = {
  style:{}, querySelectorAll:()=>[], querySelector:()=>({ checked:true }),
  addEventListener(_,fn){this.click=fn;},
};
const save = () => buttons['[data-save]'].click();
const lost = context.showMemoryConfirm(null, identity);
assert.equal(buttons['[data-save]'].textContent, 'Start again');
await save(); assert.equal(await lost, 'restart'); assert.equal(requests.length, 0);
const skip = context.showMemoryConfirm(null, identity);
await buttons['[data-skip]'].click();
assert.equal(buttons['[data-error]'].style.display, 'block', 'missing receipt is not a skip');
receipt = { skipped:true, written:[] };
await buttons['[data-skip]'].click(); assert.equal(await skip, 'skipped');
assert.deepEqual(requests.pop(), { ...identity, approvedPaths: [] });
const choice = context.showMemoryConfirm({ name:'Ada' }, identity);
await new Promise(resolve=>setImmediate(resolve));
for (const written of [[], ['USER.md'], ['USER.md', 'OTHER.md']]) {
  receipt = { written }; await save();
  assert.equal(buttons['[data-save]'].disabled, false, 'incomplete receipt allows retry');
}
receipt = { written:['USER.md','MEMORY.md'] }; await save(); assert.equal(await choice, 'saved');
const test = context.showMemoryConfirm({ name:'Test' }, { devTest:true });
await new Promise(resolve=>setImmediate(resolve)); await save();
assert.equal(await test, 'dev_test_no_write'); assert.equal(requests.at(-1).dryRun, true);
console.log('Memory: lost draft, restart, explicit skip, incomplete save, retry and dev isolation passed');
