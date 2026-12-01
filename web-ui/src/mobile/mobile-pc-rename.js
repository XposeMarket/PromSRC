import { resolveKeyboardBandTop } from './mobile-keyboard-band.js';

// Own the editor outside the list: probes replace cards even while the user types.
export function openPcRename({ name, save, closed }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'pm-pc-rename';
  dialog.setAttribute('aria-labelledby', 'pm-pc-rename-title');
  dialog.innerHTML = `<section><label id="pm-pc-rename-title" for="pm-pc-name">Rename connection</label>
    <input id="pm-pc-name" type="text" maxlength="120" autocomplete="off" enterkeyhint="done" autofocus>
    <p role="alert" hidden></p><footer><button type="button">Cancel</button><button type="button">Save</button></footer></section>`;
  const input = dialog.querySelector('input');
  const error = dialog.querySelector('[role=alert]');
  const [cancel, commit] = dialog.querySelectorAll('button');
  input.value = name;
  const vv = window.visualViewport;
  let width = window.innerWidth;
  let fullHeight = vv?.height || window.innerHeight;
  function position() {
    const h = vv?.height || window.innerHeight;
    if (Math.abs(window.innerWidth - width) > 80) {
      width = window.innerWidth;
      fullHeight = window.innerHeight;
    }
    fullHeight = Math.max(fullHeight, h);
    const top = resolveKeyboardBandTop({ offsetTop: vv?.offsetTop, pageTop: vv?.pageTop, rootTop: document.documentElement.getBoundingClientRect().top });
    const dock = Math.max(fullHeight, window.innerHeight) - h > 100;
    dialog.style.top = `${top + (dock ? h - 8 : h / 2)}px`;
    dialog.style.maxHeight = `${Math.max(0, h - 16)}px`;
    dialog.classList.toggle('is-docked', dock);
  }
  function close() {
    if (!dialog.isConnected) return;
    vv?.removeEventListener('resize', position);
    vv?.removeEventListener('scroll', position);
    window.removeEventListener('resize', position);
    dialog.close(); dialog.remove(); closed();
  }
  // The native backdrop retargets outside presses to the dialog. Consume the
  // gesture before blur moves the panel; never let a release activate a button.
  dialog.addEventListener('pointerdown', e => {
    if (e.target === dialog) { e.preventDefault(); input.blur(); }
    else if (e.target.closest('button')) e.preventDefault();
  });
  dialog.addEventListener('cancel', e => { e.preventDefault(); if (document.activeElement === input) input.blur(); else close(); });
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); input.blur(); } });
  input.addEventListener('input', () => { error.hidden = true; commit.disabled = !input.value.trim(); });
  cancel.addEventListener('click', close);
  commit.addEventListener('click', () => {
    try { save(input.value); } catch (e) { error.textContent = e.message; error.hidden = false; return; }
    close();
  });
  document.body.append(dialog);
  position(); dialog.showModal();
  input.focus({ preventScroll: true }); input.setSelectionRange(name.length, name.length);
  vv?.addEventListener('resize', position); vv?.addEventListener('scroll', position);
  window.addEventListener('resize', position);
  return close;
}
