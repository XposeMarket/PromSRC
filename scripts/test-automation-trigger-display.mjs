import assert from 'node:assert/strict';
import { automationTriggerLabel as label, goalCommandReplyText, peerChatMessageLabel } from '../web-ui/src/features/chat/core/automation-trigger.js';
import { createMobileChatMessageRenderer } from '../web-ui/src/mobile/mobile-chat-message-renderer.js';
import { createSourcePanelData } from '../web-ui/src/components/source-panel-data.js';
import { marked } from 'marked';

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

const from = 'Message from Rollout';
assert.equal(peerChatMessageLabel({role:'user',channelLabel:'peer_thread',workflowLabel:from}), from);
assert.equal(peerChatMessageLabel({role:'user',channelLabel:'Prometheus managed thread'}), 'Message from another chat');
for (const row of [{role:'user',channelLabel:'steer',workflowLabel:'Message sent as steer'}, {role:'user',content:from}, {role:'ai',channelLabel:'peer_thread'}]) assert.equal(peerChatMessageLabel(row), '');

const goal = `Long objective ${'detail '.repeat(60)}\n\n[ACCEPTANCE CRITERIA]\nStatus: all green`;
const status = `Goal: ${goal}\nStatus: active\nTurns: 2`;
assert.equal(goalCommandReplyText(`Resumed main-chat goal.\n${status}\nLast reason: internal`), 'Resumed main-chat goal.');
assert.equal(goalCommandReplyText(`Resumed main-chat goal.\n${status}\n\nReal answer`), 'Resumed main-chat goal.\n\nReal answer');
for (const heading of ['Resumed main-chat goal.', 'Revised and resumed main-chat goal.']) {
  for (const gap of ['\n', '\n\n']) {
    const answer = 'Here is the answer.\nProgress summary: quoted text';
    assert.equal(goalCommandReplyText(heading + '\n' + status + '\nLast reason: done' + gap + answer), heading + gap + answer);
  }
}
const started = goalCommandReplyText(`Started main-chat goal mode.\n${status}\n\nPrometheus will keep working.`);
assert.match(started, /^Started main-chat goal mode\.\nGoal: Long objective .*\.\.\.\nStatus: active\nTurns: 2\n\nPrometheus will keep working\.$/);
assert.doesNotMatch(started, /ACCEPTANCE/);
// Real answers survive verbatim, whatever lines they contain.
const answer = `Real answer\nGoal: next\nStatus: active\nTurns: 9\n\n${'More detail. '.repeat(30)}`;
assert.equal(goalCommandReplyText(`Resumed main-chat goal.\n${status}\n\n${answer}`), `Resumed main-chat goal.\n\n${answer}`);
assert.ok(goalCommandReplyText(`Started main-chat goal mode.\n${status}\n\n${answer}`).endsWith(`Turns: 2\n\n${answer}`));
assert.ok(goalCommandReplyText(`Resumed main-chat goal.\nGoal: old\nStatus: active\nTurns: 1\n\nrest\n${status}\n\n${answer}`).endsWith(answer));
for (const text of [status, `Here is the main-chat goal report\n${status}`, 'Goal: ship it', 'Resumed main-chat goal.', '']) assert.equal(goalCommandReplyText(text), text);

globalThis.marked = marked;
const render = createMobileChatMessageRenderer(() => ({ __pmChat: { activeSessionId: 'auto_job' }, escapeHtml: String }));
const trigger = { role: 'user', body: { text: content }, time: '9:25 AM' };
const html = row => render(row, 0, 'trigger', 'stable');
assert.match(html(trigger), /pm-reveal-time[^>]*>8:50 AM<\/span><\/div>$/);
assert.match(html({ ...trigger, workStartedAt: new Date(2026, 0, 1, 17, 4).getTime() }), />5:04 PM<\/span>/);
const timer = html({ ...trigger, body: { text: envelope }, channelLabel: 'timer' });
assert.match(html({ ...trigger, body: { text: content.replace('8:50 AM', '12:03 PM') } }), />12:03 PM<\/span>/);
assert.match(timer, /pm-reveal-time[^>]*>9:25 AM<\/span>/);
assert.doesNotMatch(timer + html(trigger), /internal|Private instructions/);

const history = [
  { role: 'user', content: '[hidden](https://example.org/private)' },
  { role: 'assistant', content: '![old](a.png) [report](https://example.org/report) `![code](code.png)`' },
  { role: 'ai', timestamp: 1234, body: { text: '[bad](oops%ZZ.png) [unsafe](https://user:password@example.org) ![clip](clip.mp4) ![again](./a.png) [bad](%2e%2e/bad.md) [unsafe](javascript:alert)' } },
];
const data = createSourcePanelData({ getChatSessionById: () => ({ history }), isAssistantLikeMessage: m => ['ai', 'assistant'].includes(m.role) });
const saved = [{ id: 'existing', locator: { url: 'https://example.org/report' } }];
assert.equal(data.withAutomatedReplySources('normal', saved), saved);
const sources = data.withAutomatedReplySources('auto_job', saved);
assert.deepEqual(sources.map(data.chatResourceLocatorLabel), ['https://example.org/report', 'clip.mp4', 'a.png']);
assert.equal(data.sourcePanelResourceBucket(sources[1]), 'outputs');
assert.equal(sources[2].createdAt, 1234);
assert.equal(data.withAutomatedReplySources('auto_job', [])[2].kind, 'link');
console.log('Automation trigger timestamps and result sources passed');
