// Loaded only for actionable Tasks requests; the chat route keeps its own host.
export function createTaskInteractions(c) {
  const render = (q, currentIndex) => c.question({ ...q, currentIndex, maxIndex: c.maxIndex?.(q) ?? currentIndex });
  return {
    question(payload) { c.upsert(payload); return render(payload, c.index(payload)); },
    approval: payload => c.approval(payload),
    wire(root, entries, refresh) {
      root.querySelectorAll('[data-pm-approval-action][data-pm-approval-id]').forEach(c.wireApproval);
      for (const entry of entries) {
        const q=entry.item?.payload;
        if (!q?.id || !['question','browser_login'].includes(entry.kind)) continue;
        const host=[...root.querySelectorAll('[data-ny-entry]')].find(el=>el.dataset.nyEntry===entry.id);
        const card=host?.querySelector('[data-pm-q-card]');
        if (!card || card.dataset.tasksWired) continue;
        card.dataset.tasksWired='true';
        c.restore(host,{[q.id]:c.drafts.get(q.id)});
        card.addEventListener('input',event=>c.remember(event.target));
        const cancel=card.querySelector('[data-pm-q-cancel]');
        if(cancel) cancel.onclick=async event=>{
          event.stopPropagation(); if(cancel.disabled)return; cancel.disabled=true;
          const result=await c.controller.cancel(q.id,{sessionId:entry.sessionId});
          if(result.ok)refresh();else cancel.disabled=false;
        };
        // ‹ › step arrows: save this step, then repaint the card at the target step.
        card.querySelectorAll('[data-pm-q-nav]').forEach(nav=>{nav.onclick=event=>{
          event.stopPropagation(); if(nav.disabled)return;
          c.remember(nav);
          const state=c.drafts.get(q.id)||{}; const current=Number(card.dataset.pmQIndex||0);
          const maxIndex=Math.max(Number(state.maxIndex)||0,Number(card.dataset.pmQMax||0),current);
          const next=current+(Number(nav.dataset.pmQNav)<0?-1:1);
          if(next<0||next>maxIndex)return;
          c.drafts.set(q.id,{...state,index:next,maxIndex,focus:null});
          card.outerHTML=render(q,next);
          this.wire(root,entries,refresh);
        };});
        for(const submit of card.querySelectorAll('[data-pm-q-submit],[data-pm-q-choice]'))submit.onclick=async event=>{
          event.stopPropagation();if(submit.disabled)return;submit.disabled=true;
          if(submit.dataset.pmQChoice)c.choose(submit);
          const normalized=c.normalize(q);
          const result=await c.controller.submit(q.id,{
            sessionId:entry.sessionId, readAnswers:()=>c.collect(normalized),
            readDraftAnswers:()=>c.fromDraft(normalized,c.drafts.get(q.id)),
            stepIndex:Number(card.dataset.pmQIndex||0),advanceStep:true,
            onStepAdvance:({payload,nextIndex})=>{
              c.payload(normalized,payload,nextIndex);
              card.outerHTML=render(q,nextIndex);
              this.wire(root,entries,refresh);
            },
          });
          if(!result.ok)submit.disabled=false;else if(!result.advanced)refresh();
        };
      }
    },
  };
}
