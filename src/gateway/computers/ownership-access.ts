import type { RequestHandler } from 'express';
import { protectedPluginStorageAvailable } from '../../security/plugin-credential-state';
import { ownerApprovedRequest, ownerDeviceOk, secureInputTransportAllowed } from '../routes/secure-access.router';
import { getGatewayIdentity } from '../gateway-identity';
import { requestOwnerApproval } from './runtime';

// Only the receiving gateway can be cross-origin. Never relay a cookie or
// authorize an export from a foreign origin. Its own approval card pins the
// exact receiving offer, phone origin and verification key, including on retry.
export const ownershipAccess: RequestHandler = async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const deny = () => { res.status(403).json({ error: 'Use an owner-approved phone on the source gateway and approve the import on the destination.' }); };
  try {
    const proven = () => ownerApprovedRequest(req) || ownerDeviceOk(req);
    if (!proven() || !protectedPluginStorageAvailable()) return deny();
    const action = String(req.params.action);
    const origin = new URL(String(req.headers.origin));
    if (!req.is('application/json') || origin.origin !== req.headers.origin) return deny();
    const local = secureInputTransportAllowed(req);
    if (!local && (origin.protocol !== 'https:' || !['identity','authorize','receive','upload','prepare','activate','discard','status'].includes(action))) return deny();
    const plan = req.body?.plan;
    if (action !== 'identity' && !local && plan?.destination !== getGatewayIdentity().gatewayId) return deny();
    if (action === 'authorize' && plan?.destination === getGatewayIdentity().gatewayId) {
      if (!/^[a-zA-Z0-9_-]{1,200}$/.test(plan.subject) || !/^[a-f0-9]{64}$/.test(plan.digest) || !['chat','project'].includes(plan.kind)) return deny();
      const allowed = await requestOwnerApproval({ type: 'chats', chatId: 'default', title: 'Accept ownership on this computer?',
        summary: `Import a ${plan.kind} from ${origin.origin}. This includes private chat history.`,
        detail: 'Only approve if you started this transfer. Compare the inventory code with your phone.',
        facts: [plan.subject, `Inventory ${plan.digest.slice(0, 12)}`, String(req.body.folder || 'Use this workspace')] }, AbortSignal.timeout(120000));
      if (!allowed || !proven()) return deny();
    }
    req.body.relayOrigin = origin.origin;
    next();
  } catch { deny(); }
};
