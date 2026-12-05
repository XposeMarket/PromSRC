// Cosmetic only: consumes reported targets. Never dispatch input or await a paint from a tool.
const NS = "http://www.w3.org/2000/svg";
export function mountCuaPointer(host, small = false) {
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  mark.className = "prom-cua-mark";
  mark.style.cssText =
    "position:absolute;left:0;top:0;z-index:2;pointer-events:none;user-select:none;contain:layout style;width:0;height:0";
  const art = document.createElementNS(NS, "svg");
  art.setAttribute("viewBox", "0 0 68 41");
  const scale = small ? 0.64 : 1;
  art.style.cssText = `position:absolute;overflow:visible;left:${-6 * scale}px;top:${-6 * scale}px;width:${68 * scale}px;height:${41 * scale}px;filter:drop-shadow(0 0 1px var(--accent,#d6b75e))`;
  art.innerHTML =
    '<g stroke-linejoin="round" paint-order="stroke fill"><path fill="var(--surface,#151411)" stroke="var(--accent,#d6b75e)" stroke-width="2" d="M6 6l.9 20 4.65-4.5 3.65 7.7 3.9-1.85-3.55-7.4 6.5-.05Z"/><text x="26.5" y="31" font-family="Segoe UI,system-ui,sans-serif" font-size="12.5" font-weight="650" letter-spacing="-.2" fill="var(--text,#f2ebdd)" stroke="var(--surface,#151411)" stroke-width="2.2">Prom</text></g>';
  const ring = document.createElement("i");
  ring.style.cssText =
    "position:absolute;left:-7px;top:-7px;width:14px;height:14px;border:1.5px solid var(--accent,#d6b75e);border-radius:50%;box-sizing:border-box;opacity:0";
  mark.append(ring, art);
  host.append(mark);
  mark.hidden = true;
  let last,
    current,
    raf = 0,
    pulse;
  function place(x, y) {
    current = { x, y };
    mark.style.transform = `translate3d(${x}px,${y}px,0)`;
  }
  function clear() {
    cancelAnimationFrame(raf);
    pulse?.cancel();
    mark.hidden = true;
    current = last = null;
  }
  function show(x, y, id, space = "") {
    if (![x, y].every(Number.isFinite)) {
      clear();
      return;
    }
    if (
      last &&
      last.x === x &&
      last.y === y &&
      last.id === id &&
      last.space === space
    )
      return;
    const from = current,
      continuous = last && last.space === space && last.id !== id,
      replay = last?.id === id;
    cancelAnimationFrame(raf);
    pulse?.cancel();
    mark.hidden = false;
    last = { x, y, id, space };
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const land = () => {
      place(x, y);
      if (!reduce && !replay)
        pulse = ring.animate(
          [
            { opacity: 0.66, transform: "scale(.55)" },
            { opacity: 0, transform: "scale(1.8)" },
          ],
          { duration: 240, easing: "ease-out" },
        );
    };
    if (!from || !continuous || reduce) {
      land();
      return;
    }
    const dx = x - from.x,
      dy = y - from.y,
      distance = Math.hypot(dx, dy);
    if (distance < 2) {
      land();
      return;
    }
    const duration = Math.min(460, 115 + distance * 0.37),
      bend = Math.min(24, distance * 0.09),
      start = performance.now();
    function tick(now) {
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      if (t === 1) {
        land();
        return;
      }
      const u = 1 - Math.pow(1 - t, 2.5),
        arc = 4 * u * (1 - u) * bend;
      place(
        from.x + dx * u + (dy / distance) * arc,
        from.y + dy * u - (dx / distance) * arc,
      );
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
  }
  return {
    show,
    clear,
    element: mark,
    dispose() {
      clear();
      mark.remove();
    },
  };
}
