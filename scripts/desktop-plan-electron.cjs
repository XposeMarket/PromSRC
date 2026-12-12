// Isolated desktop renderer fixture. Use the app's BrowserWindow configuration
// and real preload without booting a gateway or acquiring the user's app lock.
const {app, BrowserWindow, nativeImage} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const dir = path.resolve(__dirname, '../electron');
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'plan-test-')));
app.whenReady().then(() => {
  const source = fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
  const start = source.indexOf('mainWindow = new BrowserWindow({');
  const ctor = source.slice(start, source.indexOf('refreshNativeBrowserAvailability();', start));
  const win = Function('BrowserWindow','path','__dirname','ICON_IMAGE','ICON_PATH','ELECTRON_TITLEBAR_HEIGHT','DEFAULT_TITLEBAR_COLOR','DEFAULT_TITLEBAR_SYMBOL_COLOR',`let mainWindow;${ctor}return mainWindow`)(BrowserWindow,path,dir,nativeImage.createEmpty(),undefined,36,'#101010','#aaa');
  win.showInactive();
  win.loadURL('about:blank');
});
