// One live terminal inside a right-panel tab: xterm.js (vendored, loaded on
// first use) attached to a supervised process run. It replays the saved log,
// follows live output over the WebSocket, sends keystrokes for pty runs, fits
// the pty to the panel, and marks the lines Prom typed into a user terminal.
import { api } from '../../api.js';
import { escHtml as E } from '../../utils.js';
import { wsEventBus } from '../../ws.js';

const VENDOR = new URL('../../../vendor/xterm/', import.meta.url);
const MAX_REPLAY_CHARS = 400_000;
const THEME = {
  background: '#141518', foreground: '#d4d2cc', cursor: '#e8e6e1', cursorAccent: '#141518',
  selectionBackground: 'rgba(214,183,94,0.28)',
  black: '#1c1d21', red: '#ef7b72', green: '#7fbf72', yellow: '#e3c46f', blue: '#82aaff', magenta: '#c792ea', cyan: '#6fc6d6', white: '#d4d2cc',
  brightBlack: '#77756f', brightRed: '#f59a92', brightGreen: '#9fd793', brightYellow: '#f0d68f', brightBlue: '#a5c3ff', brightMagenta: '#dab3f2', brightCyan: '#94dbe6', brightWhite: '#f1efe9',
};

let xtermReady = null;
export function loadXterm() {
  if (!xtermReady) {
    if (!document.querySelector('link[data-xterm-css]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = new URL('xterm.css', VENDOR).href;
      link.dataset.xtermCss = '1';
      document.head.appendChild(link);
    }
    xtermReady = Promise.all([
      import(/* @vite-ignore */ new URL('xterm.mjs', VENDOR).href),
      import(/* @vite-ignore */ new URL('addon-fit.mjs', VENDOR).href),
    ]).then(([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }))
      .catch((error) => { xtermReady = null; throw error; });
  }
  return xtermReady;
}

const isLive = (run) => ['starting', 'running', 'exiting'].includes(String(run?.state || ''));
const clock = (at) => { try { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };

/** Split a replayed log at Prom's input offsets (UTF-8 byte offsets into the full log). */
function splitAtAgentInputs(text, inputs, totalBytes) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  const windowStart = Math.max(0, Number(totalBytes || bytes.length) - bytes.length);
  const decoder = new TextDecoder();
  const parts = [];
  let cursor = 0;
  for (const input of (Array.isArray(inputs) ? inputs : [])) {
    const at = Number(input?.offset) - windowStart;
    if (!Number.isFinite(at) || at < cursor || at > bytes.length) continue;
    parts.push({ text: decoder.decode(bytes.subarray(cursor, at)), input });
    cursor = at;
  }
  parts.push({ text: decoder.decode(bytes.subarray(cursor)), input: null });
  return parts;
}

/**
 * @param {{host: HTMLElement, runId: string, onChange?: (view) => void, onReopen?: (view) => void}} options
 */
export async function createTerminalView({ host, runId, onChange, onReopen }) {
  const { Terminal, FitAddon } = await loadXterm();
  host.classList.add('rp-term');
  host.innerHTML = `
    <div class="rp-term-screen"></div>
    <form class="rp-term-input" hidden><input type="text" autocomplete="off" spellcheck="false" placeholder="Send input to this process…"><button type="submit">Send</button></form>
    <div class="rp-term-ended" hidden></div>
    <div class="rp-term-status"></div>`;
  const screen = host.querySelector('.rp-term-screen');
  const inputForm = host.querySelector('.rp-term-input');
  const endedBar = host.querySelector('.rp-term-ended');
  const status = host.querySelector('.rp-term-status');

  const view = { runId, record: null, term: null, disposed: false, loaded: false };
  const listeners = [];
  const queued = [];
  let pendingInput = '';
  let inputTimer = null;
  let sendChain = Promise.resolve();
  let fitTimer = null;
  let lastSize = '';

  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "IBM Plex Mono", Menlo, monospace',
    fontSize: 13,
    lineHeight: 1.2,
    scrollback: 10000,
    theme: THEME,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(screen);
  view.term = term;

  const notify = () => { try { onChange?.(view); } catch {} };
  const interactive = () => view.record?.pty === true && isLive(view.record);

  function addPromMarker(input) {
    const marker = term.registerMarker(0);
    if (!marker) return;
    const decoration = term.registerDecoration({ marker, x: 0, width: term.cols, layer: 'bottom' });
    decoration?.onRender((el) => {
      if (el.dataset.prom) return;
      el.dataset.prom = '1';
      el.classList.add('rp-term-prom');
      el.innerHTML = `<span>Prom ran this · <i>${E(clock(input?.at))}</i></span>`;
      el.title = `Prom typed: ${String(input?.text || '').slice(0, 200)}`;
    });
  }

  function renderStatus() {
    const run = view.record || {};
    const live = isLive(run);
    const user = run.owner === 'user';
    const exit = run.exitCode == null ? '' : ` · exit ${run.exitCode}`;
    const stateLabel = live ? 'Running' : (user ? 'Ended' : `Exited${exit}`);
    const size = run.pty ? `pty ${term.cols}×${term.rows}` : 'output only';
    // The footer stays short: state, size, and an eye icon. Who can read it and how
    // Prom's typing is approved live in the eye's tooltip, not as standing text.
    const typing = view.approvalMode === 'lite' ? 'Lite mode: commands it types run without asking.' : 'Commands it types need your approval.';
    const right = user
      ? `<span class="rp-term-eye" role="img" aria-label="Prom can read this terminal" title="Prom can read this terminal from this chat only. ${typing}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="12" r="2.8" fill="currentColor"/></svg></span>`
      : `<span class="rp-term-eye">Started by Prom${run.pty ? '' : ' · read-only'}</span>`;
    status.innerHTML = `<span class="rp-term-state${live ? ' is-live' : ''}"><i></i>${E(stateLabel)}</span><span>${E(size)}</span>${right}`;
    inputForm.hidden = !(live && !run.pty && run.stdinOpen);
    term.options.disableStdin = !interactive();
    if (!live) {
      const reason = ['gateway_exit', 'spawn_error'].includes(run.terminationReason) ? 'Prometheus restarted, so this terminal ended.' : 'This terminal ended.';
      endedBar.hidden = !user;
      if (user) endedBar.innerHTML = `<span>${E(reason)} The scrollback above is saved.</span><button type="button" data-rp-reopen>Reopen</button>`;
    } else {
      endedBar.hidden = true;
    }
  }

  function applyRecord(next) {
    if (!next || next.runId !== runId) return;
    const wasLive = isLive(view.record);
    view.record = { ...(view.record || {}), ...next };
    renderStatus();
    if (wasLive && !isLive(view.record)) term.write('\x1b[?25l');
    notify();
  }

  function flushInput() {
    inputTimer = null;
    const data = pendingInput;
    pendingInput = '';
    if (!data || !interactive()) return;
    sendChain = sendChain
      .then(() => api(`/api/processes/${encodeURIComponent(runId)}/write`, { method: 'POST', body: { data }, timeoutMs: 8000, dedupe: false }))
      .catch((error) => term.write(`\r\n\x1b[31m[input not delivered: ${String(error?.message || error)}]\x1b[0m\r\n`));
  }

  function fitNow() {
    if (view.disposed || !screen.offsetParent || screen.clientWidth < 40 || screen.clientHeight < 40) return;
    try { fit.fit(); } catch { return; }
    const size = `${term.cols}x${term.rows}`;
    if (size !== lastSize && view.record?.pty && isLive(view.record)) {
      lastSize = size;
      api(`/api/processes/${encodeURIComponent(runId)}/resize`, { method: 'POST', body: { cols: term.cols, rows: term.rows }, timeoutMs: 5000, dedupe: false }).catch(() => {});
    }
    renderStatus();
  }
  const scheduleFit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitNow, 40); };

  term.onData((data) => {
    if (!interactive()) return;
    pendingInput += data;
    if (!inputTimer) inputTimer = setTimeout(flushInput, 4);
  });

  inputForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const field = inputForm.querySelector('input');
    const value = String(field?.value || '');
    if (!value) return;
    field.value = '';
    api(`/api/processes/${encodeURIComponent(runId)}/submit`, { method: 'POST', body: { data: value }, timeoutMs: 8000, dedupe: false }).catch(() => {});
  });
  endedBar.addEventListener('click', (event) => {
    if (event.target.closest('[data-rp-reopen]')) onReopen?.(view);
  });

  const on = (type, fn) => { wsEventBus.on(type, fn); listeners.push([type, fn]); };
  on('process_run_output', (msg = {}) => {
    if (msg?.run?.runId !== runId || typeof msg.chunk !== 'string') return;
    if (!view.loaded) { queued.push(msg.chunk); return; }
    term.write(msg.chunk);
  });
  for (const type of ['process_run_update', 'process_run_exited', 'process_run_started']) {
    on(type, (msg = {}) => applyRecord(msg?.run));
  }
  on('process_run_agent_input', (msg = {}) => {
    if (msg?.run?.runId !== runId || !msg.input) return;
    if (view.loaded) addPromMarker(msg.input);
  });

  const resizeObserver = new ResizeObserver(scheduleFit);
  resizeObserver.observe(screen);

  // Replay the saved log, then follow live output.
  try {
    const [recordRes, logRes] = await Promise.all([
      api(`/api/processes/${encodeURIComponent(runId)}`, { timeoutMs: 8000, dedupe: false }),
      api(`/api/processes/${encodeURIComponent(runId)}/log?maxChars=${MAX_REPLAY_CHARS}`, { timeoutMs: 12000, dedupe: false }),
    ]);
    view.record = recordRes?.run || null;
    view.approvalMode = recordRes?.approvalMode || 'default';
    if (!view.record?.pty) term.options.convertEol = true;
    // Replay at the size the shell drew at (line editors position the cursor for it), then fit to the panel.
    else if (view.record.cols && view.record.rows) { try { term.resize(view.record.cols, view.record.rows); } catch { /* keep default */ } }
    const text = String(logRes?.combined || '');
    const parts = splitAtAgentInputs(text, view.record?.agentInputs, view.record?.stdoutBytes);
    for (const part of parts) {
      if (part.text) term.write(part.text);
      if (part.input) { const input = part.input; term.write('', () => addPromMarker(input)); }
    }
    const tail = text.slice(-65536);
    for (const chunk of queued.splice(0)) if (!tail.endsWith(chunk) && !tail.includes(chunk)) term.write(chunk);
  } catch (error) {
    term.write(`\x1b[31mCould not load this terminal: ${String(error?.message || error)}\x1b[0m\r\n`);
  }
  view.loaded = true;
  if (view.record && !isLive(view.record)) term.write('\x1b[?25l');
  renderStatus();
  scheduleFit();
  notify();

  view.focus = () => { scheduleFit(); if (interactive()) term.focus(); };
  view.fit = scheduleFit;
  view.clear = () => term.clear();
  view.kill = () => api(`/api/processes/${encodeURIComponent(runId)}/kill`, { method: 'POST', body: {}, timeoutMs: 8000, dedupe: false });
  view.isLive = () => isLive(view.record);
  view.dispose = () => {
    if (view.disposed) return;
    view.disposed = true;
    clearTimeout(fitTimer);
    clearTimeout(inputTimer);
    resizeObserver.disconnect();
    for (const [type, fn] of listeners) wsEventBus.off(type, fn);
    try { term.dispose(); } catch {}
    host.innerHTML = '';
  };
  return view;
}
