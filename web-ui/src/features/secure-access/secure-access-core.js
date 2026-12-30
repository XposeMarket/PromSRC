// Shared protected-access UI (desktop, web and mobile PWA).
//
// Security rules for this module (see .pr/UI-CONTRACT.md):
// - Secret values live ONLY in native <input> elements inside the card DOM.
//   They are read once at submit time, sent to the dedicated submit endpoint
//   and cleared. Never stored in JS state, storage, chat/question data,
//   notifications or console output. Nothing here writes storage at all.
// - Cards clear secrets on success, cancel, expiry, pagehide and unmount.
//   Protected plugin entry alone allows brief app hiding (DOM only, five-minute cap).
// - Only metadata (labels, origins, identifiers, states) is rendered/polled.

import { askIconNode } from '../approvals/ask-card.js';

export const SECURE_ACCESS_API = '/api/secure-access';
const STYLE_ID = 'prom-secure-access-styles';

const CSS = `
.sa-card{--sa-b:var(--prom-border,color-mix(in srgb,currentColor 18%,transparent));--sa-m:var(--prom-muted,color-mix(in srgb,currentColor 62%,transparent));--sa-a:var(--prom-accent,var(--accent,#5b7cfa));border:1px solid var(--sa-b);border-radius:var(--pm-radius-card,12px);background:var(--prom-surface,transparent);color:var(--prom-text,inherit);padding:16px;display:grid;gap:12px;max-width:460px;box-sizing:border-box;font-family:var(--t-font-ui,system-ui);font-size:14px;line-height:1.45}
.sa-card h2,.sa-card h3{margin:0;font-size:18px;line-height:1.3}.sa-card p{margin:0}.sa-card a.sa-btn{display:flex;align-items:center;justify-content:center;text-decoration:none}
.sa-card *{box-sizing:border-box}
.sa-hd{display:flex;gap:10px;align-items:flex-start}.sa-hd svg{flex:none;color:var(--sa-a);margin-top:2px}
.sa-hd h3{font-size:15px;margin:0}.sa-muted,.sa-hd p{margin:0;color:var(--sa-m);font-size:12.5px;overflow-wrap:anywhere}
.sa-form{display:grid;gap:12px;margin:0}
.sa-field{display:grid;gap:4px}.sa-lbl{font-size:12px;font-weight:600;color:var(--sa-m)}
.sa-input{font:inherit;color:inherit;width:100%;min-height:44px;padding:0 12px;border:1px solid var(--sa-b);border-radius:var(--pm-radius-item,8px);background:transparent}
.sa-input:focus-visible,.sa-btn:focus-visible,.sa-switch:focus-visible,.sa-card summary:focus-visible{outline:2px solid var(--sa-a);outline-offset:2px}
.sa-inrow{display:flex;gap:6px}.sa-inrow .sa-input{flex:1;min-width:0}
.sa-btn{font:inherit;color:inherit;min-height:44px;border-radius:var(--pm-radius-item,8px);border:1px solid var(--sa-b);background:transparent;cursor:pointer;padding:0 12px}
.sa-btn[disabled]{opacity:.55;cursor:not-allowed}.sa-btn.sa-sm{min-height:36px;font-size:12.5px;padding:0 10px}
.sa-btn.sa-pri{background:var(--sa-a);border-color:transparent;color:var(--prom-on-accent,#fff);font-weight:600}
.sa-btn.sa-danger{color:var(--prom-danger,#d64545);border-color:color-mix(in srgb,var(--prom-danger,#d64545) 45%,transparent)}
.sa-row{display:flex;gap:8px;flex-wrap:wrap}.sa-row>.sa-btn{flex:1 1 120px}
.sa-switch{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;text-align:left;font:inherit;color:inherit;min-height:44px;border:1px solid var(--sa-b);border-radius:var(--pm-radius-item,8px);background:transparent;padding:6px 12px;cursor:pointer}
.sa-switch[disabled]{cursor:not-allowed;opacity:.75}
.sa-knob{flex:none;width:36px;height:20px;border-radius:10px;border:1px solid var(--sa-b);position:relative}
.sa-knob::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--sa-m);transition:left .15s}
.sa-switch[aria-checked="true"] .sa-knob{background:var(--sa-a);border-color:transparent}.sa-switch[aria-checked="true"] .sa-knob::after{left:18px;background:var(--prom-on-accent,#fff)}
.sa-check{display:flex;gap:8px;align-items:flex-start;font-size:12.5px}.sa-check input{margin-top:3px;width:16px;height:16px;flex:none}
.sa-card details{border:1px solid var(--sa-b);border-radius:var(--pm-radius-item,8px);padding:0 12px}
.sa-card summary{min-height:40px;display:flex;align-items:center;cursor:pointer;font-weight:600;font-size:13px}
.sa-card details ul,.sa-sum{margin:0 0 10px;padding-left:18px;font-size:12.5px;color:var(--sa-m)}
.sa-err{color:var(--prom-danger,#d64545);font-size:12.5px;margin:0}.sa-err:empty,.sa-card>.sa-muted:empty{display:none}
.sa-ok{color:var(--prom-success,#2f9e63)}.sa-warn{color:var(--prom-warning,#b7791f)}
.sa-badge{display:inline-flex;align-items:center;border:1px solid var(--sa-b);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--sa-m);white-space:nowrap}
.sa-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.sa-card [hidden],.sa-card[hidden],.sa-settings [hidden]{display:none!important}
.sa-settings{display:grid;gap:12px;max-width:none}.sa-settings .sa-card{max-width:none}
.sa-settings .sa-row>.sa-btn{flex:0 0 auto;min-height:36px;padding:0 14px;font-size:13px}
.sa-settings .sa-btn.sa-pri{background:var(--prom-text,var(--text,CanvasText));color:var(--prom-bg,var(--bg,Canvas))}
.sa-settings .sa-empty{padding:10px 12px;border:1px dashed var(--sa-b);border-radius:var(--pm-radius-item,8px);text-align:center}
.sa-cred-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.sa-panel{display:grid;gap:8px;border-top:1px solid var(--sa-b);padding-top:10px}
`;

