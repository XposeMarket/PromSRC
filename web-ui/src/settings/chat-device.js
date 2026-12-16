const key = 'prometheus_chat_prefs_v1';
const choices = {
  send: ['Send a message', 'Enter', 'modifier', 'Ctrl / ⌘ + Enter'],
  followups: ['Suggested follow-ups', 'Show', 'hide', 'Hide'],
  activity: ['Completed activity', 'Collapsed', 'expanded', 'Expanded'],
  follow: ['While a reply streams', 'Follow new output', 'manual', 'Keep my place'],
};
function clean(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid chat preferences');
  const result = {};
  for (const [id,val] of Object.entries(input)) {
    if (!Object.hasOwn(choices,id) || choices[id][2] !== val) throw Error('Unknown chat preference');
    result[id]=val;
  }
  return result;
}
export function createChatPreferences(store) {
  function read() {
    const raw=store.getItem(key);
    if (raw===null) return {raw,values:{}};
    const entry=JSON.parse(raw);
    if (entry?.version!==1) throw Error('Unknown chat preferences version');
    return {raw,values:clean(entry.values)};
  }
  function save(input,expected) {
    const values=clean(input);
    if (read().raw!==expected) throw Error('Chat preferences changed in another window. Discard to reload.');
    const raw=Object.keys(values).length ? JSON.stringify({version:1,values}) : null;
    if (raw===null) store.removeItem(key); else store.setItem(key,raw);
    if (store.getItem(key)!==raw) throw Error('Cannot confirm the change on this device.');
    return {raw,values};
  }
  return {read,save};
}
export function combineChatSettings(gateway,device) {
  return {
    wire(){gateway.wire?.();device.wire?.();},
    changes:()=>[...gateway.changes(),...device.changes()],
    note:()=>gateway.changes().length && device.changes().length ? 'This Prom and this device' : device.changes().length ? 'This device only' : '',
    async discard(){device.discard();if(gateway.changes().length)await gateway.discard();},
    async save(){
      const remote=gateway.changes().length>0;
      if(remote){const result=await gateway.save();if(result?.cancelled)return result;}
      if(!device.changes().length)return;
      try{device.save();}catch(err){
        if(!remote)throw err;
        throw Object.assign(Error(`Gateway settings saved. Device preferences not saved: ${err.message}`),{partial:true});
      }
    },
  };
}
export function deviceChatController(update) {
  let host, storage, raw, saved={}, draft={};
  const changes=()=>Object.keys(choices).filter(id=>saved[id]!==draft[id]).map(id=>choices[id][0]);
  const render=()=>host.querySelectorAll('select').forEach(el=>{el.value=draft[el.dataset.choice]||'';});
  function load(){
    if(!host)return;
    const status=host.querySelector('[role=status]');
    try{
      storage=createChatPreferences(window.localStorage);
      ({raw,values:saved}=storage.read());status.textContent='';
    }catch{saved={};raw=undefined;status.textContent='This browser could not load saved chat preferences. Nothing was overwritten.';}
    host.querySelectorAll('select,button').forEach(el=>{el.disabled=raw===undefined;});draft={...saved};render();
  }
  function wire(){
    const next=document.getElementById('chat-device-options');
    if(!next)return;
    if(next===host){if(!changes().length)load();return;}
    host=next;
    if (new URLSearchParams(location.search).has('settingsReturn')) {
      const help=document.getElementById('settings-busy-composer-mode')?.closest('.settings-row')?.querySelector('.settings-row-help');
      if (help) help.textContent='Queue for the next turn or steer this one. Hold Send while Prom is working to choose the other action once.';
    }
    host.innerHTML=`<div class="settings-section-heading"><h2>On this device</h2></div><div class="settings-section-panel">${Object.entries(choices).map(([id,[label,first,value,second]])=>`<div class="settings-row"><label class="settings-row-label" for="chat-pref-${id}">${label}</label><select id="chat-pref-${id}" data-choice="${id}" class="settings-row-select"><option value="">${first}</option><option value="${value}">${second}</option></select></div>`).join('')}<div class="settings-row"><button type="button" class="sk-btn ghost">Reset device choices</button><span role="status"></span></div></div>`;
    if (new URLSearchParams(location.search).has('settingsReturn')) host.querySelector('#chat-pref-send').closest('.settings-row').remove();
    host.addEventListener('change',e=>{const id=e.target.dataset.choice;if(!Object.hasOwn(choices,id))return;if(e.target.value)draft[id]=e.target.value;else delete draft[id];update();});
    host.querySelector('button').onclick=()=>{draft=!host.querySelector('#chat-pref-send') && saved.send ? {send:saved.send} : {};render();update();};
    const refresh=()=>{if(!changes().length)load();};
    window.addEventListener('storage',e=>{if(!e.key||e.key===key)refresh();});window.addEventListener('pageshow',refresh);load();
  }
  function save(){({raw,values:saved}=storage.save(draft,raw));window.refreshChatPreferences?.();}
  return {wire,save,discard:load,changes};
}
