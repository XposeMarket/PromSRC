/**
 * Identity of the web UI this gateway serves.
 *
 * Raw-module (source checkout) builds ship web-ui/service-worker.js with the
 * constant sentinel ASSET_BUILD_ID = 'source-build', so the worker bytes never
 * changed and phones kept serving cached /src modules across merges. The
 * gateway stamps a digest of the live web-ui sources into the worker instead:
 * any source change produces new worker bytes, the browser installs it, old
 * caches are dropped and the page reloads. Production builds already carry a
 * content digest in their stamped worker.
 *
 * The desktop app (Electron) registers no service worker, so it reads the same
 * id from GET /api/web-ui/build (core/app.ts) and reloads itself when the id
 * changes (web-ui/src/features/shell/desktop-ui-refresh.js). One id, so mobile
 * and desktop agree on when the UI changed.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const SW_BUILD_SENTINEL = "const ASSET_BUILD_ID = 'source-build';";
const STAMPED_BUILD_ID = /const ASSET_BUILD_ID = '([^']+)';/;
const SW_DIGEST_TTL_MS = 5_000;
let swDigestCache: { root: string; at: number; digest: string } | null = null;

export function computeWebUiSourceDigest(webUiRoot: string): string {
  const hash = crypto.createHash('sha1');
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      try {
        const st = fs.statSync(full);
        hash.update(`${path.relative(webUiRoot, full)}|${st.size}|${Math.floor(st.mtimeMs)}\n`);
      } catch {}
    }
  };
  walk(path.join(webUiRoot, 'src'));
  for (const name of ['index.html', 'mobile.html', 'service-worker.js']) {
    try {
      const st = fs.statSync(path.join(webUiRoot, name));
      hash.update(`${name}|${st.size}|${Math.floor(st.mtimeMs)}\n`);
    } catch {}
  }
  return `src-${hash.digest('hex').slice(0, 16)}`;
}

// The walk stats every web-ui source file (~60 ms for ~420 files), so callers
// share one result for a few seconds.
export function webUiSourceDigest(webUiRoot: string, now = Date.now()): string {
  if (swDigestCache && swDigestCache.root === webUiRoot && now - swDigestCache.at < SW_DIGEST_TTL_MS) {
    return swDigestCache.digest;
  }
  const digest = computeWebUiSourceDigest(webUiRoot);
  swDigestCache = { root: webUiRoot, at: now, digest };
  return digest;
}

export function stampServiceWorkerSource(source: string, digest: string): string {
  if (!source.includes(SW_BUILD_SENTINEL)) return source;
  return source.replace(SW_BUILD_SENTINEL, `const ASSET_BUILD_ID = '${digest}';`);
}

/**
 * The id the served service worker carries: the stamped content digest for a
 * production build, otherwise the live source digest.
 */
export function resolveWebUiBuildId(webUiRoot: string, now = Date.now()): string {
  let worker = '';
  try { worker = fs.readFileSync(path.join(webUiRoot, 'service-worker.js'), 'utf8'); } catch {}
  if (worker && !worker.includes(SW_BUILD_SENTINEL)) {
    const stamped = STAMPED_BUILD_ID.exec(worker)?.[1];
    if (stamped) return stamped;
  }
  return webUiSourceDigest(webUiRoot, now);
}