export function ensureSecureAccessStyles(doc = globalThis.document) {
  if (!doc || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).appendChild(style);
}

/** Tiny DOM builder. Data is always inserted as text, never as HTML. */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'object' ? child : String(child));
  }
  return node;
}

export function lockIcon(size = 20) {
  const wrap = document.createElement('span');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML = `<svg width="${Number(size) || 20}" height="${Number(size) || 20}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.4"/></svg>`;
  return wrap.firstChild;
}

// F3: protected writes need the desktop app owner session or a paired phone.
// Agent-driven/plain browsers fail closed; say so instead of a generic retry hint.
export const OWNER_SURFACE_MESSAGE = 'For your security, approve this in the Prometheus desktop app or on a phone paired with it. This browser cannot approve protected access.';
export const OWNER_CONSENT_MESSAGE = 'Not approved. Prometheus asks you to type a code in its own approval window for this; nothing was changed.';
export function secureAccessErrorText(error, fallback) {
  const text = String(error?.message || error || '');
  if (/OWNER_SURFACE_REQUIRED/.test(text)) return OWNER_SURFACE_MESSAGE;
  if (/OWNER_CONSENT_(REQUIRED|DECLINED|UNAVAILABLE)/.test(text)) return OWNER_CONSENT_MESSAGE;
  return fallback;
}

// PR821 I1: actions that need a human-typed code in the native owner-approval window
// when sent from the desktop app. Paired phones prove ownership with their device token.
const CONSENT_ROUTE = /^\/api\/secure-access\/(requests\/[^/]+\/submit|credentials\/[^/]+\/(grants|replace|delete|login\/submit))$/;
export function needsOwnerConsent(path) { const route = String(path || '').split('?')[0]; return route === '/api/secure-access/brain' || /^\/api\/connection-attempts\/[^/]+\/connect$/.test(route) || CONSENT_ROUTE.test(route) || /^\/api\/(connection-secure-input\/[^/]+|connections\/credentials|connections\/disconnect|auth\/x-api\/credentials|auth\/x-api\/disconnect|protected-plugins\/(?:x|connection\/[^/]+)\/delete|protected-plugins\/(?:x|connection\/[^/]+)\/disconnect|connections-v2\/[^/]+\/disconnect|connector-accounts\/[^/]+\/[^/]+\/(?:default|remove)|connector-accounts\/[^/]+\/(?:add|cancel-add)|protected-plugins\/phone-signin\/[^/]+)$/.test(route); }
export function ownerConsentBridge() {
  try { return globalThis.prometheusOwnerConsent && typeof globalThis.prometheusOwnerConsent.request === 'function' ? globalThis.prometheusOwnerConsent : null; } catch { return null; }
}
export async function postJson(fetchJson, path, body = {}, detail = '') {
  const json = JSON.stringify(body);
  const headers = { 'Content-Type': 'application/json' };
  const bridge = needsOwnerConsent(path) ? ownerConsentBridge() : null;
  if (bridge) {
    // The header binds this exact body string; send the same string unchanged.
    let res;
    try { res = await bridge.request({ method: 'POST', path: String(path).split('?')[0], body: json, detail }); }
    catch { throw new Error('OWNER_CONSENT_UNAVAILABLE'); }
    if (!res || res.approved !== true || !res.header) throw new Error('OWNER_CONSENT_DECLINED');
    headers['X-Prom-Owner-Consent'] = res.header;
  }
  return fetchJson(path, { method: 'POST', headers, body: json });
}

