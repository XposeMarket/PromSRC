'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const { mintConsent } = require('./owner-consent');
const esc = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
function page(service, fields) {
  return `<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';form-action 'none';base-uri 'none'"><title>Protected plugin setup</title><style>body{font:15px system-ui;background:#181818;color:#eee;padding:18px}label,input{display:block}input{margin:5px 0 15px;padding:8px;width:92%}button{padding:8px 16px;margin-right:8px}</style><h2>Connect ${esc(service)}</h2><p>Paste your credentials below. Save sends them to this plugin’s protected storage, not to chat.</p><form autocomplete="off">${fields.map(f=>`<label>${esc(f.label)}<input type=password ${f.required?'required':''} maxlength=16384 autocomplete=off spellcheck=false></label>`).join('')}<button>Save Credentials</button><button type=button id=cancel>Cancel</button></form><script>const f=document.querySelector('form'); f.querySelector('input').focus(); f.onsubmit=e=>{e.preventDefault();if(!e.isTrusted)return;const inputs=[...f.querySelectorAll('input')];const values=inputs.map(i=>i.value.trim());inputs.forEach(i=>i.value=''); f.querySelector('button').disabled=true;window.pluginKey.save(values)};cancel.onclick=e=>{if(e.isTrusted)window.pluginKey.cancel()}</script>`;
}
function install({ipcMain,BrowserWindow,getParent,getGatewayUrl,ownerToken,ownerConsent,handleTrustedMain}) {
  let current;
  ipcMain.handle('plugin-key:finish',(e,values)=>{
    if(!current || e.sender!==current.win.webContents || e.senderFrame!==e.sender.mainFrame) return;
    current.finish(Array.isArray(values)?values:null);
  });
  handleTrustedMain('plugin-key:open',async (_,id,placement)=>{
    if(typeof id!=='string'||!/^credential_session_[a-f0-9-]{36}$/.test(id)) return 'failed';
    const origin=getGatewayUrl(), route='/api/connection-secure-input/'+id;
    const opts={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)};
    try {
      const meta=await fetch(origin+route,opts).then(r=>r.ok?r.json():null);
      if(!meta?.valid || !/^conn_attempt_[a-f0-9-]{36}$/.test(meta.attemptId)) return 'failed';
      const {attempt}=await fetch(origin+'/api/connection-attempts/'+meta.attemptId,opts).then(r=>r.json());
      if(attempt?.serviceId!==meta.serviceId || attempt?.requiredUserAction?.credentialSessionId!==id || attempt.state!=='awaiting_secure_input') return 'failed';
      if(!['api-key','setup-token'].includes(attempt.plan?.strategy?.adapter)) return 'unsupported';
      const fields=meta.fields;
      if(!Array.isArray(fields)||!fields.length||fields.length>24||fields.some(f=>!f||typeof f.label!=='string'||f.label.length>256||!/^\w[\w.-]{0,79}$/.test(f.key))||new Set(fields.map(f=>f.key)).size!==fields.length) return 'failed';
      return await ownerConsent.withPluginLock(async()=>{
        const parent=getParent(); if(!parent||parent.isDestroyed())return 'failed';
        const webPreferences={partition:'plugin-key-'+crypto.randomUUID(),preload:path.join(__dirname,'plugin-key-preload.js'),sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false,spellcheck:false};
        const win=placement==='inline'?require('./plugin-inline-entry').inlineSurface(parent,id,webPreferences):new BrowserWindow({parent,modal:true,show:false,width:460,height:420,title:ownerConsent.windowTitle,autoHideMenuBar:true,webPreferences});
        try {
          win.setContentProtection(true);win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());
          const values=await new Promise(resolve=>{
            const finish=v=>{if(current?.win!==win)return;current=null;clearTimeout(timer);resolve(v)};
            const timer=setTimeout(()=>finish(null),Math.min(100000,Math.max(0,Date.parse(meta.expiresAt)-Date.now())));
            current={win,finish}; win.once('closed',()=>finish(null));win.webContents.once('render-process-gone',()=>finish(null));
            win.once('ready-to-show',()=>{if(!win.isDestroyed()){win.show();win.focus()}});
            win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(page(meta.serviceId,fields))).catch(()=>finish(null));
          });
          if(!values)return 'cancelled';
          if(values.length!==fields.length||values.some((v,i)=>typeof v!=='string'||v.length>16384||(fields[i].required&&!v.trim())))return 'failed';
          const body=JSON.stringify({values:Object.fromEntries(fields.map((f,i)=>[f.key,values[i]]))}); values.fill('');
          if(Buffer.byteLength(body)>32768)return 'failed';
          const r=await fetch(origin+route,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(15000),headers:{Origin:origin,'Content-Type':'application/json',Cookie:`prom_sa_owner=${ownerToken}`,'X-Prom-Owner-Consent':mintConsent(ownerToken,'POST',route,body)}});
          const result=await r.json();return r.ok&&result.success===true?'saved':'failed';
        } finally {if(!win.isDestroyed())win.destroy()}
      });
    } catch { return 'failed'; }
  });
}
module.exports={install,page};
