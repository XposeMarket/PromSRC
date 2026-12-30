import { Router, type Request, type Response } from 'express';
import path from 'path';

import { getConfig } from '../../config/config';
import { getSession, getWorkspace, sessionExists } from '../session';
import { executeWebFetch } from '../../tools/web';
import { workLike } from '../computers/place';
import {
  assertSafeStorageId,
  isStorageBoundaryError,
} from '../storage/storage-paths';
import { loadSharp } from '../../image-generation/sharp-loader';
import {
  browserGetPageText,
  browserHandleUserInput,
  browserLoginHandoffFrame,
  getBrowserSessionInfo,
  browserLoginHandoffView,
  browserLoginHandoffState,
  browserLoginHandoffNavigate,
  browserLoginImportFromChrome,
  browserLoginChromePaired,
} from '../browser-tools';
import { defaultChromeSigninDeps, listChromeAccounts, readChromeSigninGrant, setChromeSigninGrant } from '../browser/chrome-signin-sync';
import { readInAppBrowserSettings, writeInAppBrowserSettings } from '../browser/inapp-browser-settings';
import { pushInHouseBrowserPolicy, readInHouseBrowserMemory } from '../browser/inhouse';
import { answerSitePermission, forgetSitePermission, listSitePermissions } from '../browser/inapp-site-permissions';
import { requireGatewayAuth } from '../gateway-auth';

const sharp: any = (...args: any[]) => (loadSharp() as any)(...args);
import {
  getResourceStore,
  redactResourceText,
  type ResourceKind,
  type ResourceOrigin,
} from '../resources/resource-store';

import { taskLiveRouter } from './task-live.router';
export const router = Router();
router.use('/api/task-live', taskLiveRouter);

function threadIdParam(req: Request): string {
  return assertSafeStorageId(req.params.sessionId, 'session');
}

function resourceIdParam(req: Request): string {
  return assertSafeStorageId(String(req.params.resourceId || '').trim(), 'resource');
}

function storeForThread(sessionId: string) {
  if (!sessionExists(sessionId)) throw new Error('Resource not found.');
  return getResourceStore(getWorkspace(sessionId) || getConfig().getWorkspacePath());
}

function sendError(res: Response, error: unknown, status = 400): void {
  const rawMessage = error instanceof Error ? error.message : String(error || 'Resource operation failed.');
  const safeMessage = redactResourceText(rawMessage);
  const message = /not attached|not found|another workspace|not available|invalid resource|permission|unauthorized|outside the configured workspace/i.test(safeMessage)
    ? 'Resource not found or unavailable.'
    : safeMessage || 'Resource operation failed.';
  res.status(status).json({ success: false, error: message });
}

router.get('/api/sessions/:sessionId/resources', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const store = storeForThread(sessionId);
    const query = String(req.query.q || '').trim();
    const resources = store.listThreadResources(sessionId, {
      query,
      limit: Math.min(Math.max(Number(req.query.limit || 60) || 60, 1), 200),
    });
    res.json({ success: true, resources, query });
  } catch (error) {
    sendError(res, error);
  }
});

// Legacy promotion is explicit/write-only. Reads never create registry
// records or migration markers.
router.post('/api/sessions/:sessionId/resources/migrate', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const result = storeForThread(sessionId).migrateLegacyHistory(sessionId, getSession(sessionId).history as any);
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/api/sessions/:sessionId/resources/:resourceId/content', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const maxChars = Math.min(Math.max(Number(req.query.maxChars || 24_000) || 24_000, 500), 100_000);
    const result = storeForThread(sessionId).getThreadResourceContent(sessionId, resourceIdParam(req), {
      maxChars,
      versionId: typeof req.query.versionId === 'string' ? req.query.versionId : undefined,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error, /not attached|not found/i.test(String(error)) ? 404 : 400);
  }
});

