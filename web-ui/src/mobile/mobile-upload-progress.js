import { registerReloadBlocker } from '../features/chat/app-reload-coordinator.js';
import { readComposerDraft, saveComposerDraft } from '../features/chat/composer-drafts.js';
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

// The page's paired-gateway requests, set by createMobileUploads.
let transport = {};

/** Requests for one gateway only. Switching gateways mid-upload must never redirect the file. */
export function uploadFetchFor(gatewayId, { pin, fetch } = transport) {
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
// Sends another open copy of the app took over from this one, by their upload ids.
const lost = new Map();
const idsOf = (files) => files.map((file) => file?.uploadId || '').join();
function lose(key, entry) {
  lost.set(key, entry.ids);
  if (held.get(key) === entry) held.delete(key);
}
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
let claimRetry;
async function claimWithoutLocks(key) {
  const id = `claim:${key}`;
  const owner = newUploadId();
  // Read and change the claim in one transaction. `change` returns whether it applied.
  const update = (change) => {
    let applied = false;
    return savedSends('readwrite', (store) => {
      const read = store.get(id);
      read.onsuccess = () => { applied = change(read.result, store); };
      return read;
    }).then(() => applied);
  };
  const write = (store) => { store.put({ owner, until: Date.now() + CLAIM_MS }, id); return true; };
  let busyUntil = 0;
  const claimed = await update((claim, store) => {
    if (claim && claim.until >= Date.now()) { busyUntil = claim.until; return false; }
    return write(store);
  }).catch(() => false);
  if (!claimed) {
    // A reload leaves the old page's claim behind. Look again as soon as it can expire.
    if (busyUntil) {
      clearTimeout(claimRetry);
      claimRetry = setTimeout(() => window.__pmMobileResumeUpload?.(), busyUntil - Date.now() + 250);
    }
    return false;
  }
  // False once another copy took over while this one was suspended; a storage error is not that.
  // `also` is written in the same transaction, only while this copy owns the send.
  const renew = (also) => update((claim, store) => {
    if (claim?.owner !== owner) return false;
    also?.(store);
    return write(store);
  }).catch(() => true);
  const timer = setInterval(async () => {
    if (await renew() || held.get(key) !== entry) return;
    lose(key, entry);
    clearInterval(timer);
    active.get(JSON.parse(key)[1])?.controller.abort();
  }, CLAIM_MS / 3);
  const entry = {
    renew,
    release() {
      clearInterval(timer);
      return update((claim, store) => claim?.owner === owner && !!store.delete(id)).catch(() => {});
    },
  };
  held.set(key, entry);
  return true;
}

/** False when another copy of the app took this chat's unfinished send over. */
async function stillOwned(sessionId, files) {
  for (const [key, ids] of lost) if (JSON.parse(key)[1] === sessionId && ids === idsOf(files)) return false;
  for (const [key, owner] of held) {
    if (JSON.parse(key)[1] !== sessionId || !owner.renew || await owner.renew()) continue;
    lose(key, owner);
    void owner.release();
    return false;
  }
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
  held.get(key).ids = idsOf(files);
  // Copying a large video takes a moment; the upload does not wait for it.
  held.get(key).saved = saved ? Promise.resolve(true)
    : savedSends('readwrite', (store) => { store.delete(queueKey(key)); return store.put(send, key); }).then(() => true, () => false);
}

const queueKey = (key) => `queue:${key}`;
/**
 * Keep the gateway queue id with a saved send before posting it, so a crash after the gateway answers
 * cannot queue it twice. False when another copy of the app owns the send now: do not post it.
 */
export async function noteUploadQueueId(gatewayId, sessionId, queueId, files) {
  const key = sendKey(gatewayId, sessionId);
  const owner = held.get(key);
  const note = await owner?.saved ? (store) => store.put(queueId, queueKey(key)) : undefined;
  if (lost.has(key) && lost.get(key) === idsOf(files)) return false;
  if (!owner?.renew) {
    if (note) await savedSends('readwrite', note);
    return true;
  }
  if (await owner.renew(note)) return true;
  lose(key, owner);
  void owner.release();
  return false;
}

async function dropSaved(key) {
  try { localStorage.removeItem(RESUMES_KEY + key); } catch { /* storage may be disabled */ }
  await savedSends('readwrite', (store) => { store.delete(queueKey(key)); return store.delete(key); }).catch(() => {});
}

/** The gateway has the send, or the user stopped it. */
export async function forgetUploadSend(gatewayId, sessionId) {
  const key = sendKey(gatewayId, sessionId);
  const owner = held.get(key);
  if (!owner?.saved) return;
  await owner.saved;
  if (held.get(key) !== owner) return; // another copy took it over
  await dropSaved(key);
  if (held.get(key) === owner) held.delete(key);
  await owner.release();
}

/** Hand an unfinished send to the next page for this chat. False if it was not saved. */
export async function releaseUploadSend(gatewayId, sessionId) {
  const key = sendKey(gatewayId, sessionId);
  const owner = held.get(key);
  if (!await owner?.saved) return false;
  if (held.get(key) !== owner) return false;
  held.delete(key);
  await owner.release();
  return true;
}

/** Hand an unfinished send to the chat's current page and start it there. */
export async function handOverUploadSend(gatewayId, sessionId, delayMs = 0) {
  if (!await releaseUploadSend(gatewayId, sessionId)) return false;
  setTimeout(() => window.__pmMobileResumeUpload?.(), delayMs);
  return true;
}

/** Return an unsent message to its composer. Large sends keep anything typed or attached since. */
export function restoreUnsent({ sessionId, message, files, skipFiles, key, attachments, input, shown, refreshFiles, refreshText }) {
  if (files.some((file) => file.uploadId)) {
    const draft = mergeUnsentDraft(message, files, shown && input ? input.value : readComposerDraft(key), attachments[sessionId] || []);
    attachments[sessionId] = draft.files;
    saveComposerDraft(key, draft.text);
    if (!shown) return;
    refreshFiles();
    if (input) input.value = draft.text;
    refreshText();
    return;
  }
  if (!skipFiles && !attachments[sessionId]?.length && files.length) {
    attachments[sessionId] = files;
    if (shown) refreshFiles();
  }
  if (!message || readComposerDraft(key)) return;
  saveComposerDraft(key, message);
  if (!shown || !input || input.value.trim()) return;
  input.value = message;
  refreshText();
}

/** After uploading: report failures, settle the user's row, and build what the model receives. Images that kept their bytes still go to it. */
export function settleUploads({ results, files, message, voiceSummary, turn, note, preview, toast, log }) {
  const failed = results.filter((r) => r.error);
  const seen = failed.filter((r) => r.isImage && r.base64).length;
  const s = (count) => (count === 1 ? '' : 's');
  if (failed.length > seen) toast(`${failed.length - seen} attachment upload failed`, 'error');
  else if (seen) toast(`${seen} image${s(seen)} sent for vision; workspace save failed.`, 'warn');
  if (turn) {
    turn.body ||= { text: message || 'Attached file(s)', attachments: [] };
    turn.body.attachments = files;
    turn.attachmentPreviews = files.map(preview);
    turn.uploadState = failed.length ? (failed.length === results.length ? 'upload_failed' : 'upload_partial') : (files.length ? 'uploaded' : 'ready');
  }
  if (failed.length) log('warn', seen ? `${failed.length} workspace upload${s(failed.length)} failed; image bytes are still attached for vision.` : `${failed.length} attachment upload${s(failed.length)} failed.`);
  else if (files.length) log('result', `Uploaded ${files.length} attachment${s(files.length)}.`);
  const text = voiceSummary ? [
    message || 'Please review the attached image.',
    '',
    '[REALTIME VOICE VISUAL CONTEXT]',
    'The image attached to this turn was summarized for the xAI realtime voice lane before this worker request:',
    voiceSummary,
    'Use this visual context directly. Do not say the image has not arrived unless there are no image attachments or visual summary.',
    '[/REALTIME VOICE VISUAL CONTEXT]',
  ].join('\n') : message;
  return {
    visionAttachments: files.filter((f) => f.kind === 'image' && f.base64 && f.mimeType).map((f) => ({ type: 'image', base64: f.base64, mimeType: f.mimeType, name: f.name })),
    messageForApi: buildMessageWithAttachments(text, files, note),
    // Never ask about a video that did not arrive; keep it in the composer.
    gaveUp: files.some((f) => f.uploadId && f.uploadState === 'failed'),
  };
}

/** Finish large sends that a reload, crash or chat switch interrupted, for as long as this page is open. */
export function attachUploadRecovery({ page, gatewayId, sessionId, thread, send, showStatus, events }) {
  const resume = () => {
    const [gateway, sid] = [gatewayId(), sessionId()];
    if (!page.isConnected || !gateway || !sid || window.ws?.readyState !== 1) return;
    void resumeUploadSend(gateway, sid, (saved) => {
      const rows = thread();
      const stale = saved.clientRequestId ? rows.findIndex((turn) => turn?.role === 'user' && turn._clientRequestId === saved.clientRequestId) : -1;
      if (stale >= 0) rows.splice(stale, 1);
      return send(saved.message, { ...saved.options, attachments: saved.files, resumedUpload: true, clientRequestId: saved.clientRequestId, queueId: saved.queueId });
    }, async (saved) => {
      if (saved.queueId) {
        const queue = await uploadFetchFor(gateway)(`/api/chat/mobile-queue?sessionId=${encodeURIComponent(sid)}&receiptId=${encodeURIComponent(saved.queueId)}`);
        if (!Array.isArray(queue?.items)) throw new Error('Could not check whether the message was queued.');
        if (queue.id === saved.queueId) return true;
      }
      if (!saved.clientRequestId) return false;
      const latest = await uploadFetchFor(gateway)(`/api/sessions/${encodeURIComponent(sid)}/history-page?limit=100`);
      if (!Array.isArray(latest?.items)) throw new Error('Could not check whether the message arrived.');
      return latest.items.some((row) => row?.clientRequestId === saved.clientRequestId);
    }).catch((error) => console.warn('[mobile upload] resume failed:', error));
  };
  window.__pmMobileResumeUpload = resume;
  window.__pmMobileShowUpload = (sid, text) => { if (page.isConnected && sid === sessionId()) showStatus(!!text, text); };
  events?.on?.('ws:open', resume);
  setTimeout(() => { if (isSendUploading(sessionId())) showStatus(false); resume(); }, 0);
  return () => events?.off?.('ws:open', resume);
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
    saved.queueId = await savedSends('readonly', (store) => store.get(queueKey(key)));
    if (await wasAccepted(saved)) { await dropSaved(key); return; }
    // A file that keeps crashing the app must not reopen it into the same crash.
    const resumes = Number(localStorage.getItem(RESUMES_KEY + key) || 0) + 1;
    if (Date.now() - saved.at > KEEP_MS || resumes > MAX_RESUMES) { await dropSaved(key); return; }
    localStorage.setItem(RESUMES_KEY + key, String(resumes));
    await send(saved);
  } finally {
    // Never started (gateway offline): let the next connection try again.
    if (held.get(key) === owner && !owner.saved) { held.delete(key); await owner.release(); }
  }
}

