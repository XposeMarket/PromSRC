// Shared capture ownership and per-device preferences. No audio is acquired on import.
const KEY='pm_voice_input_prefs_v1';
const validLanguage = value => typeof value==='string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(value) && Intl.getCanonicalLocales(value).length===1;
export function createVoiceInput(env) {
  const tracks=new Set(), speech=new Set();
  let pending=0, testState=null;
  function read() {
    const raw=env.localStorage.getItem(KEY);
    if(raw===null)return {raw,values:{}};
    const data=JSON.parse(raw);
    if(data?.v!==1)throw Error('Unsupported voice preferences.');
    return {raw,values:normalize(data.values)};
  }
  function normalize(input) {
    if(!input || typeof input!=='object' || Array.isArray(input))throw Error('Invalid voice preferences.');
    const values={};
    for(const [id,value] of Object.entries(input)) {
      if(id==='lang' && validLanguage(value))values.lang=value;
      else if(id==='deviceId' && typeof value==='string' && value.length>0 && value.length<=512)values.deviceId=value;
      else throw Error('Invalid voice preference.');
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
  async function startRecognition(recognition) {
    if(testState)throw Error('Stop the microphone test first.');
    if(speech.has(recognition))throw Error('Dictation is already starting.');
    speech.add(recognition);
    let release, cancelled=false;
    const clear=()=>{speech.delete(recognition);release?.();};
    try {
      if(env.navigator.locks?.request){
        // A stop before lock acquisition must not start recognition later.
        const cancel=()=>{cancelled=true;};
        try {
          recognition.stop=recognition.abort=cancel;
          release=await reserve();
        } finally {delete recognition.stop;delete recognition.abort;}
        if(cancelled || env.document?.hidden){clear();return;}
      }
      recognition.addEventListener('end',clear,{once:true});
      recognition.start();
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
    const id=device();pending++;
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
        const check=()=>stream.getAudioTracks().some(t=>t.readyState!=='ended')?setTimeout(check,250):unlock();
        check();
      }
      return stream;
    }finally{pending--;release?.();}
  }
  function stopTest() {
    const test=testState;if(!test)return;
    testState=null;clearTimeout(test.timer);env.cancelAnimationFrame?.(test.frame);
    test.stream?.getTracks().forEach(t=>t.stop());
    test.context?.close?.().catch(()=>{});test.done?.();test.release?.();
  }
  async function test(level,done,id=device()) {
    if(busy())throw Error('Microphone in use. Stop voice or dictation first.');
    const token={done};testState=token;
    token.timer=setTimeout(stopTest,10000);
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
          await open();if(token===testState)await new Promise(resolve=>{token.release=resolve});
        });
      }else await open();
    }catch(error){if(token===testState){stopTest();throw error;}}
  }
  return {read,save,language,device,busy,capture,startRecognition,test,stopTest};
}
export const voiceInput=typeof window!=='undefined' ? (window.__pmVoiceInput ||= createVoiceInput(window)) : null;
