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
