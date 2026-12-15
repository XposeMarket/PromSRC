import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(),'activity-target-'));
process.env.PROMETHEUS_APP_DATA_DIR = process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root,'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR);
const {activityTarget,matchesActivityTarget} = require('../src/gateway/tasks/activity-target');
const task = {id:'a',status:'running',startedAt:100};
const live = {id:'r',kind:'background_task',taskId:'a',startedAt:101,status:'running'};
const target = activityTarget(task,[live]);
assert(target && target.action === 'steer');
assert(matchesActivityTarget(target,{...target}));
for (const invalid of [null,{}, {...target,action:'resume'},activityTarget(task,[]),activityTarget(task,[live,live]),
  ...[{id:'replacement'},{taskId:'b'},{startedAt:102},{abortRequestedAt:103},{remoteHostPid:123},{kind:'main_chat'}].map(change=>activityTarget(task,[{...live,...change}]))]) {
  assert(!matchesActivityTarget(target,invalid));
}
const pause = {...task,status:'paused',pauseReason:'user_pause',pausedAt:201};
const resume = activityTarget(pause,[]);
assert(resume && resume.action === 'resume');
assert(!matchesActivityTarget(resume,activityTarget({...pause,pausedAt:202},[])));
assert(!activityTarget(pause,[live]));assert(!activityTarget({...pause,pauseReason:'error'},[]));
for(const status of ['complete','failed','cancelled','queued','stalled']) assert(!activityTarget({...task,status},[live]));
assert(!matchesActivityTarget(null,null));
console.log('PASS exact execution, stale, remote, paused, ambiguous and terminal task targets');

async function exercise() {
  const express = require('express'), app = express();
  const {router} = require('../src/gateway/routes/tasks.router');
  const db = require('../src/gateway/tasks/task-store'), registry = require('../src/gateway/live-runtime-registry');
  app.use(express.json()); app.use(router);
  const server = app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const t = db.createTask({title:'Fixture',prompt:'One',sessionId:'fixture',channel:'web',subagentProfile:'fixture',plan:[]});
  db.updateTaskStatus(t.id,'running');
  const register = () => registry.registerLiveRuntime({kind:'subagent',label:'Fixture',sessionId:t.sessionId,taskId:t.id});
  let id = register();
  const url = `http://127.0.0.1:${server.address().port}/api/bg-tasks/${t.id}`;
  const read = async () => ((await (await fetch(url)).json()) as any).task.activityTarget;
  const post = async (expectedActivity:any) => (await fetch(url+'/turn/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'Check',expectedActivity})})).status;
  try {
    const first = await read(); assert.equal(first.action,'steer');
    assert.equal(await post(undefined),409);
    registry.finishLiveRuntime(id); id = register();
    assert.equal(await post(first),409);
    assert.equal(registry.consumePendingRuntimeSteersForSession(`task_${t.id}`).length,0);
    const fresh = await read(); assert.equal(await post(fresh),200);
    assert.equal(registry.consumePendingRuntimeSteersForSession(`task_${t.id}`).length,1);
    db.updateTaskStatus(t.id,'complete');assert.equal(await post(fresh),409);assert.equal(await read(),null);
    console.log('PASS replacement runtime, missing target, single injection, immutable completion');
  } finally {
    registry.finishLiveRuntime(id);server.closeAllConnections();await new Promise<void>(resolve=>server.close(resolve));
    await new Promise(resolve=>setTimeout(resolve,300));fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  }
}
exercise().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)});
