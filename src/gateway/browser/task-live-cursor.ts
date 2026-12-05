// Visual-only telemetry. A point exists only for the run that dispatched the native input.
// No element names, input text or screenshots are retained or broadcast.
import { AsyncLocalStorage } from 'node:async_hooks';
type Run = { sid: string; held: boolean };
const context = new AsyncLocalStorage<Run>();
const points = new WeakMap<Run,{target:string;x:number;y:number}>();
export const withLiveCursor = <T>(r: Run, fn: () => T) => context.run(r,fn);
export function rememberLivePoint(sid:string,target:string,point:any) {
  const r=context.getStore();
  if (!r || r.sid!==sid || r.held || !target || !Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return;
  points.set(r,{target,x:point.x,y:point.y});
}
export function clearLivePoint(r:Run) { points.delete(r); }
export function liveCursor(r:Run,target:string,b:{width:number;height:number}) {
  const p=points.get(r); if (!p || r.held) return null;
  // Keep a stationary pointer, but never travel across a target or back from a previous page.
  if (p.target!==target) { points.delete(r); return null; }
  if (!(b.width>0 && b.height>0)) return null;
  const x=p.x/b.width,y=p.y/b.height; return x>=0 && x<=1 && y>=0 && y<=1 ? {x,y} : null;
}
