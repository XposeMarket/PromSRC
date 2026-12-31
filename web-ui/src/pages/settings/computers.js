// Settings > Computers on the desktop.
import { api } from '../../api.js';
import { showToast } from '../../utils.js';
import { buttonHtml, escapeText as esc, mountComputers } from '../../features/computers/computers-view.js';

const row = ({ name, status, lines = [], code = '', buttons = [], children = [], small = false }) => `
  <div class="sk-row${small ? ' sk-row-sub' : ''}">
    <div class="sk-who"><div class="sk-copy"><div class="sk-name">${esc(name)}${status ? ` <span class="sk-pill" data-state="${status.tone}">${esc(status.text)}</span>` : ''}</div>
      ${lines.filter(Boolean).map((line) => `<div class="sk-desc">${esc(line)}</div>`).join('')}${code ? `<div class="sk-desc sk-mono" style="overflow-wrap:anywhere;user-select:text">${esc(code)}</div>` : ''}</div></div>
    ${buttons.length ? `<div class="sk-ctl">${buttons.join('')}</div>` : ''}
  </div>${children.join('')}`;

const kit = {
  section: (title, body, action = '') => `${title ? `<div class="sk-sec"><h2>${esc(title)}</h2>${action}</div>` : ''}<div class="sk-card"${title ? '' : ' style="margin-top:18px"'}>${body}</div>`,
  row,
  button: (label, action, details, kind = '') => buttonHtml(`sk-btn ${kind === 'danger' ? 'danger' : kind === 'primary' ? '' : 'ghost'}`.trim(), label, action, details),
  field: ({ id, label, value, hint }) => `<div class="sk-row sk-row-sub"><div class="sk-who" style="flex:1"><div class="sk-copy" style="flex:1"><input class="sk-input" style="width:100%;box-sizing:border-box" data-computers-note="${esc(id)}" value="${esc(value)}" maxlength="300" aria-label="${esc(label)}" placeholder="${esc(label)}"><div class="sk-desc">${esc(hint)}</div></div></div>
    <div class="sk-ctl">${buttonHtml('sk-btn ghost', 'Cancel', 'close-note')}${buttonHtml('sk-btn', 'Save', 'save-note', { id })}</div></div>`,
  pair: () => `<div class="sk-row sk-row-sub" data-computers-note="add"><div class="sk-who" style="flex:1"><div class="sk-copy" style="flex:1;display:grid;gap:8px">
    <input class="sk-input" style="width:100%;box-sizing:border-box" data-pair-code maxlength="2000" autocomplete="off" spellcheck="false" aria-label="Pairing link or code" placeholder="Pairing link, or code such as PAIR-7K2M-9QXD">
    <input class="sk-input" style="width:100%;box-sizing:border-box" data-pair-address maxlength="300" autocomplete="off" spellcheck="false" aria-label="Gateway address, for a code" placeholder="Gateway address, only for a code"></div></div>
    <div class="sk-ctl">${buttonHtml('sk-btn', 'Add', 'pair')}</div></div>`,
  note: (text) => `<div class="sk-note">${esc(text)}</div>`,
  code: (label, text) => row({ name: label, code: text, buttons: [buttonHtml('sk-btn ghost', 'Copy', 'copy', { text })] }),
};

let page = null;
export function loadComputersPanel() {
  const root = document.getElementById('settings-computers-root');
  if (!root) return;
  if (page) { void page.refresh(); return; }
  page = mountComputers(root, {
    kit, request: api, toast: (text, bad) => showToast?.(text, '', bad ? 'error' : 'info'), sessionId: window.currentSessionId || '',
    visible: () => window.settingsTab === 'computers' && root.offsetParent !== null,
  });
}
