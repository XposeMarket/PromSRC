'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-goal-io-'));
for (const key of ['PROMETHEUS_APP_DATA_DIR','PROMETHEUS_DATA_DIR','PROMETHEUS_WORKSPACE_DIR','USERPROFILE','APPDATA','HOME']) process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
async function run() {
  const config = require('../src/config/config.ts').getConfig();
  config.getConfigDir = config.getWorkspacePath = () => root;
  const sessions = require('../src/gateway/session.ts');
  const { readHubGoals } = require('../src/gateway/routes/hub-goals.ts');
  const { PlannedChatRunStore } = require('../src/gateway/tasks/planned-chat-runs.ts');
  const dir = sessions.getSessionStorageDirectory();
  assert.equal(dir, path.join(root, 'sessions'));
  const record = (id, sessionId) => ({ id, sessionId, goal: 'task ' + id, status: 'done', createdAt: 4, updatedAt: 20 });
  const summaries = {};
  const file = id => path.join(dir, id + '.json');
  for (let i = 0; i < 250; i++) {
    const id = 'web_' + i;
    const row = summaries[id] = { id, title: 'chat', channel: 'web', messageCount: 1, createdAt: 1, lastActiveAt: 1000 + i, lastModelVersion: 1 };
    if (i === 3) row.mainChatGoal = record('current', id);
    const data = { ...row, history: [{role: 'user', content: 'x'.repeat(8192)}], mainChatGoalHistory: [] };
    if (i === 3) {
      data.mainChatGoalHistory = [record('past', id), record('current', id)];
      for (const n of [1, 42]) data.history.push({role: 'assistant',content: 'done',goalCompletionReport: {goalId:'past',totalTokens:n}});
    }
    fs.writeFileSync(file(id), i === 4 ? '{' : JSON.stringify(data));
  }
  fs.writeFileSync(file('_index'), JSON.stringify({summaries, updatedAt: Date.now()}));
  const warm = sessions.getSession('web_2');
  warm.mainChatGoalHistory = [record('memory', warm.id)];
  warm.history.push(null, ...[5, 17].map(totalTokens => ({ goalCompletionReport: { goalId: 'memory', totalTokens } })));
  const guardedHistory = Array(10000).fill({ role: 'assistant', content: 'done', timestamp: 1,
    get goalCompletionReport() { throw Error('walked unneeded history for metrics'); } });
  sessions.getSession('web_1').history = guardedHistory;
  const old = fs.readFileSync;
  let syncReads = 0, ticks = 0;
  fs.readFileSync = function(name, ...args) {
    if (path.dirname(String(name)) === dir && path.basename(name) !== '_index.json') syncReads++;
    return old.call(this, name, ...args);
  };
  const timer = setInterval(() => ticks++, 2);
  const setTimer = global.setTimeout;
  let result, refreshes = 0;
  try {
    global.setTimeout = (...args) => {
      const handle = setTimer(...args);
      if (args[1] === 60000) {
        const refresh = handle.refresh.bind(handle);
        handle.refresh = () => { refreshes++; return refresh(); };
      }
      return handle;
    };
    const first = readHubGoals();
    assert.equal(first, readHubGoals());
    assert.ok(sessions.evictSessionFromCache(warm.id));
    result = await first;
  } finally { clearInterval(timer); fs.readFileSync = old; global.setTimeout = setTimer; }
  assert.ok(refreshes > 1, 'worker progress must refresh the stall timeout');
  assert.equal(result.goals.find(x => x.id === 'memory').goalMetrics.totalTokens, 17);
  assert.equal(syncReads, 0); assert.ok(ticks > 0);
  assert.deepEqual(result.records.map(x => x.id).sort(), ['current','memory','past']);
  assert.equal(result.goals.find(x => x.id === 'past').goalMetrics.totalTokens, 42);
  assert.equal(result.goals.find(x => x.id === 'current').current, true);
  assert.equal(sessions.getLoadedSession('web_3'), undefined);
  fs.writeFileSync(file('web_10'), JSON.stringify({history:[], mainChatGoalHistory:[record('new','web_10')]}));
  assert.ok((await readHubGoals()).records.some(x => x.id === 'new'));
  sessions.getSession('web_3').history = guardedHistory;
  assert.ok((await readHubGoals(false)).records.some(x => x.id === 'past'));
  console.log(`Hub: 250 sessions, ${syncReads} synchronous transcript reads, ${ticks} ticks, changed and loaded goals and metrics passed`);
  const runs = path.join(root,'runs'); fs.mkdirSync(runs);
  const store = new PlannedChatRunStore(runs, 101, pid => pid === 101 || pid === 102);
  for (let i = 0; i <= 500; i++) {
    const runtimeId = 'prior' + i;
    const name = createHash('sha256').update(runtimeId).digest('hex') + '.json';
    fs.writeFileSync(path.join(runs, name), JSON.stringify({runtimeId,sourceKind:'planned_chat',sessionId:'s',updatedAt:i,ownerPid:102,status:i ? 'completed':'running',runtimeProgress:{items:[]}}));
  }
  const progress = {source:'declared', activeIndex:0,items:[{text:'first',status:'in_progress'},{text:'next',status:'pending'}]};
  await store.progress('active','s',progress,'test');
  const read = fs.promises.readFile;
  let reads = 0;
  fs.promises.readFile = function(...args) { reads++; return read.apply(this,args); };
  try {
    for (let i=0;i<3;i++) await store.progress('active','s',progress,'test');
    store.activity('active',{t:Date.now(),kind:'tool',name:'test'});
    await store.flushActivity('active');
  } finally { fs.promises.readFile = read; }
  assert.equal(reads,4);
  await store.finish('active','cancelled');
  assert.equal(fs.readdirSync(runs).length,501);
  assert.equal(store.get('prior0').status,'running');
  assert.ok(!store.get('prior1'));
  console.log(`Retention: ${reads} reads for 4 updates, 500 terminal rows and live foreign owner retained`);
}
run().then(()=>end(0),e=>{console.error(e);end(1)});
function end(code){fs.rmSync(root,{recursive:true,force:true});process.exit(code);}