// Progress and Stop for attachment uploads, before a gateway turn exists.
export function createMobileUploads({ send, isShown, setStatus, pin, fetch }) {
  transport = { pin, fetch };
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
          if (isShown(sessionId)) setStatus(true, entry.text);
          else globalThis.__pmMobileShowUpload?.(sessionId, entry.text);
        },
      });
      return await stillOwned(sessionId, files) ? { results, stopped: false } : { results: [], stopped: true };
    } catch (error) {
      if (!options.controller.signal.aborted) throw error;
      return { results: [], stopped: true };
    } finally {
      if (active.get(sessionId) === entry) active.delete(sessionId);
      if (isShown(sessionId)) setStatus(false);
      else globalThis.__pmMobileShowUpload?.(sessionId, '');
    }
  }
  return {
    async queue(sessionId, files, fetch) {
      const { results, stopped } = await run(sessionId, files, { fetch, controller: new AbortController() });
      if (stopped) throw new Error('Upload stopped. Your message was not queued.');
      return results;
    },
    start: (sessionId, files, gatewayId) => run(sessionId, files, { fetch: uploadFetchFor(gatewayId), controller: new AbortController(), direct: true }),
    stop(sessionId) {
      const controller = active.get(sessionId)?.controller;
      controller?.abort();
      return !!controller;
    },
  };
}
