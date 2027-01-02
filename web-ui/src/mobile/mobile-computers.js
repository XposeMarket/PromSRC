import { detailHtml } from '../features/computers/computer-detail.js';
import { computerIcon, refreshIcons } from '../features/computers/identity.js';
// The phone's Computers page: this Prometheus, the computers that work for it, and
// other ones this phone is paired with. Each is a row, and has a page of its own.
// A phone paired with two computers can put one to work for the other: it reads that
// computer's key, gives it to this Home, and hands Home's answer back.
import { api } from '../api.js';
import { hasOtherComputers, openMoveProjectSheet } from '../chat/move-project-sheet.js';
import { buttonHtml as button, iconButtonHtml as iconButton, listHtml as list, rowHtml as row } from '../components/step-sheet.js';
import { act, ago, esc, head, mountComputers, note, systemName } from '../features/computers/computers-view.js';
import {
  forgetGateway, gatewayDisplayName, gatewayFetchJson, gatewayStatusLabel, getGatewayDeviceId, isCurrentGateway, loadGatewayCatalog, loadGatewayViews, probeGateway, rememberComputers, setGatewayNickname,
} from './mobile-gateway-catalog.js';
import { openPcRename } from './mobile-pc-rename.js';

const tones = { online: 'on', suspect: 'warn', revoked: 'warn' };
const toneOf = (entry) => tones[entry.status] || 'off';
const PAIRED = 'paired:';
const seen = (at) => ago(Number(at || 0));

/** The title of the page. The back button is in the header of the app. */
const top = (title, buttons = '') => `<div class="pm-title-row"><h1 class="pm-title">${esc(title)}</h1>${buttons}</div>`;

/** What this phone knows about a Prometheus it is paired with. */
function pairedPage(entry, state) {
  const id = entry.gatewayId;
  const name = gatewayDisplayName(entry);
  const device = getGatewayDeviceId(id);
  return `${top(name, iconButton('edit', `Rename ${name}`, act('rename', { id })))}
    ${detailHtml(state)}
    ${list([
      row({ icon: computerIcon(id), title: gatewayStatusLabel(entry.status), titleTone: toneOf(entry), sub: `Last contact ${seen(entry.lastContactAt)}`, end: button('Check', act('probe', { id })) }),
      row({ title: 'Address', sub: entry.origin }),
      row({ title: 'Version', sub: [systemName(entry.platform), entry.version, entry.workspaceName].filter(Boolean).join(' · ') || 'Not known' }),
      device && row({ title: 'Name of this phone there', sub: device }),
    ])}
    ${entry.lastError ? note(entry.lastError, true) : ''}
    <div style="margin-top:24px">${list([
      row({ title: 'Pair again', sub: 'With a new code, when it does not connect', go: act('repair') }),
      row({ title: `Forget ${name}`, danger: true, go: act('forget', { id }) }),
    ])}</div>`;
}

/** Other computers this phone is paired with, and whether each could work for this Home. */
async function readOthers() {
  const others = loadGatewayCatalog().filter((entry) => !isCurrentGateway(entry));
  return Promise.all(others.map(async (entry) => {
    const id = entry.gatewayId;
    try { return { id, self: (await gatewayFetchJson(entry, '/api/computers/self', { allowProbe: true })).self }; } catch { return { id }; }
  }));
}

