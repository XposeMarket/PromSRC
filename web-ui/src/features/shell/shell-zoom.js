export function installShellZoom(win) {
  const app = win.prometheusApp;
  if (!app?.isElectron || typeof app.shellZoom !== 'function' || win !== win.top) return;
  const doc = win.document;
  const update = async action => {
    const status = doc.getElementById('shell-zoom-status');
    try {
      const {value,saved} = await app.shellZoom(action);
      // CSS reserves for native caption controls divide by this (base.css).
      doc.documentElement.style.setProperty('--shell-zoom', String(value / 100));
      const row = doc.getElementById('shell-zoom-row');
      if (!row) return;
      row.hidden = false;
      doc.getElementById('shell-zoom-value').textContent = value+'%';
      row.querySelector('[data-zoom-step=in]').disabled = value >= 200;
      row.querySelector('[data-zoom-step=out]').disabled = value <= 75;
      status.textContent = saved ? '' : 'Zoom applied for this session only. Could not save on this computer.';
    } catch { if (status) status.textContent = 'App zoom is unavailable.'; }
  };
  win.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return;
    if (app.platform === 'darwin' ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    if (event.target?.closest?.('.xterm,.monaco-editor,.cm-editor,.CodeMirror,[data-own-zoom]')) return;
    const action = ['+','='].includes(event.key) ? 'in' : event.key === '-' ? 'out' : event.key === '0' ? 'reset' : null;
    if (!action) return;
    event.preventDefault();
    update(action);
  });
  const init = () => {
    doc.getElementById('shell-zoom-row')?.addEventListener('click',event=>{
      const button = event.target.closest('[data-zoom-step]');
      if (button && !button.disabled) update(button.dataset.zoomStep);
    });
    update('read');
  };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded',init,{once:true}); else init();
}
