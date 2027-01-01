import { loadToolActivityFeature } from '../chat/optional/tool-activity-runtime.js';
import { sendsChat } from '../chat/composer-keys.js';
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch]);
const drafts = new Map();
const gateway = () => JSON.stringify([window.__pmMobileActiveGatewayId,window.__pmMobileActiveGatewayOrigin]);
export function taskTurnRows(rows,phone,markdown,taskId='',live=true,renderTrace) {
  const tools = new Map(), items = [];
  let uncertainBefore = 0;
  for (const row of rows) {
    if (row.kind === 'restart') { tools.clear(); uncertainBefore = items.length; }
    if (row.kind === 'result' || row.kind === 'error') {
      const owner = row.call ? tools.get(row.call) : items.at(-1);
      // Older journals omit IDs. Never attach an anonymous result to a keyed call.
      if (owner?.kind === 'tool' && owner.call === row.call && !owner.outcome) {
        owner.outcome = row; tools.delete(row.call); continue;
      }
      // An anonymous outcome could belong to any preceding open call.
      // Don't leave those rows spinning or guess which one succeeded.
      if (!row.call) uncertainBefore = items.length;
      if (row.kind === 'result' && row.text === 'Tool completed') continue;
    }
    const item = {...row};
    if (row.kind === 'tool' && row.call) tools.set(row.call,item);
    items.push(item);
  }
  let html = '', trace = [];
  function flush(streaming = false) {
    if (!trace.length) return;
    const body = renderTrace(trace, { streaming, standalone: true });
    if (body) html += `<div class="${phone?'pm-trace-drawer':'assistant-trace-drawer'} open" data-task-phase="${esc(trace[0].id)}">${body}</div>`;
    trace = [];
  }
  items.forEach((row,i) => {
    const id = `task:${taskId}:${row.id ?? i}`, text = String(row.text ?? '');
    if (row.kind === 'tool') {
      const result = row.outcome;
      trace.push({id,type:'tool',text,activity:{
        action:text, callId:id, pairedSnapshot:true,
        kind:result ? 'result' : 'operation', ok:result?.kind !== 'error',
        status:live && i >= uncertainBefore ? 'running' : 'unknown',
        publicResult:/^Tool (completed|failed)$/.test(result?.text) ? '' : result?.text,
      }});
    } else if (row.kind === 'summary') {
      trace.push({id,type:'reasoning_summary',text,extra:{source:'reasoning_summary',visibility:'summary'}});
    } else if (row.kind === 'commentary' || row.kind === 'progress') {
      const progress = row.kind === 'progress';
      trace.push({id,type:progress?'progress':'preamble',text,extra:{source:progress?'agent_progress':'agent_thought',visibility:'user'}});
    } else {
      flush();
      switch (row.kind) {
        case 'steer': case 'request': html += `<div class="turn-user ${phone?'pm-msg from-user':'msg user'}"><div class="${phone?'pm-bubble':'msg-body'}">${esc(text)}</div></div>`; break;
        case 'answer': html += `<div class="turn-answer markdown-body pm-task-markdown">${markdown(text)}</div>`; break;
        case 'restart':case 'error':case 'result':html += `<div class="turn-event is-${row.kind}">${esc(text)}</div>`;
      }
    }
  });
  flush(live);
  return html;
}
export function turnHost(task) {
  const planned = String(task.id).startsWith('chat-plan:');
  const target = task.activityTarget;
  const resume = task.status === 'paused' && target?.action === 'resume';
  const active = planned ? task.status === 'running' && task.runtimeId && task.id === `chat-plan:${task.runtimeId}`
    : /^[a-f0-9]{64}$/.test(target?.identity || '') && (resume || (task.status === 'running' && target.action === 'steer'));
  const prompt = planned ? 'Message this turn' : resume ? 'Reply and resume' : 'Message this task';
  return `<section class="task-turn" data-turn-id="${esc(task.id)}" data-live="${['running','awaiting_user_input','queued'].includes(task.status)}">
    <div role="status">Loading activity…</div><div class="turn-thread" tabindex="0" aria-label="Task conversation"></div>
    <button type="button" class="turn-more" hidden>Show more</button>
    <div class="turn-held" role="note" hidden></div>
    ${active?`<form class="turn-compose" data-runtime="${esc(planned ? task.runtimeId : target.identity)}" data-action="${planned ? 'planned' : target.action}"><textarea aria-label="${prompt}" placeholder="${prompt}…" rows="1" maxlength="32000"></textarea><button type="submit" disabled aria-label="${resume ? prompt : 'Send steer'}">${resume ? '<span>Reply and resume</span>' : '↑'}</button></form><small role="alert"></small>`:''}</section>`;
}

