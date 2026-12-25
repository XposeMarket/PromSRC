export const taskGroups = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Needs you', keys: ['needs_assistance'] },
  { id: 'working', label: 'Working', keys: ['running', 'queued'] },
  { id: 'stopped', label: 'Paused & stalled', keys: ['paused', 'stalled'] },
  { id: 'finished', label: 'History', keys: ['complete', 'failed', 'cancelled'] },
];
export function showTaskColumn(group, key) {
  return group === 'all' || !!taskGroups.find(g => g.id === group)?.keys?.includes(key);
}
export function taskGroupCounts(rows, older) {
  const counts = { all: 0 };
  for (const group of taskGroups.slice(1)) {
    counts[group.id] = group.keys.reduce((n, key) => n + (rows[key]?.length || 0) + Math.max(0, older?.[key] || 0), 0);
    counts.all += counts[group.id];
  }
  return counts;
}
// Filter existing nodes instead of rebuilding interactive questions and approval forms.
export function syncTaskFilters(board, rows, older) {
  let bar = document.getElementById('bgt-state-filters');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'bgt-state-filters';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Task status');
    bar.dataset.selected = 'all';
    for (const { id, label } of taskGroups) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.group = id;
      button.textContent = label;
      button.onclick = () => { bar.dataset.selected = id; board.scrollLeft = 0; apply(); };
      bar.append(button);
    }
    board.before(bar);
  }
  const counts = taskGroupCounts(rows, older);
  for (const {id, label} of taskGroups) {
    const button = bar.querySelector(`[data-group="${id}"]`);
    button.setAttribute('aria-label', `${label}: ${counts[id]}`);
    button.title = `${label}: ${counts[id]}`;
    button.dataset.pending = String(id === 'attention' && counts[id] > 0);
  }
  function apply() {
    const selected = bar.dataset.selected;
    for (const b of bar.children) b.setAttribute('aria-pressed', String(b.dataset.group === selected));
    for (const column of board.querySelectorAll('.bgt-col')) {
      const key = column.querySelector('[data-bgt-drop-status]')?.dataset.bgtDropStatus;
      column.hidden = !showTaskColumn(selected, key);
    }
    board.querySelector('.bgt-filter-empty')?.remove();
    if (selected !== 'all' && !board.querySelector('.bgt-col:not([hidden])') && board.querySelector('.bgt-col')) {
      const empty = document.createElement('p');
      empty.className = 'bgt-filter-empty';
      empty.setAttribute('role', 'status');
      empty.textContent = 'No tasks in this view. Select All to see other states.';
      board.append(empty);
    }
  }
  apply();
}
export function syncPhoneFilters(bar, selected, counts) {
  const changed = bar.dataset.selected !== selected;
  bar.dataset.selected = selected;
  for (const button of bar.querySelectorAll('button')) {
    const key = button.dataset.filter;
    button.setAttribute('aria-pressed', String(selected === key));
    button.setAttribute('aria-label', `${button.firstChild.textContent.trim()}: ${counts[key] || 0}`);
    if (changed && selected === key) {
      const left = button.getBoundingClientRect().left - bar.getBoundingClientRect().left;
      if (left < 0 || left + button.offsetWidth > bar.clientWidth) bar.scrollLeft += left - (bar.clientWidth - button.offsetWidth) / 2;
    }
  }
}

// Merge display-only decisions into finished lists, never into the actionable task store.
export function mergeTaskHistory(rows, decisions) {
  if (!decisions.length && !rows.some(row => row.goal || row.kind === 'goal')) return rows;
  function time(row) {
    if (row.decision) return row.decision.resolvedAt;
    const task = row.task || row.record || row.goal || row;
    const value = task.completedAt || task.finishedAt || task.updatedAt || task.startedAt || task.createdAt;
    return Number(value) || Date.parse(value) || 0;
  }
  return rows.concat(decisions.map(decision => ({ decision }))).sort((a, b) => time(b) - time(a));
}
