export function createReadingController(changed) {
  let initial = {}, draft = {}, base, host, engine;
  const changes = () => Object.keys(engine?.fields || {}).filter(k=>draft[k]!==initial[k]).map(k=>engine.fields[k][0]);
  function preview() {
    engine.paint(host.querySelector('.reading-preview'),draft);
    for (const select of host.querySelectorAll('select')) select.value = draft[select.dataset.read] || '';
  }
  function load() {
    const message = host.querySelector('[role=status]');
    let blocked = false;
    try {
      const saved = engine.read();
      initial = saved.values; base = saved.raw; message.textContent = '';
    } catch {
      blocked = true; initial = {}; base = undefined;
      message.textContent = 'Reading preferences could not be loaded. Stored settings were not changed.';
    }
    draft = {...initial};
    host.querySelectorAll('select,button').forEach(el=>{ el.disabled=blocked; });
    preview();
  }
  function wire() {
    const el = document.getElementById('reading-settings');
    engine = window.PROM_READING;
    if (!el || !engine) return;
    if (host === el) { if (!changes().length) load(); return; }
    host = el;
    host.hidden = false;
    const names={reduce:'Reduce motion',system:'System',sans:'Sans serif',serif:'Serif',consolas:'Consolas / monospace',courier:'Courier / monospace',compact:'Compact',relaxed:'Relaxed',narrow:'Narrow',standard:'Standard',wide:'Wide',wrap:'Wrap',scroll:'Scroll horizontally'};
    host.innerHTML = `<div class="settings-section-heading"><h2>Reading</h2></div>
      <div class="settings-section-panel reading-panel">
        <p>Saved in this browser or app on this device. Preview changes here before saving.</p>
        <div class="reading-options">${Object.entries(engine.fields).map(([id,[label,...choices]])=>`<label>${label}<select data-read="${id}" id="reading-${id}"><option value="">${id==='motion'?'Follow system':'Default'}</option>${choices.map(value=>`<option value="${value}">${names[value] || value+(['size','code'].includes(id)?' px':'')}</option>`).join('')}</select></label>`).join('')}</div>
        <div class="reading-preview" aria-label="Reading preview"><div>What changed in the latest build?</div><div>The export now includes the date and keeps the original file name.</div><pre><code>const report = await exportSummary({ keepName: true, includeDate: true });</code></pre></div>
        <button type="button" class="btn btn-secondary">Reset reading preferences</button><div role="status"></div>
      </div>`;
    // The phone handoff stores its own choices, not the desktop's layout.
    if (new URLSearchParams(location.search).has('settingsReturn')) host.querySelector('#reading-width').closest('label').hidden = true;
    host.addEventListener('change',event=>{
      const key = event.target.dataset.read;
      if (!Object.hasOwn(engine.fields,key)) return;
      if (event.target.value) draft[key]=event.target.value; else delete draft[key];
      preview(); changed();
    });
    host.querySelector('button').onclick=()=>{
      const preserveWidth = host.querySelector('#reading-width').closest('label').hidden && initial.width;
      draft=preserveWidth ? {width:initial.width} : {}; preview(); changed();
    };
    const refresh = ()=>{ if (host.isConnected && !changes().length) load(); };
    window.addEventListener('storage',event=>{ if (!event.key || event.key==='prometheus_reading_v1') refresh(); });
    window.addEventListener('pageshow',refresh);
    load();
  }
  return {wire,changes,discard:load,save(){
    const saved=engine.save(draft,base);
    base=saved.raw; initial=saved.values; draft={...initial};
  }};
}
