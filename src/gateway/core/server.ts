/**
 * core/server.ts — B3 Refactor
 *
 * HTTP + WebSocket server factory.
 * Creates the http.Server and WebSocketServer, wires the WS event handlers,
 * and attaches error listeners that exit on EADDRINUSE.
 *
 * Called once by server-v2.ts immediately after createApp().
 * Returns { server, wss } — the same objects used everywhere else.
 */

import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { WebSocketServer, WebSocket } from 'ws';
import { getConfig } from '../../config/config';
import { getPublicWebUiRoot, hasPublicWebUiBuild, isPublicDistributionBuild, resolvePrometheusRoot } from '../../runtime/distribution.js';
import { setWss, setWsClientStreamFocus } from '../comms/broadcaster';
import { hookBus } from '../hooks';
import { readSystemCpuPercent } from './system-cpu';
import { readSystemMemory } from './system-memory';
import { isGatewayListenerReopenInProgress, shouldExitOnGatewayListenerError } from '../runtime/handoff-replacement-bind';
import { trackInflightHttp } from '../runtime/inflight-http';
import { trackSlowRequest } from '../runtime/gateway-slow-log';
import { listPendingStartupNotifications, markStartupNotificationDelivered } from '../lifecycle';
import {
  browserHandleUserInput,
  browserInspectPoint,
  browserGetInteractableMap,
  setBrowserLiveSelectionFromPack,
  clearBrowserLiveSelectionTracker,
  getBrowserNamedElementsForSession,
  saveBrowserNamedElement,
  saveBrowserTeachSessionSnapshot,
  clearBrowserTeachSessionSnapshot,
  browserReopenSession,
  browserNavigateControl,
  browserOpenUiLink,
  startBrowserLiveStream,
  stopBrowserLiveStream,
  setBrowserControlCaptureState,
  setBrowserInteractionModeState,
  syncInHouseBrowserState,
  setInHouseBrowserProfilePreference,
} from '../browser-tools';
import { evaluateGatewayRequest, isDirectLoopbackRequest } from '../gateway-auth';
import { getSessionStatus } from '../routes/account.router';
import { handleCreativeCommandAck, handleCreativeCommandResult, markCreativeBridgeReady, forgetCreativeBridge } from '../creative/command-bus';
import { isProviderStatusChecking, readProviderStatusCache } from '../provider-status';
import { readCachedGpuInfo } from '../gpu-detector';
import { resolveStaticAssetSourceFallback } from './static-asset-source-fallback';
import { getLocalWebUiRoot, trySendLocalWebUi } from './local-web-ui';

let modelRuntimeStatusCache: any | null = null;
let modelRuntimeStatusCheckedAt = 0;
let modelRuntimeStatusReading = false;
function readModelRuntimeStatus(): any | null {
  // A status poll must not synchronously hit disk (or parse JSON) on the HTTP event loop.
  // The last-known snapshot is sufficient for diagnostics; refresh at most once a second.
  if (!modelRuntimeStatusReading && Date.now() - modelRuntimeStatusCheckedAt >= 1_000) {
    modelRuntimeStatusReading = true;
    modelRuntimeStatusCheckedAt = Date.now();
    const filePath = path.join(getConfig().getConfigDir(), 'model-runtime-status.json');
    void fs.promises.readFile(filePath, 'utf-8')
      .then((content) => { modelRuntimeStatusCache = JSON.parse(content); })
      .catch(() => { modelRuntimeStatusCache = null; })
      .finally(() => { modelRuntimeStatusReading = false; });
  }
  return modelRuntimeStatusCache;
}

export interface ServerBundle {
  server: http.Server | https.Server;
  wss: WebSocketServer;
}

function sendRawJson(res: http.ServerResponse, body: any): void {
  const json = JSON.stringify(body);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(json));
  res.end(json);
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const RAW_FILE_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;

// ── Static text compression ──────────────────────────────────────────────
// The mobile PWA loads an unbundled ES module graph: ~48 files / ~1.3 MB of
// JS for the chat path plus a ~600 KB stylesheet. Uncompressed that is the
// dominant cost of a cold mobile load over LAN/Tailscale, where bandwidth and
// latency matter far more than local disk reads.
//
// Compressed payloads are cached in memory keyed by path + mtime + size, so a
// file is only ever compressed once per version and subsequent requests are a
// buffer write. Entries are invalidated automatically when the file changes,
// which keeps raw-module development (edit → reload) correct.
const COMPRESSIBLE_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.html', '.json', '.svg']);
const COMPRESSION_MIN_BYTES = 1024;
const COMPRESSION_MAX_BYTES = 8 * 1024 * 1024;
const COMPRESSION_CACHE_MAX_ENTRIES = 512;

type CompressedStatic = { encoding: 'br' | 'gzip'; body: Buffer };
const compressedStaticCache = new Map<string, CompressedStatic>();

// Parse Accept-Encoding per RFC 9110 rather than substring-matching token names.
// `q=0` means "not acceptable", so `br;q=0, gzip` must NOT select brotli; a bare
// substring test reads the forbidden token as support and returns an encoding the
// client explicitly refused. `*` sets the default for anything not named, which
// also makes `*;q=0` a real opt-out rather than an accidental miss.
export function pickCompressionEncoding(req: http.IncomingMessage): 'br' | 'gzip' | null {
  const header = String(req.headers['accept-encoding'] || '').trim().toLowerCase();
  if (!header) return null;

  const explicit = new Map<string, number>();
  let wildcard: number | undefined;

  for (const part of header.split(',')) {
    const [rawToken, ...params] = part.trim().split(';');
    const token = rawToken.trim();
    if (!token) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split('=');
      if (String(key || '').trim() !== 'q') continue;
      const parsed = Number(String(value || '').trim());
      q = Number.isFinite(parsed) ? parsed : 1;
    }
    if (token === '*') wildcard = q;
    else explicit.set(token, q);
  }

  const acceptable = (token: string): boolean => {
    const q = explicit.has(token) ? explicit.get(token)! : wildcard;
    return q !== undefined && q > 0;
  };

  // Brotli first: it is meaningfully smaller than gzip on JS/CSS and every
  // browser that reaches this app over https supports it.
  if (acceptable('br')) return 'br';
  if (acceptable('gzip')) return 'gzip';
  return null;
}


