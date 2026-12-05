// Ephemeral, per-agent invocation and run. Never collect human input, labels, text or images.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
type Surface = "browser" | "desktop";
type Point = {
  target: string;
  surface: Surface;
  x: number;
  y: number;
  id: string;
  clickedAt?: number;
  space: string;
};
type Owner = { sid: string; held: boolean };
const active = new AsyncLocalStorage<{ run?: Owner; surface: Surface }>();
const points = new WeakMap<Owner, Point>();
export const isCuaDesktopAgent = () => active.getStore()?.surface === "desktop";
export function inCuaRun<T>(
  run: Owner | undefined,
  surface: Surface,
  cb: () => T,
) {
  return active.run({ run, surface }, cb);
}
export function reportCuaPoint(
  surface: Surface,
  target: string,
  x: number,
  y: number,
  sid?: string,
  clicked = false,
) {
  const a = active.getStore();
  if (
    !a?.run ||
    a.run.held ||
    a.surface !== surface ||
    (sid !== undefined && sid !== a.run.sid) ||
    !target ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  )
    return;
  const old = points.get(a.run);
  points.set(a.run, {
    surface,
    target,
    x,
    y,
    id: randomUUID(),
    clickedAt: clicked ? performance.now() : undefined,
    space:
      old?.target === target && old.surface === surface
        ? old.space
        : randomUUID(),
  });
}
export function clearCuaPoint(run: Owner) {
  points.delete(run);
}
export function frameCuaPoint(
  run: Owner,
  surface: Surface,
  target: string,
  b: { left: number; top: number; width: number; height: number },
) {
  const p = points.get(run);
  if (!p || run.held || surface !== p.surface) return null;
  if (target !== p.target) {
    clearCuaPoint(run);
    return null;
  }
  const x = (p.x - b.left) / b.width,
    y = (p.y - b.top) / b.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1
    ? { x, y, id: p.id, space: p.space, clicked: p.clickedAt !== undefined && performance.now() - p.clickedAt < 1500 }
    : null;
}
