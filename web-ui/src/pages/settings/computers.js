// Settings > Computers on the desktop.
import { api } from '../../api.js';
import { showToast } from '../../utils.js';
import { buttonHtml, escapeText as esc, mountComputers } from '../../features/computers/computers-view.js';

const row = ({ name, status, lines = [], buttons = [], children = [], small = false }) => `
  <div class="sk-row${small ? ' sk-row-sub' : ''}">
    <div class="sk-who"><div class="sk-copy"><div class="sk-name">${esc(name)}${status ? ` <span class="sk-pill" data-state="${status.tone}">${esc(status.text)}</span>` : ''}</div>
      ${lines.filter(Boolean).map((line) => `<div class="sk-desc">${esc(line)}</div>`).join('')}</div></div>
    ${buttons.length ? `<div class="sk-ctl">${buttons.join('')}</div>` : ''}
  </div>${children.join('')}`;

const kit = {
  section: (title, body, action = '') => `${title ? `<div class="sk-sec"><h2>${esc(title)}</h2>${action}</div>` : ''}<div class="sk-card"${title ? '' : ' style="margin-top:18px"'}>${body}</div>`,
  row,
  button: (label, action, details, kind = '') => buttonHtml(`sk-btn ${kind === 'danger' ? 'danger' : kind === 'primary' ? '' : 'ghost'}`.trim(), label, action, details),
  note: (text) => `<div class="sk-note">${esc(text)}</div>`,
  code: (label, text) => row({ name: label, lines: [], buttons: [buttonHtml('sk-btn ghost', 'Copy', 'copy', { text })] }).replace('</div></div></div>', `</div><code class="sk-desc sk-mono" style="overflow-wrap:anywhere;user-select:text">${esc(text)}</code></div></div>`),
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
