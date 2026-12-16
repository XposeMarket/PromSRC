// Display only. Unknown or restricted expressions stay literal rather than losing a constraint.
export function scheduleTiming(job) {
  const cron = String(job.cron || job.schedule || job.pattern || '').trim();
  const zone = job.timezone || job.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const run = job.run_at || job.runAt;
  if (run) {
    try {
      const date = new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:zone}).format(new Date(run));
      return `One-time run at ${date} (${zone})`;
    } catch { return `One-time run · ${run} (${zone})`; }
  }
  if (!cron) return 'Manual schedule';
  const fields = cron.split(/\s+/);
  const [m,h,d,month,w] = fields;
  const label = text => `${text} (${zone || 'local time'})`;
  if (fields.length !== 5 || month !== '*') return label(cron);
  const minute = /^[0-5]?\d$/.test(m), mm = m.padStart(2,'0');
  if (d === '*' && w === '*') {
    if (h === '*' && m === '*') return label('Every minute');
    if (h === '*' && minute) return label(+m ? `Hourly at :${mm}` : 'Every hour');
    if (h === '*' && /^\*\/[1-9]\d?$/.test(m) && 60 % +m.slice(2) === 0) return label(`Every ${m.slice(2)} minutes`);
    if (minute && /^\*\/[1-9]\d?$/.test(h) && 24 % +h.slice(2) === 0) return label(`Every ${h.slice(2)} hours at :${mm}`);
  }
  const hours = h.split(',');
  if (!minute || !hours.every(x=>/^(?:[01]?\d|2[0-3])$/.test(x))) return label(cron);
  const time = hours.map(x=>`${+x%12 || 12}:${mm} ${+x<12?'AM':'PM'}`).join(', ');
  if (d !== '*') return label(w === '*' && /^(?:[1-9]|[12]\d|3[01])$/.test(d) ? `Monthly on day ${d} at ${time}` : cron);
  if (w === '*') return label(`Every day at ${time}`);
  if (w === '1-5') return label(`Weekdays at ${time}`);
  if (w === '0,6' || w === '6,7') return label(`Weekends at ${time}`);
  if (!/^[0-7](?:-[0-7])?(?:,[0-7](?:-[0-7])?)*$/.test(w)) return label(cron);
  const days = w.replace(/[0-7]/g,n=>['Sun','Mon','Tue','Wed','Thu','Fri','Sat','Sun'][n]).replaceAll('-','–').replaceAll(',',', ');
  return label(`${days} at ${time}`);
}
export function lastOutcome(job) {
  if (job.last_error || job.lastError) return 'Failed';
  const state = String(job.last_status || job.lastStatus || '').toLowerCase();
  if (['failed','error'].includes(state)) return 'Failed';
  if (['complete','completed','success'].includes(state)) return 'Succeeded';
  return state === 'skipped' ? 'Skipped' : '';
}