router.post('/api/sessions/:sessionId/resources/attach', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const store = storeForThread(sessionId);
    const actor = String(body.actor || 'user');
    let result: any;
    if (body.url) {
      result = store.attachUrl(sessionId, String(body.url), {
        title: body.title ? String(body.title) : undefined,
        origin: (body.origin as ResourceOrigin) || 'user_link',
        mimeType: body.mimeType ? String(body.mimeType) : undefined,
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
        actor,
        pinned: body.pinned === undefined ? false : Boolean(body.pinned),
      });
    } else if (body.path || body.filePath) {
      result = store.attachFile({
        threadId: sessionId,
        filePath: String(body.path || body.filePath),
        title: body.title ? String(body.title) : undefined,
        mimeType: body.mimeType ? String(body.mimeType) : undefined,
        actor,
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
        pinned: body.pinned === undefined ? false : Boolean(body.pinned),
      });
    } else if (body.text !== undefined || body.content !== undefined) {
      const kind = (body.kind as ResourceKind) || 'file';
      result = store.attach({
        threadId: sessionId,
        kind,
        title: body.title ? String(body.title) : 'Attached source',
        mimeType: body.mimeType ? String(body.mimeType) : 'text/plain',
        origin: (body.origin as ResourceOrigin) || 'user_link',
        locator: { type: 'artifact', canonical: `manual:${sessionId}:${String(body.title || 'source')}` },
        content: String(body.text ?? body.content ?? ''),
        snapshotKind: 'text',
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
        actor,
        pinned: body.pinned === undefined ? false : Boolean(body.pinned),
      });
    } else {
      throw new Error('Attach requires a URL, workspace file path, or text content.');
    }
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/api/sessions/:sessionId/resources/copy-from', (req, res) => {
  try {
    const destinationSessionId = threadIdParam(req);
    const sourceSessionId = assertSafeStorageId(String(req.body?.sourceSessionId || req.body?.source_session_id || ''), 'source session');
    if (sessionExists(destinationSessionId) && sessionExists(sourceSessionId)) workLike(destinationSessionId, sourceSessionId);
    const destinationWorkspace = getWorkspace(destinationSessionId);
    const sourceWorkspace = getWorkspace(sourceSessionId);
    if (!destinationWorkspace || !sourceWorkspace || path.resolve(destinationWorkspace) !== path.resolve(sourceWorkspace)) {
      throw new Error('Resource belongs to another workspace.');
    }
    const resourceIds = Array.isArray(req.body?.resourceIds)
      ? req.body.resourceIds.map((value: unknown) => String(value || '').trim()).filter(Boolean).slice(0, 200)
      : undefined;
    const resources = storeForThread(destinationSessionId).copyThreadResources(sourceSessionId, destinationSessionId, {
      resourceIds,
      inheritedBy: 'fork',
      actor: 'fork',
    });
    res.json({ success: true, resources });
  } catch (error) {
    sendError(res, error);
  }
});

router.delete('/api/sessions/:sessionId/resources/:resourceId', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const link = storeForThread(sessionId).detach(sessionId, resourceIdParam(req), String(req.body?.actor || 'user'));
    res.json({ success: true, link });
  } catch (error) {
    sendError(res, error, 404);
  }
});

router.post('/api/sessions/:sessionId/resources/:resourceId/pin', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const pinned = req.body?.pinned !== false;
    const link = storeForThread(sessionId).setPinned(sessionId, resourceIdParam(req), pinned, String(req.body?.actor || 'user'));
    res.json({ success: true, link });
  } catch (error) {
    sendError(res, error, 404);
  }
});

router.post('/api/sessions/:sessionId/resources/:resourceId/delete', (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const resourceId = resourceIdParam(req);
    const store = storeForThread(sessionId);
    const resource = store.deleteResourceForThread(sessionId, resourceId, String(req.body?.actor || 'user'));
    res.json({ success: true, resource });
  } catch (error) {
    sendError(res, error, 404);
  }
});

router.post('/api/sessions/:sessionId/resources/:resourceId/refresh', async (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const resourceId = resourceIdParam(req);
    const store = storeForThread(sessionId);
    const current = store.getThreadResourceContent(sessionId, resourceId, { maxChars: 1 });
    const locator = current.resource.locator;
    if (locator.type === 'file' && locator.path) {
      const result = store.refreshFile(sessionId, resourceId, 'user');
      res.json({ success: true, ...result });
      return;
    }
    const url = String(locator.url || '').trim();
    if (!url) throw new Error('Resource has no refreshable URL or workspace file path.');
    const fetched = await executeWebFetch({ url, max_chars: 60_000 });
    const text = String(fetched.data?.preview || fetched.data?.text || fetched.stdout || '').trim();
    if (!text) {
      store.markStatus(resourceId, 'stale', 'user', { error: fetched.error || 'No readable content returned.' });
      throw new Error(fetched.error || 'No readable content returned.');
    }
    const result = store.attach({
      threadId: sessionId,
      kind: current.resource.kind,
      title: String(fetched.data?.title || current.resource.title),
      mimeType: String(fetched.data?.content_type || current.resource.mimeType || 'text/html'),
      origin: current.resource.kind === 'browser_page' ? 'browser_save' : 'web_fetch',
      locator,
      content: text,
      snapshotKind: 'text',
      metadata: { ...(current.resource.metadata || {}), refreshedAt: new Date().toISOString() },
      actor: 'user',
    });
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error, /not attached|not found/i.test(String(error)) ? 404 : 400);
  }
});

