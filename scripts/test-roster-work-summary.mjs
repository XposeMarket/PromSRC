import assert from 'node:assert/strict';
import { rosterWork } from '../web-ui/src/components/roster-work.js';
assert.deepEqual(rosterWork({systemPrompt:'private',instructions:'private',lastRun:{finishedAt:5}}),{purpose:'',state:'',progress:''});
assert.equal(rosterWork({description:'  Monitor   orders ',liveStartedAt:1}).purpose,'Monitor orders');
assert.equal(rosterWork({lastRun:{inProgress:true}}).state,'Working');
assert.equal(rosterWork({lastRun:{status:'failed'}}).state,'Last run failed');
assert.equal(rosterWork({manager:{paused:true},pendingChanges:[{}]}).state,'1 change to review');
assert.equal(rosterWork({running:true,recentRunsDone:0,recentRunsTotal:3}).progress,'0 of 3 recent runs complete');
assert.equal(rosterWork({running:true,recentRunsDone:9,recentRunsTotal:3}).progress,'');
assert.equal(rosterWork({status:'needs_assistance',running:true}).state,'Needs attention');
console.log('PASS roster attention, known outcomes, real progress and private-field exclusions');
assert.equal(rosterWork({running:true,escalations:{open:1,escalatedToUser:1}}).state,'Needs you');
assert.equal(rosterWork({running:true,escalations:{open:2,escalatedToUser:0}}).state,'Working');
assert.equal(rosterWork({pendingChanges:[{}],escalations:{escalatedToUser:2}}).state,'Needs you · 1 change to review');

import { rosterDeletePrompt } from '../web-ui/src/components/roster-work.js';
for (const item of [{id:'main'}, {id:'m',raw:{isTeamManager:true}}, {id:'a',default:true}, {id:'s',isSynthetic:true}]) {
  assert.equal(rosterDeletePrompt('subagent',item),'');
}
assert.match(rosterDeletePrompt('subagent',{id:'a',isTeamMember:true}),/team left without members/);
assert.match(rosterDeletePrompt('team',{name:'Studio',subagentIds:['a','b']}),/Studio.*manager, 2 subagents.*workspace/s);
assert.match(rosterDeletePrompt('team',{name:'Studio',subagents:1}),/1 subagent,/);
