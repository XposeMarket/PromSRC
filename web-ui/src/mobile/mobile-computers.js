// Computers on the phone's Gateway Connections page. A phone paired with two
// computers can put one to work for the other: it reads that computer's key,
// gives it to this Home, and hands Home's answer back.
import { api } from '../api.js';
import { buttonHtml, escapeText as esc, mountComputers } from '../features/computers/computers-view.js';
import { gatewayDisplayName, gatewayFetchJson, isCurrentGateway, loadGatewayCatalog, rememberComputers } from './mobile-gateway-catalog.js';

const row = ({ name, status, lines = [], buttons = [], children = [], small = false }) => `
  <article class="pm-gateway-card pm-computer${small ? ' is-small' : ''} ${status?.tone === 'on' ? 'is-online' : status?.tone === 'warn' ? 'is-suspect' : status ? 'is-offline' : ''}">
    <div class="pm-gateway-card-head"><div class="pm-gateway-card-title-wrap">${status ? '<span class="pm-gateway-status-dot" aria-hidden="true"></span>' : ''}
      <div><h2>${esc(name)}</h2>${lines.filter(Boolean).map((line) => `<p>${esc(line)}</p>`).join('')}</div></div>
      ${status ? `<span class="pm-gateway-status-label">${esc(status.text)}</span>` : ''}</div>
    ${children.join('')}
    ${buttons.length ? `<div class="pm-gateway-card-actions">${buttons.join('')}</div>` : ''}
  </article>`;

const kit = {
  section: (title, body, action = '') => `<section>${title ? `<div class="pm-gateway-section-head"><h2>${esc(title)}</h2>${action}</div>` : ''}<div class="pm-gateway-list">${body}</div></section>`,
  row,
  button: (label, action, details, kind = '') => buttonHtml(`pm-btn ghost${kind === 'danger' ? ' danger' : ''}`, label, action, details),
  field: ({ id, label, value, hint }) => `<div class="pm-computer-note"><input class="pm-input" data-computers-note="${esc(id)}" value="${esc(value)}" maxlength="300" aria-label="${esc(label)}" placeholder="${esc(label)}"><p>${esc(hint)}</p>
    <div class="pm-gateway-card-actions">${buttonHtml('pm-btn ghost', 'Save', 'save-note', { id })}${buttonHtml('pm-btn ghost', 'Cancel', 'close-note')}</div></div>`,
  pair: () => `<article class="pm-gateway-card pm-computer is-small"><div class="pm-computer-pair" data-computers-note="add">
    <input class="pm-input" data-pair-code maxlength="2000" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Pairing link or code" placeholder="Pairing link or code">
    <input class="pm-input" data-pair-address type="url" maxlength="300" autocomplete="off" spellcheck="false" aria-label="Gateway address, for a code" placeholder="Gateway address, only for a code">
    <div class="pm-gateway-card-actions">${buttonHtml('pm-btn ghost', 'Add', 'pair')}</div></div></article>`,
  note: (text) => `<div class="pm-gateway-empty">${esc(text)}</div>`,
  code: (label, text) => row({ name: label, lines: [text], buttons: [buttonHtml('pm-btn ghost', 'Copy', 'copy', { text })] }),
};

/** Other computers this phone is paired with, and whether each could work for this Home. */
async function readOthers() {
  const others = loadGatewayCatalog().filter((entry) => !isCurrentGateway(entry));
  return Promise.all(others.map(async (entry) => {
    const name = gatewayDisplayName(entry);
    try { return { id: entry.gatewayId, name, self: (await gatewayFetchJson(entry, '/api/computers/self', { allowProbe: true })).self }; } catch (error) {
      return { id: entry.gatewayId, name, problem: error?.status === 404 ? 'Update Prometheus on it first.' : 'It is not reachable from this phone right now.' };
    }
  }));
}

export function mountMobileComputers(root) {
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
  const page = mountComputers(root, {
    kit, toast,
    // The new-chat and chat list pickers read what was last known.
    request: async (path, options) => {
      const answer = await api(path, options);
      const here = path === '/api/computers' && !options && loadGatewayCatalog().find(isCurrentGateway);
      if (here) rememberComputers(here.gatewayId, answer.computers);
      return answer;
    },
    extra: ({ data }) => ({
      recent: 5, actions: { link, restart },
      canAdd: data?.enabled ? others.filter((other) => !other.self?.joined || !other.self.running).map((other) => row(other.self?.joined ? {
        name: other.name, lines: [`Set up to work for ${other.self.home.replace(/^https?:\/\//, '')}, but its program is not connected.`], buttons: [kit.button('Start', 'restart', { id: other.id })],
      } : {
        name: other.name, lines: [other.problem || 'Paired with this phone as a Prometheus of its own. Add it here to use both as one.'], buttons: other.problem ? [] : [kit.button('Add it here', 'link', { id: other.id })],
      })).join('') : '',
    }),
  });
  const scan = async () => { others = await readOthers(); await page.refresh(); };
  const rescan = () => scan().catch(() => { /* the list above still works without them */ });
  void rescan();
  return { ...page, rescan };
}