router.post('/api/sessions/:sessionId/resources/browser/current', async (req, res) => {
  try {
    const sessionId = threadIdParam(req);
    const browserSessionId = String(req.body?.browserSessionId || 'default');
    const info = getBrowserSessionInfo(browserSessionId);
    if (!info.active || !info.url) throw new Error('No active Browser page is available to save.');
    const text = await browserGetPageText(browserSessionId, { maxChars: 60_000, maxLines: 1000 });
    if (!text || /^ERROR:/i.test(text)) throw new Error(text || 'The current Browser page has no readable text.');
    const result = storeForThread(sessionId).captureBrowserPage({
      threadId: sessionId,
      url: info.url,
      title: info.title,
      text,
      browserSessionId: info.sessionId,
      actor: 'user',
      metadata: { browserTarget: info.browserTarget, originLabel: info.originLabel },
    });
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/api/browser/history', (req, res) => {
  try {
    const requestedSessionId = String(req.query.sessionId || '').trim();
    const store = requestedSessionId
      ? storeForThread(assertSafeStorageId(requestedSessionId, 'session'))
      : getResourceStore();
    const resources = store.listBrowserHistory({
      query: String(req.query.q || '').trim(),
      limit: Math.min(Math.max(Number(req.query.limit || 100) || 100, 1), 500),
    });
    res.json({ success: true, resources });
  } catch (error) {
    sendError(res, error);
  }
});

// Login handoff viewer: the phone polls frames and forwards taps/typing so the
// user can log in themselves. Credentials never pass through the model.
router.get('/api/browser/login-frame', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.query.sessionId || ''), 'session');
    const frame = await browserLoginHandoffFrame(sessionId);
    const maxWidth = Math.min(Math.max(Number(req.query.maxWidth || 1000) || 1000, 320), 1600);
    const jpeg: Buffer = await sharp(Buffer.from(frame.base64, 'base64'))
      .resize({ width: maxWidth, withoutEnlargement: true })
      .jpeg({ quality: 84, chromaSubsampling: '4:4:4' })
      .toBuffer();
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      image: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      viewportWidth: frame.viewportWidth,
      viewportHeight: frame.viewportHeight,
      url: frame.url,
      title: frame.title,
    });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error || 'No browser frame.') });
  }
});

router.post('/api/browser/login-view', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.body?.sessionId || ''), 'session');
    const mode = String(req.body?.mode || 'phone') === 'off' ? 'off' : 'phone';
    const result = await browserLoginHandoffView(sessionId, mode, Number(req.body?.width), Number(req.body?.height));
    res.json({ success: true, ...result, chromePaired: browserLoginChromePaired() });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error) });
  }
});

router.get('/api/browser/login-state', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.query.sessionId || ''), 'session');
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...(await browserLoginHandoffState(sessionId)) });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error) });
  }
});

router.post('/api/browser/login-nav', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.body?.sessionId || ''), 'session');
    const action = String(req.body?.action || '');
    if (!['back', 'forward', 'reload'].includes(action)) { res.status(400).json({ success: false, error: 'Unsupported action.' }); return; }
    console.log(`[login-handoff] nav=${action} session=${sessionId}`);
    await browserLoginHandoffNavigate(sessionId, action as any);
    res.json({ success: true });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error) });
  }
});

router.post('/api/browser/login-import-chrome', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.body?.sessionId || ''), 'session');
    const extra = Array.isArray(req.body?.domains) ? req.body.domains.map(String).slice(0, 10) : [];
    res.json({ success: true, ...(await browserLoginImportFromChrome(sessionId, extra)) });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error) });
  }
});

