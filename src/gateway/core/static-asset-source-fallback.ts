import path from 'path';

/**
 * Source-mode fallback for public artwork URLs.
 *
 * Markup hard-codes the public-build URL `/static/assets/...`; the public build
 * (scripts/prepare-public-build.js) maps web-ui/src/* to static/*. A gateway
 * running from source without generated/public-web-ui therefore 404'd every
 * such image (P1 mark, brand marks). Only `/static/assets/` maps here, and only
 * into web-ui/src/assets, so no other source directory becomes reachable under
 * /static. Callers must try packaged roots first and use this last.
 *
 * Regression: scripts/test-static-asset-source-fallback.mjs
 */
export const STATIC_ASSETS_PREFIX = '/static/assets/';

export function resolveStaticAssetSourceFallback(pathname: string, webUiRoot: string): string | null {
  if (typeof pathname !== 'string' || !pathname.startsWith(STATIC_ASSETS_PREFIX)) return null;
  if (pathname.includes('\0')) return null;
  const rel = pathname.slice(STATIC_ASSETS_PREFIX.length);
  if (!rel) return null;
  // Reject backslashes and dot segments before resolving: on Linux '\' is a literal filename
  // character, so '..\secret.js' would otherwise resolve inside assets instead of being refused.
  if (rel.includes('\\') || rel.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  const assetsRoot = path.resolve(webUiRoot, 'src', 'assets');
  const file = path.resolve(assetsRoot, rel.replace(/^[/\\]+/, ''));
  if (!file.startsWith(`${assetsRoot}${path.sep}`)) return null;
  return file;
}
