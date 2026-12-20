// Thread attention model for the desktop sidebar.
//
// One question per chat: what does it need from the user right now?
//   needs    - a question, an approval or a failed run is waiting (server decides)
//   ready    - the agent finished and the reply has not been read yet
//   working  - a run is in progress
//   snoozed  - the user said "not now" and nothing new has happened since
//   idle     - nothing owed
// Lists sort by when a chat came BACK to the user, never by tool chatter, so
// working chats do not jump around while they print output.

export const FINISH_GRACE_MS = 2000;
export const PINNED_VISIBLE_LIMIT = 5;
export const READY_VISIBLE_LIMIT = 3;

const REASON_LABELS = { task: 'Needs you', question: 'Question', approval: 'Approval', failed: 'Failed' };

const workingSeenAt = new Map(); // id -> first time we saw it working (stable order)
const workingLastAt = new Map(); // id -> last time we saw it working (finish grace)

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Forget grace/order bookkeeping (tests). */
export function resetAttentionClock() {
  workingSeenAt.clear();
  workingLastAt.clear();
}

/**
 * Classify one chat. `working` is the live client view of the run (thinking map
 * or server activeRun). A run that just stopped stays "working" for
 * FINISH_GRACE_MS so a turn that is about to continue does not flash "done";
 * anything that needs the user skips the grace.
 */
export function classifyAttention(session, { working = false, now = Date.now() } = {}) {
  const id = String(session?.id || '');
  if (working) {
    if (!workingSeenAt.has(id)) workingSeenAt.set(id, now);
    workingLastAt.set(id, now);
  }
  if (session?.snoozed === true) return { state: 'snoozed', reason: null, returnedAt: num(session?.snooze?.at) };
  if (session?.needsYou === true) {
    const reason = REASON_LABELS[session.attentionReason] ? session.attentionReason : 'question';
    return { state: 'needs', reason, returnedAt: num(session.attentionAt) || num(session.lastMessageAt) || num(session.updatedAt) };
  }
  const lastWorking = workingLastAt.get(id) || 0;
  const inGrace = !working && lastWorking > 0 && now - lastWorking < FINISH_GRACE_MS;
  if (working || inGrace) {
    return { state: 'working', reason: null, returnedAt: workingSeenAt.get(id) || now, graceRemainingMs: inGrace ? FINISH_GRACE_MS - (now - lastWorking) : 0 };
  }
  if (lastWorking) { workingSeenAt.delete(id); workingLastAt.delete(id); }
  if (session?.unread === true) {
    return { state: 'ready', reason: 'ready', returnedAt: num(session.lastMessageAt) || num(session.updatedAt) };
  }
  return { state: 'idle', reason: null, returnedAt: 0 };
}

export function attentionLabel(reason) {
  if (reason === 'ready') return 'Ready';
  return REASON_LABELS[reason] || '';
}

/** Group chats for the split Priority list. Needs/ready: newest return first. Working: stable start order. */
export function groupAttention(sessions, { isWorking = () => false, now = Date.now() } = {}) {
  const groups = { needs: [], ready: [], working: [], snoozed: [], idle: [] };
  const ids = new Set((sessions || []).map(s => String(s?.id || '')));
  for (const [id, at] of workingLastAt) {
    if (!ids.has(id) && now - at >= FINISH_GRACE_MS) { workingLastAt.delete(id); workingSeenAt.delete(id); }
  }
  let graceMs = 0;
  for (const session of sessions || []) {
    const info = classifyAttention(session, { working: isWorking(session), now });
    if (info.graceRemainingMs) graceMs = Math.max(graceMs, info.graceRemainingMs);
    groups[info.state].push({ session, ...info });
  }
  const newestFirst = (a, b) => b.returnedAt - a.returnedAt;
  groups.needs.sort(newestFirst);
  groups.ready.sort(newestFirst);
  groups.snoozed.sort(newestFirst);
  groups.working.sort((a, b) => a.returnedAt - b.returnedAt);
  return { ...groups, graceMs };
}

/** The chat "Next" should open: most recent needs-you, then most recent ready, skipping the current one. */
export function pickNextAttention(sessions, currentId, options = {}) {
  const groups = groupAttention(sessions, options);
  const current = String(currentId || '');
  const pick = [...groups.needs, ...groups.ready].find((entry) => String(entry.session?.id || '') !== current);
  return pick ? pick.session : null;
}

