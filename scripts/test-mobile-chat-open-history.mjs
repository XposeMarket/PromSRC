// Mobile chat open: full history, no doubled reply (Dec 16 2026 report: a busy
// chat opened with an empty area on top, the same final reply twice, then the
// prompt and the live row, and nothing to scroll back to).
// 1. A thread that already holds rows (live events, a failed open) but never
//    loaded its gateway page still loads it; a failed load offers a retry
//    through "Load earlier messages".
// 2. The thread cache sheds old tool traces before dropping whole messages.
// 3. Adjacent settled copies of the same reply collapse into one row.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { readPageSource } from './lib/page-source.cjs';

const pagesSource = readPageSource('web-ui/src/mobile/mobile-pages.js');
const source = ts.createSourceFile('mobile-pages.js', pagesSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = new Set(['_trimMobileThreadCacheToBudget', '_mobileReplyWorkOverlaps', '_mobileAdjacentRepliesAreSameTurn', '_dedupeMobileAdjacentAssistantReplies']);
const functions = source.statements
  .filter((s) => ts.isFunctionDeclaration(s) && names.has(s.name?.text))
  .map((s) => s.getText(source));
assert.equal(functions.length, names.size, 'helpers found');
const merged = [];
const ctx = vm.createContext({
  PM_MOBILE_THREAD_CACHE_MAX: 80,
  PM_MOBILE_THREAD_CACHE_ENTRY_CHAR_BUDGET: 280_000,
  PM_MOBILE_DUPLICATE_REPLY_MIN_CHARS: 40,
  PM_MOBILE_DUPLICATE_REPLY_WINDOW_MS: 30 * 60 * 1000,
  _isMobileMessageCacheable: () => true,
  _compactMobileThreadCacheMessage: (m) => ({ ...m }),
  isMobileDeliveryRow: (m) => m?.messageKind === 'delivery',
  _mobileMessageCopyText: (m) => String(m?.body?.text || m?.content || ''),
  _mergeMobileAssistantTurnDetails: (target, src) => { merged.push([target, src]); },
  _mergeMobileMediaIntoMessage: () => {},
  _collectMessageMedia: () => [],
});
vm.runInContext(functions.join('\n'), ctx);

// 2. Cache budget: 30 tool-heavy replies (~25 KB of trace each) + prompts.
{
  const trace = Array.from({ length: 120 }, (_, i) => ({ id: `t${i}`, type: 'tool', text: 'x'.repeat(200) }));
  const thread = [];
  for (let i = 0; i < 30; i += 1) {
    thread.push({ role: 'user', content: `prompt ${i}`, timestamp: i * 2 });
    thread.push({ role: 'ai', content: `answer ${i}`, timestamp: i * 2 + 1, liveTraceEntries: trace });
  }
  assert.ok(JSON.stringify(thread).length > 280_000, 'fixture exceeds the cache budget');
  const safe = ctx._trimMobileThreadCacheToBudget(thread);
  assert.equal(safe.length, 60, 'every message survives; only old traces are shed');
  assert.ok(JSON.stringify(safe).length <= 280_000, 'result fits the budget');
  assert.ok(safe[59].liveTraceEntries?.length, 'the newest reply keeps its trace');
  assert.ok(safe[57].liveTraceEntries?.length, 'the second newest reply keeps its trace');
  assert.equal(safe[1].liveTraceEntries, undefined, 'the oldest reply sheds its trace first');
  assert.equal(thread[1].liveTraceEntries.length, 120, 'the live thread is never mutated');
  // Small threads are untouched.
  const small = ctx._trimMobileThreadCacheToBudget(thread.slice(0, 4));
  assert.equal(small[1].liveTraceEntries.length, 120);
}

// 3. Doubled reply collapse.
{
  const text = 'Steward stopped (all 3 PR jobs paused, its running review cancelled). 3 Astra agents are reviewing.';
  const local = { role: 'ai', content: text, timestamp: 1_000, _clientRequestId: 'req-1' };
  const server = { role: 'ai', content: text, timestamp: 1_400, messageId: 'srv-1', messageKind: 'assistant_final' };
  const user = { role: 'user', content: 'Approve 1283', timestamp: 2_000 };
  const live = { role: 'ai', content: '', streaming: true };
  const thread = [{ role: 'user', content: 'go' }, local, server, user, live];
  ctx._dedupeMobileAdjacentAssistantReplies(thread);
  assert.deepEqual(thread.map((m) => m.role), ['user', 'ai', 'user', 'ai'], 'one reply before the next prompt');
  assert.equal(thread[1], local, 'the first (painted) row is kept');
  assert.equal(local.messageId, 'srv-1', 'it adopts the gateway id');
  assert.equal(local.messageKind, 'assistant_final');
  assert.equal(merged.length, 1, 'details folded once');

  const keep = (rows) => ctx._dedupeMobileAdjacentAssistantReplies(rows).length;
  assert.equal(keep([{ role: 'ai', content: text, _clientRequestId: 'a' }, { role: 'ai', content: text, _clientRequestId: 'b' }]), 2, 'different requests stay separate');
  assert.equal(keep([{ ...server }, { ...server, messageId: 'srv-2' }]), 2, 'distinct server messages stay separate');
  assert.equal(keep([{ role: 'ai', content: text }, { role: 'ai', content: text }]), 2, 'text alone cannot identify a retry');
  // Timer turns have no request id on either copy; overlapping work identifies them.
  const timed = (workStartedAt, workEndedAt, extra = {}) => ({ role: 'ai', content: text, timestamp: workEndedAt, workStartedAt, workEndedAt, ...extra });
  assert.equal(keep([timed(1_000, 22_000), timed(1_200, 115_000)]), 1, 'overlapping work without a request id is one turn');
  assert.equal(keep([timed(1_000, 22_000), timed(1_000, 60 * 60_000)]), 1, 'overlap holds for a long turn too');
  assert.equal(keep([timed(1_000, 22_000), timed(22_000, 40_000)]), 2, 'turns that ran one after the other stay separate');
  assert.equal(keep([timed(1_000, 22_000, { goalTurnId: 'a' }), timed(1_200, 25_000, { goalTurnId: 'b' })]), 2, 'overlap never joins distinct goal turns');
  assert.equal(keep([timed(1_000, 22_000, { _clientRequestId: 'a' }), timed(1_000, 22_000, { _clientRequestId: 'b' })]), 2, 'overlap never joins different requests');
  assert.equal(keep([{ role: 'ai', content: 'Done.' }, { role: 'ai', content: 'Done.' }]), 2, 'short generic replies stay separate');
  assert.equal(keep([{ role: 'ai', content: text, timestamp: 1 }, { role: 'ai', content: text, timestamp: 1 + 31 * 60_000 }]), 2, 'far apart in time stays separate');
  assert.equal(keep([{ role: 'ai', content: text }, { role: 'ai', content: text, messageKind: 'delivery' }]), 2, 'delivery rows are never folded');
  assert.equal(keep([{ role: 'ai', content: text }, { role: 'ai', content: text, streaming: true }]), 2, 'a streaming row is never folded');
  assert.equal(keep([{ role: 'ai', content: text }, { role: 'user', content: 'x' }, { role: 'ai', content: text }]), 3, 'only adjacent rows');
  assert.match(pagesSource, /_dedupeMobileUserTurns\(merged\);\n\s*_dedupeMobileAdjacentAssistantReplies\(merged\);/, 'every history merge collapses doubled replies');
}

// 1. Open path wiring (page runtime closure; static contract).
{
  const page = fs.readFileSync('web-ui/src/mobile/mobile-chat-page-runtime.js', 'utf8');
  assert.match(page, /const mobileHistoryNeverLoaded = \(\) => \{\s*const pagination = __pmChat\.historyPagination\?\.\[requestedSession\];\s*return !pagination \|\| pagination\.unloaded === true;/);
  assert.match(page, /const hasMemoryRows = !!__pmChat\.threads\[requestedSession\]\?\.length;[\s\S]*?if \(requestedSession !== MOBILE_CHAT_SESSION_ID && hasMemoryRows && !mobileHistoryNeverLoaded\(\)\) void refreshLocation\(\);\s*if \(requestedSession !== MOBILE_CHAT_SESSION_ID && \(!hasMemoryRows \|\| mobileHistoryNeverLoaded\(\)\)\) \{/,
    'rows already in memory no longer skip the first gateway page');
  assert.doesNotMatch(page, /if \(!__pmChat\.threads\[requestedSession\]\?\.length && requestedSession !== MOBILE_CHAT_SESSION_ID\) \{\n\s*initialSessionLoadPending = true;/);
  assert.match(page, /__pmChat\.historyPagination\[requestedSession\] = \{ unloaded: true, historyTruncated: true \};/,
    'a failed first load leaves a retry control');
  const older = page.slice(page.indexOf('async function loadOlderMobileMessages()'), page.indexOf('const maybeLoadOlderOnScroll'));
  assert.match(older, /const firstPage = pagination\.unloaded === true;[\s\S]*if \(!firstPage && \(!pagination\.historyTruncated \|\| !olderCursor\)\) return null;[\s\S]*firstPage \? fetchMobileFirstHistoryPage\(\)\.then\(\(session\) => \{[\s\S]*applyMobileSessionHistoryPage\(session\)/,
    '"Load earlier messages" loads the missing first page');
  assert.match(page, /gatewayExecutionRefresh\.then\(fetchMobileFirstHistoryPage\)/, 'initial load and retry fetch the same page');
  assert.equal((page.match(/applyMobileSessionHistoryPage\(session\)/g) || []).length, 2, 'initial load and retry share one apply path');
}

console.log('mobile chat open history: ok');
