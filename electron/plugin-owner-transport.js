'use strict';

const { consentAction } = require('./owner-consent');
const { isTrustedRendererUrl } = require('./security');

// Never widen a stored cookie to /api: cookies do not distinguish localhost ports.
// Supply the existing owner-window proof only to the gateway's plugin handlers.
// The proof identifies the surface; the native one-shot consent still authorizes saves.
function pluginOwnerRoute(method, path) {
  if (path.startsWith('/api/secure-access/') || path.startsWith('/api/pairing/')) return false;
  if (method === 'GET') return /^\/api\/protected-plugins(?:\/phone-signin|\/app-schema\/[\w-]+)?$/.test(path);
  if (method !== 'POST') return false;
  return !!consentAction(method, path) || /^\/api\/(protected-plugins\/request|connection-attempts\/[\w-]+\/prepare-input)$/.test(path);
}

function install(win, gateway, token) {
  const contents = win.webContents;
  // Electron replaces the previous listener on window recreation. Do not capture a
  // renderer-accessible token or put extra cookies in the session's persisted jar.
  contents.session.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*'] }, (d, done) => {
    const headers = d.requestHeaders;
    if (!win.isDestroyed() && d.webContentsId === contents.id && d.resourceType === 'xhr' &&
        d.frame && d.frame === contents.mainFrame && isTrustedRendererUrl(d.frame.url, gateway) &&
        isTrustedRendererUrl(d.url, gateway) && (pluginOwnerRoute(d.method, new URL(d.url).pathname) ||
          (d.method === 'POST' && new URL(d.url).pathname === '/api/chat'))) {
      const key = Object.keys(headers).find(k => k.toLowerCase() === 'cookie') || 'Cookie';
      headers[key] = [headers[key], `prom_sa_owner=${token}`].filter(Boolean).join('; ');
    }
    done({ requestHeaders: headers });
  });
}

module.exports = { install, pluginOwnerRoute };
