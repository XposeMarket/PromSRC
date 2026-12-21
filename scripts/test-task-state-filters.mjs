import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taskGroups, taskGroupCounts, showTaskColumn } from '../web-ui/src/features/tasks/task-filters.js';
import { taskGoals } from '../web-ui/src/features/tasks/task-goals.js';
const records = ['active','restarting','blocked','paused','done','failed','cleared'].map(status => ({ status, current:true, sessionId:'chat', id:status }));
assert.deepEqual(taskGoals(records).map(g => g.status), ['running','running','needs_assistance','paused','complete','failed']);
assert.deepEqual(taskGoals(records.map(g => ({...g,current:false}))).map(g => g.status), ['complete','failed']);
const rows = { needs_assistance: [{}], running:[{},{}], queued:[{}], paused:[], stalled:[{}], complete:[{}], failed:[{}], cancelled:[] };
assert.deepEqual(taskGroupCounts(rows,{complete:9,failed:-1}), {all:16, attention:1, working:3, stopped:1, finished:11});
for(const key of Object.keys(rows)) {
  assert(showTaskColumn('all',key));
  assert.equal(taskGroups.slice(1).filter(g=>showTaskColumn(g.id,key)).length,1);
}
assert.equal(showTaskColumn('working','needs_assistance'),false);
assert(showTaskColumn('attention','needs_assistance'));
assert.equal(taskGroupCounts({}).all,0);
const source = name => readFileSync(new URL('../web-ui/src/'+name, import.meta.url),'utf8');
assert.match(source('pages/TasksPage.js'), /syncTaskFilters\(board, byStatus, unloadedFinished\)/);
assert.match(source('mobile/mobile-tasks-pages.js'), /syncPhoneFilters\(filterEl, currentFilter, counts\)/);
console.log('Task filters: exclusive buckets, accurate history counts and both surface bindings passed');
