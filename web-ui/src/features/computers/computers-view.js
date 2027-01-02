import { computerIcon, rememberIcons } from './identity.js';
import { readDetail, detailHtml } from './computer-detail.js';
// Computers that do work for this Prometheus. One view for desktop Settings and the
// phone's Computers page: a row for each computer, and a page for the one you open.
import { buttonHtml as button, esc as escaped, iconButtonHtml as iconButton, listHtml as list, rowHtml as row, switchHtml as toggle } from '../../components/step-sheet.js';
import { shortProjectPath } from '../../components/project-rail-card.js';
import { api } from '../../api.js';

const STATES = {
  awaiting_approval: 'Waiting for your approval', waiting: 'Waiting for its turn', copying: 'Copying files', sending: 'Starting', running: 'Running', returning: 'Bringing files back',
  stopping: 'Stopping', disconnected: 'Connection lost', unknown: 'Ending not known',
};
const RESULTS = { succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped', interrupted: 'Interrupted', timed_out: 'Reached its time limit', refused: 'Did not run', 'not run': 'Did not run', unknown: 'Ending not known' };


/** What went wrong, without the number of the answer. */
export const plainError = (error, otherwise = 'It did not work.') => String(error?.message || otherwise).replace(/^API \d+: /, '');

export function ago(at, now = Date.now()) {
  if (!at) return 'never';
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

export const esc = escaped;
/** The name people know a system by. */
export const systemName = (text) => String(text || '').replace(/^win32$/, 'Windows').replace(/^darwin$/, 'macOS').replace(/^Windows 10\.0\.(\d+).*/, (_, build) => (Number(build) >= 22000 ? 'Windows 11' : 'Windows 10'));

/** The data attributes of something to press. */
export const act = (action, details = {}) => ({ 'computers-action': action, ...details });
export const head = (title, buttons = '', back = false) => `<div class="step-head">${back ? iconButton('back', 'All computers', act('open', { page: '' })) : ''}<h2>${esc(title)}</h2>${buttons}</div>`;
export const note = (text, warn = false) => `<p class="step-note${warn ? ' is-warn' : ''}">${esc(text)}</p>`;

function statusOf(computer) {
  if (computer.blockedBy) return computer.outOfReach?.length ? { text: 'Connection lost', tone: 'warn' } : { text: 'Needs a check', tone: 'warn' };
  if (computer.paused) return { text: 'Turned off', tone: 'off' };
  if (!computer.online) return { text: `Offline · ${ago(computer.lastSeenAt)}`, tone: 'off' };
  return computer.running.length || computer.screen ? { text: 'Working', tone: 'on' } : { text: 'Ready', tone: 'on' };
}

/** What it is doing now. On the list of all computers each line also says which one. */
function busyRows(computer, named) {
  const say = (...parts) => [named && computer.name, ...parts].filter(Boolean).join(' · ');
  return [
    computer.screen && row({ title: 'Using the screen', sub: say(computer.screen.by, ago(computer.screen.since)), end: button('Stop', act('stop-screen', { id: computer.id })) }),
    ...computer.running.map((job) => row({ title: job.title, sub: say(STATES[job.state] || job.state, job.progress, job.project, job.by), end: button('Stop', act('stop', { id: job.id })) })),
    ...(computer.outOfReach || []).map((job) => row({ title: job.title, tone: 'warn', sub: say(job.stopping ? 'Stops when the connection is back' : 'May still be running'), end: job.stopping ? '' : button('Stop', act('stop', { id: job.id })) })),
    ...(computer.ports || []).map((item) => row({ title: `Port ${item.port} is open here`, sub: say(item.url), end: button('Close', act('close-port', { id: item.id })) })),
  ].filter(Boolean);
}

/** Stands for the form to add a computer, where `editing` names a computer otherwise. */
const ADD = 'add';

function addPage(state, extra, top) {
  const { invite } = state;
  if (invite) {
    const line = (label, text) => `<label class="step-label">${label}</label><div class="step-fields"><input class="step-input" readonly value="${esc(text)}" aria-label="${label}"></div><div class="step-actions">${button('Copy', act('copy', { text }))}</div>`;
    return `${top('Add a computer', '', true)}${note('Run one line on that computer. It works once, for 15 minutes. Approve only if both screens show the same code.')}
      <div style="margin-top:16px">${line('Windows, in PowerShell', invite.windows)}</div><div style="margin-top:16px">${line('Mac or Linux, in Terminal', invite.posix)}</div>`;
  }
  const how = `${top('Add a computer', '', true)}${note('On that computer, open Prometheus and go to Settings > Devices. It shows a code.')}`;
  // This Prometheus cannot use other computers now. The phone can still be paired with them.
  if (!state.data?.endpoint) return `${how}<div class="step-actions is-wide">${extra.type}${extra.scan}</div>`;
  return `${how}
    ${extra.scan ? `<div class="step-actions is-wide">${extra.scan}</div>` : ''}
    <div class="step-fields" data-computers-note="add" style="margin-top:16px">
      <input class="step-input" data-pair-code maxlength="2000" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Pairing link or code" placeholder="Pairing link or code">
      <input class="step-input" data-pair-address maxlength="300" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Gateway address, for a code" placeholder="Gateway address, only for a code">
      <div class="step-actions">${button('Add', act('pair'), extra.scan ? '' : 'primary')}</div></div>
    <div style="margin-top:24px">${list([row({ title: 'No Prometheus on it?', sub: 'Paste one line there instead', go: act('invite') })])}</div>`;
}

function computerPage(computer, state, top) {
  const { system, health } = computer;
  const { data } = state;
  const editing = state.editing === computer.id;
  const specs = [systemName(system.os), system.gpu.find((name) => /nvidia|geforce|radeon rx|apple m/i.test(name)) || system.gpu[0], `${system.memoryGb} GB memory`].filter(Boolean).join(' · ');
  const now = state.error || !computer.online || !health || Date.now() - health.at > 45000 ? '' : [ `${health.freeDiskGb} GB disk free`, health.battery ? `battery ${health.battery.percent}%${health.battery.charging ? '' : ', not plugged in'}` : '', health.locked ? 'screen locked' : ''].filter(Boolean).join(' · ');
  const busy = state.error ? [row({ title: 'Job status unavailable' })] : busyRows(computer);
  const workflows = data.workflows.filter((item) => item.computerId === computer.id);
  const past = data.jobs.filter((job) => job.computerId === computer.id && (job.state === 'finished' || job.state === 'unknown')).slice(0, 5);
  const section = (title, rows) => (rows.length ? head(title) + list(rows) : '');
  return [
    top(computer.name, '', true),
    detailHtml(state, computer),
    list([
      row({ title: statusOf(computer).text, titleTone: statusOf(computer).tone, sub: now, wrap: true, end: toggle(!computer.paused, `Use ${computer.name}`, act('pause', { id: computer.id, value: String(!computer.paused) })) }),
    computer.keepsProjects ? '' : note('It runs an older program that cannot keep projects. Remove it and add it again to update it.', true),
    computer.blockedBy && !computer.outOfReach?.length ? note(`It is not known how "${computer.blockedBy.command}" ended. Ask Prom to check it before more work runs there.`, true) : '',
      row({ title: 'Your chats may work there', sub: computer.chats ? '' : 'Each chat asks you first', end: toggle(computer.chats, `Your chats may work on ${computer.name}`, act('chats', { id: computer.id, value: String(!computer.chats) })) }),
      editing ? `<div class="step-row"><div class="step-main"><div class="step-copy"><input class="step-input" data-computers-note="${esc(computer.id)}" value="${esc(computer.note)}" maxlength="300" aria-label="What ${esc(computer.name)} is for" placeholder="e.g. games and recording"></div></div><div class="step-end">${button('Save', act('save-note', { id: computer.id }))}${iconButton('close', 'Cancel', act('close-note'))}</div></div>`
        : row({ title: 'What it is for', sub: computer.note || 'Prom reads this when it chooses a computer', end: iconButton('edit', `Change what ${computer.name} is for`, act('edit-note', { id: computer.id })) }),
    ]),
    note(specs),
    section('Working now', busy),
    section('Projects', (computer.lives || []).map((project) => row({ icon: 'folder', title: project.name, sub: shortProjectPath(project.folder), end: button('Move', act('move', { id: project.id, name: project.name, computer: computer.id })) }))),
    section('Runs without asking', workflows.map((item) => row({ title: item.who, sub: [item.project, item.commands.length ? item.commands.join('; ') : 'any command', `used ${item.uses} time${item.uses === 1 ? '' : 's'}`].join(' · '), end: button('Remove', act('remove-workflow', { id: item.id })) }))),
    section('Recent', past.map((job) => row({ title: job.title, tone: job.result === 'succeeded' ? 'on' : job.state === 'unknown' || job.result === 'failed' ? 'warn' : 'off', sub: [RESULTS[job.state === 'unknown' ? 'unknown' : job.result] || job.result, job.project, job.by, ago(job.at), job.result === 'not run' ? job.reason : ''].filter(Boolean).join(' · ') }))),
    `<div style="margin-top:24px">${list([row({ title: `Remove ${computer.name}`, danger: true, go: act('remove', { id: computer.id, name: computer.name }) })])}</div>`,
  ].join('');
}

/** `extra` is what only one surface shows: how a page is headed, the row of this computer, more rows and pages, and buttons to scan or type a code for pairing with the phone. `plain` has no menu of its own. */
export function renderComputers(state, extra = {}) {
  const { data, error, page } = state;
  const top = extra.top || head;
  const other = extra.page?.(page);
  if (other) return other;
  if (page === 'home') return top(data?.homeName || 'Home', '', true) + detailHtml(state);
  const home = extra.home || row({ icon: computerIcon(), title: data?.homeName || extra.name || 'This computer', sub: 'This computer', go: act('open', { page: 'home' }) });
  // A phone can always be paired with another one.
  const canAdd = data?.endpoint || extra.scan;
  const add = canAdd ? iconButton('plus', 'Add a computer', act('add')) : '';
  if (page === ADD && canAdd) return addPage(state, extra, top);
  if (!data) return top('Computers', add) + list([home]) + (error ? note(error, true) + `<div class="step-actions">${button('Try again', act('refresh'))}</div>` : note('Loading…')) + (extra.after || '');
  const computer = data.computers.find((item) => item.id === page);
  if (computer) return computerPage(computer, state, top);

  const pairings = (data.pairings || []).filter((item) => item.state !== 'done').map((item) => row({
    icon: 'computer', title: item.name, tone: item.state === 'failed' ? 'warn' : 'off', sub: item.state === 'failed' ? item.error : item.state === 'joining' ? 'Getting ready' : `Press Allow on it, in Settings > Devices`,
    end: button(item.state === 'failed' ? 'Dismiss' : 'Cancel', act('pair-cancel', { id: item.id })),
  }));
  const rows = data.computers.map((item) => row({
    icon: computerIcon(extra.scope, item.id), title: item.name, ...(({ text, tone }) => ({ sub: text, tone }))(statusOf(item)), go: act('open', { page: item.id }),
    end: toggle(!item.paused, `Use ${item.name}`, act('pause', { id: item.id, value: String(!item.paused) })),
  }));
  const busy = data.computers.flatMap((item) => busyRows(item, true));
  const buttons = [add, data.enabled && !extra.plain && `${iconButton('more', 'More', act('menu'))}${state.menu ? `<div class="step-menu" role="menu"><button type="button" role="menuitem" data-computers-action="disable">Turn off other computers</button></div>` : ''}`].filter(Boolean).join('');
  return [
    top('Computers', buttons),
    list([home, ...rows, ...pairings, extra.waiting, !data.enabled && row({ title: 'Use other computers', sub: data.endpoint ? 'Start chats and projects on them from here' : 'Turn on "Pair from anywhere" first', end: toggle(false, 'Use other computers', act('enable'), !data.endpoint) })]),
    error ? note(`${error} This is what was last known.`, true) : '', data.problem ? note(data.problem, true) : '',
    busy.length ? head('Working now') + list(busy) : '',
    data.self?.joined ? head('Works for another Prometheus') + list([
      row({ icon: 'computer', title: data.self.home.replace(/^https?:\/\//, ''), tone: data.self.running ? 'on' : 'off', sub: data.self.running ? 'Connected. You can still start and continue chats here.' : 'Not connected', end: !(data.self.running && data.self.background) ? button(data.self.running ? 'Start at sign-in' : 'Start', act('start')) : '' }),
      row({ title: 'Stop working for it', danger: true, go: act('leave') }),
    ]) : '',
    extra.after || '',
    data.enabled && extra.plain ? '<button type="button" class="step-quiet" data-computers-action="disable">Turn off other computers</button>' : '',
  ].join('');
}

const NOTE = '[data-computers-note]';
/** Brings `old` up to date around the field someone types in, which stays the same element with its text and keyboard. */
function redrawAround(field, old, next) {
  if (old === field) return;
  const held = [...old.childNodes].find((node) => node.contains(field));
  const nodes = [...next.childNodes];
  const at = nodes.findIndex((node) => node.matches?.(NOTE) || node.querySelector?.(NOTE));
  for (const node of [...old.childNodes]) if (node !== held) node.remove();
  held.before(...nodes.slice(0, at));
  held.after(...nodes.slice(at + 1));
  if (held !== field) held.className = nodes[at].className;
  redrawAround(field, held, nodes[at]);
}

/**
 * Keeps a page current and handles its buttons. `request(path, options)` talks to
 * this gateway. Returns { refresh, back, stop }.
 */
export function mountComputers(root, { request, toast, confirm = (text) => window.confirm(text), extra = () => ({}), visible = () => root.isConnected, sessionId = '' }) {
  const state = { data: null, error: '', invite: null, editing: '', page: '', menu: false };
  root.classList.add('step-page');
  let shown = '';
  let stopped = false;
  let busy = false;
  // Replacing a button between press and release would lose the tap.
  let pressed = false;
  const onPress = () => { pressed = true; };
  const onRelease = () => { pressed = false; };
  let open = null;
  /** Home still takes this code: not expired, not used, and Home did not start again since. */
  const usable = (invite) => Boolean(invite) && state.data?.invites?.includes(invite.id) === true;
  /** What a button is for. A switch keeps its name when it turns over. */
  const named = (button) => JSON.stringify({ ...button.dataset, value: undefined });
  const draw = () => {
    if (state.invite && !usable(state.invite)) state.invite = null;
    if (state.editing !== ADD && !state.data?.computers?.some((computer) => computer.id === state.editing)) state.editing = '';
    // The one that was open is gone.
    if (state.page && state.page !== 'home' && state.page !== ADD && !state.data?.computers?.some((computer) => computer.id === state.page) && !extra(state).page?.(state.page)) state.page = '';
    const html = renderComputers(state, extra(state));
    // Redrawing an unchanged page would drop keyboard focus and text selection.
    if (html === shown || pressed) return;
    const field = root.querySelector(NOTE);
    if (field && field.dataset.computersNote === state.editing) {
      shown = html;
      const next = document.createElement('div');
      next.innerHTML = html;
      redrawAround(field, root, next);
      return;
    }
    const focused = root.contains(document.activeElement) ? named(document.activeElement) : '';
    const switches = new Map([...root.querySelectorAll('.step-switch')].map((el) => [named(el), el.ariaChecked]));
    shown = html;
    root.innerHTML = html;
    // Start a changed switch at its previous position. The stylesheet owns motion and reduced motion.
    for (const el of root.querySelectorAll('.step-switch')) {
      const previous = switches.get(named(el));
      const current = el.ariaChecked;
      if (previous == null || previous === current) continue;
      el.ariaChecked = previous;
      void el.offsetWidth;
      el.ariaChecked = current;
    }
    if (state.editing) {
      const field = root.querySelector(NOTE);
      const input = field?.querySelector('input') || field;
      // Where a code can be scanned, the keyboard would only be in the way.
      if (state.editing === ADD && root.querySelector('[data-computers-action="scan"]')) return;
      input?.focus({ preventScroll: true });
      input?.setSelectionRange?.(input.value.length, input.value.length);
      return;
    }
    // Back to where the field was opened from.
    if (field) { [...root.querySelectorAll('[data-computers-action="edit-note"]')].find((button) => button.dataset.id === field.dataset.computersNote)?.focus({ preventScroll: true }); return; }
    if (focused) ([...root.querySelectorAll('button')].find((button) => named(button) === focused) || root.querySelector('button'))?.focus({ preventScroll: true });
  };
  let revision = 0;
  const refresh = async () => {
    const token = ++revision;
    try {
      const data = await request('/api/computers');
      if (stopped || token !== revision) return;
      state.data = data;
      rememberIcons(extra(state).scope || '', data);
      state.error = '';
    } catch (error) { if (stopped || token !== revision) return; state.detail = null; state.error = /^API 404/.test(error?.message) ? 'This Prometheus is too old for that. Update it first.' : plainError(error, 'Could not read your computers.'); }
    if (stopped || token !== revision) return;
    const { page, data } = state;
    if (page && page !== ADD) {
      const context = extra(state);
      const local = page === 'home';
      state.target = { page, scope: context.scope || '', name: data?.homeName || 'Home', id: page, request, direct: local ? request : null, ...context.target?.(page) };
      draw();
      const detail = await readDetail(state.target);
      if (stopped || token !== revision || state.page !== page) return;
      state.detail = detail;
    }
    draw();
  };
  const post = async (path, body = {}) => {
    // Stopping work or a program there waits for it to really end.
    const answer = await request(path, { method: 'POST', body: JSON.stringify({ ...body, sessionId }), timeoutMs: 90000 });
    if (answer?.self?.warning) toast(answer.self.warning, true);
    if (!answer?.approvalId) return;
    try { await api(`/api/approvals/${encodeURIComponent(answer.approvalId)}/approve`, { method: 'POST', body: '{}' }); } catch (error) {
      if (error?.code !== 'OWNER_APPROVAL_REQUIRED') throw error;
      toast('Waiting for your approval in the desktop app or on a phone that may give owner approvals.');
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  const actions = {
    refresh,
    enable: () => post('/api/computers/enabled', { enabled: true }),
    disable: () => confirm('Stop using other computers? Work running there is stopped. On a computer that is out of reach that can take up to 15 minutes.') && post('/api/computers/enabled', { enabled: false }),
    'choose-icon': async ({ icon }) => {
      const { scope, id, request: send } = state.target;
      const result = await send('/api/computers/icons', { method: 'POST', body: JSON.stringify({ id, icon }) });
      rememberIcons(scope, result);
    },
    open: ({ page }) => { state.target = state.detail = null; state.page = page; state.editing = ''; state.invite = null; root.scrollIntoView?.({ block: 'nearest' }); },
    menu: () => { state.menu = !state.menu; },
    add: () => { state.page = state.editing = ADD; },
    move: ({ id, name, computer }) => extra(state).move?.({ id, name, place: { computer, name: state.data.computers.find((item) => item.id === computer)?.name } }),
    pair: async () => {
      const [code, address] = ['code', 'address'].map((name) => root.querySelector(`[data-pair-${name}]`)?.value.trim() || '');
      await post('/api/computers/pair', { code, address });
      state.page = state.editing = '';
    },
    'pair-cancel': ({ id }) => post(`/api/computers/pair/${encodeURIComponent(id)}/cancel`),
    // A line that still works is shown again. Each one is a new open code, and only a few may be open.
    invite: async () => {
      if (!state.data.enabled) { await post('/api/computers/enabled', { enabled: true }); state.data = await request('/api/computers'); if (!state.data.enabled) return; }
      if (!usable(open)) {
        open = await request('/api/computers/invite', { method: 'POST', body: JSON.stringify({ sessionId }) });
        state.data.invites = [...state.data.invites || [], open.id];
      }
      state.invite = open;
      state.editing = '';
    },
    pause: ({ id, value }) => post(`/api/computers/${encodeURIComponent(id)}`, { paused: value === 'true' }),
    chats: ({ id, value }) => (value === 'true' || confirm('Turn off your chats there? What they run there is stopped. The next one asks you first.')) && post(`/api/computers/${encodeURIComponent(id)}`, { chats: value === 'true' }),
    'edit-note': ({ id }) => { state.editing = id; },
    'close-note': () => { state.editing = ''; },
    'save-note': async ({ id }) => {
      await post(`/api/computers/${encodeURIComponent(id)}`, { note: root.querySelector(NOTE)?.value || '' });
      state.editing = '';
    },
    remove: ({ id, name }) => confirm(`Remove ${name}? Work running there is stopped. If it is out of reach that can take up to 15 minutes. Its copies of your projects stay on it.`) && post(`/api/computers/${encodeURIComponent(id)}/remove`),
    stop: ({ id }) => post(`/api/computers/jobs/${encodeURIComponent(id)}/stop`),
    'close-port': ({ id }) => post(`/api/computers/ports/${encodeURIComponent(id)}/close`),
    'stop-screen': ({ id }) => post(`/api/computers/${encodeURIComponent(id)}/screen/stop`),
    'remove-workflow': ({ id }) => post(`/api/computers/workflows/${encodeURIComponent(id)}/remove`),
    start: () => confirm('Work for that Prometheus here, now and each time you sign in? Work its owner approves runs as the person signed in here. It is not sandboxed.') && post('/api/computers/self/start'),
    leave: () => confirm('Stop working for that Prometheus? Work running here for it ends now.') && post('/api/computers/self/leave'),
    copy: async ({ text }) => { await navigator.clipboard.writeText(text); toast('Copied.'); },
  };
  const onClick = async (event) => {
    const button = event.target.closest?.('[data-computers-action]');
    if (!button || !root.contains(button) || busy) return;
    const { computersAction, ...details } = button.dataset;
    if (computersAction !== 'menu') state.menu = false;
    const action = extra(state).actions?.[computersAction] || actions[computersAction];
    if (!action) return;
    busy = true;
    button.disabled = true;
    try { await action(details); } catch (error) { toast(plainError(error), true); } finally { busy = false; button.disabled = false; draw(); await refresh(); }
  };
  const onKey = (event) => { if (event.key === 'Enter' && event.target.matches?.('input') && event.target.closest(NOTE)) root.querySelector(`[data-computers-action="${state.editing === ADD ? 'pair' : 'save-note'}"]`)?.click(); };
  const onAway = (event) => { if (state.menu && !event.target.closest?.('.step-menu, [data-computers-action="menu"]')) { state.menu = false; draw(); } };
  root.addEventListener('click', onClick);
  document.addEventListener('click', onAway);
  root.addEventListener('keydown', onKey);
  root.addEventListener('pointerdown', onPress);
  for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, onRelease);
  let polling = false;
  const timer = setInterval(async () => {
    if (busy || polling || !visible() || document.hidden) return;
    polling = true;
    try { await refresh(); } finally { polling = false; }
  }, 5000);
  draw();
  void refresh();
  /** Back to all computers. False when they are what is shown. */
  const back = () => { if (!state.page) return false; actions.open({ page: '' }); draw(); return true; };
  return { refresh, draw, back, state, stop: () => { stopped = true; clearInterval(timer); document.removeEventListener('click', onAway); root.removeEventListener('click', onClick); root.removeEventListener('keydown', onKey); root.removeEventListener('pointerdown', onPress); for (const name of ['pointerup', 'pointercancel']) window.removeEventListener(name, onRelease); } };
}
