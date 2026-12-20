import { Router } from 'express';
import { frameCuaPoint, clearCuaPoint } from '../cua-pointer';
import { createHash, randomUUID } from 'crypto';
import { liveCursor, clearLivePoint } from '../browser/task-live-cursor';
import { secureInputTransportAllowed } from './secure-access.router';
import { deviceHasOwnerProvenance } from '../pairing/pairing-owner-provenance';
import { verifyDeviceToken } from '../pairing/pairing-store';
import { getPrometheusQuestionQueue } from '../prometheus-questions';
import { ownerConsentActive } from '../../security/secure-access-consent';
import { hasActivePrivateEntry } from '../../connections/runtime';
import { hasPreparedPrivateLogin } from '../../security/secure-access-runtime';
import { getInHouseSession, callInHouseBrowser } from '../browser/inhouse';
import { getPlatformDesktopBackend } from '../desktop-platform';
import { captureTaskDesktop } from '../task-live-desktop-capture';
import { getWin32DesktopHelperClient } from '../desktop-platform-win32-helper';
import { loadSharp } from '../../image-generation/sharp-loader';
import {
  taskLiveViews,
  type LiveRun,
  type LiveSurface,
} from '../task-live-view';

type Bounds = { left: number; top: number; width: number; height: number };
type Frame = {
  id: string;
  at: number;
  surface: LiveSurface;
  bounds: Bounds;
  target: string;
  digest?: string;
};
type Input =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { kind: 'text'; text: string };
class LiveReason extends Error {}
class FrameChanged extends LiveReason {}
const unavailable = (): never => { throw new LiveReason('Screen unavailable. Check that the window is still open.'); };
const changed = (): never => { throw new FrameChanged('The screen changed. Wait for the new picture before tapping.'); };
const sameTarget = (a: Frame, b: Frame) => a.surface === b.surface && a.target === b.target &&
  a.bounds.left === b.bounds.left && a.bounds.top === b.bounds.top && a.bounds.width === b.bounds.width && a.bounds.height === b.bounds.height;
