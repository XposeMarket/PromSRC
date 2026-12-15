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