function getCompressedStatic(
  filePath: string,
  encoding: 'br' | 'gzip',
  stat: fs.Stats,
): CompressedStatic | null {
  const key = `${encoding}:${filePath}:${Math.floor(stat.mtimeMs)}:${stat.size}`;
  const cached = compressedStaticCache.get(key);
  if (cached) return cached;
  try {
    const raw = fs.readFileSync(filePath);
    const body = encoding === 'br'
      ? zlib.brotliCompressSync(raw, {
        params: {
          // Quality 5 is the practical sweet spot for on-the-fly compression:
          // within ~3% of max ratio at a small fraction of the CPU cost, and
          // the result is cached anyway.
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      })
      : zlib.gzipSync(raw, { level: 6 });
    // Never serve a "compressed" payload that is larger than the original.
    if (body.length >= raw.length) return null;
    if (compressedStaticCache.size >= COMPRESSION_CACHE_MAX_ENTRIES) {
      const oldest = compressedStaticCache.keys().next().value;
      if (oldest) compressedStaticCache.delete(oldest);
    }
    const entry: CompressedStatic = { encoding, body };
    compressedStaticCache.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

function negotiateStaticEncoding(req: http.IncomingMessage, filePath: string, stat: fs.Stats): 'br' | 'gzip' | null {
  if (!COMPRESSIBLE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return null;
  if (stat.size < COMPRESSION_MIN_BYTES || stat.size > COMPRESSION_MAX_BYTES) return null;
  return pickCompressionEncoding(req);
}

function getRawStaticCacheControl(req: http.IncomingMessage, filePath: string): string {
  const rawUrl = String(req.url || '/');
  let pathname = '/';
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname || '/';
  } catch {}
  if (pathname === '/' || pathname === '/index.html' || pathname === '/mobile' || pathname.startsWith('/mobile/')) {
    return 'no-cache';
  }
  // Production /build filenames contain a content hash and are immutable. HTML,
  // the asset manifest, and the service worker remain revalidated below.
  if (pathname.startsWith('/build/')) return 'public, max-age=31536000, immutable';
  // Generated /static module filenames are stable rather than content-hashed.
  // Always revalidate them so an app update cannot leave a browser executing
  // yesterday's JS/CSS under a still-fresh 24-hour HTTP cache entry.
  if (pathname.startsWith('/static/')) return 'no-cache';
  if (pathname.startsWith('/vendor/') || pathname.startsWith('/assets/')) {
    return 'public, max-age=86400';
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.js' || ext === '.css' || ext === '.woff' || ext === '.woff2') return 'no-cache';
  return 'no-cache';
}

function isStreamingHttpRequest(req: http.IncomingMessage): boolean {
  const method = String(req.method || '').toUpperCase();
  const rawUrl = String(req.url || '/');
  const pathname = rawUrl.split('?')[0];
  const accept = String(req.headers.accept || '').toLowerCase();

  if (accept.includes('text/event-stream')) return true;
  if (method === 'POST' && pathname === '/api/chat') return true;
  if (method === 'POST' && /^\/api\/teams\/[^/]+\/chat$/.test(pathname)) return true;
  if (method === 'GET' && /^\/api\/bg-tasks\/[^/]+\/stream$/.test(pathname)) return true;
  if (method === 'GET' && (pathname === '/api/teams/events' || /^\/api\/teams\/[^/]+\/events$/.test(pathname))) return true;

  return false;
}

function isInsideRoot(filePath: string, root: string): boolean {
  const resolved = path.resolve(filePath);
  const resolvedRoot = path.resolve(root);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
}

export function sendRawFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    res.statusCode = 200;
    res.setHeader('Content-Type', STATIC_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    const negotiated = negotiateStaticEncoding(req, filePath, stat);
    // The ETag must vary with the encoding, otherwise a cache or client can
    // pair an identity-encoded validator with a compressed body (or the
    // reverse) and decode garbage.
    const etagFor = (encoding: string | null): string =>
      `W/"${stat.size}-${Math.floor(stat.mtimeMs)}${encoding ? `-${encoding}` : ''}"`;
    res.setHeader('Cache-Control', getRawStaticCacheControl(req, filePath));
    // Sandboxed chat visuals run in an opaque (null) origin; fonts are
    // CORS-checked, so allow the bundled woff2 files to load inside them.
    if (path.extname(filePath).toLowerCase() === '.woff2') res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Last-Modified', stat.mtime.toUTCString());
    if (negotiated) res.setHeader('Vary', 'Accept-Encoding');
    // Validators depend only on the file, so answer a revalidation before doing
    // any compression. Every app launch revalidates the whole module graph with
    // an empty compression cache. Compressing 318 files first, only to reply
    // 304, more than doubled the gateway's CPU for that step (0.7s vs 0.3s on
    // an Intel MacBook).
    const ifNoneMatch = String(req.headers['if-none-match'] || '');
    const ifModifiedSince = String(req.headers['if-modified-since'] || '');
    const held = [etagFor(null), etagFor(negotiated)].find((tag) => tag === ifNoneMatch);
    if (held || (ifModifiedSince && Number(new Date(ifModifiedSince)) >= Math.floor(stat.mtimeMs / 1000) * 1000)) {
      res.setHeader('ETag', held || etagFor(negotiated));
      res.statusCode = 304;
      res.end();
      return true;
    }
    // The desktop app reads from this machine: compressing for it only spends
    // CPU on both sides. Phones and tunnels still get compressed bodies.
    const compressed = negotiated && !isDirectLoopbackRequest(req)
      ? getCompressedStatic(filePath, negotiated, stat)
      : null;
    res.setHeader('ETag', etagFor(compressed?.encoding ?? null));
    if (compressed) res.setHeader('Content-Encoding', compressed.encoding);
    res.setHeader('Content-Length', compressed ? compressed.body.length : stat.size);
    if (String(req.method || 'GET').toUpperCase() === 'HEAD') {
      res.end();
      return true;
    }
    if (compressed) {
      res.end(compressed.body);
      return true;
    }
    if (stat.size <= RAW_FILE_BUFFER_LIMIT_BYTES) {
      res.end(fs.readFileSync(filePath));
      return true;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      try { res.end(); } catch {}
    });
    stream.pipe(res);
    return true;
  } catch {
    return false;
  }
}

export function tryRawWebStaticFastPath(req: http.IncomingMessage, res: http.ServerResponse, root = resolvePrometheusRoot()): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const rawUrl = String(req.url || '/');
  if (rawUrl.startsWith('/api/') || rawUrl === '/ws') return false;
  // The service worker is stamped with a live web-ui source digest by the
  // Express route in app.ts. Serving the raw file here would bypass that and
  // phones would keep a stale module cache forever.
  if (rawUrl.split('?')[0] === '/service-worker.js') return false;

  let pathname = '/';
  let mobileDocumentRequested = false;
  try {
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    pathname = decodeURIComponent(parsedUrl.pathname || '/');
    mobileDocumentRequested = parsedUrl.searchParams.has('pair') || parsedUrl.searchParams.get('source') === 'pwa';
  } catch {
    return false;
  }
  if (pathname.includes('\0')) return false;

  const publicRoot = getPublicWebUiRoot(root);
  const webUiRoot = isPublicDistributionBuild() && hasPublicWebUiBuild(root)
    ? publicRoot
    : path.join(root, 'web-ui');
  const candidates: Array<{ root: string; file: string }> = [];

  const push = (candidateRoot: string, relPath: string) => {
    const file = path.join(candidateRoot, relPath.replace(/^\/+/, ''));
    if (isInsideRoot(file, candidateRoot)) candidates.push({ root: candidateRoot, file });
  };

  if ((pathname === '/' || pathname === '/index.html') && mobileDocumentRequested) {
    if (webUiRoot !== publicRoot && trySendLocalWebUi(req, res, root, 'mobile.html')) return true;
    push(webUiRoot, 'mobile.html');
    push(webUiRoot, 'index.html');
  } else if (pathname === '/' || pathname === '/index.html') {
    if (webUiRoot !== publicRoot && trySendLocalWebUi(req, res, root, 'index.html')) return true;
    push(webUiRoot, 'index.html');
  } else if (pathname === '/mobile-v2' || pathname.startsWith('/mobile-v2/')) {
    // Mobile V2 was retired; /mobile is the only mobile client. Send old
    // bookmarks and installed V2 PWAs there instead of a 404.
    res.statusCode = 302;
    res.setHeader('Location', '/mobile');
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return true;
  } else if (pathname === '/mobile' || pathname.startsWith('/mobile/')) {
    // Mobile has a dedicated document so it never parses the desktop shell or
    // desktop styles. Keep index.html as a source/distribution rollback path.
    if (webUiRoot !== publicRoot && trySendLocalWebUi(req, res, root, 'mobile.html')) return true;
    push(webUiRoot, 'mobile.html');
    push(webUiRoot, 'index.html');
  } else if (pathname.startsWith('/src/')) {
    push(webUiRoot, pathname);
  } else if (pathname.startsWith('/build/')) {
    push(webUiRoot, pathname);
    // Also after an edit: a page opened from the bundle still loads parts on demand.
    if (webUiRoot !== publicRoot) push(path.join(getLocalWebUiRoot(root), 'build'), pathname.slice('/build/'.length));
  } else if (pathname.startsWith('/static/')) {
    push(publicRoot, pathname);
    push(webUiRoot, pathname);
    // Source mode only: /static/assets/* -> web-ui/src/assets/* (packaged roots above win).
    const sourceAsset = webUiRoot === publicRoot ? null : resolveStaticAssetSourceFallback(pathname, webUiRoot);
    if (sourceAsset) candidates.push({ root: webUiRoot, file: sourceAsset });
  } else if (pathname.startsWith('/assets/')) {
    push(path.join(root, 'assets'), pathname.slice('/assets/'.length));
  } else if (pathname.startsWith('/vendor/pretext/')) {
    push(path.join(root, 'node_modules', '@chenglou', 'pretext', 'dist'), pathname.slice('/vendor/pretext/'.length));
  } else if (pathname.startsWith('/vendor/jspdf/')) {
    push(path.join(root, 'node_modules', 'jspdf', 'dist'), pathname.slice('/vendor/jspdf/'.length));
  } else if (pathname.startsWith('/vendor/dompurify/')) {
    push(path.join(root, 'node_modules', 'dompurify', 'dist'), pathname.slice('/vendor/dompurify/'.length));
  } else {
    push(webUiRoot, pathname);
  }

  for (const item of candidates) {
    if (fs.existsSync(item.file) && sendRawFile(req, res, item.file)) return true;
  }
  return false;
}

function tryHttpsRedirect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  httpsPort?: number,
): boolean {
  if (!httpsPort) return false;
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const rawUrl = String(req.url || '/');
  if (rawUrl.startsWith('/api/') || rawUrl === '/ws') return false;

  // If the request reached us through an HTTPS-terminating proxy (e.g.
  // Tailscale Funnel), the public-facing connection is already https and
  // redirecting to our local httpsPort would point the client at an
  // internal port it can't reach. Trust the standard forwarded header.
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfProto === 'https') return false;

  const hostHeader = String(req.headers.host || '').trim();
  const hostname = hostHeader.startsWith('[')
    ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
    : (hostHeader.split(':')[0] || 'localhost');
  const location = `https://${hostname}:${httpsPort}${rawUrl || '/'}`;
  res.statusCode = 307;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
  return true;
}

