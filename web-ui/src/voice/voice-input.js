// Shared capture ownership and per-device preferences. No audio is acquired on import.
const KEY='pm_voice_input_prefs_v1';
const validLanguage = value => typeof value==='string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(value) && Intl.getCanonicalLocales(value).length===1;
export function createVoiceInput(env) {
  const tracks=new Set(), speech=new Map();
  let pending=0, testState=null;
  const later=(fn,ms)=>env.setTimeout?env.setTimeout(fn,ms):setTimeout(fn,ms);
  const cancelLater=id=>env.clearTimeout?env.clearTimeout(id):clearTimeout(id);
  function stored(){return env.localStorage.getItem(KEY);}
  function read() {
    const raw=stored();
    if(raw===null)return {raw,values:{}};
    const data=JSON.parse(raw);
    if(data?.v!==1)throw Error('Unsupported voice preferences.');
    return {raw,values:normalize(data.values)};
  }
  function normalize(input) {
    if(!input || typeof input!=='object' || Array.isArray(input))throw Error('Invalid voice preferences.');
    const values={};
    for(const [id,value] of Object.entries(input)) {
      if(id==='lang'){if(!validLanguage(value))throw Error('Invalid voice preference.');values.lang=value;}
      else if(id==='deviceId'){if(typeof value!=='string' || !value.length || value.length>512)throw Error('Invalid voice preference.');values.deviceId=value;}
      // Fields owned by other voice settings or app versions are kept unchanged.
      else if(id!=='__proto__' && value!==undefined)values[id]=value;
    }
    return values;
  }
  function save(input,expected) {
    const values=normalize(input);
    if(busy() && values.deviceId!==read().values.deviceId)throw Error('Stop voice before changing the microphone.');
    if(read().raw!==expected)throw Error('Voice choices changed. Reload before saving.');
    const raw=Object.keys(values).length?JSON.stringify({v:1,values}):null;
    if(raw===null)env.localStorage.removeItem(KEY);else env.localStorage.setItem(KEY,raw);
    if(env.localStorage.getItem(KEY)!==raw)throw Error('Voice choices not saved.');
    return {raw,values};
  }
  // Explicit recovery for an unreadable record. Never picks a microphone itself.
  function reset(expected) {
    if(busy())throw Error('Stop voice before resetting device choices.');
    if(stored()!==expected)throw Error('Voice choices changed. Reload before resetting.');
    env.localStorage.removeItem(KEY);
    if(stored()!==null)throw Error('Voice choices not reset.');
  }
  function language(fallback=env.navigator.language || 'en-US') {
    try{return read().values.lang || fallback;}catch{return fallback;}
  }
  function device(){return read().values.deviceId || '';}
  function busy() {
    for(const track of tracks)if(track.readyState==='ended')tracks.delete(track);
    return !!(pending || tracks.size || speech.size || testState);
  }
  // Never queue a delayed microphone start behind a test in another window.
  function reserve() {
    return new Promise((resolve,reject)=>{
      env.navigator.locks.request('prom-voice-input',{mode:'shared',ifAvailable:true},lock=>{
        if(!lock)throw Error('Microphone test in use in another window.');
        return new Promise(release=>resolve(release));
      }).catch(reject);
    });
  }
  // Resolves true when recognition started, false when it was stopped before it could start.
  async function startRecognition(recognition) {
    if(testState)throw Error('Stop the microphone test first.');
    if(speech.has(recognition))throw Error('Dictation is already starting.');
    const entry={};speech.set(recognition,entry);
    let release, cancelled=false;
    const finishLater=()=>{
      if(speech.get(recognition)!==entry || entry.fallback!=null)return;
      entry.fallback=later(()=>{
        if(speech.get(recognition)!==entry)return;
        clear();
        recognition.dispatchEvent?.(new Event('end'));
      },3000);
    };
    const clear=()=>{
      if(speech.get(recognition)!==entry)return;
      recognition.removeEventListener?.('error',finishLater);
      recognition.removeEventListener?.('end',clear);
      speech.delete(recognition);cancelLater(entry.fallback);
      for(const name of ['stop','abort'])if(entry[name] && recognition[name]===entry[name])delete recognition[name];
      release?.();release=null;
    };
    try {
      if(env.navigator.locks?.request){
        // A stop before lock acquisition must not start recognition later.
        const cancel=()=>{cancelled=true;};
        try {
          recognition.stop=recognition.abort=cancel;
          release=await reserve();
        } finally {delete recognition.stop;delete recognition.abort;}
        if(cancelled){
          clear();
          // Never started, so no engine end will follow. Callers waiting on end must still finish.
          recognition.dispatchEvent?.(new Event('end'));
          return false;
        }
        if(env.document?.hidden){clear();throw Object.assign(Error('Voice paused while the app is hidden.'),{name:'AbortError'});}
      }
      recognition.addEventListener('end',clear,{once:true});
      recognition.addEventListener('error',finishLater,{once:true});
      // Some engines never fire end after stop or abort. Do not hold the microphone owner forever.
      for(const name of ['stop','abort']){
        const original=recognition[name];
        if(typeof original!=='function')continue;
        entry[name]=recognition[name]=function(...args){
          finishLater();
          return original.apply(recognition,args);
        };
      }
      recognition.start();
      return true;
    }catch(error){clear();throw error;}
  }
  function constraints(options,id){
    if(!id)return options;
    if(!env.navigator.mediaDevices.getSupportedConstraints?.()?.deviceId)throw Error('Microphone selection is unavailable.');
    return {...options,audio:{...(typeof options.audio==='object'?options.audio:{}),deviceId:{exact:id}}};
  }
  async function acquire(options,id){
    const stream=await env.navigator.mediaDevices.getUserMedia(constraints(options,id));
    if(id && (!stream.getAudioTracks().length || stream.getAudioTracks().some(track=>track.getSettings?.()?.deviceId!==id))){
      stream.getTracks().forEach(t=>t.stop());throw Error('Selected microphone unavailable. Choose another in Voice settings.');
    }
    return stream;
  }
  async function capture(options) {
    if(testState)throw Error('Stop the microphone test first.');
    let id;
    // An unreadable choice fails closed instead of silently using the system default.
    try{id=device();}catch{throw Error('Voice device choices could not be read. Reset them in Voice settings.');}
    pending++;
    let release;
    try {
      if(env.navigator.locks?.request)release=await reserve();
      if(device()!==id)throw Error('Microphone changed. Start again.');
      const stream=await acquire(options,id);
      try { if(device()!==id)throw Error('Microphone changed. Start again.'); }
      catch(error){stream.getTracks().forEach(t=>t.stop());throw error;}
      busy();for(const t of stream.getAudioTracks()){tracks.add(t);t.addEventListener?.('ended',()=>tracks.delete(t),{once:true});}
      if(release){
        const unlock=release;release=null;
        // MediaStreamTrack.stop() does not fire ended.
        const check=()=>stream.getAudioTracks().some(t=>t.readyState!=='ended')?later(check,250):unlock();
        check();
      }
      return stream;
    }finally{pending--;release?.();}
  }
  function stopTest() {
    const test=testState;if(!test)return;
    testState=null;cancelLater(test.timer);env.cancelAnimationFrame?.(test.frame);
    test.stream?.getTracks().forEach(t=>t.stop());
    test.context?.close?.().catch(()=>{});test.done?.();test.release?.();
  }
  async function test(level,done,id=device()) {
    if(busy())throw Error('Microphone in use. Stop voice or dictation first.');
    const token={done};testState=token;
    token.timer=later(stopTest,10000);
    const open=async()=>{
      if(testState!==token)return;
      const stream=await acquire({audio:true,video:false},id);
      if(testState!==token){stream.getTracks().forEach(t=>t.stop());return;}
      token.stream=stream;
      const Context=env.AudioContext || env.webkitAudioContext;
      const context=token.context=new Context();const analyser=context.createAnalyser();analyser.fftSize=512;
      context.createMediaStreamSource(stream).connect(analyser);
      const data=new Uint8Array(analyser.fftSize);
      await context.resume();
      function tick(){
        if(testState!==token)return;
        if(stream.getAudioTracks().every(t=>t.readyState==='ended')){stopTest();return;}
        analyser.getByteTimeDomainData(data);let peak=0;
        for(const n of data)peak=Math.max(peak,Math.abs(n-128));
        level(peak/128);token.frame=env.requestAnimationFrame(tick);
      }
      tick();
    };
    try {
      if(env.navigator.locks?.request){
        await env.navigator.locks.request('prom-voice-input',{ifAvailable:true},async lock=>{
          if(!lock)throw Error('Microphone in use in another window.');
          const stopped=new Promise(resolve=>{token.release=resolve;});
          if(testState!==token)return;
          const opening=open();opening.catch(()=>{});
          // Stopping ends the reservation at once, even while permission is pending. open() discards a late grant.
          await Promise.race([opening,stopped]);
          if(token===testState)await stopped;
        });
      }else await open();
    }catch(error){if(token===testState){stopTest();throw error;}}
  }
  return {read,stored,save,reset,language,device,busy,capture,startRecognition,test,stopTest};
}
export const voiceInput=typeof window!=='undefined' ? (window.__pmVoiceInput ||= createVoiceInput(window)) : null;