// "Always use my Chrome sign-ins" grant. Only the UI toggles it; agents may read status.
router.get('/api/browser/chrome-signin-sync', (_req, res) => {
  res.json({ success: true, ...readChromeSigninGrant() });
});

router.post('/api/browser/chrome-signin-sync', (req, res) => {
  try {
    const grant = setChromeSigninGrant(req.body?.enabled === true);
    res.json({ success: true, ...grant });
  } catch (error: any) {
    res.status(500).json({ success: false, error: String(error?.message || error) });
  }
});

// In-app browser: ad/tracker blocking, sites allowed to show ads, and tabs kept
// awake per chat. `live` is the desktop app's current status (null when the app
// is not running); a save is pushed to the app right away.
router.get('/api/browser/inapp-settings', async (_req, res) => {
  res.json({ success: true, settings: readInAppBrowserSettings(), live: await readInHouseBrowserMemory() });
});

router.post('/api/browser/inapp-settings', async (req, res) => {
  try {
    const settings = writeInAppBrowserSettings(req.body || {});
    res.json({ success: true, settings, live: await pushInHouseBrowserPolicy() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: String(error?.message || error) });
  }
});

// In-app browser site permissions (plans/inapp-browser-permissions/PLAN.md):
// waiting requests and remembered answers; the user's answer; forget one.
// Answers are user actions (the bar above the page, Settings, or a card).
router.get('/api/browser/site-permissions', requireGatewayAuth, async (_req, res) => {
  const data = await listSitePermissions();
  res.json({ success: true, running: !!data, pending: data?.pending || [], remembered: data?.remembered || [] });
});

router.post('/api/browser/site-permissions/answer', requireGatewayAuth, async (req, res) => {
  const decision = String(req.body?.decision || '');
  if (!['allow', 'allow-always', 'block'].includes(decision)) {
    res.status(400).json({ success: false, error: 'decision must be allow, allow-always or block.' });
    return;
  }
  try {
    res.json({ success: true, settled: await answerSitePermission(String(req.body?.id || ''), decision as any) });
  } catch (error: any) {
    res.status(409).json({ success: false, error: String(error?.message || error) });
  }
});

router.post('/api/browser/site-permissions/forget', requireGatewayAuth, async (req, res) => {
  try {
    const removed = await forgetSitePermission(String(req.body?.partition || ''), String(req.body?.origin || ''), String(req.body?.kind || ''));
    res.json({ success: true, removed });
  } catch (error: any) {
    res.status(400).json({ success: false, error: String(error?.message || error) });
  }
});

// Read-only Chrome inventory: Google account emails and site cookie counts. No values.
router.get('/api/browser/chrome-accounts', async (_req, res) => {
  res.json({ success: true, ...(await listChromeAccounts(defaultChromeSigninDeps())) });
});

router.post('/api/browser/login-input', async (req, res) => {
  try {
    const sessionId = assertSafeStorageId(String(req.body?.sessionId || ''), 'session');
    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!['click', 'wheel', 'key', 'text'].includes(action)) {
      res.status(400).json({ success: false, error: 'Unsupported input action.' });
      return;
    }
    // Log the action shape only, never typed text (it can be a password).
    if (action !== 'wheel') {
      const detail = action === 'key' ? ` key=${String(req.body?.key || '').slice(0, 20)}` : action === 'text' ? ` chars=${String(req.body?.text || '').length}` : '';
      console.log(`[login-handoff] ${action}${detail} session=${sessionId}`);
    }
    await browserHandleUserInput(sessionId, {
      action,
      x: Number(req.body?.x),
      y: Number(req.body?.y),
      deltaX: Number(req.body?.deltaX || 0),
      deltaY: Number(req.body?.deltaY || 0),
      key: req.body?.key ? String(req.body.key).slice(0, 40) : undefined,
      text: req.body?.text != null ? String(req.body.text).slice(0, 2000) : undefined,
      button: 'left',
    });
    res.json({ success: true });
  } catch (error: any) {
    if (isStorageBoundaryError(error)) { sendError(res, error); return; }
    res.status(409).json({ success: false, error: String(error?.message || error || 'Browser input failed.') });
  }
});

router.use((error: any, _req: Request, res: Response, next: any) => {
  if (!isStorageBoundaryError(error)) {
    next(error);
    return;
  }
  sendError(res, error);
});
