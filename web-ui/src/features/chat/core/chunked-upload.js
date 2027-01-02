// Sends a large File in small pieces. Reading a whole video as base64 crashes
// phone browsers and exceeds the gateway's request limit.
export const UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024;
const LEGACY_LIMIT_BYTES = 36 * 1024 * 1024;
// Long enough to outlast a gateway restart, a dead spot or a locked phone.
const GIVE_UP_AFTER_MS = 30 * 60 * 1000;
const STALLED_WHILE_HIDDEN_MS = 3000;
const MAX_READ_FAILURES = 8;

export const newUploadId = () => `up_${Date.now().toString(36)}_${Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(36).padStart(7, '0')).join('')}`;

/** An unsent message goes back in front of anything typed since, once. */
export function withUnsentText(message, draft) {
  const typed = String(draft || '').trim();
  const restored = !message || typed === message || typed.startsWith(`${message}\n\n`);
  return restored ? typed : [message, typed].filter(Boolean).join('\n\n');
}

export const shouldChunkUpload = (file) => typeof file?.slice === 'function' && Number(file.size) > UPLOAD_CHUNK_BYTES;

export function readBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result || '').replace(/^data:[^,]*,/, '');
      if (base64) resolve(base64);
      else reject(new Error('Could not read file bytes'));
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read file bytes'));
    reader.readAsDataURL(blob);
  });
}

function stopIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('Request stopped');
  error.name = 'AbortError';
  throw error;
}

// Desktop transport. Mobile passes its own paired-gateway fetch instead.
export async function requestUploadJson(path, { method, body, signal }) {
  const response = await fetch(path, { method, body, signal, headers: { 'Content-Type': 'application/json' } });
  if (response.ok) return response.json();
  const json = await response.json().catch(() => null);
  throw Object.assign(new Error(json?.error || `HTTP ${response.status}`), { status: response.status, body: json });
}

// `request(path, init)` resolves parsed JSON, or throws with `status` and `body`.
// Resolves null when the gateway predates this route and the file still fits the
// old single-request upload.
// Reusing an `uploadId` continues that upload from the bytes the gateway kept.
export async function uploadFileInChunks(file, { filename, request, signal, onProgress, uploadId = newUploadId(), retryDelayMs = 700, giveUpAfterMs = GIVE_UP_AFTER_MS }) {
  // A locked phone suspends the upload, so keep the screen on where supported.
  // Never wait on it: the browser may leave the request pending.
  const holdScreen = () => globalThis.navigator?.wakeLock?.request?.('screen').catch(() => null);
  let wakeLock = holdScreen();
  let offset = 0;
  let failures = 0;
  let readFailures = 0;
  let lastProgressAt = Date.now();
  let attempt = null;
  let wake = () => {};
  const percent = () => Math.min(100, Math.floor((offset / file.size) * 100));
  // A request that was open while the phone slept or changed networks can hang
  // for minutes. Replace it as soon as the connection is usable again.
  const retryNow = () => { attempt?.abort(); wake(); };
  let hiddenAt = 0;
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    wakeLock = holdScreen();
    if (hiddenAt && Date.now() - hiddenAt > STALLED_WHILE_HIDDEN_MS) retryNow();
    hiddenAt = 0;
  };
  const onStop = () => retryNow();
  globalThis.addEventListener?.('online', retryNow);
  globalThis.document?.addEventListener('visibilitychange', onVisibility);
  signal?.addEventListener('abort', onStop);
  try {
    for (;;) {
      stopIfAborted(signal);
      let result;
      let base64 = '';
      attempt = new AbortController();
      try {
        // Safari also fails file reads while the connection is down.
        base64 = await readBase64(file.slice(offset, offset + UPLOAD_CHUNK_BYTES));
        readFailures = 0;
        result = await request('/api/canvas/upload-chunk', {
          method: 'POST',
          body: JSON.stringify({ uploadId, filename, offset, total: file.size, base64 }),
          timeoutMs: 120000,
          signal: attempt.signal,
        });
        // Mobile may return null for a truncated response. The gateway may
        // already have saved the piece, so retry with the same upload ID.
        if (result == null) throw new Error('Upload acknowledgement was interrupted.');
      } catch (error) {
        stopIfAborted(signal);
        const status = Number(error?.status || 0);
        if (offset === 0 && (status === 404 || status === 405)) {
          if (file.size <= LEGACY_LIMIT_BYTES) return null;
          throw new Error('Update and restart Prometheus on your computer to send files this large.');
        } else {
          const resumeAt = status === 409 ? Number(error?.body?.received) : NaN;
          const retryable = Number.isSafeInteger(resumeAt) || !status || status === 408 || status === 429 || status >= 500;
          failures += 1;
          if (!base64 && globalThis.navigator?.onLine !== false && (readFailures += 1) >= MAX_READ_FAILURES) throw error;
          if (!retryable || Date.now() - lastProgressAt > giveUpAfterMs) throw error;
          if (Number.isSafeInteger(resumeAt) && resumeAt !== offset) {
            offset = resumeAt;
            onProgress?.(percent());
          } else {
            onProgress?.(percent(), { waiting: true });
            await new Promise((resolve) => { wake = resolve; setTimeout(resolve, Math.min(8000, retryDelayMs * 2 ** Math.min(failures - 1, 8))); });
          }
          continue;
        }
      }
      if (!result.success) throw new Error(result.error || 'Upload was interrupted.');
      failures = 0;
      lastProgressAt = Date.now();
      offset = Number(result.received);
      onProgress?.(percent());
      if (result.done) return result;
    }
  } finally {
    globalThis.removeEventListener?.('online', retryNow);
    globalThis.document?.removeEventListener('visibilitychange', onVisibility);
    signal?.removeEventListener('abort', onStop);
    void wakeLock?.then((lock) => lock?.release()).catch(() => {});
  }
}
