// Move a project to another computer, or back: from where to where, what stays
// behind, then how it goes. The gateway does the move, so the sheet may be closed.
import { buttonHtml, esc, icon, listHtml, openStepSheet, rowHtml } from '../components/step-sheet.js';

const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
const plain = (error) => String(error?.message || error || 'It did not work.').replace(/^API \d+: /, '');
const MAIN = 'main';

let known = { at: 0, some: false };
/** Whether there is another computer to move to. Kept for a minute, so a menu opens at once. */
export async function hasOtherComputers(request) {
  if (Date.now() - known.at > 60_000) {
    const data = await request('/api/computers').catch(() => null);
    known = { at: Date.now(), some: Boolean(data?.computers?.length) };
  }
  return known.some;
}

/** What stays behind, one line each. The names are there for who wants them. */
function staying(stays, folder) {
  const names = (group) => `${group.names.join(', ')}${group.count > group.names.length ? ` and ${group.count - group.names.length} more` : ''}`;
  const line = (group, text, sub = '') => (group.count ? `<details><summary>${esc(text)}</summary><small>${sub ? `${esc(sub)} ` : ''}${esc(names(group))}</small></details>` : '');
  return [
    line(stays.secret, `${plural(stays.secret.count, 'file')} that may hold passwords or keys`, 'Put them there yourself:'),
    line(stays.made, 'Installed packages and build output', 'Install them again there:'),
    line(stays.folders, `${plural(stays.folders.count, 'other Git working folder')}`, 'Their branches go along. What is not committed in them does not:'),
    line(stays.rest, plural(stays.rest.count, 'other item')),
    folder ? `<p>An older copy of the project<small>${esc(folder)}</small></p>` : '',
  ].join('');
}

