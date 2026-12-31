// The phone's part of adding a computer: only a computer that joined is called added.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../web-ui/src/mobile/mobile-pair-computer.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace('export async function', 'return async function').replace('ms))', '1))');

/** What the phone shows, when Home tells these states one after the other. */
async function shown(states) {
  const titles = [], store = new Map();
  const api = async (route) => {
    if (route === '/api/computers/pair') return { pairing: { id: 'p1' } };
    if (route !== '/api/computers') return {};
    const state = states.length > 1 ? states.shift() : states[0];
    if (state === null) throw new Error('out of reach');
    return { computers: [], pairings: state ? [{ id: 'p1', state, error: 'It said no.' }] : [] };
  };
  const add = new Function('api', 'plainError', 'gatewayDisplayName', 'isCurrentGateway', 'loadGatewayCatalog', 'rememberComputers', 'sessionStorage', source)(
    api, (error) => error.message, () => 'Desk', () => true, () => [{ gatewayId: 'g' }], () => {},
    { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) });
  await add({
    code: 'c', address: 'https://studio.example', name: 'Studio', navigate: () => {}, alive: () => true,
    stage: ({ title, buttons, waiting }) => { titles.push(title); return waiting ? new Promise(() => {}) : Promise.resolve(buttons[0][0]); },
  });
  return [titles.at(-1), store.size];
}

assert.deepEqual(await shown(['waiting', null, 'joining', 'done']), ['Studio is added', 0]);
// Stopped on the desktop, or Home restarted: nothing was added.
assert.deepEqual(await shown(['waiting', '']), ['Studio was not added', 0]);
assert.deepEqual(await shown(['waiting', 'failed']), ['Studio was not added', 0]);
// A side chat opened first in a new chat: its parent is made once, on the chosen computer.
const chat = fs.readFileSync(new URL('../web-ui/src/mobile/mobile-chat-page-runtime.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const at = chat.indexOf('  async function ensureMobileSideParentSession() {');
const body = chat.slice(at, chat.indexOf('\n  }\n', at) + 4);
async function parent(computer, fails = false) {
  const made = [], window = { __pmMobileNewChatComputer: computer, history: { replaceState() {} }, location: {} };
  const create = async () => { made.push(window.__pmMobileNewChatComputer); if (fails) throw new Error('offline'); window.__pmMobileNewChatComputer = ''; };
  const run = new Function('window', 'createMobileChatSession', `let requestedSession = 'draft'; const MOBILE_CHAT_SESSION_ID = 'draft', __pmChat = { threads: {}, attachments: {} };
    const createMobileChatSessionId = () => 'mobile_1', getPendingAttachments = () => [], _rememberMobileLastChatSession = () => {}, invalidateMobileDrawerSessions = () => {}, updateMobileChatSessionHistory = async () => {}, _mobileHistoryForServer = (x) => x;
    ${body}\nreturn ensureMobileSideParentSession;`)(window, create);
  return [await run().catch((error) => error.message), made];
}
assert.deepEqual(await parent('studio'), ['mobile_1', ['studio']]);
assert.deepEqual(await parent(''), ['mobile_1', ['']]);
assert.deepEqual(await parent('studio', true), ['offline', ['studio']], 'it went on here instead');

// The project list of a new chat always belongs to the computer its row shows.
const cut = (from, to) => { const start = chat.indexOf(from); assert.ok(start >= 0, from); return chat.slice(start, chat.indexOf(to, start) + to.length); };
const picker = fs.readFileSync(new URL('../web-ui/src/mobile/mobile-native-picker.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pieces = [cut('  const chooseView = ', '\n  };\n'), cut('  const chooseViewOf = ', '\n  };\n'), cut('  const loadNativeProjectPickerOptions = ', '\n  };\n'), cut('  const stopGatewayTargetUpdates = ', '\n  });\n'),
  picker.slice(picker.indexOf('export function projectPickerOptions'), picker.indexOf('export function attachNativePicker')).replace('export ', '')].join('\n');
const views = [{ gatewayId: 'home', name: 'Dell' }, { gatewayId: 'home#pc', name: 'Studio' }, { gatewayId: 'home#lap', name: 'Laptop' }];
const picks = new Function('views', `let targetView = 'home', targetProjectId = '', targetProjectLabel = '', nativeProjectPickerOptions = [], pendingGatewayId = 'home', changed;
  const none = () => {}, mobilePageDisposed = false, nativeTargetPicker = null, nativeProjectPicker = null, requestedSession = 'draft', MOBILE_CHAT_SESSION_ID = 'draft';
  const chatTargetOf = (id) => ({ gatewayId: 'home', computer: id.split('#')[1] || '' }), pickView = (id) => { targetView = id; return 'home'; };
  const setAgentChoice = none, setActiveGatewayId = none, setMobileActiveGatewayTarget = none, syncHarnessComputer = none, rememberChatContext = none, renderChatTargetChip = none, renderChatProjectChip = none;
  const loadGatewayViews = () => views, newChatView = () => 'home', gatewayDisplayName = (view) => view?.name || '', onGatewayCatalogChanged = (run) => { changed = run; };
  const mobileGatewayFetch = async () => ({ projects: [{ id: 'web', name: 'Website' }, { id: 'neon', name: 'Neon', place: { computer: 'pc', name: 'Studio' } }] });
  ${pieces}
  const settled = () => new Promise((done) => setTimeout(done, 5));
  return { chooseView, chooseViewOf, load: loadNativeProjectPickerOptions, settled, changed: () => changed(), pickProject: (id) => { targetProjectId = id; }, now: () => [targetView, targetProjectId, nativeProjectPickerOptions.slice(2).map((option) => option.label)] };`)(views);
await picks.load();
assert.deepEqual(picks.now(), ['home', '', ['Website']]);
picks.chooseView('home#lap'); await picks.settled();
assert.deepEqual(picks.now(), ['home#lap', '', ['No projects on Laptop yet']]);
// A project made on another computer brings its computer along; one on a computer the phone does not know yet is not chosen.
assert.equal(picks.chooseViewOf({ place: { computer: 'pc' } }), true); picks.pickProject('neon'); await picks.settled();
assert.deepEqual(picks.now(), ['home#pc', 'neon', ['Neon']]);
assert.equal(picks.chooseViewOf({ place: { computer: 'new' } }), false);
// Its computer is removed while the new chat is open: neither it nor its project stays.
views.splice(1, 1); picks.changed(); await picks.settled();
assert.deepEqual(picks.now(), ['home', '', ['Website']]);
console.log('PASS adding a computer from the phone tells added, refused and stopped apart');