let lastGatewayQueuesSnapshot: unknown;
let lastGatewayQueuesSnapshotAt = 0;
function statusGatewayQueues(getGatewayQueues?: () => unknown): unknown {
  if (!getGatewayQueues) return undefined;
  const now = Date.now();
  if (now - lastGatewayQueuesSnapshotAt >= 500 || !lastGatewayQueuesSnapshotAt) {
    lastGatewayQueuesSnapshot = getGatewayQueues();
    lastGatewayQueuesSnapshotAt = now;
  }
  return lastGatewayQueuesSnapshot;
}

function tryRawGatewayFastPath(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  getGatewayQueues?: () => unknown,
): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const pathname = String(req.url || '').split('?')[0];
  if (pathname !== '/api/health' && pathname !== '/api/status' && pathname !== '/api/system-stats') return false;
  // Paired phones need the normal gateway origin policy and response headers.
  if (pathname === '/api/system-stats' && req.headers.origin && req.headers['x-pairing-token']) return false;


  if (method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return true;
  }

  if (pathname === '/api/health') {
    const memory = process.memoryUsage();
    sendRawJson(res, {
      ok: true,
      pid: process.pid,
      // Per-launch identity from the predecessor (lifecycle confirmReplacement).
      launchId: process.env.PROMETHEUS_GATEWAY_LAUNCH_ID || undefined,
      processStartedAt: Number(process.env.PROMETHEUS_GATEWAY_PROCESS_STARTED_AT || 0),
      timestamp: Date.now(),
      fastPath: true,
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
      },
    });
    return true;
  }

  // /api/status and /api/system-stats expose workspace paths, models and queue
  // state. Only authenticated callers (local desktop, paired device, gateway
  // token) get the full payload; anyone else, e.g. the public Funnel URL, gets a
  // liveness stub (status) or falls through to the auth-guarded express route.
  if (!evaluateGatewayRequest(req as any).ok) {
    if (pathname !== '/api/status') return false;
    sendRawJson(res, { status: 'ok', version: 'v2-tools', authRequired: true, fastPath: true });
    return true;
  }

  const rawCfg = getConfig().getConfig() as any;
  const provider = String(rawCfg.llm?.provider || 'ollama');
  const isCloudProvider = provider === 'openai' || provider === 'openai_codex' || provider === 'anthropic' || provider === 'perplexity' || provider === 'gemini';
  const providerCfg = rawCfg.llm?.providers?.[provider] || {};
  const currentModel = providerCfg.model || rawCfg.models?.primary || 'unknown';
  const cachedProviderStatus = readProviderStatusCache();
  const modelRuntime = readModelRuntimeStatus();
  const activeModelRuntime = modelRuntime?.provider === provider ? modelRuntime : null;

  if (pathname === '/api/status') {
    const connected = isCloudProvider ? true : !!cachedProviderStatus?.connected;
    sendRawJson(res, {
      status: 'ok',
      version: 'v2-tools',
      ollama: connected,
      providerOnline: connected,
      providerChecking: !isCloudProvider && !cachedProviderStatus && isProviderStatusChecking(),
      provider,
      currentModel,
      configuredModel: activeModelRuntime?.configuredModel || currentModel,
      requestedModel: activeModelRuntime?.requestedModel || currentModel,
      actualModel: activeModelRuntime?.actualModel || currentModel,
      modelFallback: activeModelRuntime?.fallback === true,
      fallbackFrom: activeModelRuntime?.fallbackFrom,
      fallbackReason: activeModelRuntime?.fallbackReason,
      workspace: rawCfg.workspace?.path || '',
      search: rawCfg.search?.tinyfish_api_key ? 'tinyfish' : rawCfg.search?.google_api_key ? 'google' : (rawCfg.search?.tavily_api_key ? 'tavily' : 'none'),
      fastPath: true,
      gatewayQueues: statusGatewayQueues(getGatewayQueues),
    });
    return true;
  }

  const cpuPercent = readSystemCpuPercent();
  const gpuInfo = readCachedGpuInfo();
  const gpuAvailable = !!(gpuInfo?.nvidiaAvailable || gpuInfo?.amdAvailable || gpuInfo?.appleSilicon);
  const stats = {
    gpu: { available: gpuAvailable, gpu_util_percent: 0, vram_used_percent: 0, vram_used_gb: 0, vram_total_gb: 0, name: gpuInfo?.name || '' },
    ollama_process: { running: isCloudProvider ? true : !!cachedProviderStatus?.connected, process_count: 0, total_memory_mb: 0 },
    gateway_process: { rss_mb: process.memoryUsage().rss / (1024 * 1024) },
    active_provider: provider,
    active_model: currentModel,
    configured_model: activeModelRuntime?.configuredModel || currentModel,
    requested_model: activeModelRuntime?.requestedModel || currentModel,
    actual_model: activeModelRuntime?.actualModel || currentModel,
    model_fallback: activeModelRuntime?.fallback === true,
    fallback_from: activeModelRuntime?.fallbackFrom,
    fallback_reason: activeModelRuntime?.fallbackReason,
    timestamp: new Date().toISOString(),
    fastPath: true,
  };
  // Claim this request synchronously; never block the HTTP loop on platform probes.
  void readSystemMemory().then(memory => {
    if (!res.destroyed) sendRawJson(res, { ...stats, system: { cpu_percent: cpuPercent, ...memory } });
  }).catch(() => { if (!res.destroyed) res.destroy(); });
  return true;
}

