// A background worker's own file-change card, per execution (root or follow-up
// round). Used by the worker side sheet on both surfaces; never by the parent.
// Archived rounds keep no diff copy in client storage: each round's card is
// looked up from its own execution record.

const hasFiles = (payload) => Array.isArray(payload?.files) && payload.files.length > 0;

/** Card-sized file changes for the in-memory cache: diff bodies stay on the server record. */
export function cardFileChanges(fileChanges) {
  return hasFiles(fileChanges)
    ? { ...fileChanges, files: fileChanges.files.slice(0, 200).map(({ diffPreview, ...file }) => file) }
    : null;
}
const terminal = (status) => ['completed', 'failed', 'timed_out'].includes(String(status || '').trim().toLowerCase());

/**
 * Read-only, in-memory lookup of an execution's own file changes from
 * GET /api/background/<executionId>/status, for records cached before the
 * detail view carried them. Accepted only when the status names exactly the
 * same execution and parent session. Card-sized, bounded cache; one request per
 * execution at a time; a transient failure may retry on a later opening after a
 * cooldown, a 404 is final. Nothing is written to history or storage.
 */
export function createBackgroundFileChangesLoader({ fetchStatus, onLoaded, now = () => Date.now(), maxEntries = 48, retryMs = 30_000 } = {}) {
  const cache = new Map(); // key -> { value } | { retryAt }
  const inflight = new Set();
  let version = 0;
  const remember = (key, entry) => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  };
  function ensure(executionId, parentSessionId) {
    const id = String(executionId || '').trim();
    const parent = String(parentSessionId || '').trim();
    if (!id || !parent || typeof fetchStatus !== 'function') return null;
    const key = `${parent}\u0000${id}`;
    const entry = cache.get(key);
    if (entry && 'value' in entry) return entry.value;
    if (inflight.has(key) || (entry && now() < entry.retryAt)) return null;
    inflight.add(key);
    Promise.resolve()
      .then(() => fetchStatus(id))
      .then((response) => {
        const status = response?.status && typeof response.status === 'object' ? response.status : response;
        const owned = String(status?.id || '').trim() === id && String(status?.spawnerSessionId || '').trim() === parent;
        remember(key, { value: owned ? cardFileChanges(status.fileChanges) : null });
      })
      .catch((error) => remember(key, Number(error?.status) === 404 ? { value: null } : { retryAt: now() + retryMs }))
      .finally(() => {
        inflight.delete(key);
        if (!cache.get(key)?.value) return;
        version += 1;
        try { onLoaded?.(id); } catch {}
      });
    return null;
  }
  return { ensure, get version() { return version; }, get size() { return cache.size; } };
}

/**
 * Detail record whose current round and archived follow-up rounds each carry
 * only their own execution's file changes; a round never borrows another's.
 */
export function backgroundRecordWithOwnFileChanges(record, loader) {
  if (!record || typeof record !== 'object' || !loader) return record;
  const parent = record.sessionId;
  const own = (item, executionId) => {
    if (!item || hasFiles(item.fileChanges) || !terminal(item.status || 'completed')) return item;
    const loaded = loader.ensure(executionId, parent);
    return loaded ? { ...item, fileChanges: loaded } : item;
  };
  const next = terminal(record.status) ? own(record, record.executionId || record.id) : record;
  if (!Array.isArray(record.rounds) || !record.rounds.length) return next;
  const rounds = record.rounds.map((round) => own(round, round?.executionId));
  return rounds.some((round, index) => round !== record.rounds[index]) ? { ...next, rounds } : next;
}
