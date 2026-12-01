// Give the image real layout dimensions. Only the outer viewing area clips pixels;
// there is no fitted-size clipping frame, even when a pinch starts in a margin.
export function phonePhotoLayout(stage, image, button, bottomReserve = 0) {
  const oldParent = button.parentNode, next = button.nextSibling;
  stage.append(image, button);
  Object.assign(stage.style, {position:'absolute', inset:'0', overflow:'hidden', touchAction:'none', display:'block'});
  Object.assign(image.style, {position:'absolute', maxWidth:'none', maxHeight:'none', margin:'0', display:'block', touchAction:'none'});
  const original = button.style.cssText;
  Object.assign(button.style, {position:'absolute', left:'50%', right:'auto', bottom:'auto', transform:'translateX(-50%)', minHeight:'44px', zIndex:'1'});
  let fittedWidth = 0, fittedHeight = 0, update = () => {};
  function measure() {
    if (!image.naturalWidth || !stage.clientWidth || !stage.clientHeight) return;
    const w = stage.clientWidth, h = stage.clientHeight, room = Math.max(1,h-2*(bottomReserve+64));
    const fit = Math.min(1, Math.max(1,w-24)/image.naturalWidth, room/image.naturalHeight);
    fittedWidth = image.naturalWidth*fit; fittedHeight = image.naturalHeight*fit;
    update();
  }
  function render(scale, dx, dy) {
    const w = stage.clientWidth, h = stage.clientHeight;
    const width = fittedWidth*scale, height = fittedHeight*scale;
    const bound = (v, size, viewport) => Math.sign(v)*Math.min(Math.abs(v),Math.max(0,(size-viewport)/2));
    const x = bound(dx,width,w), y = bound(dy,height,h);
    Object.assign(image.style,{width:`${width}px`,height:`${height}px`,left:`${(w-width)/2+x}px`,top:`${(h-height)/2+y}px`});
    button.style.top = `min(${(h+height)/2+y+10}px, calc(100% - ${bottomReserve+50}px - env(safe-area-inset-bottom)))`;
    return [x,y];
  }
  const observer = new ResizeObserver(measure);
  observer.observe(stage); image.addEventListener('load',measure);
  return { render, watch(fn){update=fn; measure();}, dispose(){observer.disconnect(); image.removeEventListener('load',measure);
    button.style.cssText=original; oldParent.insertBefore(button,next?.parentNode===oldParent?next:null); } };
}
