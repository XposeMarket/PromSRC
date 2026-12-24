import { registerReloadBlocker } from '../features/chat/app-reload-coordinator.js';
import { newUploadId, shouldChunkUpload } from '../features/chat/core/chunked-upload.js';

export function buildMessageWithAttachments(text, files, uploadNote) {
  const msg = String(text || '').trim();
  const blocks = [];
  for (const f of files) {
    if (f.kind === 'text' && f.text) {
      blocks.push(`--- ${f.name} (${f.mimeType || 'text/plain'}, ${f.sizeLabel}) ---\n${String(f.text).slice(0, 12000)}`);
    } else if (f.kind !== 'image') {
      blocks.push(`[Attached file: ${f.name} (${f.mimeType || 'application/octet-stream'}, ${f.sizeLabel})]`);
    }
  }
  if (!blocks.length) return `${msg}${uploadNote}`;
  return `${msg || 'Please review the attached file(s).'}\n\n[Attached files]\n${blocks.join('\n\n')}${uploadNote}`;
}

// Uploads outlive one chat page: recovery can rebuild the page, so this state
// belongs to the app, and an update must not reload the app underneath it.
const active = new Map();
registerReloadBlocker(() => active.size > 0);

/** Pill text while this chat uploads, or ''. */
export const uploadStatusText = (sessionId) => active.get(sessionId)?.text || '';
/** True while a send is uploading, before the gateway knows about its turn. */
export const isSendUploading = (sessionId) => !!active.get(sessionId)?.direct;

/** Requests for one gateway only. Switching gateways mid-upload must never redirect the file. */
export function uploadFetchFor(gatewayId, pin, fetch) {
  try { return pin(gatewayId); } catch { /* not paired: the same check, made on every request */ }
  return (path, options) => {
    if (window.__pmMobileActiveGatewayId !== gatewayId) throw Object.assign(new Error('This chat’s gateway changed.'), { status: 400 });
    return fetch(path, options);
  };
}

/** Put an unsent message back without losing what was typed or attached since. */
export function mergeUnsentDraft(message, files, draft = '', attached = []) {
  const typed = String(draft || '').trim();
  return {
    text: !message || typed.includes(message) ? typed : [message, typed].filter(Boolean).join('\n\n'),
    files: [...files.filter((file) => !attached.includes(file)), ...attached],
  };
}

// iOS can close the app mid-upload. Large sends are kept on the device until
// the gateway has them, so opening the chat again continues where it stopped.
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_RESUMES = 10;
const RESUMES_KEY = 'pm.mobile.upload-resumes:';
const held = new Map();
const sendKey = (gatewayId, sessionId) => JSON.stringify([gatewayId, sessionId]);

function savedSends(mode, act) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('pm-unsent-uploads', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('sends');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('sends', mode);
      const request = act(tx.objectStore('sends'));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

// Browsers without Web Locks: a claim in the same database, renewed while the
// owner lives and free again soon after it dies.
const CLAIM_MS = 45_000;
async function claimWithoutLocks(key) {
  const id = `claim:${key}`;
  const owner = newUploadId();
  const take = () => new Promise((resolve, reject) => {
    let mine = false;
    savedSends('readwrite', (store) => {
      const read = store.get(id);
      read.onsuccess = () => {
        mine = !read.result || read.result.owner === owner || read.result.until < Date.now();
        if (mine) store.put({ owner, until: Date.now() + CLAIM_MS }, id);
      };
      return read;
    }).then(() => resolve(mine), reject);
  });
  if (!await take().catch(() => false)) return false;
  const renew = setInterval(() => { void take().catch(() => {}); }, CLAIM_MS / 3);
  held.set(key, { release() { clearInterval(renew); void savedSends('readwrite', (store) => store.delete(id)).catch(() => {}); } });
  return true;
}

// Only one open copy of the app may own an unfinished send. The browser drops
// the lock when that copy closes or crashes.
function hold(key) {
  if (held.has(key)) return Promise.resolve(true);
  if (!navigator.locks) return claimWithoutLocks(key);
  return new Promise((resolve) => {
    navigator.locks.request(`pm-upload:${key}`, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return undefined; }
      return new Promise((release) => { held.set(key, { release }); resolve(true); });
    }).catch(() => resolve(false));
  });
}