/** `project` is as the gateway lists it. `target` is a computer already chosen. */
export function openMoveProjectSheet({ project, request, hereName = 'This computer', target = '', onMoved, onAddComputer }) {
  const sheet = openStepSheet({ onClose: () => { if (moved) onMoved?.(); } });
  const { el } = sheet;
  const ask = async (path, body) => {
    const answer = await request(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 180_000 } : undefined);
    if (answer?.error) throw new Error(answer.error);
    return answer;
  };
  const from = project.place?.computer || MAIN;
  let computers = [];
  let to = target;
  let folder = '';
  let plan = null;
  /** Where the project was when what goes was shown. */
  let source = null;
  let plans = 0;
  let moved = false;
  const nameOf = (id) => (id === MAIN ? hereName : computers.find((item) => item.id === id)?.name || project.place?.name || 'Another computer');
  const route = () => `<div class="step-route"><div><span class="step-tile">${icon('computer')}</span><b>${esc(nameOf(from))}</b></div>${icon('to')}<div><span class="step-tile">${icon('computer')}</span><b>${esc(nameOf(to))}</b></div></div>`;
  const failed = (text, again) => sheet.show({ title: 'Not moved', body: `${to ? route() : ''}<p class="step-facts" role="alert">${esc(text)}</p>`, foot: `<div class="step-actions">${buttonHtml('Close', { 'step-close': '' })}${again ? buttonHtml('Try again', { move: 'again' }, 'primary') : ''}</div>` });

  function choose() {
    plans += 1;
    const places = [{ id: MAIN, name: hereName, online: true }, ...computers].filter((item) => item.id !== from);
    const why = (item) => (item.paused ? 'Turned off' : !item.online ? 'Offline' : item.id !== MAIN && !item.chats ? 'Your chats may not work there yet' : '');
    if (!places.length) {
      sheet.show({ title: `Move ${project.name}`, body: '<p class="step-facts">Add another computer first.</p>', foot: `<div class="step-actions">${buttonHtml('Add a computer', { move: 'add' }, 'primary')}</div>` });
      return;
    }
    const open = places.filter((item) => !why(item));
    if (places.length === 1 && open.length) { to = open[0].id; void look(); return; }
    sheet.show({ title: `Move ${project.name} to`, body: listHtml(places.map((item) => rowHtml({ icon: 'computer', title: item.name, sub: why(item), disabled: Boolean(why(item)), go: { to: item.id } }))) });
  }

  async function look() {
    const mine = ++plans;
    const several = [MAIN, ...computers.map((item) => item.id)].filter((id) => id !== from).length > 1;
    const step = (facts, foot) => sheet.show({ title: `Move ${project.name}`, back: several ? choose : null, body: `${route()}${facts}`, foot });
    step('<div class="step-wait"><i></i><small>Looking at its files</small></div>');
    try { ({ plan } = await ask('/api/computers/moves/plan', { projectId: project.id, computer: to, folder })); } catch (error) { if (mine === plans && sheet.open) failed(plain(error), true); return; }
    if (mine !== plans || !sheet.open) return;
    source = plan.source;
    if ((source.computer || MAIN) !== from) { failed(`${project.name} is on another computer now. Close this and open it again.`, false); return; }
    step(`<div class="step-facts"><h3>Goes along</h3>
        <p>${plural(plan.files, 'file')}, ${size(plan.bytes)}${plan.git ? '<small>With the Git history and unfinished changes</small>' : ''}</p>
        ${plan.chats ? `<p>${plural(plan.chats, 'chat')}${plan.readOnlyChats ? `<small>${plan.readOnlyChats === plan.chats ? 'They are' : `${plan.readOnlyChats} of them are`} from other agents, such as Codex. You can read those there, not continue them.</small>` : ''}</p>` : ''}
        <h3>Stays on ${esc(nameOf(from))}</h3>${staying(plan.stays, plan.from)}</div>`,
      `<div class="step-actions">${buttonHtml('Cancel', { 'step-close': '' })}${buttonHtml(`Move to ${nameOf(to)}`, { move: 'start' }, 'primary')}</div>`);
  }

  async function start(keep) {
    waiting({ step: 'Starting' });
    try { follow((await ask('/api/computers/moves', { projectId: project.id, computer: to, folder, source, ...(keep ? { keep } : {}) })).move); } catch (error) { if (sheet.open) failed(plain(error), true); }
  }
  function waiting(move) {
    const line = el.querySelector('[data-move-step]');
    if (line) { line.textContent = move.step; return; }
    sheet.show({ title: `Moving ${project.name}`, body: `${route()}<div class="step-wait" role="status"><i></i><span data-move-step>${esc(move.step)}</span><small>You can close this. The move goes on.</small></div>` });
  }
  function follow(move) {
    if (!sheet.open) return;
    to = move?.computer || to;
    source ||= move?.source;
    if (move?.state === 'running') {
      waiting(move);
      setTimeout(() => {
        if (!sheet.open) return;
        ask(`/api/computers/moves/${encodeURIComponent(project.id)}`).then(({ move: now }) => (now ? follow(now) : failed('Prometheus restarted during the move, so it is not known here how it ended. Nothing was lost. Close this and look where the project is.', false)), () => follow(move));
      }, 1000);
      return;
    }
    if (move.state === 'conflict' && move.canChoose) {
      sheet.show({
        title: 'Changed on both', body: `<p class="step-facts">Which version do you want to go on with? The other one is kept.</p>${listHtml([['from', from], ['to', to]].map(([keep, id]) => rowHtml({ icon: 'computer', title: `The one on ${nameOf(id)}`, go: { keep } })))}
          <details class="step-facts"><summary>What differs</summary><small>${esc(move.differs || '')}</small></details>`,
      });
      return;
    }
    if (move.state !== 'done') {
      failed(move.error || 'It did not work.', move.code !== 'exists');
      if (move.code === 'exists') askFolder(move.error);
      return;
    }
    moved = true;
    const { done } = move;
    sheet.show({
      title: `${project.name} is on ${nameOf(to)}`,
      body: `${listHtml([rowHtml({ icon: 'folder', title: done.folder.split(/[\\/]/).filter(Boolean).pop(), sub: done.folder })])}
        <div class="step-facts"><h3>Stayed on ${esc(nameOf(from))}</h3>${staying(done, done.from)}
        ${done.detached.length ? `<h3>Look at this</h3><p>Some other working folders are off their branch now<small>${esc(done.detached.join(', '))}</small></p>` : ''}
        ${done.kept ? `<p>What was in its folder before is kept<small>${esc(done.kept)}</small></p>` : ''}</div>`,
      foot: `<div class="step-actions">${buttonHtml('Done', { 'step-close': '' }, 'primary')}</div>`,
    });
  }
  /** Its usual folder there holds something else. */
  function askFolder(text) {
    sheet.show({
      title: 'Choose another folder', back: choose, focus: 'input',
      body: `<p class="step-facts" role="alert">${esc(text)}</p><label class="step-label" for="step-move-folder">Folder on ${esc(nameOf(to))}</label><input id="step-move-folder" class="step-input" data-move-folder autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(`${plan?.folder || `~/prometheus-projects/${project.name}`} 2`)}">`,
      foot: `<div class="step-actions">${buttonHtml('Move there', { move: 'start' }, 'primary')}</div>`,
    });
  }

  el.addEventListener('click', (event) => {
    const { move, to: id, keep } = event.target.closest('button')?.dataset || {};
    if (id) { to = id; void look(); }
    else if (keep) void start(keep);
    else if (move === 'add') { sheet.close(); onAddComputer?.(); }
    else if (move === 'again') { if (to) void look(); else void begin(); }
    else if (move === 'start') { folder = el.querySelector('[data-move-folder]')?.value.trim() || folder; void start(); }
  });

  async function begin() {
    sheet.show({ title: `Move ${project.name}`, body: '<div class="step-wait"><i></i></div>' });
    try {
      const [data, running] = await Promise.all([ask('/api/computers'), ask(`/api/computers/moves/${encodeURIComponent(project.id)}`)]);
      if (!sheet.open) return;
      computers = data.computers || [];
      if (running.move?.state === 'running') follow(running.move);
      else if (to) void look();
      else choose();
    } catch (error) { if (sheet.open) failed(plain(error), true); }
  }
  void begin();
  return sheet;
}