/** `scan` opens the camera for a pairing code, `type` the page to type one. */
export function mountMobileComputers(root, { scan: scanCode, type }) {
  const toast = (text, bad) => window.pmToast?.(text, bad ? 'error' : 'info');
  let others = [];
  const link = async ({ id }) => {
    const entry = loadGatewayCatalog().find((item) => item.gatewayId === id);
    if (!entry) throw new Error('This phone is no longer paired with that computer.');
    const post = (path, body, timeoutMs = 20000) => gatewayFetchJson(entry, path, { method: 'POST', body: JSON.stringify(body), allowProbe: true, timeoutMs });
    const { deviceKey } = await post('/api/computers/self/prepare', {});
    const invite = await api('/api/computers/link', { method: 'POST', body: JSON.stringify({ deviceKey, name: gatewayDisplayName(entry) }) });
    const { self } = await post('/api/computers/self/join', { ...invite, name: gatewayDisplayName(entry) }, 150000);
    toast(self?.warning || `${gatewayDisplayName(entry)} is added. Choose it when you start a chat.`, Boolean(self?.warning));
    await scan();
  };
  const restart = async ({ id }) => {
    const { self } = await gatewayFetchJson(id, '/api/computers/self/start', { method: 'POST', body: '{}', allowProbe: true, timeoutMs: 90000 });
    if (self?.warning) toast(self.warning, true);
    await scan();
  };
  // The editor is its own window: this page is drawn again while someone types.
  let closeEditor = null;
  let editing = '';
  const rename = ({ id }) => {
    if (closeEditor) return;
    editing = id;
    closeEditor = openPcRename({
      name: gatewayDisplayName(loadGatewayCatalog().find((entry) => entry.gatewayId === id)),
      save: (value) => { setGatewayNickname(editing, value); void page.refresh(); },
      closed: () => { root.querySelector('[data-computers-action="rename"]')?.focus({ preventScroll: true }); closeEditor = null; editing = ''; },
    });
  };
  const probe = async ({ id }) => {
    const now = await probeGateway(id);
    if (now?.status !== 'online') throw new Error(now?.lastError || `${gatewayDisplayName(now) || 'It'} is ${gatewayStatusLabel(now?.status)}.`);
    toast(`${gatewayDisplayName(now)} is connected.`);
  };
  const forget = ({ id }) => { if (window.confirm('Forget it on this phone? Nothing on that computer is deleted.')) forgetGateway(id); };

  const extra = (state) => {
    const { data } = state;
    // One that works for another Prometheus is listed there, not a second time here.
    const elsewhere = new Set(loadGatewayViews().filter((view) => view.uses.length).map((view) => view.gatewayId));
    const entries = loadGatewayCatalog();
    const here = entries.find(isCurrentGateway);
    const apart = entries.filter((entry) => entry !== here && !elsewhere.has(entry.gatewayId));
    const line = (entry, sub, end) => row({ icon: computerIcon(entry.gatewayId), title: gatewayDisplayName(entry), tone: toneOf(entry), sub, go: act('open', { page: PAIRED + entry.gatewayId }), end });
    // Adding one here makes it a computer of this Prometheus. Before that it is one of its own.
    const offer = (entry) => {
      const { self } = others.find((item) => item.id === entry.gatewayId) || {};
      if (!data?.enabled || !self) return '';
      return self.joined ? (self.running ? '' : button('Start', act('restart', { id: entry.gatewayId }))) : button('Add here', act('link', { id: entry.gatewayId }));
    };
    return {
      top, plain: true, scope: here?.gatewayId,
      target: (key) => {
        const paired = key.startsWith(PAIRED);
        const id = paired ? key.slice(PAIRED.length) : others.find(item => item.self?.deviceId === key)?.id;
        const entry = entries.find(item => item.gatewayId === id);
        if (!entry) return {};
        const direct = (path, options) => gatewayFetchJson(entry, path, options);
        return paired ? { scope: id, id: 'home', name: gatewayDisplayName(entry), request: direct, direct }
          : { name: here ? gatewayDisplayName(here) : 'Home', peer: gatewayDisplayName(entry), direct };
      },
      actions: { link, restart, rename, probe, forget, repair: scanCode, scan: scanCode, 'type-code': type },
      type: button('Type its code', act('type-code')),
      scan: button('Scan its code', act('scan'), 'primary'),
      home: here ? line(here, `${gatewayStatusLabel(here.status)} · keeps your chats`) : undefined,
      after: apart.length ? head(here ? 'Separate Prometheus' : 'Paired with this phone') + list(apart.map((entry) => line(entry, gatewayStatusLabel(entry.status), offer(entry)))) : '',
      page: (wanted) => { const entry = String(wanted || '').startsWith(PAIRED) && entries.find((item) => item.gatewayId === wanted.slice(PAIRED.length)); return entry ? pairedPage(entry, state) : ''; },
      move: (project) => openMoveProjectSheet({ project, request: api, hereName: gatewayDisplayName(here) || 'This computer', onMoved: () => page.refresh() }),
    };
  };
  const page = mountComputers(root, {
    toast, extra,
    // The new-chat and chat list pickers read what was last known.
    request: async (path, options) => {
      const answer = await api(path, options);
      const here = path === '/api/computers' && !options && loadGatewayCatalog().find(isCurrentGateway);
      if (here) rememberComputers(here.gatewayId, answer.computers);
      return answer;
    },
  });
  const scan = async () => {
    others = await readOthers();
    await Promise.all(others.filter(item => item.self).map(item => refreshIcons(item.id, path => gatewayFetchJson(item.id, path))));
    await page.refresh();
  };
  const rescan = () => scan().catch(() => { /* the list above still works without them */ });
  void rescan();
  return {
    ...page, rescan,
    /** The same computer can get another id while its name is being changed. */
    renamed: (from, to) => { if (from.includes(editing)) editing = to; if (from.some((id) => page.state.page === PAIRED + id)) page.state.page = PAIRED + to; },
    stop: () => { closeEditor?.(); page.stop(); },
  };
}

export { hasOtherComputers };
