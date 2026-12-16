import { containsRecognizableSecret } from './secret-format-guard.js';

// A single, short-lived alternative for the exact paste. Never re-read the clipboard.
export function mixedPasteChoice(text,input,current) {
  if (!input || !text?.trim() || text.length > 100000 || containsRecognizableSecret(text)) return null;
  const {session,files} = current();
  const {value,selectionStart:start,selectionEnd:end} = input;
  const replacement = value.slice(0,start)+text+value.slice(end);
  if (containsRecognizableSecret(replacement)) return null;
  const deadline=Date.now()+10000;
  let used=false;
  return added=>{
    const now=current();
    if (used || Date.now()>deadline || !input.isConnected || now.input!==input || now.session!==session || now.files!==files || input.value!==value || !added?.length || !added.every(f=>files.includes(f))) return false;
    used=true;
    input.focus?.({preventScroll:true});
    input.setSelectionRange?.(start,end);
    const doc=input.ownerDocument;
    if (!doc?.execCommand?.('insertText',false,text)) {
      if (input.value!==value) return false;
      input.value=replacement;
      input.setSelectionRange?.(start+text.length,start+text.length);
      input.dispatchEvent?.(new Event('input',{bubbles:true}));
    }
    if (input.value!==replacement) return false;
    for (const entry of added) {
      const index=files.indexOf(entry);
      if (index>=0) files.splice(index,1);
    }
    return true;
  };
}
export function offerPasteChoice(choice,added,render,notify) {
  if (!choice || !added?.length) return;
  const area=document.getElementById('chat-composer-attachment-stack');
  if (!area) return;
  area.querySelector('[data-use-paste-text]')?.remove();
  const button=document.createElement('button');
  button.type='button';button.dataset.usePasteText='';
  button.style.cssText='align-self:flex-start;width:fit-content;max-width:100%;background:var(--panel-2);color:var(--text);border:1px solid var(--line);border-radius:9px;font:inherit;font-size:13px;min-height:34px;padding:5px 10px;cursor:pointer';
  button.textContent='Use pasted text instead';
  button.onclick=()=>{
    button.remove();
    if (choice(added)) render();
    else notify('Paste expired','Your draft or attachments changed. Paste again to choose text.','info');
  };
  area.append(button);
  setTimeout(()=>{ if (button.isConnected) { button.remove(); render(); } button.onclick=null; },9000);
}
