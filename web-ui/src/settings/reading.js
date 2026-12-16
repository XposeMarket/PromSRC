export function createReadingController(changed) {
  let initial = {}, draft = {}, base, host, engine;
  const changes = () => Object.keys(engine?.fields || {}).filter(k=>draft[k]!==initial[k]).map(k=>engine.fields[k][0]);
  function preview() {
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
    host.innerHTML = `<div class="settings-section-heading"><h2>Motion</h2></div>
      <div class="settings-section-panel reading-panel">
        <p>Saved on this device. System reduced motion always takes priority.</p>
        <div class="reading-options"><label>Shell motion<select data-read="motion" id="reading-motion"><option value="">Follow system</option><option value="reduce">Reduce motion</option></select></label></div>
        <button type="button" class="btn btn-secondary">Reset motion</button><div role="status"></div>
      </div>`;
    host.addEventListener('change',event=>{
      const key = event.target.dataset.read;
      if (!Object.hasOwn(engine.fields,key)) return;
      if (event.target.value) draft[key]=event.target.value; else delete draft[key];
      preview(); changed();
    });
    host.querySelector('button').onclick=()=>{
      draft={}; preview(); changed();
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