/** Fail-closed banner for surfaces that cannot approve (plain browser, CLI-served web, Docker). */
export function ownerSurfaceBanner(status) {
  const owner = status && status.owner;
  if (!owner || owner.canApprove) return null;
  return el('div', { class: 'sa-card', role: 'note', 'data-sa-owner-blocked': 'true' },
    el('div', { class: 'sa-hd' }, lockIcon(18), el('div', { style: 'display:grid;gap:2px' },
      el('h3', { text: 'Approvals are off on this screen' }),
      el('p', { text: owner.message || OWNER_SURFACE_MESSAGE }),
      el('p', { class: 'sa-muted', text: 'Open the Prometheus desktop app, or a phone paired from it with owner approvals allowed. Revoke still works here.' }))));
}

export function storageLabel(storage) {
  return storage === 'persistent'
    ? 'Remembered (encrypted) until you revoke or delete it'
    : 'This session only (memory, cleared when Prometheus restarts)';
}

export function isExactHttpsOriginUrl(url, origin) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' && parsed.origin === String(origin || '');
  } catch { return false; }
}

const PASSWORD_SETS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%^&*-_=+?'];

function randomIndex(n, cryptoImpl) {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / n) * n;
  for (;;) {
    cryptoImpl.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

/** Unbiased browser-crypto password with at least one char from every class. */
export function generateSecurePassword(length = 24, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl || typeof cryptoImpl.getRandomValues !== 'function') throw new Error('Secure random generator unavailable');
  const size = Math.max(16, Math.min(64, Math.floor(Number(length) || 24)));
  const all = PASSWORD_SETS.join('');
  const out = PASSWORD_SETS.map((set) => set[randomIndex(set.length, cryptoImpl)]);
  while (out.length < size) out.push(all[randomIndex(all.length, cryptoImpl)]);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1, cryptoImpl);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

function isRendered(node) {
  if (!node || !node.isConnected) return false;
  if (typeof node.getClientRects !== 'function') return true;
  return node.getClientRects().length > 0;
}

/** The site itself, so a request's own label can never stand in for it. */
const siteOf = (origin) => { try { return new URL(origin).host.replace(/^www\./, ''); } catch { return String(origin || ''); } };

const MODE_COPY = {
  new: { title: (name) => `Create a ${name} login`, secret: 'Password', auto: 'new-password', idAuto: 'username', done: 'Save' },
  existing: { title: (name) => `Sign in to ${name}`, secret: 'Password', auto: 'current-password', idAuto: 'username', done: 'Sign in' },
  api_key: { title: (name) => `Add your ${name} key`, secret: 'API key', auto: 'off', idAuto: 'off', done: 'Save' },
  otp: { title: (name) => `Enter the code from ${name}`, secret: 'Code', auto: 'one-time-code', idAuto: 'off', done: 'Continue' },
};

