'use strict';

const { isTrustedRendererUrl } = require('./security');

// POSTs only the owner may send: approving work on another computer, and plugin access.
const OWNER_POST = /^\/api\/(?:approvals\/[A-Za-z0-9-]+\/approve|connection-attempts\/[\w-]+\/(?:connect|prepare-input)|connection-secure-input\/[^/]+|connections\/(?:credentials|disconnect)|auth\/x-api\/(?:credentials|disconnect)|connections-v2\/[^/]+\/disconnect|connector-accounts\/[^/]+\/(?:add|cancel-add|[^/]+\/(?:default|remove))|protected-plugins\/(?:request|phone-signin\/[^/]+|(?:x|connection\/[^/]+)\/(?:delete|disconnect)))$/;

// Never widen a stored cookie to /api: cookies do not distinguish localhost ports.
// Supply the owner-window proof only to these gateway handlers. It is what separates
// a click in this window from a request made by a tool, a terminal or another page.
function pluginOwnerRoute(method, path) {
  if (method === 'GET') return /^\/api\/protected-plugins(?:\/phone-signin|\/app-schema\/[\w-]+)?$/.test(path);
  return method === 'POST' && OWNER_POST.test(path);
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
