// Public installs contain the generated static mirror, not the source web-ui tree.
const {mountCuaPointer} = new URLSearchParams(location.search).get('layout')==='public'
  ? await import('../generated/public-web-ui/static/components/cua-pointer.js')
  : await import('../web-ui/src/components/cua-pointer.js');
const pointer = mountCuaPointer(document.body);
window.paintPointer = ({ x, y, id, space, colors }) => {
  for (const [i, k] of [
    [1, "--surface"],
    [2, "--text"],
    [4, "--accent"],
  ])
    if (/^#[a-f0-9]{6}$/i.test(colors?.[i]))
      document.body.style.setProperty(k, colors[i]);
  pointer.show(x, y, id, space);
};
window.clearPointer = pointer.clear;