export async function rememberUploadSend({ gatewayId, sessionId, message, files, options, clientRequestId = '', saved = false }) {
  if (!files.some((f) => !f.base64 && shouldChunkUpload(f.file))) return;
  for (const f of files) f.uploadId ||= newUploadId();
  const key = sendKey(gatewayId, sessionId);
  if (held.get(key)?.saved || !await hold(key)) return;
  const send = { message, options, clientRequestId, at: Date.now(), files: files.map((f) => ({ ...f })) };
  // Copying a large video takes a moment; the upload does not wait for it.
  held.get(key).saved = saved ? Promise.resolve(true)
    : savedSends('readwrite', (store) => store.put(send, key)).then(() => true, () => false);
}

async function dropSaved(key) {
  try { localStorage.removeItem(RESUMES_KEY + key); } catch { /* storage may be disabled */ }
  await savedSends('readwrite', (store) => store.delete(key)).catch(() => {});
}

/** The gateway has the send, or the user stopped it. */
export async function forgetUploadSend(gatewayId, sessionId) {
  const key = sendKey(gatewayId, sessionId);
  const owner = held.get(key);
  if (!owner?.saved) return;
  await owner.saved;
  await dropSaved(key);
  if (held.get(key) === owner) held.delete(key);
  owner.release();
}

/** Hand an unfinished send to the next page for this chat. False if it was not saved. */
export async function releaseUploadSend(gatewayId, sessionId) {
  const key = sendKey(gatewayId, sessionId);
  const owner = held.get(key);
  if (!await owner?.saved) return false;
  held.delete(key);
  owner.release();
  return true;
}

/**
 * Continue a send the app was closed during. `send(saved)` starts it again.
 * `wasAccepted(saved)` asks the gateway first: the app can close after the gateway
 * took the message but before it heard back. If it throws, the send stays saved.
 */
export async function resumeUploadSend(gatewayId, sessionId, send, wasAccepted = async () => false) {
  const key = sendKey(gatewayId, sessionId);
  if (active.has(sessionId) || held.has(key) || !globalThis.indexedDB) return;
  if (!await hold(key)) return;
  const owner = held.get(key);
  try {
    // Read only once this copy owns it: another tab may have just finished it.
    const saved = await savedSends('readonly', (store) => store.get(key)).catch(() => null);
    if (!saved || active.has(sessionId)) return;
    if (await wasAccepted(saved)) { await dropSaved(key); return; }
    // A file that keeps crashing the app must not reopen it into the same crash.
    const resumes = Number(localStorage.getItem(RESUMES_KEY + key) || 0) + 1;
    if (Date.now() - saved.at > KEEP_MS || resumes > MAX_RESUMES) { await dropSaved(key); return; }
    localStorage.setItem(RESUMES_KEY + key, String(resumes));
    await send(saved);
  } finally {
    // Never started (gateway offline): let the next connection try again.
    if (held.get(key) === owner && !owner.saved) { held.delete(key); owner.release(); }
  }
}

// Progress and Stop for attachment uploads, before a gateway turn exists.
export function createMobileUploads({ send, isShown, showStatus, hideStatus }) {
  async function run(sessionId, files, options = {}) {
    if (!files.length) return { results: [], stopped: false };
    if (!files.some((f) => !f.base64 && shouldChunkUpload(f.file))) options = { ...options, quiet: true };
    const entry = { controller: options.controller, direct: options.direct === true, text: options.quiet ? '' : 'Uploading 0%' };
    active.set(sessionId, entry);
    try {
      const results = await send(files, {
        fetch: options.fetch,
        signal: options.controller.signal,
        onProgress: (percent, { waiting = false } = {}) => {
          entry.text = waiting ? `Upload paused at ${percent}%, reconnecting` : `Uploading ${percent}%`;
          if (isShown(sessionId)) showStatus(entry.text);
          else globalThis.__pmMobileShowUpload?.(sessionId, entry.text);
        },
      });
      return { results, stopped: false };
    } catch (error) {
      if (!options.controller.signal.aborted) throw error;
      return { results: [], stopped: true };
    } finally {
      if (active.get(sessionId) === entry) active.delete(sessionId);
      if (isShown(sessionId)) hideStatus();
      else globalThis.__pmMobileShowUpload?.(sessionId, '');
    }
  }
  return {
    async queue(sessionId, files, fetch) {
      const { results, stopped } = await run(sessionId, files, { fetch, controller: new AbortController() });
      if (stopped) throw new Error('Upload stopped. Your message was not queued.');
      return results;
    },
    start: (sessionId, files, fetch) => run(sessionId, files, { fetch, controller: new AbortController(), direct: true }),
    stop(sessionId) {
      const controller = active.get(sessionId)?.controller;
      controller?.abort();
      return !!controller;
    },
  };
}