/** One ask card made of live nodes. Data is only ever text. */
function askForm({ id, title, note, children = [] }) {
  const heading = el('div', { class: 'ask-title', id: `${id}-h`, text: title });
  const line = el('div', { class: 'ask-note', text: note });
  const error = el('p', { class: 'ask-error', role: 'alert' });
  const foot = el('div', { class: 'ask-foot' });
  const form = el('form', { class: 'ask-card', autocomplete: 'on', novalidate: true, 'data-prom-no-draft': 'true', 'aria-labelledby': `${id}-h` },
    el('div', { class: 'ask-head' }, heading), line, children, error, foot);
  return { form, foot, error,
    say(text, detail = '') { heading.textContent = text; line.textContent = detail; line.hidden = !detail; },
    /** Only the title and one line are left. */
    settle(text, detail, ...buttons) { this.say(text, detail); error.textContent = ''; foot.replaceChildren(...buttons); form.replaceChildren(heading.parentElement, line, error, ...(buttons.length ? [foot] : [])); } };
}
const askButton = (kind, text, attrs = {}) => el('button', { type: 'button', class: `ask-btn ask-${kind}`, text, ...attrs });

/**
 * Mount one protected-input card for a pending request.
 * opts: { request, status, fetchJson, onResolved(meta) }
 * onResolved receives metadata only: {requestId, status, credentialId?, label, origin}.
 * Returns { el, destroy(), expire() }.
 */
