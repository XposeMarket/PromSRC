/**
 * Builds the bytes of a session file without redoing work for messages that
 * have not changed since the last save.
 *
 * A long chat is mostly finished turns with large tool traces. Scrubbing and
 * stringifying all of them again on every save held the gateway for 300-400 ms
 * each time in a 20 MB chat, several times per turn. A large message now keeps
 * its finished bytes together with a flat record of the values they were made
 * from. The next save compares the live message with that record, value by
 * value, and only rebuilds the message when something in it is different, so an
 * edit made in place anywhere in a trace is still written.
 *
 * The output is byte-for-byte JSON.stringify of the scrubbed session.
 */

/** Smaller messages are cheaper to rebuild than to remember. */
const KEEP_MIN_BYTES = 8 * 1024;
/** Kept bytes are for a chat that is being worked in: a turn can go minutes between saves. */
const KEEP_IDLE_MS = 10 * 60_000;
const KEEP_MAX_BYTES = 64 * 1024 * 1024;
const JOIN_BYTES = 256 * 1024;

const ARRAY = Symbol('array');
const OBJECT = Symbol('object');

interface KeptMessage { known: unknown[]; json: Buffer; weight: number }
interface KeptSession { messages: Map<string, KeptMessage>; bytes: number; usedAt: number }

export interface SessionSnapshot {
  /** The file contents, in order. */
  chunks: Buffer[];
  /** Approximate memory held by the live session. */
  weight: number;
}

const kept = new Map<string, KeptSession>();
let releaseTimer: NodeJS.Timeout | null = null;

function plainKeys(value: object): string[] | null {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  return Object.keys(value);
}

/** Flatten a value into `out`. Returns its weight, or -1 if it is not plain JSON data. */
function record(value: unknown, out: unknown[], depth = 0): number {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return -1;
    out.push(value);
    return typeof value === 'string' ? value.length + 8 : 8;
  }
  if (depth > 64) return -1;
  let weight = 32;
  if (Array.isArray(value)) {
    out.push(ARRAY, value.length);
    for (let i = 0; i < value.length; i++) {
      const child = record(value[i], out, depth + 1);
      if (child < 0) return -1;
      weight += child;
    }
    return weight;
  }
  const keys = plainKeys(value);
  if (!keys) return -1;
  out.push(OBJECT, keys.length);
  for (const key of keys) {
    out.push(key);
    const child = record((value as Record<string, unknown>)[key], out, depth + 1);
    if (child < 0) return -1;
    weight += key.length + child;
  }
  return weight;
}

/** Is `value` still exactly what was recorded from position `at`? Returns the next position, or -1. */
function unchanged(value: unknown, known: unknown[], at: number): number {
  if (value === null || typeof value !== 'object') return at < known.length && Object.is(known[at], value) ? at + 1 : -1;
  if (Array.isArray(value)) {
    if (known[at] !== ARRAY || known[at + 1] !== value.length) return -1;
    at += 2;
    for (let i = 0; i < value.length; i++) {
      at = unchanged(value[i], known, at);
      if (at < 0) return -1;
    }
    return at;
  }
  if (known[at] !== OBJECT) return -1;
  const keys = plainKeys(value);
  if (!keys || known[at + 1] !== keys.length) return -1;
  at += 2;
  for (const key of keys) {
    if (known[at] !== key) return -1;
    at = unchanged((value as Record<string, unknown>)[key], known, at + 1);
    if (at < 0) return -1;
  }
  return at;
}

/**
 * Where to look for a message's kept bytes. Only a hint: `unchanged` decides.
 * Not object identity, because rewriting a history replaces every message with a copy.
 */
function messageKey(message: any): string {
  return `${message.messageId || ''}\0${message.role || ''}\0${message.timestamp || ''}`;
}

function releaseIdle(now = Date.now()): void {
  for (const [id, entry] of kept) if (now - entry.usedAt >= KEEP_IDLE_MS) kept.delete(id);
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = null;
  if (!kept.size) return;
  releaseTimer = setTimeout(() => releaseIdle(), KEEP_IDLE_MS);
  releaseTimer.unref?.();
}

