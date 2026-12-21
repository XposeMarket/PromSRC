const columns = new Map(Object.entries({
  active: 'running', restarting: 'running', paused: 'paused', blocked: 'needs_assistance',
  done: 'complete', failed: 'failed',
}));

// Archived attempts may still say active. Only terminal history belongs on Tasks.
export function taskGoals(records) {
  return records.flatMap(g => {
    const status = columns.get(g?.status);
    if (!status || !g.sessionId || (!g.current && !['complete', 'failed'].includes(status))) return [];
    const reason = g.blockedReason || g.failureReason || g.pausedReason;
    return [{ id: `goal:${g.id}`, sessionId: g.sessionId, status, state: g.status,
      title: g.goal || 'Untitled goal', chat: g.sessionTitle || 'Open chat',
      summary: (status === 'running' ? '' : reason) || g.progressSummary || g.lastReason || '' }];
  });
}

// Request the goal projection without completion metrics. Never hold up ordinary tasks.
export function goalFeed(api, paint) {
  let pending = false, again = false;
  return async function refresh() {
    if (pending) { again = true; return; }
    pending = true;
    try {
      const result = await api('/api/hub/achievements', { timeoutMs: 20000 });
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
