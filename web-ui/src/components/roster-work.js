// Only public roster fields. Never infer a successful outcome from a finish time.
export function rosterWork(item) {
  const raw = item.purpose || item.description;
  const purpose = typeof raw === 'string' ? raw.trim().replace(/\s+/g,' ') : '';
  const changes = Array.isArray(item.pendingChanges) ? item.pendingChanges.length : 0;
  const last = item.lastRun || {};
  const status = item.status || last.status;
  const review = changes ? `${changes} change${changes===1?'':'s'} to review` : '';
  const state = item.escalations?.escalatedToUser > 0 ? ['Needs you',review].filter(Boolean).join(' · ')
    : changes ? review
    : ['needs_assistance','awaiting_user_input','stalled'].includes(status) ? 'Needs attention'
    : status==='running' || item.running || item.liveStartedAt || last.inProgress ? 'Working'
    : item.manager?.paused || status==='paused' ? 'Paused'
    : last.success===false || ['failed','error'].includes(last.status) ? 'Last run failed'
    : last.success===true || ['complete','completed','success'].includes(last.status) ? 'Last run completed' : '';
  const { recentRunsDone:done, recentRunsTotal:total } = item;
  const progress = Number.isInteger(done) && Number.isInteger(total) && total>0 && done>=0 && done<=total
    ? `${done} of ${total} recent runs complete` : '';
  return {purpose,state,progress};
}
export function rosterCopy(item,escape) {
  const {purpose,state,progress} = rosterWork(item);
  return [state,purpose,progress].map((line,i)=>line ? `<span class="work-line work-line-${i}" title="${escape(line)}">${escape(line)}</span>` : '').join('');
}

export function rosterDeletePrompt(kind, item) {
  const name = item.name || item.id;
  if (kind === 'team') {
    const count = item.subagentIds?.length ?? item.subagents;
    const members = Number.isInteger(count) ? `${count} subagent${count === 1 ? '' : 's'}` : 'all member subagents';
    return `Delete the entire team “${name}”?\n\nThis permanently deletes its manager, ${members}, their schedules and the team workspace. This cannot be undone.`;
  }
  const agent = item.raw || item;
  if (!item.id || item.id === 'main' || agent.default || agent.isSynthetic || agent.isTeamManager) return '';
  const warning = agent.isTeamMember ? ' This removes it from its teams and deletes any team left without members.' : '';
  return `Delete subagent “${name}”?\n\nThis permanently deletes its files and schedules.${warning} This cannot be undone.`;
}

// Keep delete and open as sibling buttons so keyboard activation never opens the card.
export function addRosterDelete(tile, kind, item, remove) {
  if (!tile || !rosterDeletePrompt(kind, item)) return;
  const row = document.createElement('div');
  row.className = 'roster-entry';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'roster-delete';
  button.title = `Delete ${kind} ${item.name || item.id}`;
  button.setAttribute('aria-label', button.title);
  button.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>';
  button.onclick = async () => {
    const prompt = rosterDeletePrompt(kind, item);
    if (!prompt || !window.confirm(prompt)) return;
    button.disabled = true;
    try { await remove(item.id); }
    catch (err) { window.alert(err.message || `Could not delete ${kind}.`); }
    finally { button.disabled = false; }
  };
  tile.replaceWith(row);
  row.append(tile, button);
}
