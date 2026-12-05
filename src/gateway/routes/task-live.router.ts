import { Router } from 'express';
import { randomUUID } from 'crypto';
import { frameCuaPoint } from '../cua-pointer';
import { secureInputTransportAllowed } from './secure-access.router';
import { deviceHasOwnerProvenance } from '../pairing/pairing-owner-provenance';
import { verifyDeviceToken } from '../pairing/pairing-store';
import { getPrometheusQuestionQueue } from '../prometheus-questions';
import { ownerConsentActive } from '../../security/secure-access-consent';
import { hasActivePrivateEntry } from '../../connections/runtime';
import { hasPreparedPrivateLogin } from '../../security/secure-access-runtime';
import { getInHouseSession, callInHouseBrowser } from '../browser/inhouse';
import { getPlatformDesktopBackend } from '../desktop-platform';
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
};
type Input =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'text'; text: string };
const unavailable = () => {
  throw Error('Surface unavailable');
};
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
      motionTarget: target+'|'+(shot.cueDoc||''),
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
  const foreground = async () =>
    helper
      ? (await helper.foregroundWindow()).handle
      : (await backend.gatherContext()).activeWindow?.handle;
  const target = String(await foreground());
  const shot = helper
    ? await helper.capture({ kind: 'all' })
    : await backend.capture({ kind: 'all' });
  if (String(await foreground()) !== target) return unavailable();
  return { bytes: shot.png, bounds: shot.bounds, target };
}
async function deliver(sid: string, f: Frame, input: Input, valid: () => void) {
  if (f.surface === 'browser') {
    if ((await browserTarget(sid)) !== f.target) return unavailable();
    valid();
    await callInHouseBrowser(
      'input',
      input.kind === 'click'
        ? {
            sessionId: sid,
            action: 'click',
            x: input.x,
            y: input.y,
            button: 'left',
          }
        : { sessionId: sid, action: 'text', text: input.text },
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
    await backend.click('left', 1, []);
  }
}
const live = {
  views: taskLiveViews,
  grab,
  deliver,
  owner: (token: string) =>
    token && deviceHasOwnerProvenance(token)
      ? verifyDeviceToken(token)?.id
      : undefined,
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
    frames = new WeakMap<LiveRun, Frame>(),
    busy = new WeakSet<LiveRun>();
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
      device = deps.owner(token);
    if (!device) {
      res.status(403).json({ error: 'Use your owner-approved paired phone.' });
      return;
    }
    const b = req.body || {},
      sid = String(b.sessionId || ''),
      action = req.params.action;
    const r = deps.views.get(sid, device);
    if (action === 'state') {
      res.json(
        r
          ? {
              active: true,
              run: r.id,
              surface: r.surface,
              surfaces: [...r.seen],
              held: r.held,
            }
          : { active: false },
      );
      return;
    }
    if (!r || r.id !== b.run) {
      res.status(409).json({ error: 'Task ended.' });
      return;
    }
    const valid = () => {
      if (
        deps.privateNow() ||
        deps.owner(token) !== device ||
        deps.views.get(sid, device) !== r
      )
        unavailable();
    };
    try {
      if (action === 'release') {
        deps.views.release(r);
        frames.delete(r);
        res.json({ ok: true });
        return;
      }
      valid();
      const surface = b.surface as LiveSurface;
      if (!r.seen.has(surface)) unavailable();
      if (action === 'frame') {
        if (busy.has(r)) unavailable();
        busy.add(r);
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
          const f = {
            id: randomUUID(),
            surface,
            at: Date.now(),
            bounds: cap.bounds,
            target: cap.target,
          };
          frames.set(r, f);
          res.json({
            id: f.id,
            motion: frameCuaPoint(r,surface,cap.motionTarget || f.target,f.bounds),
            image: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
          });
          return;
        } finally {
          busy.delete(r);
        }
      }
      const f = frames.get(r);
      if (
        !f ||
        f.surface !== surface ||
        b.frame !== f.id ||
        Date.now() - f.at > 5500
      )
        throw Error();
      if (action === 'take') {
        deps.views.take(r);
        res.json({ ok: true });
        return;
      }
      if (action !== 'input') {
        res.sendStatus(404);
        return;
      }
      let input: Input;
      if (
        b.kind === 'click' &&
        [b.x, b.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
      ) {
        const { left, top, width, height } = f.bounds;
        input = {
          kind: 'click',
          x: left + Math.round(b.x * (width - 1)),
          y: top + Math.round(b.y * (height - 1)),
        };
      } else if (
        b.kind === 'text' &&
        typeof b.text === 'string' &&
        b.text.length > 0 &&
        b.text.length <= 1000
      )
        input = { kind: 'text', text: b.text };
      else throw Error();
      await deps.views.input(r, async () => {
        valid();
        frames.delete(r);
        await deps.deliver(sid, f, input, valid);
      });
      res.json({ ok: true });
    } catch {
      res
        .status(409)
        .json({
          error:
            action === 'take'
              ? 'Wait for the current action, then tap Take over again.'
              : 'Live view unavailable. Wait for a fresh frame.',
        });
    }
  });
  return router;
}
export const taskLiveRouter = createTaskLiveRouter();
