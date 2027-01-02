// Drawer theme gestures and a registry-backed, non-persisting preview wheel.
import { pmHaptic } from './mobile-model-badge.js';

export function bindMobileThemePicker(button, { themes, current, apply, cycle }) {
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  const cssUrl = new URL('../styles/mobile-theme-picker.css', import.meta.url);
  if (cssUrl.pathname.includes('/build/')) cssUrl.pathname = '/static/styles/mobile-theme-picker.css';
  css.href = cssUrl.href;
  if (!document.querySelector('link[data-mobile-theme-picker]')) {
    css.dataset.mobileThemePicker = '1'; document.head.append(css);
  }
  // Keep the native switch outside the button: theme label/icon updates must
  // never remove the live touch target or its change listener.
  const host = document.createElement('span');
  host.className = 'pm-haptic-host';
  button.replaceWith(host); host.append(button);
  const input = document.createElement('input');
  input.type = 'checkbox'; input.setAttribute('switch', '');
  input.className = 'pm-haptic-switch-overlay'; input.tabIndex = -1;
  input.setAttribute('aria-hidden', 'true'); host.append(input);
  // pressSeq counts physical presses; activatedSeq is the press that already
  // stepped the theme. Dedupe is per press, never by time, so fast taps all count.
  let timer = null, origin = null, held = false, moved = false, pressSeq = 0, activatedSeq = -1;
  const clear = () => { clearTimeout(timer); timer = null; };
  const openWheel = async () => {
    try {
      const { openThemeWheel } = await import('./mobile-theme-wheel.js');
      if (button.isConnected && button.closest('.open')) openThemeWheel(button, { themes, current, apply });
    } catch { window.pmToast?.('Could not load theme previews. Try again.', 'error'); }
  };
  // Touch and pointer both start a press (iOS may deliver only one of them once
  // its native switch claims the touch). Restarting is harmless.
  let pressOpen = false;
  const begin = (x, y) => {
    // touchstart and pointerdown of the same finger share one press.
    if (!pressOpen) { pressSeq += 1; pressOpen = true; }
    clear(); held = false; moved = false;
    origin = { x, y };
    timer = setTimeout(() => { timer = null; held = true; openWheel(); }, 420);
  };
  const track = (x, y) => {
    if (origin && Math.hypot(x - origin.x, y - origin.y) > 10) { moved = true; clear(); }
  };
  // One physical tap can surface as the switch `change`, the switch `click`, or
  // the button `click`. Whichever arrives first activates; the others inside the
  // window belong to the same tap, so a tap is always exactly one step.
  const activate = () => {
    clear();
    if (held || moved) return;
    // Keyboard/AT activations arrive without a press; give them their own.
    if (!pressOpen && activatedSeq === pressSeq) pressSeq += 1;
    if (activatedSeq === pressSeq) return;
    activatedSeq = pressSeq;
    cycle();
  };
  host.addEventListener('pointerdown', (event) => begin(event.clientX, event.clientY));
  host.addEventListener('touchstart', (event) => { const t = event.touches[0]; if (t) begin(t.clientX, t.clientY); }, { passive: true });
  host.addEventListener('pointermove', (event) => track(event.clientX, event.clientY));
  host.addEventListener('touchmove', (event) => { const t = event.touches[0]; if (t) track(t.clientX, t.clientY); }, { passive: true });
  // iOS sends pointercancel when its native switch takes over the touch. That is
  // not a drag, so it must not veto the tap (it used to set `moved`, which
  // silently swallowed taps on real iPhones). Only release ends the long press.
  // The press stays open until its trailing click/change have been delivered.
  const release = () => { clear(); setTimeout(() => { pressOpen = false; }, 0); };
  host.addEventListener('pointerup', release);
  host.addEventListener('touchend', release, { passive: true });
  host.addEventListener('touchcancel', release, { passive: true });
  host.addEventListener('contextmenu', (event) => event.preventDefault());
  input.addEventListener('change', activate);
  input.addEventListener('click', (event) => {
    if (held || moved) { event.preventDefault(); event.stopPropagation(); return; }
    activate();
  });
  button.addEventListener('click', (event) => { event.stopPropagation(); if (!held && !moved) pmHaptic(10); activate(); });
  button.addEventListener('keydown', (event) => {
    held = false; moved = false;
    if (event.key === 'ArrowDown') { event.preventDefault(); openWheel(); }
  });
  button.setAttribute('aria-haspopup', 'dialog');
}
