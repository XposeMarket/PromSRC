import assert from 'node:assert/strict';
import { automationTriggerLabel as label } from '../web-ui/src/features/chat/core/automation-trigger.js';
const content = '[Automated Task: Cleanup [night]]\nRun: Dec 4, 8:50 AM\n\nPrivate instructions';
for (const row of [{role:'user',content},{role:'user',body:{text:content}}]) {
  assert.equal(label(row,'auto_job'), '⏰ Scheduled Job: Cleanup [night]');
  assert.equal(label(row,'regular'), '');
}
assert.equal(label({role:'ai',content},'auto_job'), '');
const envelope = '[Timer fired]\nUser asked earlier: internal\nTimer label: Check\nbuild\nTimer id: t1\nScheduled for: today';
for (const row of [{role:'user', content:envelope}, {role:'user', body:{text:envelope}}]) {
  assert.equal(label({...row, channelLabel:'timer'}), '⏰ Timer: Check build');
  assert.equal(label(row), '');
}
assert.equal(label({role:'user',channelLabel:'timer',content:'[Timer fired]\nprivate context'}), '⏰ Timer');
assert.equal(label({role:'user',content:'[Timer fired] example'}),'');
console.log('Automation trigger labels passed');
