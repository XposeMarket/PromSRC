import {voiceInput as mic} from './voice-input.js';
const languages={'':'Use app default','en-US':'English (US)','en-GB':'English (UK)','es-PR':'Español (Puerto Rico)','es-MX':'Español (México)','es-ES':'Español (España)','fr-FR':'Français','de-DE':'Deutsch','it-IT':'Italiano','pt-BR':'Português (Brasil)','hi-IN':'हिन्दी','zh-CN':'中文','ja-JP':'日本語','ko-KR':'한국어','ar-SA':'العربية'};
const errors={NotAllowedError:'Microphone access was denied. Check site and system microphone permissions, then retry.',NotFoundError:'No microphone found. Connect one and refresh.',NotReadableError:'Microphone unavailable. Close other recording apps and retry.',OverconstrainedError:'The selected microphone is no longer available. Choose another.'};
export function mountVoiceInput(host) {
  host._disposeVoice?.();
  host.innerHTML=`<section class="settings-section" data-input-panel>
   <style>#settings-voice-input{min-width:0} [data-input-panel] .vi-grid{display:grid;gap:12px;padding:14px 16px;min-width:0} [data-input-panel] label{display:grid;gap:6px;min-width:0;font-size:14px;font-weight:600} [data-input-panel] :is(select,button){font:inherit;color:var(--text);background:var(--panel-2);border:1px solid var(--line);border-radius:9px;padding:8px 12px;min-height:44px;max-width:100%;min-width:0} [data-input-panel] button{cursor:pointer} [data-input-panel] button:disabled{opacity:.55;cursor:default} [data-input-panel] .vi-actions{display:flex;gap:8px;flex-wrap:wrap} [data-input-panel] :is(p,small){margin:0;color:var(--muted);font-size:13px;line-height:1.5;overflow-wrap:anywhere} [data-input-panel] meter{width:100%;height:14px;accent-color:var(--brand)}</style>
   <div class="settings-section-heading"><h2>Audio on this device</h2></div><div class="settings-section-panel vi-grid">
   <label>Browser dictation language<select data-vi-lang></select></label>
   <label>Voice microphone<select data-vi-device><option value="">System default</option></select></label>
   <small>Applies to the next supported voice or recording session. Browser speech recognition uses the system microphone.</small>
   <div class="vi-actions"><button type="button" data-vi-list>Find microphones</button><button type="button" data-vi-mic>Test microphone</button><button type="button" data-vi-tone>Play test tone</button></div>
   <meter min="0" max="1" value="0" aria-label="Microphone level"></meter>
   <p>The 10-second level test stays on this device. It does not record or upload audio.</p>
   <div class="vi-actions"><button type="button" data-vi-save>Save device choices</button><button type="button" data-vi-reload>Discard</button><button type="button" data-vi-reset>Reset</button></div>
   <div role="status" data-vi-status></div></div></section>`;
  const get=id=>host.querySelector(`[data-vi-${id}]`);
  const device=get('device'),lang=get('lang'),status=get('status'),meter=host.querySelector('meter'),test=get('mic');
  const media=navigator.mediaDevices,Context=window.AudioContext||window.webkitAudioContext;
  let saved,broken=null,confirmReset=false,active=false,disposed=false,output=null,observer;
  for(const [value,label] of Object.entries(languages))lang.add(new Option(label,value));
  function say(message){status.textContent=message;}
  function ensure(id){if(id && !Array.from(device.options).some(o=>o.value===id))device.add(new Option('Saved input · refresh to verify',id));}
  function render(){
    const mode=!!media?.getUserMedia && !!Context && window.isSecureContext;
    test.textContent=active?'Stop test':'Test microphone';test.disabled=!mode;
    get('tone').disabled=active||!Context;get('list').disabled=active||!media?.enumerateDevices;
    device.disabled=active||!media?.getSupportedConstraints?.().deviceId;
    get('save').disabled=active||!saved||(!device.disabled && !device.value && !!saved.values.deviceId && device.selectedIndex<0);
    get('reset').disabled=active||(!saved&&broken===null);get('reset').textContent=confirmReset?'Confirm reset':'Reset';lang.disabled=active||!saved;
    // Keep a pending recovery or error message visible on browsers without audio capture.
    if(!mode && !status.textContent)say('Microphone testing needs a secure app or browser with audio capture.');
  }
  function load(){
    stop();confirmReset=false;
    try{saved=mic.read();broken=null;ensure(saved.values.deviceId);device.value=saved.values.deviceId||'';lang.value=saved.values.lang||'';say('');}
    catch{saved=null;try{broken=mic.stored();}catch{broken=null;}say(broken===null?'Could not read voice choices. They were not overwritten.':'Could not read voice choices. They were not overwritten. Reset clears them on this device.');}
    render();
  }
  function stop(){if(active)mic.stopTest();if(output){output.close().catch(()=>{});output=null;}}
  function done(){active=false;meter.value=0;say('Microphone test stopped.');render();}
  function onVisibility(){if(!host.isConnected)dispose();else if(document.hidden || !host.getClientRects().length)stop();}
  function dispose(){disposed=true;stop();observer?.disconnect();document.removeEventListener('visibilitychange',onVisibility);window.removeEventListener('pagehide',stop);}
  host._disposeVoice=dispose;
  observer=new MutationObserver(onVisibility);
  for(let el=host;el;el=el.parentElement)observer.observe(el,{attributes:true,attributeFilter:['class','hidden','style'],childList:true});
  window.addEventListener('pagehide',stop);document.addEventListener('visibilitychange',onVisibility);
  get('list').onclick=async()=>{
    try{
      const rows=(await media.enumerateDevices()).filter(d=>d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default');
      if(disposed)return;
      const old=device.value;device.replaceChildren(new Option('System default',''));
      rows.forEach((d,i)=>device.add(new Option(d.label||`Microphone ${i+1}`,d.deviceId)));ensure(old);device.value=old;
      say(rows.length?'Choose an input, then test or save it.':'Test the default microphone to allow device discovery, then try again.');
    }catch{say('Could not list microphones. Check site permissions.');}
  };
  test.onclick=async e=>{
    if(active){stop();return;}
    if(!e.isTrusted || disposed || document.hidden)return;
    if(mic.busy()){say('Microphone in use. Stop voice or dictation first.');return;}
    stop();active=true;render();say('Waiting for microphone permission…');
    try{await mic.test(value=>{meter.value=value;if(!meter.dataset.live){meter.dataset.live='1';say('Listening locally. Speak to check the meter.');}},()=>{delete meter.dataset.live;done();},device.value);}
    catch(err){if(active)done();say(errors[err.name]||(/in use/.test(err.message)?'Microphone in use. Stop voice or dictation first.':'Could not test the microphone. Check the selected input and retry.'));}
  };
  get('tone').onclick=async e=>{
    if(!e.isTrusted||active||mic.busy()){say('Stop voice before testing the speaker.');return;}
    stop();try{const ctx=output=new Context();await ctx.resume();if(output!==ctx)return;const tone=ctx.createOscillator(),gain=ctx.createGain();tone.frequency.value=440;gain.gain.value=.035;tone.connect(gain);gain.connect(ctx.destination);tone.onended=()=>{if(output===ctx)stop();};tone.start();tone.stop(ctx.currentTime+.35);say('Playing a short test tone.');}catch{stop();say('Audio playback is unavailable.');}
  };
  get('save').onclick=()=>{
    try{const values={...saved.values};if(device.value)values.deviceId=device.value;else delete values.deviceId;if(lang.value)values.lang=lang.value;else delete values.lang;
      saved=mic.save(values,saved.raw);say('Device choices saved.');}
    catch(error){say(error.message?.includes('changed')?'Choices changed elsewhere. Discard to reload.':mic.busy()?'Stop voice before changing inputs.':'Could not save device choices.');}
  };
  get('reload').onclick=load;
  get('reset').onclick=()=>{
    if(saved){device.value='';lang.value='';say('Defaults selected. Save to apply.');return;}
    // Unreadable record: clearing it is explicit and confirmed. No microphone is chosen for the user.
    if(!confirmReset){confirmReset=true;render();say('Reset removes the saved voice choices on this device. Press Confirm reset to continue.');return;}
    try{mic.reset(broken);load();say('Voice choices reset. Choose an input, then save.');}
    catch(error){confirmReset=false;render();say(error.message?.includes('changed')?'Choices changed elsewhere. Discard to reload.':mic.busy()?'Stop voice before resetting.':'Could not reset device choices.');}
  };
  load();
}
