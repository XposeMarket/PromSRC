const columns = new Map(Object.entries({
  active: 'running', restarting: 'running', paused: 'paused', blocked: 'needs_assistance',
  done: 'complete', failed: 'failed',
}));

const HOUR = 3_600_000;
const STALE_MS = 14 * 24 * HOUR;
const finished = status => status === 'complete' || status === 'failed';

// Archived attempts may still say active. Only terminal history belongs on Tasks.
// Unfinished goals nobody touched for two weeks stay in the Hub, not here.
export function taskGoals(records, now = Date.now()) {
  return records.flatMap(g => {
    let status = columns.get(g?.status);
    if (!status || !g.sessionId || (!g.current && !finished(status))) return [];
    const updatedAt = Number(g.completedAt || g.updatedAt || g.createdAt || 0);
    const age = updatedAt ? now - updatedAt : 0;
    if (!finished(status) && age > STALE_MS) return [];
    // A restart that never resumed is not work in progress.
    const interrupted = g.status === 'restarting' && age > HOUR;
    if (interrupted) status = 'paused';
    const reason = g.blockedReason || g.failureReason || (interrupted ? 'Interrupted by a restart' : g.pausedReason);
    return [{ kind: 'goal', id: `goal:${g.id}`, sessionId: g.sessionId, status, state: interrupted ? 'interrupted' : g.status, updatedAt,
      title: String(g.goal || 'Untitled goal').slice(0, 400), chat: g.sessionTitle || 'Open chat',
      summary: String((status === 'running' ? '' : reason) || g.progressSummary || g.lastReason || '').slice(0, 400) }];
  });
}

/**
 * Board order when goals land after the tasks. A column that only goals opened goes last
 * and stays there, so it never pushes the columns someone is already reading.
 * `late` is the caller's memory between paints.
 */
export function placeGoalColumns(columns, itemsFor, shown, late) {
  for (const { key } of columns) {
    const items = itemsFor(key);
    if (!items.length || items.some(item => item.type !== 'goal')) late.delete(key);
    else if (shown.length && !shown.includes(key)) late.add(key);
  }
  return [...columns.filter(c => !late.has(c.key)), ...columns.filter(c => late.has(c.key))];
}

// Request current goals only: the full history scan takes seconds. Never hold up ordinary tasks.
export function goalFeed(api, paint) {
  let pending = false, again = false;
  return async function refresh() {
    if (pending) { again = true; return; }
    pending = true;
    try {
      const result = await api('/api/hub/achievements?current=1', { timeoutMs: 20000 });
      if (!Array.isArray(result?.goals)) throw new Error('Missing goal list');
      if (!again) paint(taskGoals(result.goals));
    } catch (err) {
      console.warn('[Tasks] Could not refresh goals', err);
      paint(null);
    } finally {
      pending = false;
      if (again) { again = false; void refresh(); }
    }
  };
}

export function goalCard(g, escape, mobile = false) {
  const text = mobile ? 'var(--pm-text)' : 'var(--text)';
  const muted = mobile ? 'var(--pm-muted)' : 'var(--muted)';
  const surface = mobile ? '' : 'background:var(--panel);border:1px solid var(--line);border-radius:12px;';
  return `<button type="button" class="${mobile ? 'pm-card pm-lr-card' : 'bgt-goal'}" data-goal-chat="${escape(g.sessionId)}" style="${surface}display:grid;width:100%;gap:5px;padding:12px 14px;text-align:left;cursor:pointer;overflow-wrap:anywhere;font:inherit;color:${text}">
    <span style="font-size:11px;font-weight:700;color:${muted}">Goal · ${escape(g.state)}</span>
    <strong style="font-size:14px;line-height:1.4">${escape(g.title.slice(0, 180))}${g.title.length > 180 ? '…' : ''}</strong>
    ${g.summary ? `<span style="font-size:12px;color:${muted}">${escape(g.summary.slice(0, 160))}</span>` : ''}
    <span style="font-size:12px;color:${mobile ? 'var(--pm-accent)' : 'var(--brand)'}">${escape(g.chat)} ↗</span>
  </button>`;
}
