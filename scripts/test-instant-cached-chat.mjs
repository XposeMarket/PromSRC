import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';
const source = readPageSource(new URL('../web-ui/src/pages/ChatPage.js', import.meta.url));
const open = source.slice(source.indexOf('async function _openSession(id,'), source.indexOf('async function retryOpenSession('));
const noop = () => {};
const paints = [], loads = [], states = new Map();
const window = { currentMode: 'chat', activeChatSessionId: 'A', chatSessions: [{ id: 'A', history: ['cached'] }] };
let resolveProbe;
const ctx = vm.createContext({ window, AbortController, desktopSessionOpenGeneration: 1, desktopSessionOpenAbort: null,
  setAgentSessionId: noop, resetDesktopNewChatContext: noop, dictationEpoch: 0, backendVoiceRecorder: null,
  setDesktopSessionLoadState: (id, state) => states.set(id, state), hydrateStoredSessionStubForOpen: noop,
  fetchJsonWithTimeout: () => new Promise(resolve => { resolveProbe = resolve; }), sessionStubFromServer: s => ({ id: s.id, history: [] }),
  syncActiveChat: gen => paints.push([window.activeChatSessionId, states.get(window.activeChatSessionId), gen]),
  _loadSessionFromServer: async (id, options) => { loads.push([id, options]); return { ok: true }; }, readDesktopActiveChatRun: noop,
  chatResourcesState: {}, isDesktopVoiceRoomSession: () => false, resetDesktopVoiceRoomState: noop, voiceAgentRealtimeConnection: null,
  recoverDesktopMainChatSession: async () => {}, refreshVisibleChannelsList: noop, getChatSessionById: id => window.chatSessions.find(s => s.id === id),
});
vm.runInContext(open, ctx);
const stale = ctx._openSession('B', 1);
assert.deepEqual(paints.at(-1), ['B', 'loading', undefined]);
ctx.desktopSessionOpenGeneration = 2;
const warm = ctx._openSession('A', 2);
assert.deepEqual(paints.at(-1), ['A', 'ready', 2]);
resolveProbe({ session: { id: 'B' } });
await Promise.all([warm, stale]);
assert.equal(window.activeChatSessionId, 'A');
assert.deepEqual(loads.map(x => x[0]), ['A']);
assert.equal(loads[0][1].signal.aborted, false);
ctx.desktopSessionOpenGeneration = 3;
const cold = ctx._openSession('B', 3);
const page = { session: { id: 'B', history: ['server'] } };
resolveProbe(page);
await cold;
assert.equal(loads.at(-1)[1].initialPage, page);
assert.match(source, /options\.initialPage \?\? await fetchJsonWithTimeout/);
console.log('PASS warm paint, stale discovery, cold page reuse');
