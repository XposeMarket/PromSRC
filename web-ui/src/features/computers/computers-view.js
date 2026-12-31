// Computers that do work for this Prometheus. One view for desktop Settings and
// the phone's Gateway Connections page; each passes its own building blocks.
import { api } from '../../api.js';

const STATES = {
  awaiting_approval: 'Waiting for your approval', waiting: 'Waiting for its turn', copying: 'Copying files', sending: 'Starting', running: 'Running', returning: 'Bringing files back',
  stopping: 'Stopping', disconnected: 'Connection lost', unknown: 'Ending not known',
};
const RESULTS = { succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped', interrupted: 'Interrupted', timed_out: 'Reached its time limit', refused: 'Did not run', 'not run': 'Did not run', unknown: 'Ending not known' };

export const escapeText = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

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

function computerStatus(computer) {
  if (computer.blockedBy) return computer.outOfReach?.length ? { text: 'Connection lost', tone: 'warn' } : { text: 'Needs a check', tone: 'warn' };
  if (computer.paused) return { text: 'Paused', tone: 'off' };
  if (!computer.online) return { text: 'Offline', tone: 'off' };
  return computer.running.length || computer.screen ? { text: 'Working', tone: 'on' } : { text: 'Ready', tone: 'on' };
}

function condition(computer) {
  if (!computer.online) return `Last seen ${ago(computer.lastSeenAt)}`;
  const health = computer.health;
  if (!health) return 'Online';
  return [
    `${health.freeMemoryGb} GB memory free`, `${health.freeDiskGb} GB disk free`,
    health.battery ? `battery ${health.battery.percent}%${health.battery.charging ? '' : ', not plugged in'}` : '', health.locked ? 'screen locked' : '',
  ].filter(Boolean).join(' · ');
}

/** Stands for the form to add a computer, where `editing` names a computer otherwise. */
const ADD = 'add';

/** `kit` has section, row, button, field, pair, note and code. `extra` is what only one surface shows. */
export function renderComputers(state, kit, extra = {}) {
  const { data, error, invite } = state;
  if (!data) return kit.section('Computers', error ? kit.note(error) + kit.button('Try again', 'refresh') : kit.note('Loading…'));
  const parts = [];
  if (error) parts.push(kit.section('', kit.note(`${error} This is what was last known.`)));
  if (data.problem) parts.push(kit.section('', kit.note(data.problem)));
  if (data.self?.joined) {
    parts.push(kit.section('This computer', kit.row({
      name: `Works for ${data.self.home.replace(/^https?:\/\//, '')}`, status: data.self.running ? { text: 'Connected', tone: 'on' } : { text: 'Not connected', tone: 'off' },
      lines: ['New chats start there, not in this Prometheus. Your chats here stay.', data.self.background ? 'Runs without a window and starts when you sign in.' : 'It does not start by itself when you sign in.'],
      buttons: [data.self.running && data.self.background ? '' : kit.button(data.self.running ? 'Start at sign-in' : 'Start', 'start'), kit.button('Stop working for it', 'leave', {}, 'danger')].filter(Boolean),
    })));
  }
  if (!data.enabled) {
    parts.push(kit.section('Computers', kit.row({
      name: 'Let other computers do work', lines: [data.endpoint ? 'Start chats and projects on your other computers, from here or your phone. You approve each one.' : 'Other computers cannot reach this one yet. Turn on "Pair from anywhere" first.'],
      buttons: data.endpoint ? [kit.button('Turn on', 'enable', {}, 'primary')] : [],
    })));
    return parts.join('') + (extra.after || '');
  }

  const rows = data.computers.map((computer) => {
    const { system } = computer;
    return kit.row({
      name: computer.name, status: computerStatus(computer),
      lines: [
        [system.os, system.gpu.find((name) => /nvidia|geforce|radeon rx|apple m/i.test(name)) || system.gpu[0], `${system.memoryGb} GB memory`].filter(Boolean).join(' · '),
        condition(computer),
        computer.note && state.editing !== computer.id ? `For: ${computer.note}` : '',
        computer.projects?.length ? `Projects there: ${computer.projects.join(', ')}` : '',
        computer.chats ? 'All your chats may work there.' : 'A chat asks you before it works there.',
        computer.keepsProjects ? '' : 'Runs an older program that cannot keep projects. Remove it and add it again to update it.',
        computer.blockedBy && !computer.outOfReach?.length ? `It is not known how "${computer.blockedBy.command}" ended. Ask Prom to check it before more work runs there.` : '',
      ],
      children: [...(state.editing === computer.id ? [kit.field({ id: computer.id, label: `What ${computer.name} is for`, value: computer.note, hint: 'In your own words. Prom reads this when it chooses a computer.' })] : []), ...(computer.screen ? [kit.row({ small: true, name: 'Using the screen', lines: [`${computer.screen.by} · since ${ago(computer.screen.since)}`.replace('since just now', 'since a moment ago')], buttons: [kit.button('Stop', 'stop-screen', { id: computer.id }, 'danger')] })] : []), ...computer.running.map((job) => kit.row({
        small: true, name: job.title, lines: [[STATES[job.state] || job.state, job.progress, job.project, job.by].filter(Boolean).join(' · ')], buttons: [kit.button('Stop', 'stop', { id: job.id }, 'danger')],
      })), ...(computer.ports || []).map((item) => kit.row({
        small: true, name: `Port ${item.port} is open on this Prometheus computer`, lines: [item.url], buttons: [kit.button('Close', 'close-port', { id: item.id })],
      })), ...(computer.outOfReach || []).map((job) => kit.row({
        small: true, name: job.title, lines: [job.stopping ? 'It is told to stop as soon as the connection is back.' : 'It may still be running there. It reports by itself when the connection is back.'],
        buttons: job.stopping ? [] : [kit.button('Stop', 'stop', { id: job.id }, 'danger')],
      }))],
      buttons: [
        kit.button(computer.paused ? 'Resume' : 'Pause', 'pause', { id: computer.id, value: String(!computer.paused) }),
        kit.button(computer.chats ? 'Turn off chats' : 'Allow chats', 'chats', { id: computer.id, value: String(!computer.chats) }),
        state.editing === computer.id ? '' : kit.button('What it\'s for', 'edit-note', { id: computer.id }),
        kit.button('Remove', 'remove', { id: computer.id, name: computer.name }, 'danger'),
      ].filter(Boolean),
    });
  });
  const pairing = (data.pairings || []).filter((item) => item.state !== 'done').map((item) => kit.row({
    name: `Adding ${item.name}`, status: item.state === 'failed' ? { text: 'Did not work', tone: 'warn' } : { text: 'Waiting', tone: 'off' },
    lines: [item.state === 'failed' ? item.error : item.state === 'joining' ? 'It said yes and is getting ready.' : `Press Allow on ${item.name}, in Settings > Devices.`],
    buttons: [kit.button(item.state === 'failed' ? 'Dismiss' : 'Cancel', 'pair-cancel', { id: item.id })],
  })).join('');
  const form = state.editing === ADD ? kit.note(`On the other computer, open Prometheus and go to Settings > Devices. Enter the code and address it shows here, or paste its pairing link.`)
    + kit.pair() + kit.row({ small: true, name: 'No Prometheus on it?', lines: ['It can still run work for this one. You paste one line there instead.'], buttons: [kit.button('Use a line', 'invite')] }) : '';
  const adding = pairing + form + (invite ? kit.note('Run one line on the computer you want to add. It works once, for 15 minutes. Approve only if both screens show the same code.')
    + kit.code('Windows, in PowerShell', invite.windows) + kit.code('Mac or Linux, in Terminal', invite.posix) : '');
  parts.push(kit.section('Computers', (rows.join('') || kit.note('No other computer has been added yet.')) + adding + (extra.canAdd || ''), kit.button(invite || form ? 'Close' : 'Add a computer', invite || form ? 'close-invite' : 'add')));

  if (data.workflows.length) {
    parts.push(kit.section('Runs without asking', data.workflows.map((item) => kit.row({
      name: item.who, lines: [
        `${item.project} on ${item.computer}`, item.commands.length ? item.commands.join('; ') : 'Any command in that project', `Up to ${item.maxMinutes} min each time · used ${item.uses} time${item.uses === 1 ? '' : 's'}${item.lastUsedAt ? `, last ${ago(item.lastUsedAt)}` : ''}`,
      ], buttons: [kit.button('Remove', 'remove-workflow', { id: item.id }, 'danger')],
    })).join('')));
  }
  const past = data.jobs.filter((job) => job.state === 'finished' || job.state === 'unknown');
  if (past.length) {
    parts.push(kit.section('Recent', past.slice(0, extra.recent || 8).map((job) => kit.row({
      small: true, name: job.title, status: { text: RESULTS[job.state === 'unknown' ? 'unknown' : job.result] || job.result, tone: job.result === 'succeeded' ? 'on' : job.state === 'unknown' || job.result === 'failed' ? 'warn' : 'off' },
      lines: [[job.computer, job.project, job.by, ago(job.at)].filter(Boolean).join(' · '), job.result === 'not run' ? job.reason : ''],
    })).join('')));
  }
  parts.push(kit.section('', kit.row({ name: 'Stop using other computers', lines: ['Ends all work there. A computer that is out of reach stops by itself within 15 minutes. Added computers stay in the list for when you turn this on again.'], buttons: [kit.button('Turn off', 'disable', {}, 'danger')] })));
  return parts.join('');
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
 * this gateway. Returns { refresh, stop }.
 */
export function mountComputers(root, { kit, request, toast, confirm = (text) => window.confirm(text), extra = () => ({}), visible = () => root.isConnected, sessionId = '' }) {
  const state = { data: null, error: '', invite: null, editing: '' };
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
  const draw = () => {
    if (state.invite && !usable(state.invite)) state.invite = null;
    if (state.editing !== ADD && !state.data?.computers?.some((computer) => computer.id === state.editing)) state.editing = '';
    const html = renderComputers(state, kit, extra(state));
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
    const focused = root.contains(document.activeElement) ? JSON.stringify({ ...document.activeElement.dataset }) : '';
    shown = html;
    root.innerHTML = html;
    if (state.editing) { const field = root.querySelector(NOTE); (field?.querySelector('input') || field)?.focus({ preventScroll: true }); return; }
    // Back to where the field was opened from.
    if (field) { [...root.querySelectorAll('[data-computers-action="edit-note"]')].find((button) => button.dataset.id === field.dataset.computersNote)?.focus({ preventScroll: true }); return; }
    if (focused) [...root.querySelectorAll('button')].find((button) => JSON.stringify({ ...button.dataset }) === focused)?.focus({ preventScroll: true });
  };
  const refresh = async () => {
    try { state.data = await request('/api/computers'); state.error = ''; } catch (error) { state.error = error?.message || 'Could not read your computers.'; }
    if (!stopped) draw();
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
    add: () => { state.editing = ADD; },
    pair: async () => {
      const [code, address] = ['code', 'address'].map((name) => root.querySelector(`[data-pair-${name}]`)?.value.trim() || '');
      await post('/api/computers/pair', { code, address });
      state.editing = '';
    },
    'pair-cancel': ({ id }) => post(`/api/computers/pair/${encodeURIComponent(id)}/cancel`),
    // A line that still works is shown again. Each one is a new open code, and only a few may be open.
    invite: async () => {
      if (!usable(open)) {
        open = await request('/api/computers/invite', { method: 'POST', body: JSON.stringify({ sessionId }) });
        state.data.invites = [...state.data.invites || [], open.id];
      }
      state.invite = open;
      state.editing = '';
    },
    'close-invite': () => { state.invite = null; state.editing = ''; },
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
    const action = extra(state).actions?.[computersAction] || actions[computersAction];
    if (!action) return;
    busy = true;
    button.disabled = true;
    try { await action(details); } catch (error) { toast(plainError(error), true); } finally { busy = false; button.disabled = false; await refresh(); }
  };
  const onKey = (event) => { if (event.key === 'Enter' && event.target.matches?.('input') && event.target.closest(NOTE)) root.querySelector(`[data-computers-action="${state.editing === ADD ? 'pair' : 'save-note'}"]`)?.click(); };
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  root.addEventListener('pointerdown', onPress);
  for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, onRelease);
  const timer = setInterval(() => { if (!busy && visible() && !document.hidden) void refresh(); }, 5000);
  draw();
  void refresh();
  return { refresh, state, stop: () => { stopped = true; clearInterval(timer); root.removeEventListener('click', onClick); root.removeEventListener('keydown', onKey); root.removeEventListener('pointerdown', onPress); for (const name of ['pointerup', 'pointercancel']) window.removeEventListener(name, onRelease); } };
}

/** A button. Its details travel as data attributes, always escaped. */
export function buttonHtml(className, label, action, details = {}) {
  const data = Object.entries(details).map(([key, value]) => ` data-${key}="${escapeText(value)}"`).join('');
  return `<button type="button" class="${className}" data-computers-action="${action}"${data}>${escapeText(label)}</button>`;
}
