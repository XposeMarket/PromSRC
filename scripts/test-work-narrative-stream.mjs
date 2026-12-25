import path from 'node:path';
import assert from 'node:assert/strict';
import { readChatRouterSource } from './lib/chat-router-source.mjs';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => readPageSource(path.join(root, file));

const gateway = readChatRouterSource();
const desktop = read('web-ui/src/pages/ChatPage.js');
const mobile = read('web-ui/src/mobile/mobile-pages.js');

assert.match(gateway, /sendSSE\('reasoning_summary_delta'.*visibility: 'user'/s);
assert.match(gateway, /sendSSE\('thinking_delta'.*visibility: 'private'/s);
const policy = read('src/runtime/operating-instructions.ts');
assert.match(policy, /Start authorized work without a preamble/);
assert.match(policy, /Do not repeat the card, narrate routine checks, or send updates just because time passed/);
assert.match(policy, /Share findings, not private reasoning/);
assert.match(read('src/gateway/tools/defs/agent-team-schedule.ts'), /description: `\$\{USER_PLAN_INSTRUCTION\}/);

for (const [name, source] of [['desktop', desktop], ['mobile', mobile]]) {
  assert.match(source, /reasoning_summary_delta/, `${name} must handle safe reasoning summaries`);
  assert.match(source, /source: 'reasoning_summary'/, `${name} must label summary provenance`);
}

assert.doesNotMatch(
  desktop.match(/const flushPendingThinkingBurst[\s\S]*?\n\s*};/)?.[0] || '',
  /logThinkingToProcess/,
  'desktop must not render raw provider thinking as process narrative',
);
assert.doesNotMatch(
  mobile.match(/function _flushMobilePendingThinkingBurst[\s\S]*?\n}/)?.[0] || '',
  /_appendMobileProcess/,
  'mobile must not render raw provider thinking as process narrative',
);

console.log('work narrative stream checks passed');