export function createServer(
  app: http.RequestListener,
  port: number,
  host: string,
  tlsOptions?: https.ServerOptions,
  redirectHttpsPort?: number,
  getGatewayQueues?: () => unknown,
): ServerBundle {
  const requestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const isStreamingRequest = isStreamingHttpRequest(req);
    if (!isStreamingRequest) {
      res.shouldKeepAlive = false;
      res.setHeader('Connection', 'close');
    }
    const destroyRequestSocket = () => {
      if (isStreamingRequest) return;
      setImmediate(() => {
        if (req.socket.destroyed) return;
        try { req.socket.destroy(); } catch {}
      });
    };
    req.on('error', destroyRequestSocket);
    res.on('finish', destroyRequestSocket);
    trackInflightHttp(req, res);
    trackSlowRequest(req, res, isStreamingRequest);
    if (tryRawGatewayFastPath(req, res, getGatewayQueues)) return;
    if (!tlsOptions && tryHttpsRedirect(req, res, redirectHttpsPort)) return;
    if (tryRawWebStaticFastPath(req, res)) return;
    app(req, res);
  };
  const server = tlsOptions
    ? https.createServer(tlsOptions, requestHandler)
    : http.createServer(requestHandler);
  const httpSockets = new Set<any>();
  // Sweepers stop on 'close' and restart on 'listening', so a listener that a
  // failed warm handoff released and re-bound keeps sweeping dead sockets.
  let socketSweeper: ReturnType<typeof setInterval> | null = null;
  const startSocketSweeper = (): void => {
    if (socketSweeper) return;
    socketSweeper = setInterval(() => {
      for (const socket of httpSockets) {
        if (socket.destroyed || socket.readyState !== 'open' || socket.readableEnded || socket.writableEnded) {
          httpSockets.delete(socket);
          try { socket.destroy(); } catch {}
        }
      }
    }, 2_000);
    socketSweeper.unref?.();
  };
  startSocketSweeper();
  server.on('close', () => { if (socketSweeper) clearInterval(socketSweeper); socketSweeper = null; });
  server.on('listening', startSocketSweeper);
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.maxRequestsPerSocket = 0;
  server.on('connection', (socket) => {
    httpSockets.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.setTimeout(0);
    const destroyEndedHttpSocket = () => setImmediate(() => {
      if (socket.readableEnded || socket.writableEnded) {
        try { socket.destroy(); } catch {}
      }
    });
    socket.on('end', destroyEndedHttpSocket);
    socket.on('close', () => httpSockets.delete(socket));
    socket.on('error', () => {});
  });
  server.on('upgrade', (req, socket, head) => {
    httpSockets.delete(socket);
    socket.listeners('end').forEach((listener) => {
      if (listener.name === 'destroyEndedHttpSocket') socket.off('end', listener as any);
    });
    let pathname = '';
    try {
      pathname = new URL(String(req.url || ''), 'http://localhost').pathname;
    } catch {}
    if (pathname !== '/ws') return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  let wsSweeper: ReturnType<typeof setInterval> | null = null;
  const startWsSweeper = (): void => {
    if (wsSweeper) return;
    wsSweeper = setInterval(() => {
      wss.clients.forEach((client: any) => {
        const socket = client?._socket;
        if (
          client.readyState !== WebSocket.OPEN
          || socket?.destroyed
          || socket?.readyState !== 'open'
          || socket?.readableEnded
          || socket?.writableEnded
        ) {
          try { client.terminate(); } catch {}
        }
      });
    }, 2_000);
    wsSweeper.unref?.();
  };
  startWsSweeper();
  server.on('close', () => { if (wsSweeper) clearInterval(wsSweeper); wsSweeper = null; });
  server.on('listening', startWsSweeper);

  // Register wss with the broadcaster so broadcastWS() works everywhere
  setWss(wss);

  wss.on('error', (err: any) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`[Gateway] Port ${host}:${port} is already in use.`);
      console.error('[Gateway] Another gateway instance is likely already running.');
      console.error(`[Gateway] The configured gateway port is ${port}; use a different instance port if needed.`);
      process.exit(1);
      return;
    }
    console.error('[Gateway] WebSocket error:', err?.message || err);
    process.exit(1);
  });

  server.on('error', (err: any) => {
    if (isGatewayListenerReopenInProgress()) {
      console.warn('[Gateway] Listener error during failed-handoff reopen; recovery handles it:', err?.code || err?.message || err);
      return;
    }
    if (err?.code === 'EADDRINUSE') {
      console.error(`[Gateway] Port ${host}:${port} is already in use.`);
      if (!shouldExitOnGatewayListenerError(err, {
        hotRestart: process.env.PROMETHEUS_HOT_RESTART === '1',
        listening: server.listening,
      })) {
        console.warn('[Gateway] Port busy during warm handoff; bind retry will try again.');
        return;
      }
      console.error('[Gateway] Another gateway instance is likely already running or the port is stuck.');
      console.error('[Gateway] Close the other process or run: prom gateway stop');
      process.exit(1);
      return;
    }
    console.error('[Gateway] HTTP server error:', err?.message || err);
    process.exit(1);
  });

  const creativeSockets = new Map<string, WebSocket>();
  wss.on('connection', (ws: WebSocket, req) => {
    let creativeBridgeId = '';
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let appHeartbeatTimer: NodeJS.Timeout | null = null;
    let missedPongs = 0;
    const clearHeartbeat = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (appHeartbeatTimer) clearInterval(appHeartbeatTimer);
      heartbeatTimer = null;
      appHeartbeatTimer = null;
    };

    const auth = evaluateGatewayRequest({
      headers: req.headers as Record<string, any>,
      socket: { remoteAddress: req.socket.remoteAddress },
      url: req.url || '',
    });
    if (!auth.ok) {
      try { ws.close(1008, auth.message); } catch {}
      return;
    }
    const account = getSessionStatus();
    if (!account.authenticated) {
      try { ws.close(1008, 'Account login required'); } catch {}
      return;
    }
    console.log('[Prom] WS connected');
    ws.on('pong', () => { missedPongs = 0; });
    ws.on('message', () => { missedPongs = 0; });
    // Browser JavaScript cannot observe protocol-level ping/pong frames. Send a
    // small application frame as well so mobile clients and network
    // intermediaries see real traffic and can replace an OPEN-but-silent socket.
    const sendAppHeartbeat = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'gateway_heartbeat', timestamp: Date.now() }));
      } catch {
        try { ws.terminate(); } catch {}
        clearHeartbeat();
      }
    };
    sendAppHeartbeat();
    appHeartbeatTimer = setInterval(sendAppHeartbeat, 10_000);
    if (typeof (appHeartbeatTimer as any).unref === 'function') (appHeartbeatTimer as any).unref();
    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        clearHeartbeat();
        return;
      }
      if (missedPongs >= 2) {
        try { ws.terminate(); } catch {}
        clearHeartbeat();
        return;
      }
      missedPongs++;
      try { ws.ping(); } catch { try { ws.terminate(); } catch {} }
    }, 30_000);
    if (typeof (heartbeatTimer as any).unref === 'function') (heartbeatTimer as any).unref();
    req.socket.on('end', () => {
      clearHeartbeat();
      try { ws.terminate(); } catch {}
    });
    req.socket.on('error', () => {
      clearHeartbeat();
      try { ws.terminate(); } catch {}
    });

    const pending = listPendingStartupNotifications().filter((n) => !n.delivered?.web);
    const sendStartupNotification = (item: any) => {
      const payload = {
        type: 'session_notification',
        notificationId: item.id,
        sessionId: item.sessionId,
        text: item.text,
        title: item.title,
        source: item.source,
        automatedSession: item.automatedSession,
        previousSessionId: item.previousSessionId,
      };
      try {
        ws.send(JSON.stringify(payload));
        console.log(`[Prom] Sent startup notification ${item.id} -> session ${item.sessionId}`);
        if (item.source === 'hot_restart' || item.devReload?.enabled) {
          const delayMs = Number.isFinite(Number(item.devReload?.delayMs)) ? Math.max(250, Number(item.devReload.delayMs)) : 1200;
          setTimeout(() => {
            try {
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({
                  type: 'dev_reload_requested',
                  target: 'all',
                  source: 'hot_restart',
                  notificationId: item.id,
                  reason: item.devReload?.reason || item.title || 'Prometheus restart complete',
                  surfaces: item.devReload?.surfaces || ['restart'],
                  batchId: item.devReload?.batchId,
                  timestamp: Date.now(),
                }));
              }
            } catch {}
          }, delayMs);
        }
      } catch (err: any) {
        console.warn(`[Prom] Failed to send startup notification ${item.id}: ${err?.message || err}`);
      }
    };
    // Replay restart-recovery history changes to late-connecting clients (the
    // one-shot broadcast usually fires before phones/desktop reconnect). Sent
    // now and again after 3s, in case the client's handlers aren't ready yet.
    try {
      const { listRecoveryReplayEvents } = require('../runtime-recovery') as typeof import('../runtime-recovery');
      const replay = () => {
        if (ws.readyState !== 1) return;
        for (const event of listRecoveryReplayEvents()) {
          try { ws.send(JSON.stringify(event)); } catch {}
        }
      };
      replay();
      const replayTimer = setTimeout(replay, 3000);
      if (typeof (replayTimer as any).unref === 'function') (replayTimer as any).unref();
    } catch {}
    for (const item of pending) {
      sendStartupNotification(item);
      // Retry once in case frontend handlers are not ready yet.
      setTimeout(() => {
        try {
          const stillPending = listPendingStartupNotifications().some((n) => n.id === item.id && !n.delivered?.web);
          if (stillPending && ws.readyState === 1) sendStartupNotification(item);
        } catch {}
      }, 4000);
    }

    ws.on('message', (d) => {
      try {
        const msg = JSON.parse(d.toString());
        const broadcastPayload = (payload: any) => {
          const serialized = JSON.stringify(payload);
          wss.clients.forEach((client: any) => {
            if (client.readyState === 1) {
              try { client.send(serialized); } catch {}
            }
          });
        };
        if (msg?.type === 'focus_sessions') {
          setWsClientStreamFocus(ws, msg.sessionIds, msg?.requestSnapshot === true);
          return;
        }
        // Earlier clients used stream_focus for provider internals only. They
        // have no snapshot reducer and must continue seeing token deltas.
        if (msg?.type === 'stream_focus') return;
        if (msg?.type === 'startup_notification_ack' && msg?.notificationId) {
          const notificationId = String(msg.notificationId);
          const item = listPendingStartupNotifications().find((n: any) => String(n?.id || '') === notificationId);
          const targetSessionId = String(item?.previousSessionId || item?.sessionId || '').trim();
          const ackSurface = String(msg.surface || msg.client || '').trim().toLowerCase();
          const mobileTarget = targetSessionId.startsWith('mobile_') || targetSessionId === 'mobile_default';
          if (mobileTarget && ackSurface !== 'mobile') return;
          markStartupNotificationDelivered(notificationId, 'web');
          return;
        }
        if (msg?.type === 'creative_command_result' && msg?.commandId) {
          if (creativeBridgeId && creativeBridgeId === msg.bridgeId) handleCreativeCommandResult(msg);
          return;
        }
        if (msg?.type === 'creative_command_ack' && msg?.commandId) {
          if (creativeBridgeId && creativeBridgeId === msg.bridgeId) handleCreativeCommandAck(msg);
          return;
        }
        if (msg?.type === 'creative_bridge_ready') {
          const id = String(msg.bridgeId || '').trim();
          if (!id || (creativeBridgeId && creativeBridgeId !== id)) return;
          creativeBridgeId = id;
          creativeSockets.set(id, ws);
          markCreativeBridgeReady(msg);
          return;
        }
        if (msg?.type === 'browser:mode:set' && msg?.sessionId) {
          const interactionState = setBrowserInteractionModeState(String(msg.sessionId || ''), msg.mode);
          const payload = {
            type: 'browser:mode',
            sessionId: String(msg.sessionId || ''),
            mode: interactionState.mode,
            captured: interactionState.captured,
            controlOwner: interactionState.controlOwner,
            timestamp: Date.now(),
          };
          broadcastPayload(payload);
          return;
        }
        if (msg?.type === 'browser:control:set' && msg?.sessionId) {
          const interactionState = setBrowserControlCaptureState(String(msg.sessionId || ''), {
            captured: msg.captured === true,
            owner: String(msg.owner || '').trim().toLowerCase() === 'agent' ? 'agent' : 'user',
            reason: String(msg.reason || '').trim(),
          });
          const payload = {
            type: 'browser:control',
            sessionId: String(msg.sessionId || ''),
            mode: interactionState.mode,
            captured: interactionState.captured,
            controlOwner: interactionState.controlOwner,
            statusLabel: interactionState.lastActorSummary,
            timestamp: Date.now(),
          };
          broadcastPayload(payload);
          return;
        }
        if (msg?.type === 'browser:stream:set' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          if (msg.active === false) {
            stopBrowserLiveStream(sessionId, String(msg.reason || 'Live browser stream stopped by the canvas.').trim() || 'Live browser stream stopped by the canvas.')
              .catch(() => {});
            return;
          }
          startBrowserLiveStream(sessionId, {
            focus: msg.focus,
            preferCdp: msg.preferCdp !== false,
            restoreUrl: String(msg.restoreUrl || '').trim(),
            restoreTitle: String(msg.restoreTitle || '').trim(),
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:stream_status',
                sessionId,
                active: false,
                transport: '',
                focus: String(msg.focus || 'passive'),
                status: String(err?.message || err || 'Could not start live browser stream.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        if (msg?.type === 'browser:reopen' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          browserReopenSession(sessionId, {
            url: String(msg.restoreUrl || '').trim(),
            title: String(msg.restoreTitle || '').trim(),
          }).then((knowledge) => {
            if (!knowledge) {
              try {
                ws.send(JSON.stringify({
                  type: 'browser:input:error',
                  sessionId,
                  error: 'Could not reopen the browser session.',
                  timestamp: Date.now(),
                }));
              } catch {}
              return;
            }
            broadcastPayload({
              type: 'browser:status',
              sessionId: knowledge.sessionId,
              active: knowledge.active,
              url: knowledge.url,
              title: knowledge.title,
              mode: knowledge.mode,
              captured: knowledge.captured,
              controlOwner: knowledge.controlOwner,
              streamActive: knowledge.streamActive,
              streamTransport: knowledge.streamTransport,
              streamFocus: knowledge.streamFocus,
              source: 'system',
              tool: 'browser_reopen',
              statusLabel: 'Reopened the last browser page.',
              frameBase64: knowledge.frameBase64,
              frameWidth: knowledge.frameWidth,
              frameHeight: knowledge.frameHeight,
              frameFormat: 'png',
              timestamp: Date.now(),
            });
            try {
              ws.send(JSON.stringify({
                type: 'browser:knowledge',
                action: 'loaded',
                sessionId: knowledge.sessionId,
                active: knowledge.active,
                url: knowledge.url,
                site: knowledge.site,
                title: knowledge.title,
                mode: knowledge.mode,
                captured: knowledge.captured,
                controlOwner: knowledge.controlOwner,
                streamActive: knowledge.streamActive,
                streamTransport: knowledge.streamTransport,
                streamFocus: knowledge.streamFocus,
                frameBase64: knowledge.frameBase64,
                frameWidth: knowledge.frameWidth,
                frameHeight: knowledge.frameHeight,
                elements: knowledge.elements,
                itemRoots: knowledge.itemRoots,
                extractionSchemas: knowledge.extractionSchemas,
                timestamp: Date.now(),
              }));
            } catch {}
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:input:error',
                sessionId,
                error: String(err?.message || err || 'Could not reopen the browser session.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        if (msg?.type === 'browser:navigation' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          browserNavigateControl(sessionId, {
            action: msg.action,
            url: String(msg.url || '').trim(),
          }).then((status) => {
            broadcastPayload({
              type: 'browser:status',
              ...status,
              source: 'system',
              tool: `browser_${String(msg.action || 'navigate').trim().toLowerCase()}`,
            });
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:input:error',
                sessionId,
                error: String(err?.message || err || 'Browser navigation failed.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        if (msg?.type === 'browser:link_open' && msg?.sessionId) {
          const requestedSessionId = String(msg.sessionId || '');
          browserOpenUiLink(requestedSessionId, String(msg.url || '').trim()).then((status) => {
            broadcastPayload({
              type: 'browser:status',
              ...status,
              requestedSessionId,
              linkNavigation: true,
              source: 'system',
              tool: 'browser_link',
            });
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:input:error',
                sessionId: requestedSessionId,
                requestedSessionId,
                linkNavigation: true,
                error: String(err?.message || err || 'Browser link navigation failed.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        if (msg?.type === 'browser:input' && msg?.sessionId) {
          browserHandleUserInput(String(msg.sessionId || ''), {
            action: String(msg.action || ''),
            x: Number(msg.x),
            y: Number(msg.y),
            button: msg.button,
            deltaX: Number(msg.deltaX),
            deltaY: Number(msg.deltaY),
            key: msg.key,
            text: msg.text,
            ctrlKey: msg.ctrlKey === true,
            altKey: msg.altKey === true,
            metaKey: msg.metaKey === true,
            shiftKey: msg.shiftKey === true,
          }).then((payload) => {
            broadcastPayload({
              type: 'browser:status',
              ...payload,
            });
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:input:error',
                sessionId: String(msg.sessionId || ''),
                error: String(err?.message || err || 'Browser input failed.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        if (msg?.type === 'browser:native_state' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          const status = syncInHouseBrowserState(sessionId, {
            active: msg.active !== false,
            attached: msg.attached !== false,
            profile: String(msg.profile || msg.inhouseProfile || '').trim(),
            profileLabel: String(msg.profileLabel || '').trim(),
            url: String(msg.url || '').trim(),
            title: String(msg.title || '').trim(),
            activeTabId: String(msg.activeTabId || '').trim(),
            tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
          });
          broadcastPayload({
            type: 'browser:status',
            ...status,
            sessionId,
            source: 'user',
            tool: 'browser_native_state',
            statusLabel: status.statusLabel || 'In-house browser state updated.',
            timestamp: Date.now(),
          });
          return;
        }
        if (msg?.type === 'browser:profile_preference' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          const status = setInHouseBrowserProfilePreference(sessionId, msg.profile || msg.inhouseProfile);
          broadcastPayload({
            type: 'browser:status',
            ...status,
            sessionId,
            source: 'system',
            tool: 'browser_profile_preference',
            timestamp: Date.now(),
          });
          return;
        }
        if (msg?.type === 'browser:inspect_point' && msg?.sessionId) {
          const trackSelection = msg?.track === true || msg?.purpose === 'select';
          const purpose = String(msg?.purpose || '').trim() || 'select';
          browserInspectPoint(
            String(msg.sessionId || ''),
            Number(msg.x),
            Number(msg.y),
            { trackSelection },
          ).then((selection) => {
            const payload = {
              type: 'browser:selection',
              sessionId: String(msg.sessionId || ''),
              selection,
              purpose,
              requestId: msg?.requestId,
              timestamp: Date.now(),
            };
            broadcastPayload(payload);
          }).catch(() => {});
          return;
        }
        if (msg?.type === 'browser:inspect_map' && msg?.sessionId) {
          browserGetInteractableMap(String(msg.sessionId || ''), {
            limit: Number(msg?.limit) || 240,
            includeStatic: msg?.includeStatic === true,
          }).then((mapResult) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:inspect_map_result',
                sessionId: String(msg.sessionId || ''),
                requestId: msg?.requestId,
                map: mapResult,
                timestamp: Date.now(),
              }));
            } catch {}
          }).catch(() => {});
          return;
        }
        if (msg?.type === 'browser:track_selection' && msg?.sessionId) {
          const pack = msg?.pack && typeof msg.pack === 'object' ? msg.pack : null;
          const normalized = setBrowserLiveSelectionFromPack(String(msg.sessionId || ''), pack);
          try {
            ws.send(JSON.stringify({
              type: 'browser:track_selection_ack',
              sessionId: String(msg.sessionId || ''),
              tracked: !!normalized,
              pack: normalized,
              timestamp: Date.now(),
            }));
          } catch {}
          return;
        }
        if (msg?.type === 'browser:clear_selection' && msg?.sessionId) {
          clearBrowserLiveSelectionTracker(String(msg.sessionId || ''));
          return;
        }
        if (msg?.type === 'browser:knowledge:request' && msg?.sessionId) {
          getBrowserNamedElementsForSession(String(msg.sessionId || ''), {
            url: String(msg.restoreUrl || '').trim(),
            title: String(msg.restoreTitle || '').trim(),
          })
            .then((knowledge) => {
              if (!knowledge) return;
              try {
                ws.send(JSON.stringify({
                  type: 'browser:knowledge',
                  action: 'loaded',
                  sessionId: knowledge.sessionId,
                  active: knowledge.active,
                  url: knowledge.url,
                  site: knowledge.site,
                  title: knowledge.title,
                  mode: knowledge.mode,
                  captured: knowledge.captured,
                  controlOwner: knowledge.controlOwner,
                  streamActive: knowledge.streamActive,
                  streamTransport: knowledge.streamTransport,
                  streamFocus: knowledge.streamFocus,
                  frameBase64: knowledge.frameBase64,
                  frameWidth: knowledge.frameWidth,
                  frameHeight: knowledge.frameHeight,
                  elements: knowledge.elements,
                  itemRoots: knowledge.itemRoots,
                  extractionSchemas: knowledge.extractionSchemas,
                  timestamp: Date.now(),
                }));
              } catch {}
            })
            .catch(() => {});
          return;
        }
        if (msg?.type === 'browser:teach:sync' && msg?.sessionId) {
          const sessionId = String(msg.sessionId || '');
          const teachSession = msg?.teachSession;
          if (teachSession && typeof teachSession === 'object' && teachSession.active === true) {
            saveBrowserTeachSessionSnapshot(sessionId, teachSession);
          } else {
            clearBrowserTeachSessionSnapshot(sessionId);
          }
          return;
        }
        if (msg?.type === 'browser:element:save' && msg?.sessionId) {
          saveBrowserNamedElement(String(msg.sessionId || ''), {
            name: String(msg.name || '').trim(),
            kind: String(msg.kind || '').trim().toLowerCase() === 'item_root' ? 'item_root' : 'element',
            selector: String(msg?.selection?.selector || '').trim(),
            tagName: String(msg?.selection?.tagName || '').trim(),
            id: String(msg?.selection?.id || '').trim(),
            text: String(msg?.selection?.text || '').trim(),
            url: String(msg?.selection?.url || '').trim(),
          }).then((knowledge) => {
            const payload = {
              type: 'browser:knowledge',
              action: 'saved',
              sessionId: knowledge.sessionId,
              url: knowledge.url,
              site: knowledge.site,
              savedKind: knowledge.kind,
              saved: knowledge.saved,
              elements: knowledge.elements,
              itemRoots: knowledge.itemRoots,
              extractionSchemas: knowledge.extractionSchemas,
              timestamp: Date.now(),
            };
            broadcastPayload(payload);
          }).catch((err: any) => {
            try {
              ws.send(JSON.stringify({
                type: 'browser:knowledge:error',
                sessionId: String(msg.sessionId || ''),
                error: String(err?.message || err || 'Failed to save browser memory entry.'),
                timestamp: Date.now(),
              }));
            } catch {}
          });
          return;
        }
        // Handle approve_goal_request fired from Telegram (broadcast round-trip)
        if (msg?.type === 'approve_goal_request' && msg?.goalId) {
          hookBus.fire({ type: 'gateway:approve_goal', goalId: msg.goalId, chatId: msg.chatId })
            .catch((e: any) => console.warn('[WS] approve_goal_request error:', e?.message));
        }
      } catch {}
    });
    ws.on('close', () => {
      if (creativeSockets.get(creativeBridgeId) === ws) {
        creativeSockets.delete(creativeBridgeId);
        forgetCreativeBridge(creativeBridgeId);
      }
      clearHeartbeat();
      console.log('[Prom] WS disconnected');
    });
    ws.on('error', () => {
      clearHeartbeat();
      try { ws.terminate(); } catch {}
    });
  });

  server.on('error', (err: any) => {
    if (isGatewayListenerReopenInProgress()) {
      console.warn('[Gateway] Listener error during failed-handoff reopen; recovery handles it:', err?.code || err?.message || err);
      return;
    }
    if (err?.code === 'EADDRINUSE') {
      if (!shouldExitOnGatewayListenerError(err, {
        hotRestart: process.env.PROMETHEUS_HOT_RESTART === '1',
        listening: server.listening,
      })) {
        console.warn('[Gateway] Port busy during warm handoff; bind retry will try again.');
        return;
      }
      console.error(`[Gateway] Port ${host}:${port} is already in use.`);
      console.error('[Gateway] Another gateway instance is likely already running.');
      console.error(`[Gateway] The configured gateway port is ${port}; use a different instance port if needed.`);
      process.exit(1);
      return;
    }
    console.error('[Gateway] HTTP server error:', err?.message || err);
    process.exit(1);
  });

  return { server, wss };
}
