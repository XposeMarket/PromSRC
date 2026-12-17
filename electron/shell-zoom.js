'use strict';
const fs = require('node:fs');
const path = require('node:path');
const steps = [75, 80, 90, 100, 110, 125, 150, 175, 200];
function nextZoom(value, action) {
  const current = steps.includes(value) ? value : 100;
  if (action === 'reset') return 100;
  if (action === 'read') return current;
  if (action !== 'in' && action !== 'out') throw new Error('Unknown zoom action');
  return steps[steps.indexOf(current) + (action === 'in' ? 1 : -1)] ?? current;
}
function scaleBounds(bounds, scale) {
  // Only the renderer sends CSS pixels. Other native callers already use DIP.
  if (scale === 1) return bounds;
  const size = key => Math.round((Number(bounds?.[key]) || 0) * scale);
  return { x:size('x'), y:size('y'), width:size('width'), height:size('height') };
}
function shellZoom(directory) {
  const file = path.join(directory, 'shell-zoom.json');
  let value;
  return (contents, action) => {
    if (value === undefined) {
      try { value = nextZoom(JSON.parse(fs.readFileSync(file,'utf8')), 'read'); }
      catch { value = 100; }
    }
    const next = nextZoom(value, action);
    let saved = true;
    if (action !== 'read') {
      try {
        if (next === 100) fs.rmSync(file, {force:true});
        else {
          fs.writeFileSync(file+'.tmp', JSON.stringify(next));
          fs.renameSync(file+'.tmp',file);
        }
      } catch { saved = false; }
    }
    value = next;
    if (Math.abs(contents.getZoomFactor() - value/100) > 0.001) contents.setZoomFactor(value/100);
    return {value,saved};
  };
}
module.exports = {nextZoom,scaleBounds,shellZoom};