/** An untouched "New chat" row: no messages, no title, nothing running. */
export function isEmptyNewChat(session, activeId = '') {
  if (!session || String(session.id) === String(activeId || '')) return false;
  const title = String(session.title || '').trim();
  if (title && title.toLowerCase() !== 'new chat') return false;
  const count = Math.max(num(session.messageCount), Array.isArray(session.history) ? session.history.length : 0);
  if (count > 0) return false;
  return session.activeRun !== true && session.needsYou !== true && !num(session.pinnedAt) && !session.projectId;
}

export function returnedAgo(ts, now = Date.now()) {
  const t = num(ts);
  if (!t) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'back now';
  const m = Math.round(s / 60);
  if (m < 60) return `back ${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `back ${h}h`;
  return `back ${Math.round(h / 24)}d`;
}

/** One-line summary for the attention strip, or '' when nothing is waiting. */
export function attentionStripText(groups) {
  const needs = groups?.needs?.length || 0;
  const ready = groups?.ready?.length || 0;
  const working = groups?.working?.length || 0;
  if (!needs && !ready) return '';
  const parts = [];
  if (needs) parts.push(`${needs} need${needs === 1 ? 's' : ''} you`);
  if (ready) parts.push(`${ready} ready`);
  if (working) parts.push(`${working} working`);
  return parts.join(' · ');
}

// ---- Server fields + shared read marker ----

/** Attention/snooze/read fields copied from a server session summary. */
export function attentionFieldsFromServer(s = {}) {
  return {
    needsYou: s.needsYou === true,
    attentionReason: s.attentionReason || null,
    attentionKey: s.attentionKey || null,
    attentionAt: num(s.attentionAt) || null,
    snoozed: s.snoozed === true,
    snooze: s.snooze && typeof s.snooze === 'object' ? s.snooze : null,
    readAt: num(s.mobileLastReadAt) || null, // one read marker for every surface
    lastAssistantAt: num(s.lastAssistantAt) || null,
  };
}

/**
 * Recover missed live events and reads on other devices from the list snapshot.
 */
export function applySharedReadState(sess) {
  if (!sess) return;
  const readAt = num(sess.readAt);
  const assistantAt = num(sess.lastAssistantAt);
  if (assistantAt) sess.unread = assistantAt > readAt;
}

/** Apply a server read-marker change (WS 'session_read' or a read/unread response). */
export function applyServerReadState(sess, s = {}) {
  if (!sess) return false;
  const readAt = num(s.mobileLastReadAt) || null;
  const assistantAt = num(s.lastAssistantAt) || sess.lastAssistantAt || null;
  const unread = s.mobileUnread === true;
  if (sess.readAt === readAt && sess.lastAssistantAt === assistantAt && sess.unread === unread) return false;
  Object.assign(sess, { readAt, lastAssistantAt: assistantAt, unread });
  return true;
}

export function postSharedRead(sessionId, marker) {
  if (typeof fetch === 'function') {
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(marker),
    }).catch(() => {});
  }
  return marker.readAt;
}

// ---- Undo (replaces confirm dialogs for settle / snooze / unpin) ----

let lastUndo = null;

export function registerUndo(label, undo, { ttlMs = 6000, now = Date.now() } = {}) {
  lastUndo = typeof undo === 'function' ? { label, undo, expiresAt: now + ttlMs } : null;
  return lastUndo;
}

export function hasPendingUndo(now = Date.now()) {
  return !!lastUndo && lastUndo.expiresAt >= now;
}

export async function runLastUndo(now = Date.now()) {
  const entry = lastUndo;
  lastUndo = null;
  if (!entry || entry.expiresAt < now) return false;
  await entry.undo();
  return true;
}

export function showUndoToast(message, undo, { ttlMs = 6000 } = {}) {
  registerUndo(message, undo, { ttlMs });
  if (typeof document === 'undefined') return null;
  document.querySelectorAll('.pm-undo-toast').forEach((node) => node.remove());
  const toast = document.createElement('div');
  toast.className = 'pm-undo-toast';
  toast.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Undo';
  button.title = 'Undo (Ctrl+Z)';
  button.addEventListener('click', async () => {
    toast.remove();
    await runLastUndo();
  });
  toast.append(text, button);
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), ttlMs);
  return toast;
}
