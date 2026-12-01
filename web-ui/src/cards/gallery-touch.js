import { phonePhotoLayout } from './phone-photo-layout.js';

export function installGalleryTouch(stage, image, button, step, bottomReserve = 0) {
  const layout = phonePhotoLayout(stage,image,button,bottomReserve);
  const active = new Map(), events = new AbortController();
  let scale = 1, x = 0, y = 0, gesture, lastTap, suppressClick = false;
  function draw() { [x,y] = layout.render(scale,x,y); }
  function reset() { scale=1; x=y=0; active.clear(); gesture=lastTap=null; suppressClick=false; draw(); }
  const point = e => { const r=stage.getBoundingClientRect(); return {x:e.clientX-r.left-r.width/2,y:e.clientY-r.top-r.height/2}; };
  const pair = ([a,b]) => ({x:(a.x+b.x)/2,y:(a.y+b.y)/2,d:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))});
  function begin(solo) {
    const points=[...active.values()];
    gesture=points.length===2 ? {pinch:pair(points),scale,x,y} : points.length===1 ? {start:points[0],x,y,solo} : null;
  }
  function zoom(from,to,next,g) {
    scale=Math.max(1,Math.min(5,next)); x=to.x-(from.x-g.x)*scale/g.scale; y=to.y-(from.y-g.y)*scale/g.scale; draw();
  }
  const on = (type,fn,capture=false) => stage.addEventListener(type,fn,{capture,signal:events.signal});
  on('pointerdown',e=>{
    if(e.button!==0 || button.contains(e.target)) return;
    if (!active.size) suppressClick=false;
    active.set(e.pointerId,point(e)); e.target.setPointerCapture(e.pointerId);
    if(active.size>1) {lastTap=null; suppressClick=true;} begin(true);
  });
  on('pointermove',e=>{
    if(!active.has(e.pointerId)) return;
    const p=point(e); active.set(e.pointerId,p); const g=gesture;
    if(g?.pinch && active.size===2) { const to=pair([...active.values()]); zoom(g.pinch,to,g.scale*to.d/g.pinch.d,g); }
    else if(g?.start && active.size===1 && scale>1) { x=g.x+p.x-g.start.x; y=g.y+p.y-g.start.y; draw(); }
  });
  function end(e) {
    if(!active.delete(e.pointerId)) return;
    const g=gesture, p=point(e); begin(false);
    if(e.type==='pointercancel' || !g?.solo || !g.start || active.size) return;
    const dx=p.x-g.start.x, dy=p.y-g.start.y;
    if(Math.hypot(dx,dy)>12) { suppressClick=true; lastTap=null; if(scale===1 && Math.abs(dx)>40 && Math.abs(dx)>1.3*Math.abs(dy)) step?.(dx<0?1:-1); }
    else if(e.target===image) {
      if(lastTap && e.timeStamp-lastTap.t<300 && Math.hypot(p.x-lastTap.x,p.y-lastTap.y)<28) {zoom(p,p,scale===1?2.5:1,{scale,x,y});lastTap=null;}
      else lastTap={...p,t:e.timeStamp};
    }
  }
  on('pointerup',end); on('pointercancel',end);
  stage.addEventListener('touchmove',e=>{if(e.cancelable && (active.size>1 || scale>1)) e.preventDefault();},{passive:false,signal:events.signal});
  on('click',e=>{if(suppressClick && !button.contains(e.target)){e.stopPropagation(); suppressClick=false;}},true);
  layout.watch(draw);
  return {reset,dispose(){events.abort(); layout.dispose();}};
}