export function mountSecureAccessCard(host, opts = {}) {
  ensureSecureAccessStyles();
  const request = opts.request || {};
  const status = opts.status || {};
  const fetchJson = opts.fetchJson;
  const mode = MODE_COPY[request.mode] ? request.mode : 'existing';
  const copy = MODE_COPY[mode];
  const login = mode === 'new' || mode === 'existing';
  const site = siteOf(request.origin);
  const persistentAllowed = status.persistentAllowed === true;
  // Entry capability is distinct from approval; replacement still needs owner proof.
  const canEnter = request.replaces ? status.owner?.canApprove : (status.entry?.canEnter ?? status.owner?.canApprove);
  const ownerBlocked = canEnter !== true;
  const uid = `sa-${String(request.id || Math.random()).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  let busy = false;
  let destroyed = false;
  let resolved = false;
  let timer = null;

  const idInput = el('input', {
    id: `${uid}-id`, name: 'username', type: 'text', placeholder: 'Email or username', 'aria-label': 'Email or username',
    autocomplete: copy.idAuto, autocapitalize: 'off', spellcheck: 'false',
  });
  idInput.value = String(request.identifier || '');
  const secretInput = el('input', {
    id: `${uid}-secret`, name: mode === 'otp' ? 'one-time-code' : 'password', placeholder: copy.secret, 'aria-label': copy.secret,
    type: mode === 'otp' ? 'text' : 'password', autocomplete: copy.auto,
    autocapitalize: 'off', spellcheck: 'false', required: true,
    'data-prom-secret': 'true', 'data-prom-no-draft': 'true',
    inputmode: mode === 'otp' ? 'numeric' : null,
  });

  let inline = null;
  if (mode === 'new') {
    // Generate, then the same button copies: the owner has to keep it, because Prom cannot show it again.
    inline = el('button', { type: 'button', class: 'ask-inline', text: 'Generate' });
    inline.addEventListener('click', async () => {
      if (secretInput.dataset.generated === 'true') {
        try { await navigator.clipboard.writeText(secretInput.value); inline.textContent = 'Copied'; } catch { card.error.textContent = 'Could not copy. Select it and copy it yourself.'; }
        return;
      }
      try {
        secretInput.value = generateSecurePassword(24);
        secretInput.dataset.generated = 'true';
        secretInput.type = 'text';
        inline.textContent = 'Copy';
        kept.checked = false;
        syncKept();
      } catch { card.error.textContent = 'This browser cannot make a secure password. Type one instead.'; }
    });
  } else if (mode !== 'otp') {
    inline = el('button', { type: 'button', class: 'ask-icon ask-inline', 'aria-pressed': 'false', 'aria-controls': secretInput.id, 'aria-label': `Show ${copy.secret}` }, askIconNode('eye'));
    inline.addEventListener('click', () => {
      const show = secretInput.type === 'password';
      secretInput.type = show ? 'text' : 'password';
      inline.setAttribute('aria-pressed', String(show));
      inline.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} ${copy.secret}`);
    });
  }
  secretInput.addEventListener('input', () => {
    if (secretInput.dataset.generated !== 'true') return;
    delete secretInput.dataset.generated;
    inline.textContent = 'Generate';
    syncKept();
  });

  const check = (id, text, attrs = {}) => {
    const input = el('input', { type: 'checkbox', id: `${uid}-${id}`, ...attrs });
    return [input, el('label', { class: 'ask-check', for: input.id }, input, el('span', { class: 'ask-key', 'aria-hidden': 'true' }, askIconNode('check')), el('span', { text }))];
  };
  const [kept, keptRow] = check('recovery', 'I saved this password. Prom can’t show it again.');
  const [remember, rememberRow] = check('remember', persistentAllowed ? 'Save for next time' : 'Can’t be saved on this computer', { disabled: !persistentAllowed });
  remember.checked = persistentAllowed;
  kept.addEventListener('change', syncSave);

  const field = (input, extra) => el('div', { class: 'ask-field' }, input, extra);
  const card = askForm({
    id: uid,
    title: copy.title(request.label || site),
    // The real site is always here, because the request's own name for it can be anything.
    note: `${site}. ${mode === 'otp' ? request.purpose || '' : login ? 'Prom never sees your password.' : 'It stays out of the chat.'}`.trim(),
    children: [login ? field(idInput) : null, field(secretInput, inline), keptRow, mode === 'otp' ? null : rememberRow],
  });
  const saveBtn = askButton('yes', copy.done, { type: 'submit' });
  const cancelBtn = askButton('no', 'Cancel');
  card.foot.append(cancelBtn, saveBtn);
  const root = el('section', { 'data-secure-access-request': request.id || '' }, card.form);

  function syncKept() { keptRow.hidden = secretInput.dataset.generated !== 'true'; syncSave(); }
  function syncSave() { saveBtn.disabled = busy || ownerBlocked || (secretInput.dataset.generated === 'true' && !kept.checked); }
  // No dead password field that looks broken. Cancel stays; the server still enforces owner proof.
  if (ownerBlocked) card.settle('Approvals are off on this screen', status.owner?.message || OWNER_SURFACE_MESSAGE, cancelBtn);

  function wipe() {
    secretInput.value = '';
    secretInput.type = mode === 'otp' ? 'text' : 'password';
    delete secretInput.dataset.generated;
    if (mode === 'new') inline.textContent = 'Generate';
    kept.checked = false;
  }
  function finish(state, extra = {}) {
    if (resolved) return;
    resolved = true;
    wipe();
    clearInterval(timer);
    if (state === 'saved') card.settle('Saved', storageLabel(extra.storage || (persistentAllowed && remember.checked ? 'persistent' : 'session')));
    else card.settle(state === 'expired' ? 'This request expired' : 'Cancelled', 'Nothing was saved.');
    try {
      opts.onResolved?.({ requestId: request.id, status: state, credentialId: extra.credentialId || null, label: request.label || '', origin: request.origin || '', local: !extra.elsewhere });
    } catch { /* never surface callback errors with form data */ }
  }

  card.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || resolved) return;
    card.error.textContent = '';
    const generated = secretInput.dataset.generated === 'true';
    if (login && !idInput.value.trim()) { card.error.textContent = 'Enter the email or username.'; idInput.focus(); return; }
    if (!secretInput.value) { card.error.textContent = `Enter the ${mode === 'api_key' ? 'key' : copy.secret.toLowerCase()}.`; secretInput.focus(); return; }
    if (generated && !kept.checked) return;
    busy = true; syncSave(); saveBtn.textContent = 'Saving…';
    try {
      const res = await postJson(fetchJson, `${SECURE_ACCESS_API}/requests/${encodeURIComponent(request.id)}/submit`, {
        identifier: login ? idInput.value.trim() : '',
        secret: secretInput.value,
        remember: mode !== 'otp' && persistentAllowed && remember.checked,
        recoveryConfirmed: generated && kept.checked,
        generated,
      });
      const cred = res?.credential || {};
      finish('saved', { credentialId: cred.id, storage: cred.storage });
    } catch (error) {
      card.error.textContent = secureAccessErrorText(error, 'Could not save. Try again.');
    } finally {
      busy = false; saveBtn.textContent = copy.done; syncSave();
    }
  });
  cancelBtn.addEventListener('click', async () => {
    if (busy || resolved) return;
    wipe();
    busy = true; syncSave();
    try { await postJson(fetchJson, `${SECURE_ACCESS_API}/requests/${encodeURIComponent(request.id)}/cancel`, {}); } catch { /* still cleared locally */ }
    busy = false;
    finish('cancelled');
  });

  const expiresAt = Date.parse(request.expiresAt || '') || 0;
  let mounted = false;
  function tick() {
    // Unmount (route change, settings re-render): wipe and stop timers.
    if (root.isConnected) mounted = true;
    else if (mounted) { handle.destroy(); return; }
    if (!destroyed && !resolved && expiresAt && expiresAt <= Date.now()) finish('expired');
  }
  const onPageHide = () => wipe();
  globalThis.addEventListener?.('pagehide', onPageHide);
  syncKept(); tick();
  timer = setInterval(tick, 1000);
  host.appendChild(root);

  const handle = {
    el: root,
    get resolved() { return resolved; },
    expire() { finish('expired'); },
    markResolvedElsewhere(state) { if (!resolved) finish(state === 'saved' ? 'saved' : state === 'expired' ? 'expired' : 'cancelled', { elsewhere: true }); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      wipe();
      clearInterval(timer);
      globalThis.removeEventListener?.('pagehide', onPageHide);
      root.remove();
    },
  };
  return handle;
}