async function browserTarget(sid: string) {
  if (!getInHouseSession(sid)) return unavailable();
  const b = await callInHouseBrowser('state', { sessionId: sid });
  if (b.sessionId !== sid || !b.activeTabId || !/^https?:\/\//i.test(b.url))
    return unavailable();
  return b.activeTabId + '|' + b.url;
}
async function grab(r: LiveRun, surface: LiveSurface) {
  if (surface === 'browser') {
    const target = await browserTarget(r.sid);
    const shot = await callInHouseBrowser('screenshot', { sessionId: r.sid });
    if (target !== (await browserTarget(r.sid))) return unavailable();
    return {
      bytes: Buffer.from(shot.base64, 'base64'),
      motionTarget: shot.cueDoc ? target+'|'+shot.cueDoc : undefined,
      target,
      bounds: {
        left: 0,
        top: 0,
        width: +shot.viewportWidth || +shot.width,
        height: +shot.viewportHeight || +shot.height,
      },
    };
  }
  const backend = getPlatformDesktopBackend();
  const helper =
    process.platform === 'win32' ? getWin32DesktopHelperClient() : null;
  return captureTaskDesktop(backend, helper);
}
async function deliver(sid: string, f: Frame, input: Input, valid: () => void) {
  if (f.surface === 'browser') {
    if ((await browserTarget(sid)) !== f.target) return unavailable();
    const tabId = f.target.slice(0, f.target.indexOf('|'));
    valid();
    await callInHouseBrowser(
      'input',
      input.kind === 'click'
        ? {
            sessionId: sid,
            tabId,
            action: 'click',
            x: input.x,
            y: input.y,
            button: 'left',
          }
        : input.kind === 'scroll' ? { sessionId: sid, tabId, action: 'wheel', x: input.x, y: input.y, deltaX: input.dx, deltaY: input.dy }
        : { sessionId: sid, tabId, action: 'text', text: input.text },
    );
    return;
  }
  const backend = getPlatformDesktopBackend(),
    ctx = await backend.gatherContext(),
    d = ctx.virtualScreen,
    b = f.bounds;
  if (
    String(ctx.activeWindow?.handle) !== f.target ||
    d.width !== b.width ||
    d.height !== b.height ||
    d.left !== b.left ||
    d.top !== b.top
  )
    return unavailable();
  valid();
  if (input.kind === 'text') await backend.typeText(input.text);
  else {
    await backend.movePointer(input.x, input.y);
    valid();
    if (input.kind === 'scroll') {
      // Native wheel: vertical positive is up, horizontal positive is right.
      await backend.scroll(input.dx, -input.dy);
    } else await backend.click('left', 1, []);
  }
}
type LiveAccess = { device: string; covers: (surface: LiveSurface) => boolean };
const liveSurfaces: readonly LiveSurface[] = ['browser', 'desktop'];
export function resolveTaskLiveAccess(token: string): LiveAccess | undefined {
  const pair = verifyDeviceToken(token);
  if (!pair) return;
  // The same pairing covers both surfaces when the PC included whole-display access.
  return { device: pair.id, covers: surface => surface === 'browser' ||
    (surface === 'desktop' && (pair.desktopLive === true || deviceHasOwnerProvenance(token))) };
}
function available(r: LiveRun, access: LiveAccess, surface: unknown): surface is LiveSurface {
  return ((surface === 'browser' && r.seen.has('browser')) || surface === 'desktop') && access.covers(surface);
}
const live = {
  views: taskLiveViews,
  grab,
  deliver,
  access: resolveTaskLiveAccess,
  privateNow: () =>
    ownerConsentActive() ||
    hasActivePrivateEntry() ||
    hasPreparedPrivateLogin() ||
    getPrometheusQuestionQueue()
      .listPending()
      .some((q) => !!q.loginHandoff),
};
export function createTaskLiveRouter(deps = live) {
  const router = Router(),
    // Keep only short-lived metadata, never the image. Takeover pauses the agent;
    // actual input still requires the latest, single-use frame.
    frames = new WeakMap<LiveRun, Frame[]>(),
    busy = new WeakSet<LiveRun>(), generation = new WeakMap<LiveRun, number>();
  const invalidate = (r: LiveRun) => { frames.delete(r); generation.set(r,(generation.get(r) || 0) + 1); };
  router.post('/:action', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (
      !secureInputTransportAllowed(req) ||
      req.get('sec-fetch-site') === 'cross-site'
    ) {
      res.sendStatus(403);
      return;
    }
    const token = req.get('x-pairing-token') || '',
      grant = deps.access(token);
    if (!grant) {
      res.status(403).json({ error: 'Use the paired phone that started this task.' });
      return;
    }
    const b = req.body || {},
      sid = String(b.sessionId || ''),
      action = req.params.action;
    const r = deps.views.get(sid, grant.device);
    if (action === 'state') {
      const surfaces = r ? liveSurfaces.filter(s => available(r, grant, s)) : [];
      res.json(
        r && surfaces.length
          ? {
              active: true,
              run: r.id,
              surface: surfaces.includes(r.surface) ? r.surface : surfaces[0],
              surfaces,
              held: r.held,
            }
          : r?.seen.has('desktop') ? { active: false, reason: 'desktop_not_enabled' } : { active: false },
      );
      return;
    }
    if (!r || r.id !== b.run) {
      res.status(409).json({ error: 'Task ended.' });
      return;
    }
    const surface = b.surface as LiveSurface;
    const valid = () => {
      const current = deps.access(token);
      if (!current || current.device !== grant.device || deps.views.get(sid, current.device) !== r)
        throw new LiveReason('This phone no longer has access to this task.');
      if (deps.privateNow()) throw new LiveReason('Live View is paused during private entry or approval.');
      if (!available(r, current, surface)) {
        if (surface === 'desktop') throw new LiveReason('This phone is paired, but Desktop Live View is not enabled for it.');
        unavailable();
      }
    };
    try {
      if (action === 'release') {
        deps.views.release(r);
        invalidate(r);
        res.json({ ok: true });
        return;
      }
      valid();
      if (action === 'frame') {
        if (busy.has(r)) unavailable();
        busy.add(r);
        const gen = generation.get(r);
        try {
          const cap = await deps.grab(r, surface);
          const jpeg = await (loadSharp() as any)(cap.bytes)
            .resize({
              width: r.held || b.expanded === true ? 1440 : 480,
              withoutEnlargement: true,
            })
            .jpeg({ quality: 76 })
            .toBuffer();
          valid();
          if (generation.get(r) !== gen) changed();
          const f: Frame = {
            id: randomUUID(),
            digest: r.held || b.reuseImage === true ? createHash('sha256').update(jpeg).digest('hex') : undefined,
            surface,
            at: Date.now(),
            bounds: cap.bounds,
            target: cap.target,
          };
          const recent = (frames.get(r) || []).filter(x => sameTarget(x, f) && f.at - x.at <= 5500);
          const previous = recent[recent.length - 1];
          // While controlling a still screen, don't invalidate input just because we polled it again.
          const identical = !!previous && !!f.digest && previous.digest === f.digest;
          if (r.held && identical) f.id = previous.id;
          const reuse = b.reuseImage === true && identical && previous.id === b.frame;
          frames.set(r, [...recent.filter(x => x.id !== f.id).slice(-7), f]);
          res.json({
            id: f.id,
            motion: frameCuaPoint(r,surface,cap.motionTarget || f.target,f.bounds),
            cursor: surface === 'browser' && !cap.motionTarget ? liveCursor(r, f.target, f.bounds) : null,
            ...(reuse ? { unchanged: true } : { image: 'data:image/jpeg;base64,' + jpeg.toString('base64') }),
          });
          return;
        } finally {
          busy.delete(r);
        }
      }
      const recent = frames.get(r) || [];
      const f = action === 'take' ? recent.find(x => x.id === b.frame) : recent[recent.length - 1];
      if (!f || f.surface !== surface || b.frame !== f.id || Date.now() - f.at > 5500) return changed();
      if (action === 'take') {
        try {
          await deps.views.takeWhenIdle(r, () => {
            valid();
            if (res.destroyed || Date.now() - f.at > 5500 || !frames.get(r)?.some(x => x.id === f.id)) changed();
          });
        } catch (cause) {
          if (cause instanceof LiveReason) throw cause;
          throw new LiveReason(cause instanceof Error && cause.message === 'Another handoff is active.' ? 'Another handoff is active. Wait for handback.' : 'Prom is still finishing an action. Tap Take over again when it finishes.');
        }
        res.json({ ok: true });
        return;
      }
      if (action !== 'input') {
        res.sendStatus(404);
        return;
      }
      let input: Input;
      if (
        (b.kind === 'click' || b.kind === 'scroll') &&
        [b.x, b.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
      ) {
        const { left, top, width, height } = f.bounds;
        const point = { x: left + Math.round(b.x * (width - 1)), y: top + Math.round(b.y * (height - 1)) };
        if (b.kind === 'click') input = {kind: 'click', ...point};
        else {
          if (![b.dx,b.dy].every(n=>Number.isFinite(n) && Math.abs(n)<=1) || (!b.dx && !b.dy)) throw new LiveReason('This swipe could not be sent.');
          const pixels = (n:number, dimension:number) => Math.max(-1200,Math.min(1200,Math.round(n*dimension)));
          input = {kind:'scroll', ...point, dx:pixels(b.dx,width), dy:pixels(b.dy,height)};
        }
      } else if (
        b.kind === 'text' &&
        typeof b.text === 'string' &&
        b.text.length > 0 &&
        b.text.length <= 1000
      )
        input = { kind: 'text', text: b.text };
      else throw new LiveReason('This input could not be sent.');
      await deps.views.input(r, async () => {
        valid();
        invalidate(r);
        await deps.deliver(sid, f, input, valid);
      });
      res.json({ ok: true });
    } catch (cause) {
      // Drop prior metadata on private/unavailable captures; never send raw backend errors.
      if (action === 'frame') { frames.delete(r); clearLivePoint(r); clearCuaPoint(r); }
      res.status(409).json({ ...(cause instanceof FrameChanged ? {code:'FRAME_CHANGED'} : {}), error: cause instanceof LiveReason ? cause.message :
        action === 'release' ? 'Wait for your last input to finish before handing back.' :
        action === 'input' ? 'Control or the target changed. Check the latest screen before tapping.' :
        'Could not capture this screen. Live View will retry.' });
    }
  });
  return router;
}
export const taskLiveRouter = createTaskLiveRouter();
