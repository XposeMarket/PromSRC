import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const runtime = fs.readFileSync('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js', 'utf8');
// Exercise the actual post-paint hook across an empty paint and two token paints.
{
  const hooks = [], marks = [], motion = [];
  const textNode = { textContent: '' };
  const ctx = { thisSessionId: 's', window: { activeChatSessionId: 's' }, streamTraceId: 'trace',
    isSessionVisibleInChatSurface: () => true, applyStreamStateToWindow() {},
    document: { getElementById: () => textNode }, renderStreamingChatUpdate: (_sid, hook) => hooks.push(hook),
    markChatPerformance: (name, detail) => marks.push([name, detail.size]), markLiveStreamMotionAfterRender: sid => motion.push(sid) };
  const start = runtime.indexOf('let firstVisibleTokenMarked');
  vm.runInNewContext(runtime.slice(start, runtime.indexOf('const pushProgressLine', start)) + 'this.paint = renderIfViewingThisSession;', ctx);
  for (const text of ['', 'Hello', 'Hello world']) {
    ctx.paint();
    textNode.textContent = text;
    hooks.shift()();
  }
  assert.deepEqual(marks, [['chat_first_visible_token', 5]]);
  assert.deepEqual(motion, ['s', 's', 's']);
}
