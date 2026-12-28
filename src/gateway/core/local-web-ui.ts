/**
 * A source checkout's bundled copy of its own desktop and phone UI.
 *
 * Unbundled, one desktop launch loads about 320 separate files. The browser
 * revalidates each of them, which on a two-core Intel MacBook took 3.0 s before
 * the interface was usable, against 1.6 s bundled. A phone launch loads about
 * 230, each through its service worker. `npm run build:web-ui:local`
 * (scripts/build-web-ui-production.mjs --local) writes the bundle to
 * generated/local-web-ui with the size and time of every file it was built from.
 *
 * It is served only while all of those files are unchanged. After an edit or a
 * pull, the next reload gets the plain sources again, without a build.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';

export const LOCAL_WEB_UI_MANIFEST = 'local-build.json';

export function getLocalWebUiRoot(root: string): string {
  return path.join(root, 'generated', 'local-web-ui');
}

export type LocalWebUiDocument = 'index.html' | 'mobile.html';

/** The bundled document, or null when there is none or a source file changed since. */
export function currentLocalWebUiDocument(root: string, name: LocalWebUiDocument = 'index.html'): string | null {
  const localRoot = getLocalWebUiRoot(root);
  try {
    const { inputs } = JSON.parse(fs.readFileSync(path.join(localRoot, LOCAL_WEB_UI_MANIFEST), 'utf8'));
    if (!Array.isArray(inputs) || !inputs.length) return null;
    for (const [file, size, mtimeMs] of inputs) {
      const stat = fs.statSync(path.join(root, file));
      if (stat.size !== size || stat.mtimeMs !== mtimeMs) return null;
    }
    const document = path.join(localRoot, name);
    return fs.existsSync(document) ? document : null;
  } catch {
    return null;
  }
}

/**
 * Sends the bundled document when it is current. It is never stored by the
 * browser: the same URL goes back to the plain document after an edit, and
 * that file is older than the bundle, so a stored copy would revalidate as fresh.
 * The hashed files it names are cached for good.
 */
export function trySendLocalWebUi(req: http.IncomingMessage, res: http.ServerResponse, root: string, name: LocalWebUiDocument): boolean {
  const document = currentLocalWebUiDocument(root, name);
  if (!document) return false;
  let body: Buffer;
  try { body = fs.readFileSync(document); } catch { return false; }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(String(req.method || 'GET').toUpperCase() === 'HEAD' ? undefined : body);
  return true;
}