// Keep the same composer node through list or panel repaints, never the main chat's state.
export function retainTurn(root) {
  const old = root.querySelector('.task-turn');
  const focus = old?.contains(document.activeElement) ? document.activeElement : null;
  return () => {
    const next = root.querySelector('.task-turn');
    if (!old || !next || old.dataset.turnId !== next.dataset.turnId || old.dataset.live !== next.dataset.live
      || old.querySelector('form')?.dataset.runtime !== next.querySelector('form')?.dataset.runtime || old.scope !== gateway()) return;
    next.replaceWith(old); focus?.focus({preventScroll:true});
  };
}
export function mountTurn(root,api,markdown,phone=false,loadTrace) {
  const host = root.querySelector('.task-turn');
  if (!host || host.running) return;
  const scope = host.scope = gateway(), id = host.dataset.turnId;
  const path = `/api/bg-tasks/${encodeURIComponent(id)}/turn`;
  const key = JSON.stringify([scope,id]);
  const status = host.querySelector('[role=status]'), more = host.querySelector('.turn-more');
  const thread = host.querySelector('.turn-thread'), form = host.querySelector('form');
  let revision, cursor, rows = [], busy = false, timer;
  const visible = () => host.isConnected && host.getClientRects().length && scope === gateway() && !document.hidden;
  const runtime = form?.dataset.runtime;
  const entries = drafts.get(key) || new Map();
  const draft = entries.get(runtime) || {text:''};
  function hold() {
    const held = host.querySelector('.turn-held');
    const lines = [];
    for (const [owner,item] of entries) {
      if (owner === runtime || !item.text) continue;
      const note = item.notice || (item.sending ? 'Checking delivery…' : 'Draft from a previous execution.');
      lines.push(`${note} Copy only:\n${item.text}`);
      if (item.sending) item.update = hold;
    }
    held.textContent = lines.join('\n\n'); held.hidden = !lines.length;
  }
  hold();
  function remember() {
    if (draft.text) entries.set(runtime,draft); else entries.delete(runtime);
    if (entries.size) drafts.set(key,entries); else drafts.delete(key);
  }
  if (form) {
    const input = form.querySelector('textarea'), send = form.querySelector('button'), alert = host.querySelector('[role=alert]');
    const update = () => {
      if (input.value !== draft.text) input.value = draft.text;
      input.readOnly = !!draft.sending; alert.textContent = draft.notice || ''; sync();
    };
    if (draft.sending) draft.update = update;
    update();
    if (phone) input.onfocus = () => requestAnimationFrame(() => {
      if (form.getBoundingClientRect().bottom > (window.visualViewport?.height || innerHeight) - 96) form.scrollIntoView({block:'center'});
    });
    function sync() { send.disabled = !input.value.trim() || draft.sending || draft.uncertain || !revision; }
    host.sync = sync;
    function fit() {
      input.style.height = 'auto';
      input.style.height = Math.min(140, input.scrollHeight + 2) + 'px';
    }
    requestAnimationFrame(fit);
    input.oninput = () => { draft.text = input.value; remember(); fit(); sync(); };
    input.onkeydown = event => {
      if (!phone && sendsChat(event)) { event.preventDefault(); if (!send.disabled) form.requestSubmit(); }
    };
    form.onsubmit = async event => {
      event.preventDefault(); if (send.disabled || !visible() || draft.sending || draft.uncertain) return;
      draft.update = update; draft.sending = true; input.readOnly = true; sync();
      try {
        const {action,runtime} = form.dataset;
        const planned = action === 'planned';
        const body = planned ? {expectedRuntimeId:runtime,clientSteerId:draft.sendId ??= crypto.randomUUID(),message:input.value}
          : {expectedActivity:{action,identity:runtime},clientSendId:draft.sendId ??= crypto.randomUUID(),message:input.value};
        const result = await api(path+(planned?'/steer':'/message'),{method:'POST',singleAttempt:true,body});
        if (!result?.success) throw Error('Unconfirmed');
        delete draft.sendId; draft.text = ''; draft.notice = ''; remember();
        if (action === 'resume') { draft.uncertain = true; draft.notice = 'Reply sent. Check Overview for the resumed run.'; }
        load();
      } catch (error) {
        draft.uncertain = true;
        draft.notice = form.dataset.action !== 'planned' ? 'Task changed or delivery unconfirmed. Draft kept. Check Overview.' : /API 409/.test(error.message) ? 'Turn changed. Draft kept. Open chat to check this run.' : 'Delivery unconfirmed. Draft kept. Check the chat before sending again.';
      } finally {
        draft.sending = false; draft.update(); delete draft.update;
      }
    };
  }
  async function load(append=false) {
    if (busy) return;
    clearTimeout(timer);
    if (!host.isConnected || scope !== gateway()) { host.running=false; return; }
    if (!visible()) { timer=setTimeout(()=>load(),3000); return; }
    busy = host.running = true; more.disabled = true;
    try {
      const request = suffix => api(path+suffix,{singleAttempt:true,cache:'no-store',headers:!suffix && revision ? {'If-None-Match':`"${revision}"`} : {}});
      const page = await request(append && cursor ? '?cursor='+encodeURIComponent(cursor) : '');
      if (!visible()) return;
      if (!Array.isArray(page.rows) || !page.revision || (append && revision !== page.revision)) throw Error('Invalid page');
      if (append || revision !== page.revision) {
        const expanded = append ? rows.concat(page.rows) : page.rows.slice();
        while (!append && page.next && expanded.length < rows.length) {
          if (!visible()) return;
          const next = await request('?cursor='+encodeURIComponent(page.next));
          if (!next.rows?.length || next.revision !== page.revision) throw Error('Changed page');
          expanded.push(...next.rows); page.next = next.next;
        }
        if (!visible()) return;
        const [renderTrace] = await Promise.all([loadTrace?.(), expanded.some(row => row.kind === 'tool') && loadToolActivityFeature()]);
        if (!visible()) return;
        const states = new Map(), top = thread.scrollTop;
        thread.querySelectorAll('details[data-task-tool]').forEach(el => states.set(el.dataset.taskTool,el.open));
        const focused = thread.contains(document.activeElement) && document.activeElement.closest('details')?.dataset.taskTool;
        const follow = !append && rows.length && thread.scrollHeight - thread.clientHeight - top < 12;
        rows = expanded;
        thread.innerHTML = taskTurnRows(rows,phone,markdown,id,host.dataset.live === 'true' && !page.next,renderTrace);
        thread.querySelectorAll('details[data-activity-key],details[data-live-trace-group],details[data-pm-trace-group]').forEach(el => {
          const data = el.dataset;
          data.taskTool = data.activityKey || `${el.closest('[data-task-phase]').dataset.taskPhase}:${data.liveTraceGroup || data.pmTraceGroup}`;
          if (states.has(data.taskTool)) el.open = states.get(data.taskTool);
        });
        if (focused) thread.querySelector(`[data-task-tool="${CSS.escape(focused)}"] summary`)?.focus({preventScroll:true});
        thread.scrollTop = follow ? thread.scrollHeight : top;
        cursor = page.next; revision = page.revision;
      }
      status.textContent = page.partial ? 'Partial history · Some activity is unavailable.' : rows.length ? '' : 'No activity recorded yet.';
      more.hidden = !cursor; more.textContent = 'Show more'; host.sync?.();
    } catch (error) {
      if (!append && revision && /^API 304:/.test(error.message)) return;
      status.textContent = 'Could not refresh this turn.'; more.textContent = 'Reload'; more.hidden = false; cursor = null; revision = null; host.sync?.();
    } finally {
      busy = false; more.disabled = false;
      if (host.isConnected && host.dataset.live === 'true' && scope === gateway()) timer=setTimeout(()=>load(),6000);
    }
  }
  more.onclick = () => load(!!cursor);
  load();
}