/**
 * Owner sign-in approval for a protected login fill that the backend already
 * prepared (credential.pendingLogin). Login only: no other account action.
 * Shows metadata only. Returns { el, destroy() }.
 */
export function mountPendingLoginCard(host, opts = {}) {
  ensureSecureAccessStyles();
  const cred = opts.credential || {};
  const fetchJson = opts.fetchJson;
  const base = `${SECURE_ACCESS_API}/credentials/${encodeURIComponent(cred.id || '')}`;
  const origin = cred.loginOrigin || cred.origin || '';
  const site = siteOf(origin);
  const card = askForm({
    id: `sa-login-${String(cred.id || '').replace(/[^a-zA-Z0-9_-]/g, '')}`,
    title: `Use your ${cred.label || site} login?`,
    note: cred.identifier ? `${cred.identifier} on ${site}` : site,
  });
  const root = el('section', { 'data-secure-access-login': cred.id || '' }, card.form);
  card.form.addEventListener('submit', (event) => event.preventDefault());
  let done = false;
  const resolve = (status) => {
    if (done) return;
    done = true;
    try { opts.onResolved?.({ credentialId: cred.id, status, label: cred.label || '', origin }); } catch { /* metadata only */ }
  };
  const outcome = async (verified) => {
    try {
      await postJson(fetchJson, `${base}/outcome`, { verified });
      card.settle(verified ? 'Signed in' : 'Sign-in did not work', verified ? '' : 'You can change it in Settings > Saved access.');
      resolve(verified ? 'login_verified' : 'login_failed');
    } catch (error) { card.error.textContent = secureAccessErrorText(error, 'Could not record that. Try again.'); }
  };
  const use = askButton('yes', 'Use login');
  const cancel = askButton('no', 'Cancel');
  card.foot.append(cancel, use);
  use.addEventListener('click', async () => {
    card.error.textContent = '';
    use.disabled = true; cancel.disabled = true; use.textContent = 'Signing in…';
    try {
      const out = await postJson(fetchJson, `${base}/login/submit`, { confirm: true });
      if (out?.transferred === false) { card.settle('Sign-in was not sent', 'Nothing changed.'); resolve('login_not_sent'); return; }
      card.settle('Did it work?', `The sign-in was sent to ${site}.`,
        askButton('no', 'Not sure', { onclick: () => { card.settle('Sign-in sent', ''); resolve('login_submitted'); } }),
        askButton('no', 'No', { onclick: () => outcome(false) }), askButton('yes', 'Yes', { onclick: () => outcome(true) }));
    } catch (error) {
      card.error.textContent = secureAccessErrorText(error, 'Sign-in could not be sent. It may have expired.');
      use.disabled = false; cancel.disabled = false; use.textContent = 'Use login';
    }
  });
  cancel.addEventListener('click', async () => {
    use.disabled = true; cancel.disabled = true;
    try { await postJson(fetchJson, `${base}/login/cancel`, {}); } catch { /* best effort */ }
    card.settle('Cancelled', 'Nothing was sent.');
    resolve('login_declined');
  });
  host.appendChild(root);
  return { el: root, get resolved() { return done; }, destroy() { root.remove(); } };
}

/**
 * Metadata-only continuation text for the originating chat. Never includes
 * secrets, form drafts or identifiers typed by the user.
 */
