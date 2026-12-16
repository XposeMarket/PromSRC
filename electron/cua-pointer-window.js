// Trusted click-through child above WebContentsView, not a DOM node in a visited site.
// A page capture is still clean: the handset animates from frame-scoped coordinates.
const path = require("path");
const POINTER_IDLE_MS = 6000;
function createPointerPresenter(BrowserWindow, ownerOf, geometry) {
  let win,
    pending,
    timer,
    ready = false,
    seq = 0,
    space = 0,
    source;
  function clear() {
    pending = null;
    source = null;
    space++;
    clearTimeout(timer);
    try {
      if (win && !win.isDestroyed()) {
        win.hide();
        if (ready)
          void win.webContents
            .executeJavaScript("window.clearPointer?.()")
            .catch(() => {});
      }
    } catch {}
  }
  function paint() {
    const p = pending;
    if (!p || !ready) return;
    const g = geometry(p.view);
    if (!g || g.key !== p.key) {
      clear();
      return;
    }
    win.setBounds(g.rect, false);
    const payload = {
      x: p.x * g.scale,
      y: p.y * g.scale,
      id: p.id,
      space,
      colors: p.colors,
      clicked: p.clicked,
    };
    void win.webContents
      .executeJavaScript(`window.paintPointer(${JSON.stringify(payload)})`)
      .then(() => {
        if (
          pending === p &&
          geometry(p.view)?.key === p.key &&
          !win.isVisible()
        )
          win.showInactive();
      })
      .catch(clear);
  }
  // lingerMs: how long the pointer stays after this action. Agent steps are often
  // several seconds apart, so the default keeps it on screen between them.
  function show(view, x, y, colors, clicked = false, lingerMs = 0) {
    try {
      const g = geometry(view),
        parent = ownerOf();
      if (!g || !parent || ![x, y].every(Number.isFinite)) return;
      if (source !== view || pending?.key !== g.key) {
        clear();
        source = view;
      }
      if (!win || win.isDestroyed()) {
        ready = false;
        win = new BrowserWindow({
          parent,
          show: false,
          frame: false,
          transparent: true,
          focusable: false,
          skipTaskbar: true,
          hasShadow: false,
          resizable: false,
          webPreferences: {
            sandbox: true,
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false,
          },
        });
        win.setIgnoreMouseEvents(true);
        win.setMenu(null);
        win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        const self = win;
        for (const e of ["blur", "hide", "minimize", "move", "resize"])
          parent.on(e, clear);
        win.once("closed", () => {
          for (const e of ["blur", "hide", "minimize", "move", "resize"])
            parent.off(e, clear);
          if (win === self) {
            win = null;
            pending = null;
            ready = false;
          }
        });
        void win
          .loadFile(path.join(__dirname, "cua-pointer.html"), {query:{layout:require('node:fs').existsSync(path.join(__dirname,'../web-ui/src/components/cua-pointer.js'))?'source':'public'}})
          .then(() => {
            if (win === self) {
              ready = true;
              paint();
            }
          })
          .catch(() => {
            if (win === self) self.destroy();
          });
      }
      pending = { view, x, y, colors, clicked, id: ++seq, key: g.key };
      clearTimeout(timer);
      timer = setTimeout(clear, Number(lingerMs) > 0 ? Number(lingerMs) : POINTER_IDLE_MS);
      paint();
    } catch {
      clear();
    }
  }
  return {
    show,
    clear,
    // The page under the pointer changed (navigation). delayMs lets a click
    // that started the navigation finish its ring before the pointer goes.
    changed(view, delayMs = 0) {
      if (source !== view) return;
      if (!(Number(delayMs) > 0)) { clear(); return; }
      clearTimeout(timer);
      timer = setTimeout(clear, Number(delayMs));
    },
    check() {
      if (pending && geometry(pending.view)?.key !== pending.key) clear();
    },
  };
}
module.exports = { createPointerPresenter };
