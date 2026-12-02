const events = new Set(['token','thinking','thinking_delta','agent_thought','reasoning_summary','reasoning_summary_delta','reasoning_delta','token_narration_boundary']);
function apply(target, f) {
  if (f.kind === 'token') target.content = ((target.content || '') + f.text).slice(-96000);
  else if (f.kind === 'summary') target.summary = f.text.slice(-4000);
  else if (f.kind === 'delta') target.summary = ((target.summary || '') + f.text).slice(-4000);
  else {
    if (f.kind === 'boundary') target.content = '';
    if (target.notes.at(-1)?.text !== f.text) target.notes.push({text:f.text.slice(0,4000), time:f.time});
    if (target.notes.length > 24) target.notes.shift();
  }
}
const blank = () => ({ content:'', summary:'', notes:[], seq:0 });
// Keep only public, sequenced tails for racing snapshot/WS delivery. Never infer
// overlap from text: a repeated word or a whitespace-only token may be genuine.
export function applyRoomFrame(stream, type, data, seq = data?.roomProseSeq, time = Date.now()) {
  if (!events.has(type)) return false;
  if (!data || [data.visibility,data.extra?.visibility,data.reasoningKind,data.extra?.reasoningKind,data.presentationKind].some(v=>/^(private|internal)$/i.test(String(v)))) return true;
  const text = String(data.text ?? data.summary ?? data.thinking ?? data.narration ?? data.message ?? '');
  const kind = type === 'token' ? 'token' : type === 'reasoning_summary' ? 'summary'
    : ['reasoning_summary_delta','reasoning_delta'].includes(type) || (type === 'thinking_delta' && data.source === 'reasoning_summary') ? 'delta'
    : type === 'agent_thought' || (type === 'thinking' && data.visibility === 'user') ? 'note' : type === 'token_narration_boundary' ? 'boundary' : '';
  if (!kind || !text) return true;
  const p = stream.roomProse ||= blank();
  if (seq && seq <= p.seq) return true;
  const f = {kind,text,seq:Number(seq)||0,time}; apply(p,f);
  if (seq) { p.seq = seq; const tail = stream.roomTail ||= []; tail.push(f); if (tail.length>512) tail.shift(); }
  stream.content = p.content;
  if (kind === 'token') stream.finalResponseStarted = true;
  return true;
}
export function roomProseMessage(message, snapshot, tail = []) {
  if (!snapshot) return message;
  const p = {...snapshot, notes:[...(snapshot.notes || [])]};
  for (const f of tail) if (f.seq > snapshot.seq) apply(p,f);
  const entries = (message.liveTraceEntries || []).filter(e=>!e.roomNote);
  for (const n of p.notes) {
    const row = {type:'preamble', text:n.text, time:n.time, roomNote:true, extra:{source:'agent_thought',visibility:'user',event:'token_narration_boundary'}};
    const next = entries.findIndex(e=>Number(e.time || e.activity?.startedAt)>n.time);
    entries.splice(next<0?entries.length:next,0,row);
  }
  return {...message, content:p.content, roomSummary:p.summary, liveTraceEntries:entries};
}
