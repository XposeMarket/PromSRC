'use strict';
const { WebContentsView }=require('electron');
// Present isolated inputs in the plugin page's reserved slot, not another window.
function inlineSurface(parent,id,prefs){
 const view=new WebContentsView({webPreferences:prefs}),wc=view.webContents, host=parent.webContents;
 const listeners=new Map();let closed=false,timer;
 const surface={webContents:wc,isDestroyed:()=>closed,once:(k,fn)=>listeners.set(k,fn),setContentProtection:()=>parent.setContentProtection(true),focus:()=>{},show:()=>{},destroy(){if(closed)return;closed=true;clearTimeout(timer);if(!parent.isDestroyed()){parent.contentView.removeChildView(view);parent.setContentProtection(false)}if(!wc.isDestroyed())wc.close();listeners.get('closed')?.()},async loadURL(url){
 await wc.loadURL(url);if(closed)return;
 const tick=async()=>{try{
 if(closed)return;if(parent.isDestroyed())return surface.destroy();
 const rect=await host.executeJavaScript(`(()=>{const e=document.querySelector('[data-plugin-key-session="${id}"]');if(!e||!e.getClientRects().length)return null;const r=e.getBoundingClientRect();let top=Math.max(0,r.top),bottom=Math.min(innerHeight,r.bottom),left=Math.max(0,r.left),right=Math.min(innerWidth,r.right);for(let p=e.parentElement;p;p=p.parentElement){if(/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)){const q=p.getBoundingClientRect();top=Math.max(top,q.top);bottom=Math.min(bottom,q.bottom)}}if(bottom-top<70||right-left<120||!e.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2)))return false;return [left,top,right-left,bottom-top]})()`);
 if(closed)return;if(rect===null)return surface.destroy();view.setVisible(!!rect);if(rect){const [x,y,width,height]=rect.map(n=>Math.round(n*host.getZoomFactor()));view.setBounds({x,y,width,height})}timer=setTimeout(tick,100);
 }catch{surface.destroy()}};await tick();if(!closed)listeners.get('ready-to-show')?.();}};
 view.setVisible(false);parent.contentView.addChildView(view);return surface;
}
module.exports={inlineSurface};