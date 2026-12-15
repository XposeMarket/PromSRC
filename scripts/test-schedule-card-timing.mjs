import assert from 'node:assert/strict';
import { scheduleTiming, lastOutcome } from '../web-ui/src/components/schedule-timing.js';
const timing = cron=>scheduleTiming({cron,timezone:'America/New_York'});
for(const [cron,expected] of [['0 9 * * 1-5','Weekdays at 9:00 AM'],['15 0 * * 0,6','Weekends at 12:15 AM'],['5 13 * * 1,3','Mon, Wed at 1:05 PM'],['*/15 * * * *','Every 15 minutes'],['0 12 * * *','Every day at 12:00 PM'],['0 8 1 * *','Monthly on day 1 at 8:00 AM'],['0 * * 1 *','0 * * 1 *'],['* * * * 1','* * * * 1'],['0 0 8 * * *','0 0 8 * * *'],['*/15 * * * 1-5','*/15 * * * 1-5'],['0 25 * * *','0 25 * * *']]) assert.equal(timing(cron),expected+' (America/New_York)');
assert.match(scheduleTiming({run_at:'2026-07-01T16:00:00Z',timezone:'America/New_York'}),/12:00 PM.*America\/New_York/);
assert.equal(scheduleTiming({}),'Manual schedule');assert.equal(lastOutcome({last_error:'private detail'}),'Failed');assert.equal(lastOutcome({last_run:123}), '');
console.log('PASS schedule card cadence, timezone, unknown rules and outcomes');
