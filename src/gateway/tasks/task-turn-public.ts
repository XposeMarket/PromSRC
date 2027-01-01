import { createHash } from 'node:crypto';
import { containsRecognizableSecret } from '../../security/secret-format-guard';
import { isPrivateTurnRow, linkedTurnMessages } from './task-turn-link';

type Kind = 'request'|'steer'|'restart'|'answer'|'commentary'|'summary'|'tool'|'progress'|'result'|'error';
type Row = {id:string; kind:Kind; text:string; call?:string};
type Run = {id:string; sourceKind?:string; runtimeId?:string; sessionId?:string; status?:string; resumedFromRuntimeId?:string;
  originPrompt?:string; originalAssignment?:string; finalSummary?:string; journal?:readonly {type:string; content:string}[]; activity?:readonly {name:string; kind:string}[]; backgroundAgent?:{id:string}};
const hash = (s:string) => createHash('sha256').update(s).digest('hex').slice(0,24);
const action = (s:unknown) => typeof s === 'string' && /^[\w.-]{1,100}$/.test(s) ? s : 'Tool';
const hidden = (x:any) => isPrivateTurnRow(x) || [x,x?.extra].some(v => v?.private || v?.hidden || v?.internal
  || v?.channel === 'system' || v?.synthetic || (v?.visibility != null && !['user','visible','summary'].includes(v.visibility))
  || (v?.reasoningKind != null && v.reasoningKind !== 'summary'));
const omittedMedia = (m:any) => ['attachments','attachmentPreviews','files','canvasFiles','generatedImages','generatedVideos','images','artifacts','voice','audio','richData'].some(k => Array.isArray(m[k]) ? m[k].length : !!m[k]);

