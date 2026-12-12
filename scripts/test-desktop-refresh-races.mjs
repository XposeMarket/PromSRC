import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';
const read = name => readFileSync(new URL(`../web-ui/src/${name}.js`, import.meta.url), 'utf8');
function section(text, from, until) {
  const i = text.indexOf(from), j = until ? text.indexOf(until, i) : text.length;
  assert(i >= 0 && j > i, from);
  return text.slice(i, j);
}
const schedule = read('pages/SchedulePage');
const tasks = read('pages/TasksPage');
const listeners = new Map();
const timers = new Set();
const requests = [], pending = [], notices = [];
const ctx = vm.createContext({
  wsEventBus: { on: (name, fn) => listeners.set(name, fn) },
  window: { currentMode: 'schedule' }, console,
  setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn),
  schedules: [], scheduleRunStates: new Map(), renderScheduleList() {},
  async api(url) {
    requests.push(url);
    if (url === '/api/schedules' || url.startsWith('/api/bg-tasks?')) return new Promise(resolve => pending.push(resolve));
    if (url.endsWith('/run-log')) return { runs: [{ taskId: `cron_${url.split('/')[3]}_${url.split('/')[3]}_1`, startedAt: 10 }] };
    return {};
  },
  startNeedsYouLive() {}, bgtOpenPanelStale: false, bgtFinishedWindow: 5, BGT_FINISHED_SEARCH_WINDOW: 10,
  bgtNeedsYouItems: [], bgtTasks: ['original'], renderBgTasks() {}, scheduleBgTasksRefreshFromEvent() {},
  refreshOpenBgtPanelFromEvent() {}, bgtToast: (...args) => notices.push(args),
});
const tick = () => { for (const fn of [...timers]) { timers.delete(fn); fn(); } };
vm.runInContext(section(schedule, 'let scheduleRefreshTimer', 'function _scheduleChatControlHtml') + section(schedule, "wsEventBus.on('tasks_update'"), ctx);
const burst = () => { for (let i = 0; i < 40; i++) listeners.get(i % 2 ? 'tasks_update' : 'task_running')({}); };
burst(); assert.equal(timers.size, 1); tick(); assert.equal(pending.length, 1);
burst(); tick(); assert.equal(pending.length, 1);
pending.shift()({success:true, schedules:[{id:'script'},{id:'precheck'}]}); await flush();
assert.equal(requests.length, 6); // four metadata reads and two logs, no synthetic task lookups
assert.equal(ctx.scheduleRunStates.get('script').loading, false);
assert.equal(timers.size, 1); tick(); assert.equal(pending.length, 1);
pending.shift()({success:true, schedules:[]}); await flush();
burst(); ctx.window.currentMode = 'chat'; tick(); assert.equal(pending.length, 0);
vm.runInContext(section(tasks, 'let bgtListRevision', 'function managedThreadStatusStyle') + section(tasks, 'const _taskEvents =', "wsEventBus.on('task_panel_update'"), ctx);
const search = query => { ctx.bgtSearchQuery = query; return ctx.refreshBgTasks(); };
const result = task => ({success:true, tasks:[task], finishedTotal:1, finishedCounts:{}});
const cleared = search('old'); ctx.bgtSearchQuery = ''; pending.shift()(result('old')); await cleared;
assert.equal(ctx.bgtTasks[0], 'original');
const first = search('one'), last = search('two');
pending.pop()(result('two')); await last; pending.shift()(result('one')); await first;
assert.equal(ctx.bgtTasks[0], 'two');
listeners.get('task_failed')({ error: {message:'failure detail'} });
assert.equal(notices.length, 1); assert.equal(notices[0][1], 'failure detail');
const app = read('app');
const item = { setAttribute(){}, addEventListener(_, fn){this.key = fn;}, clicks:0, click(){this.clicks++;} };
ctx.document = { getElementById: id => id === 'sidebar' ? {querySelectorAll:()=>[item]} : null };
vm.runInContext(section(app, 'function initSidebarKeyboard()', 'export function toggleMorePopover') + 'function closeMorePopover(){}', ctx);
assert.equal(item.tabIndex, 0);
for (const key of ['Enter', ' ', 'x']) for (const repeat of [false,true]) item.key({key,repeat,target:item,preventDefault(){},stopPropagation(){}});
assert.equal(item.clicks, 2);
console.log('PASS: 40 events -> one scan + one trailing scan for a second burst; hidden navigation, synthetic IDs, cleared/reversed searches, failure notice and keyboard activation');
