// Resolve one of two fixed local paths; public installers omit the web-ui source tree.
const moduleReady = new URLSearchParams(location.search).get('layout') === 'public'
  ? import('../generated/public-web-ui/static/components/cua-pointer.js')
  : import('../web-ui/src/components/cua-pointer.js');
const ready = moduleReady.then(({ mountCuaPointer }) => mountCuaPointer(document.body));
let revision = 0;
window.paintPointer = async ({ x, y, id, space, colors, clicked }) => {
  const request = ++revision;
  const pointer = await ready;
  if (request !== revision) return;
  for (const [i, k] of [[1, '--surface'], [2, '--text'], [4, '--accent']]) {
    if (/^#[a-f0-9]{6}$/i.test(colors?.[i])) document.body.style.setProperty(k, colors[i]);
  }
  pointer.show(x, y, id, space, clicked === true);
};
window.clearPointer = async () => { const request = ++revision; const p = await ready; if (request === revision) p.clear(); };