/** Only public display fields. Never return trace.extra, tool payloads, task prompt envelopes or recovery context. */
export function projectTaskTurn(task:Run, history:readonly any[], previous:(id:string)=>Run|undefined = ()=>undefined) {
  const rows:Row[] = [];
  let partial = false, remaining = 2_000_000;
  function add(kind:Kind, value:unknown, call?:unknown) {
    if (typeof value !== 'string' || !value.trim()) return;
    if (remaining <= 0 || rows.length >= 10000) { partial = true; return; }
    const cap = Math.min(12000, remaining);
    let text = value.length > 2_000_000 || containsRecognizableSecret(value) || /(?:password|api[_-]?key|authorization|access_token|cookie)\s*[:=]|\bBearer\s+\S+/i.test(value) ? '[Sensitive content omitted]' : value;
    if (text.length > cap) { text = text.slice(0,cap)+'…'; partial = true; }
    remaining -= text.length;
    rows.push({id:`${rows.length}:${kind}`,kind,text,...(typeof call === 'string' && call ? {call:hash(call)} : {})});
  }
  function trace(entry:any) {
    const extra = entry?.extra;
    if (!entry || hidden(entry) || hidden(extra)) return;
    // Background agents mark public summaries 'summary' and save narration between tools as preambles.
    if (task.backgroundAgent && entry.type === 'preamble') add('commentary',entry.text);
    if (entry.type === 'think' && (extra?.visibility === 'user' || (task.backgroundAgent && extra?.visibility === 'summary')) && extra.reasoningKind === 'summary') add('summary',entry.text);
    if (entry.type === 'tool') add('tool',action(extra?.action || extra?.toolName),extra?.toolCallId);
    if (entry.type === 'progress' && !extra?.args && !extra?.input) add('progress',entry.text,extra?.toolCallId);
    if (entry.type === 'result' || entry.type === 'error') add(entry.type,entry.type === 'error' ? 'Tool failed' : 'Tool completed',extra?.toolCallId);
  }
  function fallback() {
    rows.length = 0; remaining = 2_000_000; partial = true;
    add('request',task.originalAssignment || (task.sourceKind === 'planned_chat' ? task.originPrompt : undefined));
    if (task.sourceKind === 'planned_chat') {
      for (const e of task.activity || []) if (!hidden(e) && e.kind === 'tool') add('tool',action(e.name));
    } else if (!task.sourceKind) {
      // Journal entries have an action prefix, not a call ID. Only pair a unique pending call.
      const pending = new Map<string, {count:number; key?:string}>();
      for (const e of task.journal || []) {
        if (typeof e?.content !== 'string' || hidden(e)) continue;
        if (e.type === 'status_push') add('steer',/^Task steer from task_panel: ([\s\S]+)/.exec(e.content)?.[1]);
        if (e.type === 'tool_call') {
          const name = action(e.content.split('(',1)[0]);
          const key = `journal:${rows.length}`;
          const calls = pending.get(name);
          pending.set(name,calls ? {count:calls.count + 1} : {count:1,key});
          add('tool',name,key);
        }
        if (e.type === 'tool_result') {
          const name = /^([\w.-]{1,100}):/.exec(e.content)?.[1];
          const calls = name ? pending.get(name) : undefined;
          const key = calls?.key;
          if (name && calls && --calls.count === 0) pending.delete(name);
          const failed = e.content.endsWith(' [ERROR]');
          add(failed ? 'error' : 'result',failed ? 'Tool failed' : 'Tool completed',key);
        }
      }
      add('answer',task.finalSummary);
    }
  }
  /** One run inside the agent's own session: assignment, steers and trace in time order, then the answer. */
  function collectAgent(id:string) {
    const run = history.find(m => m?.role === 'assistant' && m.backgroundAgentId === id);
    if (!run || hidden(run)) return false;
    const prompt = task.originPrompt || '';
    // Later rounds share this session and can repeat earlier words, so only the first round reads its full text back.
    const first = history.find(m => m?.role === 'assistant' && m.backgroundAgentId) === run;
    const opener = first && history.slice(0,history.indexOf(run)).find(m => m?.role === 'user' && !hidden(m) && prompt && String(m.content || '').startsWith(prompt));
    add('request',opener ? opener.content : prompt);
    const steers = history.filter(m => m?.role === 'user' && m.messageKind === 'background_agent_steer' && m.backgroundAgentId === id && !hidden(m));
    for (const entry of run.liveTraceEntries || []) {
      while (steers.length && Number(steers[0].timestamp) <= Number(entry?.time)) add('steer',steers.shift().content);
      trace(entry);
    }
    for (const steer of steers) add('steer',steer.content);
    if (!run.streaming) add('answer',run.content);
    return true;
  }
  function collect() {
    if (task.backgroundAgent) return collectAgent(task.backgroundAgent.id);
    if (task.sourceKind !== 'planned_chat' || !task.sessionId) return false;
    const chain = [task], seen = new Set([task.runtimeId]);
    while (chain[0].resumedFromRuntimeId) {
      const id = chain[0].resumedFromRuntimeId;
      if (seen.has(id) || chain.length >= 16) return false;
      const prior = previous(id);
      if (!prior || prior.runtimeId !== id || prior.sessionId !== task.sessionId || prior.sourceKind !== 'planned_chat') return false;
      seen.add(id); chain.unshift(prior);
    }
    let lastIndex = -1;
    for (const run of chain) {
      if (!run.runtimeId || run.id !== `chat-plan:${run.runtimeId}`) return false;
      const target = {sessionId:task.sessionId, runtimeId:run.runtimeId};
      const matching = history.filter(m=>m?.taskTurnRuntimeId === run.runtimeId);
      if (!matching.length || history.indexOf(matching[0]) <= lastIndex) return false;
      lastIndex = history.lastIndexOf(matching[matching.length-1]);
      const continuation = run !== chain[0];
      // Automatic recovery writes no synthetic user message. Validate the remaining rows against its own stream.
      const synthetic = continuation && (matching[0].role !== 'user' || matching[0].workflowPart === 'interruption');
      // Keep other turns in the selector's conflict check, even for recovery.
      const source = synthetic ? [{role:'user',taskTurnRuntimeId:run.runtimeId,taskTurnStreamId:matching[0].taskTurnStreamId},...history] : history;
      const requireFinal = run === task && ['completed','failed','cancelled','interrupted'].includes(run.status || '');
      const linked = linkedTurnMessages(target,task.sessionId,source,{requireFinal});
      if (!linked || linked.some(hidden)) return false;
      if (linked.some(omittedMedia) || linked.length < matching.length + Number(synthetic)) partial = true;
      if (continuation) add('restart','Work resumed');
      else add('request',linked[0].content);
      let lastGroup: string|undefined;
      for (const m of linked.slice(1)) {
        if (m.role === 'user') { lastGroup = m.workflowGroupId; add('steer',m.content); continue; }
        if (m.workflowPart === 'interruption_response' && (!lastGroup || lastGroup !== m.workflowGroupId)) return false;
        if (Array.isArray(m.liveTraceEntries)) m.liveTraceEntries.forEach(trace);
        if (m.liveTraceCompacted || m.liveTraceTruncated || m.liveTraceTotalCount > (m.liveTraceEntries?.length || 0)) partial = true;
        add(m.workflowPart === 'before_interruption' || run !== task ? 'commentary' : 'answer',m.content);
      }
    }
    return rows[0]?.kind === 'request' && rows[rows.length-1]?.kind === 'answer';
  }
  if (!collect()) {
    if (!rows.length || rows[0].kind !== 'request' || task.resumedFromRuntimeId) fallback();
    else partial = true;
  }
  return {partial,rows,revision:hash(JSON.stringify([task.id,partial,rows]))};
}

export function turnPage(view:ReturnType<typeof projectTaskTurn>, cursor?:string) {
  const start = cursor === undefined ? 0 : Number(cursor.split(':')[1]);
  if (cursor !== undefined && (!Number.isSafeInteger(start) || start < 1 || start >= view.rows.length || cursor !== `${view.revision}:${start}`)) return null;
  let size = 0;
  const rows:Row[] = [];
  for (let i=start; i<view.rows.length && rows.length<50; i++) {
    size += Buffer.byteLength(JSON.stringify(view.rows[i])) + 1;
    if (size > 96000) break;
    rows.push(view.rows[i]);
  }
  const end = start + rows.length;
  return {...view,rows,next:end < view.rows.length ? `${view.revision}:${end}` : null};
}
