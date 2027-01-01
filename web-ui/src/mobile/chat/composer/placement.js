// Keep the composer on the live keyboard edge and re-place it when the layout changes.

export function observeComposerPlacement(view, page, place) {
  const viewport = view.visualViewport;
  let frame = null;
  const schedule = () => {
    if (frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      place();
    });
  };
  const resize = view.ResizeObserver && new view.ResizeObserver(schedule);
  const changes = view.MutationObserver && new view.MutationObserver(schedule);
  for (const el of page.querySelectorAll('#pm-new-chat-context-dock, #pm-chat-mode-launcher, #pm-composer')) {
    resize?.observe(el);
    changes?.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'aria-hidden', 'hidden'] });
  }
  view.addEventListener('resize', schedule);
  viewport?.addEventListener?.('resize', schedule);
  schedule();
  return () => {
    view.removeEventListener('resize', schedule);
    viewport?.removeEventListener?.('resize', schedule);
    resize?.disconnect();
    changes?.disconnect();
    if (frame !== null) view.cancelAnimationFrame(frame);
  };
}

/**
 * Call `onReturn` once the native photo/file picker is gone. Browsers signal
 * that differently, so any of these counts. Returns a cleanup function.
 */
export function watchNativePickerReturn(sourceInput, onReturn) {
  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(onReturn, 350);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') schedule();
  };
  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', onVisible);
  sourceInput?.addEventListener('cancel', schedule);
  // A touch on the page means the picker is gone, even without a cancel event.
  document.addEventListener('pointerdown', schedule, true);
  const fallback = setTimeout(onReturn, 120000);
  return () => {
    clearTimeout(timer);
    clearTimeout(fallback);
    window.removeEventListener('focus', schedule);
    document.removeEventListener('visibilitychange', onVisible);
    sourceInput?.removeEventListener('cancel', schedule);
    document.removeEventListener('pointerdown', schedule, true);
  };
}

/** Fan the two attach actions out directly above their trigger. */
export function placeAttachOrbit(sheet, anchorPageX, viewportWidth) {
  // Keep the fan directly above the trigger, not above the composer card.
  // Chips and multiline input must not increase the trigger-to-action gap.
  const lowerOrbitY = -64;
  const upperOrbitY = lowerOrbitY - 22;
  // The main composer trigger is close to the left edge. A symmetric fan
  // would put the left item outside the phone, so open into the available
  // space. Mirror the same fan on the right edge and use a balanced fan in
  // the middle of the viewport.
  const nearLeft = anchorPageX < 118;
  const nearRight = anchorPageX > viewportWidth - 118;
  const orbit = nearLeft
    ? { files: [24, upperOrbitY], camera: [91, lowerOrbitY] }
    : nearRight
      ? { files: [-91, lowerOrbitY], camera: [-24, upperOrbitY] }
      : { files: [-45, upperOrbitY], camera: [45, lowerOrbitY] };
  for (const [name, [x, y]] of Object.entries(orbit)) {
    const angle = Math.atan2(y, x) * 180 / Math.PI;
    const length = Math.hypot(x, y);
    sheet.style.setProperty(`--pm-attach-${name}-x`, `${x}px`);
    sheet.style.setProperty(`--pm-attach-${name}-y`, `${y}px`);
    sheet.style.setProperty(`--pm-attach-${name}-angle`, `${angle.toFixed(2)}deg`);
    sheet.style.setProperty(`--pm-attach-${name}-length`, `${length.toFixed(2)}px`);
  }
}

export function resolveMobileKeyboardComposerTop({
  layoutHeight,
  visualHeight,
  visualTop,
  viewportMode,
  visualBottomAnchor,
  bottom,
  composerHeight,
} = {}) {
  const resolvedLayoutHeight = Math.max(0, Number(layoutHeight || 0));
  const resolvedVisualHeight = Math.max(0, Number(visualHeight || resolvedLayoutHeight));
  const liveVisualBottom = Math.max(0, Number(visualTop || 0)) + resolvedVisualHeight;
  // iOS pans while typing. Follow the live keyboard edge, falling back to the opening snapshot.
  const lockedVisualBottom = Math.max(0, Number(visualBottomAnchor || 0));
  const viewportBottom = viewportMode === 'visual'
    ? (liveVisualBottom || lockedVisualBottom)
    : resolvedLayoutHeight;
  return Math.max(0, Math.round(
    viewportBottom
    - Math.max(4, Math.round(Number(bottom) || 4))
    - Math.max(0, Number(composerHeight || 0)),
  ));
}
