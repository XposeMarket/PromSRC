// Exploration changes only the light and width, never the scroll-owned active marker.
export function bindMessageNavigatorWave(rail) {
  const markers = [...rail.querySelectorAll('[data-chat-message-target]')];
  const center = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
  const paint = y => {
    const centers = markers.map(center); // finish layout reads before writing styles
    rail.classList.add('is-exploring');
    markers.forEach((marker, i) => {
      const distance = (y - centers[i]) / 23;
      marker.style.setProperty('--nav-wave', Math.exp(-0.5 * distance * distance).toFixed(4));
    });
  };
  let pointerY = null;
  const restore = () => {
    const focused = rail.querySelector('[data-chat-message-target]:focus-visible');
    if (focused) paint(center(focused));
    else if (pointerY !== null) paint(pointerY);
    else rail.classList.remove('is-exploring');
  };
  const track = event => { pointerY = event.clientY; paint(pointerY); };
  const leave = () => { pointerY = null; restore(); };
  rail.addEventListener('pointerenter', track);
  rail.addEventListener('pointermove', track);
  rail.addEventListener('pointerleave', leave);
  rail.addEventListener('pointercancel', leave);
  rail.addEventListener('focusin', restore);
  rail.addEventListener('focusout', () => queueMicrotask(restore));
}
