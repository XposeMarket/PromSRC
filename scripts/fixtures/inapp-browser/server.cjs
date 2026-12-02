'use strict';
// Fixture server for in-app browser tests and capability sweeps.
//
// Port A serves index.html plus edge-case routes; port B serves a page used as
// a cross-origin iframe. Tests call startFixtureServer() (random free ports);
// `node scripts/fixtures/inapp-browser/server.cjs` runs it on 18997/18998 for
// manual sweeps (PORT_A / PORT_B override).
const http = require('http');
const fs = require('fs');
const path = require('path');

function send(res, code, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(body);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function startFixtureServer({ portA = 0, portB = 0 } = {}) {
  const hits = [];
  let B = portB;
  const appB = http.createServer((_req, res) => {
    send(res, 200, `<!doctype html><title>cross-origin frame</title><body style="font:14px sans-serif;background:#ffe">
  <p>Cross-origin iframe</p>
  <label>XO input <input id="xo-input" placeholder="type here"></label>
  <button id="xo-btn" onclick="document.getElementById('xo-out').textContent='xo clicked '+Date.now()">XO button</button>
  <span id="xo-out"></span></body>`);
  });
  B = await listen(appB, portB);
  let A = portA;
  const appA = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push({ t: Date.now(), path: url.pathname, host: String(req.headers.host || '').replace(/:\d+$/, ''), ua: req.headers['user-agent'] });
    if (hits.length > 500) hits.shift();
    switch (url.pathname) {
      case '/':
      case '/index.html':
        return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replaceAll('__PORT_B__', String(B)));
      case '/light':
        return send(res, 200, `<!doctype html><title>light ${url.searchParams.get('n') || ''}</title><h1>light page ${url.searchParams.get('n') || ''}</h1>`);
      // OAuth-style popup: answers its opener, then closes itself.
      case '/popup-reply':
        return send(res, 200, `<!doctype html><title>popup reply</title><p>signing in</p><script>
  const ok = !!window.opener;
  if (ok) window.opener.postMessage('hello-from-popup', '*');
  document.title = 'popup reply opener=' + ok;
  setTimeout(() => window.close(), ${Number(url.searchParams.get('closeMs') || 300)});
</script>`);
      case '/download.csv':
        return send(res, 200, 'a,b\n1,2\n', 'text/csv', { 'content-disposition': 'attachment; filename="fixture-download.csv"' });
      case '/basic-auth':
        if (req.headers.authorization === 'Basic ' + Buffer.from('u:p').toString('base64')) return send(res, 200, '<title>auth ok</title>authorized');
        return send(res, 401, 'auth required', 'text/plain', { 'www-authenticate': 'Basic realm="fixture"' });
      case '/slow': {
        const ms = Math.max(0, Math.min(60_000, Number(url.searchParams.get('ms') || 20_000)));
        return setTimeout(() => send(res, 200, `<title>slow done</title>slow response after ${ms} ms`), ms);
      }
      case '/hang':
        return send(res, 200, '<!doctype html><title>hang</title><p>about to hang</p><script>setTimeout(()=>{for(;;){}},500)</script>');
      case '/oom':
        return send(res, 200, '<!doctype html><title>oom</title><p>allocating</p><script>const a=[];setTimeout(function f(){for(let i=0;i<50;i++)a.push(new Array(1e6).fill(Math.random()));setTimeout(f,10)},300)</script>');
      case '/leave':
        return send(res, 200, '<!doctype html><title>leave guard</title><p>asks before leaving</p><script>addEventListener("beforeunload",(e)=>{e.preventDefault();e.returnValue="";});</script>');
      case '/upload':
        if (req.method === 'POST') {
          let n = 0; req.on('data', (c) => { n += c.length; }); req.on('end', () => send(res, 200, `<title>upload ok</title>received ${n} bytes`));
          return undefined;
        }
        return send(res, 405, 'POST only', 'text/plain');
      case '/hits':
        return send(res, 200, JSON.stringify(hits.slice(-50), null, 1), 'application/json');
      // Ad-heavy page: n cross-site ad iframes (each from a different ad
      // network) + an ad script, like a news site. Tests map every host to
      // 127.0.0.1 (Chromium --host-resolver-rules="MAP * 127.0.0.1"), so each
      // iframe is its own site and gets its own renderer process unless the
      // request is blocked.
      case '/ads': {
        const networks = ['doubleclick.net', 'adnxs.com', 'criteo.com', 'taboola.com', 'outbrain.com', 'pubmatic.com', 'rubiconproject.com', 'openx.net'];
        const n = Math.max(0, Math.min(networks.length, Number(url.searchParams.get('n') || 4)));
        const frames = networks.slice(0, n).map((d, i) => `<iframe src="http://ads.${d}:${A}/adframe?i=${i}" width="300" height="120"></iframe>`).join('');
        return send(res, 200, `<!doctype html><title>ads page</title><h1>news story</h1>${frames}
  <script src="http://pagead2.googlesyndication.com:${A}/adscript.js"></script><script src="/first.js"></script>`);
      }
      case '/adframe':
        return send(res, 200, `<!doctype html><title>ad ${url.searchParams.get('i') || ''}</title><body style="background:#fd0">AD</body>`);
      case '/adscript.js':
        return send(res, 200, 'window.__adScriptRan = true;', 'text/javascript');
      case '/first.js':
        return send(res, 200, 'window.__firstPartyRan = true;', 'text/javascript');
      case '/long':
        return send(res, 200, '<!doctype html><title>long</title>' + Array.from({ length: 3000 }, (_, i) => `<p id="p${i}">Paragraph ${i} ${'lorem ipsum '.repeat(8)}</p>`).join('') + '<p id="bottom">BOTTOM MARKER</p>');
      default:
        return send(res, 404, 'not found', 'text/plain');
    }
  });
  A = await listen(appA, portA);
  return {
    portA: A,
    portB: B,
    url: (p = '/') => `http://127.0.0.1:${A}${p}`,
    hits,
    close: () => Promise.all([appA, appB].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); }))),
  };
}

module.exports = { startFixtureServer };

if (require.main === module) {
  startFixtureServer({ portA: Number(process.env.PORT_A || 18997), portB: Number(process.env.PORT_B || 18998) })
    .then((f) => console.log(`fixture A on ${f.portA}, B on ${f.portB}`));
}
