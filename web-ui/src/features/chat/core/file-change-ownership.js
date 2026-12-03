// File-change cards belong to the turn that made the edits. A background
// worker's diff and checkpoint live on its own record (and its side sheet);
// they are never appended to, or restored from, the parent chat turn.

function hasFiles(payload) {
  return Array.isArray(payload?.files) && payload.files.length > 0;
}

/**
 * A group older clients wrote onto a parent turn is the parent's own only when
 * it is unambiguously `main` (source `main`, id absent or `main`; or no source
 * and id `main`). Worker (`background:*` / `bg_*`), unknown and conflicting
 * groups are not the parent's, so they can never surface a Restore there.
 */
export function isParentOwnedFileChangeGroup(group) {
  if (!group || typeof group !== 'object') return false;
  const source = String(group.source || '').trim();
  const id = String(group.id || '').trim();
  if (source) return source === 'main' && (!id || id === 'main');
  return id === 'main';
}

/**
 * The parent turn's own file changes, for commit and for display of saved
 * rows. Flat payloads pass through untouched. Grouped payloads keep only main
 * groups; a top-level checkpoint belongs to a lone main group (by source,
 * never by array position). Worker-only payloads have no parent card.
 */
export function parentOwnedFileChanges(fileChanges) {
  if (!fileChanges || typeof fileChanges !== 'object') return null;
  if (!Array.isArray(fileChanges.groups)) return hasFiles(fileChanges) ? fileChanges : null;
  const own = fileChanges.groups
    .filter(isParentOwnedFileChangeGroup)
    .map((group) => ({ group, data: group.fileChanges && typeof group.fileChanges === 'object' ? group.fileChanges : group }))
    .filter(({ data }) => hasFiles(data));
  if (!own.length) return null;
  if (own.length === 1) {
    const { data } = own[0];
    const top = fileChanges.checkpoint && typeof fileChanges.checkpoint === 'object' ? fileChanges.checkpoint : null;
    return top && !data.checkpoint ? { ...data, checkpoint: top } : data;
  }
  return { groups: own.map(({ group, data }) => ({ ...group, fileChanges: data })) };
}

/**
 * Card-sized copy (paths, counts, own checkpoint id) for client caches such as
 * archived follow-up rounds. Diff bodies stay on the server record.
 */
export function compactFileChangesForCard(fileChanges, maxFiles = 200) {
  if (!hasFiles(fileChanges)) return null;
  const files = fileChanges.files.slice(0, maxFiles).map((file) => ({
    path: String(file?.path || ''),
    displayPath: String(file?.displayPath || file?.path || ''),
    status: String(file?.status || 'modified'),
    insertions: Number(file?.insertions) || 0,
    deletions: Number(file?.deletions) || 0,
    ...(file?.binary === true ? { binary: true } : {}),
  }));
  const checkpoint = fileChanges.checkpoint && typeof fileChanges.checkpoint === 'object' && fileChanges.checkpoint.id
    ? { id: String(fileChanges.checkpoint.id), createdAt: Number(fileChanges.checkpoint.createdAt) || 0, snapshotCount: Number(fileChanges.checkpoint.snapshotCount) || 0 }
    : null;
  return {
    summary: {
      fileCount: Math.max(fileChanges.files.length, Number(fileChanges.summary?.fileCount) || 0),
      insertions: Number(fileChanges.summary?.insertions) || files.reduce((sum, file) => sum + file.insertions, 0),
      deletions: Number(fileChanges.summary?.deletions) || files.reduce((sum, file) => sum + file.deletions, 0),
    },
    files,
    ...(checkpoint ? { checkpoint } : {}),
  };
}

function terminalStatus(status) {
  return ['completed', 'failed', 'timed_out'].includes(String(status || '').trim().toLowerCase());
}

const LOADER_MAX_ENTRIES = 48;
const LOADER_RETRY_MS = 30_000;

/**
 * Read-only, in-memory lookup of a worker execution's own file changes from
 * GET /api/background/<executionId>/status, for records cached before the
 * detail view carried them. Accepted only when the status names exactly the
 * same execution and parent session. Results are card-sized and the cache is
 * bounded; a transient failure may retry on a later opening after a cooldown
 * (one request per execution at a time). Nothing is written to history or
 * storage.
 */
export function createBackgroundFileChangesLoader({ fetchStatus, onLoaded, now = () => Date.now(), maxEntries = LOADER_MAX_ENTRIES, retryMs = LOADER_RETRY_MS } = {}) {
  const cache = new Map(); // key -> { value } | { retryAt }
  const inflight = new Set();
  let version = 0;
  function remember(key, entry) {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  }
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
        const owned = !!status
          && String(status.id || '').trim() === id
          && String(status.spawnerSessionId || '').trim() === parent;
        remember(key, { value: owned ? compactFileChangesForCard(status.fileChanges) : null });
      })
      .catch((error) => {
        // Not found is a definite answer; anything else may recover later.
        if (Number(error?.status || 0) === 404) remember(key, { value: null });
        else remember(key, { retryAt: now() + retryMs });
      })
      .finally(() => {
        inflight.delete(key);
        if (cache.get(key)?.value) {
          version += 1;
          try { onLoaded?.(id); } catch {}
        }
      });
    return null;
  }
  return {
    ensure,
    get version() { return version; },
    get size() { return cache.size; },
  };
}

/**
 * Detail record whose current round and archived follow-up rounds each carry
 * only their own execution's file changes. Missing data on a terminal round is
 * looked up by that round's execution id; a round never borrows another's.
 */
export function backgroundRecordWithOwnFileChanges(record, loader) {
  if (!record || typeof record !== 'object' || !loader) return record;
  const parent = String(record.sessionId || '').trim();
  let next = record;
  if (!hasFiles(record.fileChanges) && terminalStatus(record.status)) {
    const loaded = loader.ensure(String(record.executionId || record.id || ''), parent);
    if (loaded) next = { ...next, fileChanges: loaded };
  }
  if (Array.isArray(record.rounds) && record.rounds.length) {
    let changed = false;
    const rounds = record.rounds.map((round) => {
      if (!round || hasFiles(round.fileChanges) || !terminalStatus(round.status || 'completed')) return round;
      const loaded = loader.ensure(String(round.executionId || ''), parent);
      if (!loaded) return round;
      changed = true;
      return { ...round, fileChanges: loaded };
    });
    if (changed) next = { ...next, rounds };
  }
  return next;
}