export function secureAccessContinuationText(meta = {}) {
  const label = String(meta.label || 'access').replace(/[\r\n]+/g, ' ').slice(0, 80);
  const origin = String(meta.origin || '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  if (meta.status === 'saved') return `[Secure access saved] ${label} for ${origin} is ready (access id ${String(meta.credentialId || '').slice(0, 80)}). Please continue.`;
  if (meta.status === 'login_submitted' || meta.status === 'login_verified') return `[Secure sign-in approved] Sign-in to ${origin} with ${label} was ${meta.status === 'login_verified' ? 'confirmed working' : 'submitted (outcome not yet confirmed)'}. Please continue.`;
  if (meta.status === 'login_failed') return `[Secure sign-in failed] I confirmed sign-in to ${origin} with ${label} did not work.`;
  if (meta.status === 'login_declined' || meta.status === 'login_not_sent') return `[Secure sign-in declined] Sign-in to ${origin} was not submitted.`;
  if (meta.status === 'expired') return `[Secure access expired] The ${label} request for ${origin} expired without saving anything.`;
  return `[Secure access declined] I cancelled the ${label} request for ${origin}. Nothing was saved.`;
}

// Long enough to read "Saved", short enough to give the message box back.
const RECEIPT_MS = 2500;

/**
 * Chat dock: polls pending request metadata for the active session (every
 * 2.5s, only while the dock is visible and the page is not hidden) and mounts
 * one card per pending request. Existing cards are kept as-is so typed values
 * are never re-rendered away. Returns { setSession(id), refresh(), destroy() }.
 * Where the host sits on screen is ask-dock.js's job.
 */
export function mountSecureAccessDock(host, opts = {}) {
  ensureSecureAccessStyles();
  const fetchJson = opts.fetchJson;
  const intervalMs = Math.max(2000, Math.min(3000, Number(opts.intervalMs) || 2500));
  const cards = new Map();
  const handled = new Set();
  let sessionId = String(opts.sessionId || '').trim();
  let status = null;
  let timer = null;
  let inflight = false;
  let destroyed = false;
  host.hidden = true;

  const logins = new Map();
  const loginHandled = new Set();
  const syncHost = () => { host.hidden = cards.size === 0 && logins.size === 0; };
  function clearCards() {
    for (const card of cards.values()) card.destroy();
    cards.clear();
    for (const card of logins.values()) card.destroy();
    logins.clear();
    host.hidden = true;
  }
  // Pending protected sign-ins (credential.pendingLogin) shown in the chat
  // feed so the owner can approve without opening Settings. When the backend
  // exposes loginSessionId only the matching chat shows the card.
  async function refreshPendingLogins(sid) {
    const res = await fetchJson(`${SECURE_ACCESS_API}/credentials`).catch(() => null);
    if (destroyed || sid !== sessionId || !res) return;
    const pending = (Array.isArray(res.credentials) ? res.credentials : [])
      .filter((c) => c && c.pendingLogin === true && (!c.loginSessionId || c.loginSessionId === sid))
      .filter((c) => { const t = Date.parse(c.loginExpiresAt || ''); return !t || t > Date.now(); });
    const ids = new Set(pending.map((c) => c.id));
    for (const [id, card] of logins) {
      if (!ids.has(id) && !card.resolved) { card.destroy(); logins.delete(id); }
    }
    for (const cred of pending) {
      if (logins.has(cred.id) || loginHandled.has(`${cred.id}:${cred.loginPreparedAt || ''}`)) continue;
      const key = `${cred.id}:${cred.loginPreparedAt || ''}`;
      const card = mountPendingLoginCard(host, {
        credential: cred, fetchJson,
        onResolved: async (meta) => {
          loginHandled.add(key);
          setTimeout(() => { logins.get(cred.id)?.destroy(); logins.delete(cred.id); syncHost(); }, RECEIPT_MS);
          const blocking = await fetchJson(`${SECURE_ACCESS_API}/blocking/${encodeURIComponent(cred.id)}`).then((r) => r?.blocking === true).catch(() => false);
          try { opts.onResolved?.({ ...meta, requestId: `login:${key}`, local: true, sessionId: sid, blocking }); } catch { /* metadata only */ }
        },
      });
      logins.set(cred.id, card);
    }
  }
  async function refresh() {
    if (destroyed || inflight || !sessionId) return;
    if (globalThis.document?.visibilityState === 'hidden') return;
    inflight = true;
    const sid = sessionId;
    try {
      if (!status) status = await fetchJson(`${SECURE_ACCESS_API}/status`).catch(() => null);
      const res = await fetchJson(`${SECURE_ACCESS_API}/requests?sessionId=${encodeURIComponent(sid)}`);
      if (destroyed || sid !== sessionId) return;
      const list = Array.isArray(res?.requests) ? res.requests.filter((r) => r && r.sessionId === sid) : [];
      const byId = new Map(list.map((r) => [r.id, r]));
      for (const [id, card] of cards) {
        const meta = byId.get(id);
        if (card.resolved) continue;
        if (!meta || meta.status !== 'pending') card.markResolvedElsewhere(meta?.status || 'expired');
      }
      for (const req of list) {
        if (req.status !== 'pending' || cards.has(req.id) || handled.has(req.id)) continue;
        const card = mountSecureAccessCard(host, {
          request: req,
          status: status || {},
          fetchJson,
          onResolved: async (meta) => {
            handled.add(meta.requestId);
            setTimeout(() => { cards.get(meta.requestId)?.destroy(); cards.delete(meta.requestId); syncHost(); }, RECEIPT_MS);
            const blocking = await fetchJson(`${SECURE_ACCESS_API}/blocking/${encodeURIComponent(meta.requestId)}`).then((r) => r?.blocking === true).catch(() => false);
            try { opts.onResolved?.({ ...meta, sessionId: sid, blocking }); } catch { /* metadata callback only */ }
          },
        });
        cards.set(req.id, card);
      }
      await refreshPendingLogins(sid);
      syncHost();
    } catch {
      // Metadata poll failures are silent; never log request payloads.
    } finally {
      inflight = false;
    }
  }
  let wasConnected = false;
  let nextIdleCheck = 0;
  function loop() {
    clearTimeout(timer);
    if (destroyed) return;
    // Route/page unmount: the host left the DOM, so wipe cards and stop polling.
    if (host.isConnected) wasConnected = true;
    else if (wasConnected) { api.destroy(); return; }
    if (typeof opts.getSessionId === 'function') {
      const live = String(opts.getSessionId() || '').trim();
      if (live && live !== sessionId) { clearCards(); sessionId = live; nextIdleCheck = 0; }
    }
    // Only the mobile dock supplies an idle signal. Check for a new turn every
    // tick, but leave active forms, login requests and desktop cadence alone.
    const idle = !cards.size && !logins.size && opts.isSessionIdle?.() === true;
    if ((!idle || Date.now() >= nextIdleCheck) && (isRendered(host.closest('.ask-dock')?.parentElement || host.parentElement || host) || cards.size || logins.size)) {
      nextIdleCheck = idle ? Date.now() + 10000 : 0;
      refresh();
    }
    timer = setTimeout(loop, intervalMs);
  }
  const onVisible = () => { if (globalThis.document?.visibilityState === 'visible') refresh(); };
  globalThis.document?.addEventListener?.('visibilitychange', onVisible);

  const api = {
    get sessionId() { return sessionId; },
    setSession(next) {
      const sid = String(next || '').trim();
      if (sid === sessionId) return;
      clearCards();
      sessionId = sid;
      refresh();
    },
    refresh,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(timer);
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      clearCards();
    },
  };
  loop();
  return api;
}

/**
 * Easy continuation for the originating chat: sends ONE metadata-only line
 * through the surface's normal queued send path. `send(text)` must be the
 * surface's existing chat send/queue function. Cancellations are sent too so
 * Prom stops waiting; expiry is reported only if no newer card resolved it.
 */
export function createSecureAccessContinuation(send) {
  const sent = new Set();
  return (meta = {}) => {
    // Only the device that resolved the card continues the chat, and expiry
    // is left to the backend/tool so Prom is not nudged by a timer.
    if (!meta.requestId || meta.local === false || meta.status === 'expired') return;
    // A model turn blocked on this card (secure_access request/fill) already receives the result.
    if (meta.blocking === true) return;
    if (sent.has(meta.requestId) || typeof send !== 'function') return;
    sent.add(meta.requestId);
    try { Promise.resolve(send(secureAccessContinuationText(meta), meta)).catch(() => {}); } catch { /* ignore */ }
  };
}
