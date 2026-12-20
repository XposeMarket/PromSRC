// Full assignment text for background-agent sheets (desktop + mobile).
//
// The sheet renders each round's assignment (root task, follow-up prompts) as
// a user message. Tool polls only carry a 160-char `promptPreview` and the live
// queued frame caps its task text, so a lane rebuilt from a status poll or from
// local storage showed the prompt cut mid-word ("... In yo"). The gateway's UI
// status route (GET /api/background/<executionId>/status) carries the full
// prompt; this read-only loader asks it once per execution and upgrades only
// text that is a strict prefix of the full prompt. Nothing is written to
// history or storage.

// The poll preview is 160 chars and every other source is longer, so shorter
// text was never cut and needs no lookup.
export const BACKGROUND_PROMPT_LOOKUP_MIN_CHARS = 120;

const normalizePromptText = (value) => String(value || '')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/(?:\.{3}|\u2026)$/, '')
  .trim();

/** True when `full` is a longer version of `partial` (same text, cut short). */
export function isFullerBackgroundPrompt(full, partial) {
  const a = normalizePromptText(full);
  const b = normalizePromptText(partial);
  return !!a && a.length > b.length && a.startsWith(b);
}

/**
 * The text to keep when a frame brings `incoming` for a prompt that may
 * already hold `current`: a later partial copy never replaces a fuller one.
 */
export function preferFullBackgroundPrompt(current, incoming) {
  const now = String(current || '').trim();
  const next = String(incoming || '').trim();
  if (!next) return now;
  if (!now) return next;
  return isFullerBackgroundPrompt(now, next) ? now : next;
}

/**
 * Read-only lookup of an execution's full prompt from its UI status. Accepted
 * only when the status names exactly the same execution and parent session.
 * Bounded cache, one request per execution at a time, a transient failure may
 * retry after a cooldown, a 404 (or an answer without a prompt) is final.
 */
export function createBackgroundPromptLoader({ fetchStatus, onLoaded, now = () => Date.now(), maxEntries = 64, retryMs = 30_000 } = {}) {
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
        const prompt = owned && typeof status?.prompt === 'string' ? status.prompt.trim() : '';
        remember(key, { value: prompt || null });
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
 * Detail record whose root task, current follow-up prompt and archived round
 * prompts are the full text once known. The source record is never mutated;
 * an unchanged record is returned as-is.
 */
export function backgroundRecordWithFullPrompts(record, loader) {
  if (!record || typeof record !== 'object' || !loader) return record;
  const parent = record.sessionId;
  const upgrade = (text, executionId) => {
    const local = String(text || '');
    if (normalizePromptText(local).length < BACKGROUND_PROMPT_LOOKUP_MIN_CHARS) return text;
    const full = loader.ensure(executionId, parent);
    return full && isFullerBackgroundPrompt(full, local) ? full : text;
  };
  const changes = {};
  // The root execution's id is the lane id: its assignment is the root task.
  for (const field of ['task', 'prompt', 'taskPrompt']) {
    const value = upgrade(record[field], record.id);
    if (value !== record[field]) changes[field] = value;
  }
  if (record.followUpRound && record.executionId && record.executionId !== record.id) {
    const value = upgrade(record.roundPrompt, record.executionId);
    if (value !== record.roundPrompt) changes.roundPrompt = value;
  }
  let rounds = null;
  if (Array.isArray(record.rounds) && record.rounds.length) {
    const next = record.rounds.map((round) => {
      if (!round?.round || !round.executionId) return round;
      const prompt = upgrade(round.prompt, round.executionId);
      return prompt === round.prompt ? round : { ...round, prompt };
    });
    if (next.some((round, index) => round !== record.rounds[index])) rounds = next;
  }
  if (!rounds && !Object.keys(changes).length) return record;
  return { ...record, ...changes, ...(rounds ? { rounds } : {}) };
}
