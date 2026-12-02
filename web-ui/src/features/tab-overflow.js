// Tab strips that scroll sideways (the right panel's tabs, the chat tabs) hide
// tabs past the edge with no sign they exist. This adds one small button after
// the strip: it shows how many tabs are out of view and opens a menu of every
// tab. Picking one clicks that tab (so the strip's own handler selects it) and
// scrolls it into view. Shared by right-panel-tabs.js and multi-chat-workspace-v2.js.

const MENU_CLASS = 'prom-tab-menu';

// rightInset: width covered by a button pinned inside the strip.
function hiddenCount(scroller, items, rightInset = 0) {
  const box = scroller.getBoundingClientRect();
  let count = 0;
  for (const item of items) {
    const r = item.getBoundingClientRect();
    if (r.width > 0 && (r.left < box.left - 1 || r.right > box.right - rightInset + 1)) count += 1;
  }
  return count;
}

/**
 * @param {HTMLElement} scroller  the horizontally scrolling strip
 * @param {object} options
 * @param {string} options.itemSelector  one tab
 * @param {(item: HTMLElement) => string} options.labelOf  text shown in the menu
 * @param {(item: HTMLElement) => HTMLElement|null} [options.clickTarget]  what to click to select it (default: the item)
 * @param {(item: HTMLElement) => boolean} [options.isActive]
 * @param {(item: HTMLElement) => boolean} [options.isDim]  e.g. a sleeping browser tab
 * @param {string} [options.className]  extra class for the button (styling per strip)
 * @param {(open: boolean) => void} [options.onOpenChange]  e.g. hide the native browser view,
 *   which is drawn above the page and would cover the menu
 * @param {'after'|'inside'} [options.placement]  'after' = next to the strip (default);
 *   'inside' = last child of the strip, pinned to its right edge with position: sticky
 *   (for strips whose parent is a column layout). Re-added when the strip re-renders.
 * @returns {{ update: () => void }}
 */
export function attachTabOverflow(scroller, options) {
  if (!scroller || scroller.__promTabOverflow) return scroller?.__promTabOverflow || { update() {} };
  const opts = { clickTarget: (item) => item, isActive: (item) => item.classList.contains('active'), isDim: () => false, ...options };
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `prom-tab-overflow${opts.className ? ` ${opts.className}` : ''}`;
  button.hidden = true;
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  const inside = opts.placement === 'inside';
  const place = () => {
    if (inside) { if (button.parentElement !== scroller || scroller.lastElementChild !== button) scroller.appendChild(button); }
    else if (button.previousElementSibling !== scroller) scroller.insertAdjacentElement('afterend', button);
  };
  place();
  let menu = null;

  const items = () => Array.from(scroller.querySelectorAll(opts.itemSelector));
  const closeMenu = () => {
    if (menu) opts.onOpenChange?.(false);
    menu?.remove();
    menu = null;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  };
  const onOutside = (event) => { if (menu && !menu.contains(event.target) && event.target !== button && !button.contains(event.target)) closeMenu(); };
  const onKey = (event) => { if (event.key === 'Escape') { closeMenu(); button.focus(); } };

  const update = () => {
    const pinned = inside && !button.hidden ? button.offsetWidth : 0;
    const overflowing = scroller.scrollWidth - pinned > scroller.clientWidth + 1;
    button.hidden = !overflowing;
    const hidden = overflowing ? hiddenCount(scroller, items(), inside ? button.offsetWidth : 0) : 0;
    button.textContent = hidden > 0 ? `+${hidden}` : '⋯';
    const label = hidden > 0 ? `${hidden} more tab${hidden === 1 ? '' : 's'}: show all tabs` : 'Show all tabs';
    button.title = label;
    button.setAttribute('aria-label', label);
    scroller.classList.toggle('prom-tab-strip-overflowing', overflowing);
    scroller.classList.toggle('prom-tab-strip-more-left', overflowing && scroller.scrollLeft > 1);
    scroller.classList.toggle('prom-tab-strip-more-right', overflowing && scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1);
    if (!overflowing) closeMenu();
  };

  const openMenu = () => {
    closeMenu();
    menu = document.createElement('div');
    menu.className = MENU_CLASS;
    menu.setAttribute('role', 'menu');
    items().forEach((item, index) => {
      const entry = document.createElement('button');
      entry.type = 'button';
      entry.setAttribute('role', 'menuitem');
      entry.dataset.promTabIndex = String(index);
      entry.className = `${MENU_CLASS}-item${opts.isActive(item) ? ' is-active' : ''}${opts.isDim(item) ? ' is-dim' : ''}`;
      entry.textContent = String(opts.labelOf(item) || 'Tab').trim();
      entry.title = item.getAttribute('title') || entry.textContent;
      menu.appendChild(entry);
    });
    menu.addEventListener('click', (event) => {
      const entry = event.target.closest(`.${MENU_CLASS}-item`);
      if (!entry) return;
      const item = items()[Number(entry.dataset.promTabIndex)];
      closeMenu();
      if (!item) return;
      opts.clickTarget(item)?.click();
      // The strip may re-render on select; reveal whichever tab is now active.
      requestAnimationFrame(() => {
        const active = items().find((el) => opts.isActive(el)) || item;
        active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        update();
      });
    });
    opts.onOpenChange?.(true);
    document.body.appendChild(menu);
    const r = button.getBoundingClientRect();
    const width = Math.min(320, Math.max(220, menu.offsetWidth));
    menu.style.minWidth = `${width}px`;
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
    menu.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width)))}px`;
    menu.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' });
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
  };

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menu) closeMenu(); else openMenu();
  });
  scroller.addEventListener('scroll', update, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(update).observe(scroller);
  // A re-render replaces the strip's children; put the button back, then recount.
  if (typeof MutationObserver === 'function') new MutationObserver(() => { place(); requestAnimationFrame(update); }).observe(scroller, { childList: true });
  const api = { update, button };
  scroller.__promTabOverflow = api;
  requestAnimationFrame(update);
  return api;
}