function limitKeptBytes(current: string): void {
  let total = 0;
  for (const entry of kept.values()) total += entry.bytes;
  if (total <= KEEP_MAX_BYTES) return;
  const oldestFirst = [...kept.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
  // The chat being saved goes last: it is the one most likely to be saved again.
  for (const [id, entry] of [...oldestFirst.filter(([key]) => key !== current), ...oldestFirst.filter(([key]) => key === current)]) {
    if (total <= KEEP_MAX_BYTES) return;
    kept.delete(id);
    total -= entry.bytes;
  }
}

export function forgetSessionSnapshot(sessionId: string): void {
  kept.delete(sessionId);
}

export function getSessionSnapshotStatus(): { sessions: number; messages: number; bytes: number } {
  let messages = 0;
  let bytes = 0;
  for (const entry of kept.values()) { messages += entry.messages.size; bytes += entry.bytes; }
  return { sessions: kept.size, messages, bytes };
}

/**
 * One step per message, so the caller decides whether to run straight through
 * (a synchronous flush) or to let other work in between (the background save).
 * Finished messages are kept as they are built: a save that is overtaken by a
 * newer one still leaves the next attempt with less to do.
 *
 * `shell` is the scrubbed session; its own history value is ignored.
 */
export function* buildSessionSnapshot<M extends object>(
  sessionId: string,
  shell: Record<string, unknown>,
  history: readonly M[],
  scrubMessage: (message: M) => unknown,
): Generator<void, SessionSnapshot, void> {
  const chunks: Buffer[] = [];
  let pending: string[] = [];
  let pendingLength = 0;
  let weight = 0;
  const flush = () => {
    if (!pendingLength) return;
    chunks.push(Buffer.from(pending.join(''), 'utf8'));
    pending = [];
    pendingLength = 0;
  };
  const text = (value: string) => {
    pending.push(value);
    pendingLength += value.length;
    weight += value.length;
    if (pendingLength >= JOIN_BYTES) flush();
  };

  let entry = kept.get(sessionId);
  if (!entry) { entry = { messages: new Map(), bytes: 0, usedAt: Date.now() }; kept.set(sessionId, entry); }
  const own = entry;
  own.usedAt = Date.now();
  const messages = history.slice();
  const seen = new Set<string>();
  const forget = (key: string) => {
    const old = own.messages.get(key);
    if (old && own.messages.delete(key)) own.bytes -= old.json.length;
  };

  text('{');
  let first = true;
  for (const [key, value] of Object.entries(shell)) {
    if (key !== 'history') {
      const json = JSON.stringify(value);
      if (json === undefined) continue;
      text(`${first ? '' : ','}${JSON.stringify(key)}:${json}`);
      first = false;
      continue;
    }
    text(`${first ? '' : ','}"history":[`);
    first = false;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      if (i) text(',');
      const isObject = !!message && typeof message === 'object';
      let at = isObject ? messageKey(message) : '';
      while (isObject && seen.has(at)) at += '\0again';
      seen.add(at);
      const old = isObject ? own.messages.get(at) : undefined;
      if (old && unchanged(message, old.known, 0) === old.known.length) {
        flush();
        chunks.push(old.json);
        weight += old.weight;
      } else {
        if (old) forget(at);
        const json = JSON.stringify(scrubMessage(message)) ?? 'null';
        const known: unknown[] = [];
        const messageWeight = isObject && json.length >= KEEP_MIN_BYTES ? record(message, known) : -1;
        if (messageWeight < 0) text(json);
        else {
          flush();
          const bytes = Buffer.from(json, 'utf8');
          chunks.push(bytes);
          weight += messageWeight;
          own.messages.set(at, { known, json: bytes, weight: messageWeight });
          own.bytes += bytes.length;
        }
      }
      yield;
    }
    text(']');
  }
  text('}');
  flush();

  for (const key of [...own.messages.keys()]) if (!seen.has(key)) forget(key);
  if (!own.messages.size && kept.get(sessionId) === own) kept.delete(sessionId);
  limitKeptBytes(sessionId);
  releaseIdle();
  return { chunks, weight: Math.max(1, weight) };
}

export function runSessionSnapshot(steps: Generator<void, SessionSnapshot, void>): SessionSnapshot {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}
