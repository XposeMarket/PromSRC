import { Router } from 'express';
import { publicConnectionValue } from '../../connections/serialize-public';
import { getConnectionRuntime } from '../../connections/runtime';
import { getConfig } from '../../config/config';
import { getExtensionDescriptor } from '../../extensions/registry';
import { bindPluginCredential, hasBoundPluginCredential } from '../../connections/plugin-credential-binding';
import { routeIncomingAccount, runWithConnectorAccounts, removeAccountRecord } from '../../connections/connector-accounts';
import { beginAddAccount, cancelAddAccount, getConnectorAccountsView, makeDefaultConnectorAccount, removeConnectorAccount } from '../../connections/connector-account-service';
import { pluginCredentialState } from '../../security/plugin-credential-state';
import { requireProtectedOwner, secureInputTransportAllowed } from './secure-access.router';
import { PAIRED_PLUGIN_DISCONNECT_ADAPTERS, pluginSetupSurfaceState, requirePluginDisconnect, requirePluginSetup, requirePluginSetupAdapter } from './plugin-setup-access';
// Static: the handoff module now keeps per-attempt state, so it must be one instance (stateful-import guard).
import { openConnectionPhoneHandoff } from '../../connections/oauth-phone-handoff';

export const router = Router();
// N1: the redaction wrapper is scoped to connection routes only (router is mounted at '/').
const CONNECTION_PUBLIC_PREFIXES = ['/api/connections-v2', '/api/connection-attempts', '/api/connection-discovery'];
// The dedicated non-plugin secure-input handoff retains its owned opaque reference.
// All ordinary HTTP responses (including nested metadata and errors) are public.
router.use((req, res, next) => {
  if (CONNECTION_PUBLIC_PREFIXES.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`)) && !req.path.startsWith('/api/connection-secure-input/')) {
    const json = res.json.bind(res);
    res.json = ((value: any) => json(publicConnectionValue(value))) as typeof res.json;
  }
  next();
});

// Protected new refs (connection.credentials.*) are server-side handles only; never serialize them to HTTP clients.
function redactProtectedRef(item: any): any {
  const ref = typeof item?.credentialRef === 'string' ? item.credentialRef.replace(/^vault:/, '') : '';
  if (!ref.startsWith('connection.credentials.')) return item;
  const { credentialRef: _omitted, ...rest } = item;
  return rest;
}

router.get('/api/connection-discovery', (req, res) => {
  const service = String(req.query.service || '').trim();
  if (!service) { res.status(400).json({ success: false, error: 'service is required' }); return; }
  try { res.json({ success: true, discovery: getConnectionRuntime().orchestrator.discover(service) }); }
  catch (error: any) { res.status(500).json({ success: false, error: error?.message || String(error) }); }
});

router.get('/api/connection-attempts', (req, res) => {
  try { res.json({ success: true, attempts: getConnectionRuntime().orchestrator.listAttempts(Number(req.query.limit) || 50).map(redactProtectedRef) }); }
  catch (error: any) { res.status(500).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connection-attempts/start', async (req, res) => {
  try {
    const { serviceId, kind, attemptId } = req.body || {};
    if (typeof serviceId !== 'string' || (kind && !['connector', 'mcp_preset', 'provider', 'integration'].includes(kind))) {
      res.status(400).json({ success: false, error: 'INVALID_CONNECTION_TARGET' }); return;
    }
    const attempt = await getConnectionRuntime().start.start({ serviceId, kind, attemptId });
    res.json({ success: true, attempt });
  } catch (error: any) { res.status(400).json({ success: false, error: error.message }); }
});

router.post('/api/connection-attempts', async (req, res) => {
  try {
    const serviceId = String(req.body?.serviceId || req.body?.service || '').trim();
    if (!serviceId) { res.status(400).json({ success: false, error: 'serviceId is required' }); return; }
    const runtime = getConnectionRuntime();
    const created = runtime.orchestrator.create({
      serviceId, serviceName: req.body?.serviceName,
      requestedCapabilities: Array.isArray(req.body?.requestedCapabilities) ? req.body.requestedCapabilities.map(String) : [],
      readOnly: req.body?.readOnly !== false,
      metadata: req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : undefined,
    });
    const attempt = req.body?.plan === false ? created : await runtime.orchestrator.plan(created.id);
    res.json({ success: true, attempt });
  } catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.get('/api/connection-attempts/:id', (req, res) => {
  const attempt = getConnectionRuntime().orchestrator.getAttempt(req.params.id);
  if (!attempt) { res.status(404).json({ success: false, error: 'Connection attempt not found' }); return; }
  res.json({ success: true, attempt });
});

// A trusted surface may open an empty form. Only the existing protected save/connect routes authorize changes.
router.post('/api/connection-attempts/:id/prepare-input', async (req, res) => {
  if (!secureInputTransportAllowed(req) || !pluginSetupSurfaceState(req).canConfigure) { res.status(403).json({ error: 'OWNER_SURFACE_REQUIRED' }); return; }
  try { res.json({ success: true, attempt: await getConnectionRuntime().orchestrator.prepareInput(req.params.id) }); }
  catch { res.status(400).json({ error: 'PROTECTED_REQUEST_UNAVAILABLE' }); }
});

router.post('/api/connection-attempts/:id/connect', (req, res, next) => {
  const adapter = getConnectionRuntime().orchestrator.getAttempt(req.params.id)?.plan?.strategy.adapter;
  requirePluginSetupAdapter(req, res, next, adapter);
}, async (req, res) => {
  try { res.json({ success: true, attempt: await getConnectionRuntime().orchestrator.connect(req.params.id, { approved: true }) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

// Same paired-device/native-owner boundary as Connect. URL and browser identity are server-derived.
router.post('/api/connection-attempts/:id/oauth-handoff', (req, res, next) => {
  const adapter = getConnectionRuntime().orchestrator.getAttempt(req.params.id)?.plan?.strategy.adapter;
  requirePluginSetupAdapter(req, res, next, adapter);
}, async (req, res) => {
  try {
    // The sign-in window starts when the link is issued. Issue a fresh one as the user begins, not the one from approval time.
    const attempt = await getConnectionRuntime().orchestrator.refreshUserAction(req.params.id);
    // Sign-in finished, or the refresh failed, between the sheet's last poll and this tap: there is nothing to hand off.
    // Answer with the attempt so the sheet shows its real state instead of an error over a stale sign-in button.
    if (attempt.state !== 'awaiting_oauth') { res.set('Cache-Control', 'no-store').json({ success: true, handoff: false, attempt }); return; }
    const handoff = await openConnectionPhoneHandoff(attempt);
    res.set('Cache-Control', 'no-store').json({ success: true, handoff: true, ...handoff, attempt });
  } catch { res.status(409).json({ success: false, error: 'OAUTH_HANDOFF_UNAVAILABLE' }); }
});

router.post('/api/connection-attempts/:id/continue', async (req, res) => {
  try { res.json({ success: true, attempt: await getConnectionRuntime().orchestrator.continue(req.params.id, req.body || {}) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connection-attempts/:id/verify', async (req, res) => {
  try { res.json({ success: true, attempt: await getConnectionRuntime().orchestrator.verify(req.params.id) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connection-attempts/:id/repair', async (req, res) => {
  try { res.json({ success: true, attempt: await getConnectionRuntime().orchestrator.repair(req.params.id) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connection-attempts/:id/cancel', (req, res) => {
  try { res.json({ success: true, attempt: getConnectionRuntime().orchestrator.cancel(req.params.id) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

/** API-plugin hosts/auth fingerprint captured when this card was planned (what the owner was shown). */
function plannedApiPin(attempt: { plan?: { strategy: { configuration?: Record<string, unknown> } } } | undefined): string | undefined {
  const pin = attempt?.plan?.strategy.configuration?.apiPin;
  return typeof pin === 'string' ? pin : undefined;
}

router.get('/api/connection-secure-input/:sessionId', (req, res) => {
  const status = getConnectionRuntime().secureInput.status(req.params.sessionId);
  res.status(status.valid ? 200 : 404).json({ success: status.valid, ...status });
});

router.post('/api/connection-secure-input/:sessionId', (req, res, next) => {
  const runtime = getConnectionRuntime();
  const session = runtime.secureInput.status(req.params.sessionId);
  const adapter = session.attemptId ? runtime.orchestrator.getAttempt(session.attemptId)?.plan?.strategy.adapter : undefined;
  requirePluginSetupAdapter(req, res, next, adapter);
}, async (req, res) => {
  try {
    const runtime = getConnectionRuntime();
    const session = runtime.secureInput.status(req.params.sessionId);
    const attempt = session.attemptId ? runtime.orchestrator.getAttempt(session.attemptId) : undefined;
    const adapter = attempt?.plan?.strategy.adapter;
    const bindable = ['api-key', 'setup-token'].includes(adapter || '');
    const descriptor = session.serviceId ? getExtensionDescriptor(session.serviceId) : undefined;
    const manifestKey = descriptor?.setup?.authType === 'api_key' && descriptor.setup.fields?.length && attempt?.plan?.strategy.id === `${descriptor.id}-manifest-key`;
    if (bindable && !manifestKey && !descriptor?.connection?.strategies?.some(strategy => strategy.id === attempt?.plan?.strategy.id && ['api-key', 'setup-token'].includes(strategy.adapter))) {
      res.status(400).json({ success: false, error: 'UNSUPPORTED_PLUGIN' }); return;
    }
    const result = runtime.secureInput.submit(req.params.sessionId, req.body?.values || {});
    if (!bindable) {
      // Non-bindable consumers (e.g. openai-compatible probe) keep the opaque ref for their own continue step.
      res.json({ success: true, credentialRef: result.credentialRef, fieldsReceived: result.fieldsReceived });
      return;
    }
    // Protected plugin path: bind, then finish continuation server-side. Never return the ref.
    // Add-account mode: a second credential binds to its own account slot and never replaces
    // the default connection record or its credential.
    {
      const configDir = getConfig().getConfigDir();
      const serviceId = session.serviceId!;
      const addSlug = routeIncomingAccount(configDir, serviceId, 'credential', {},
        () => hasBoundPluginCredential(configDir, serviceId) && !pluginCredentialState(configDir, serviceId).stopped ? { accountId: '__default__' } : null);
      if (addSlug) {
        try { runWithConnectorAccounts([serviceId], addSlug, () => bindPluginCredential(configDir, serviceId, result.credentialRef, session.attemptId!, plannedApiPin(attempt))); }
        catch {
          removeAccountRecord(configDir, serviceId, addSlug);
          try { runtime.secureInput.clearReference(result.credentialRef, serviceId, session.attemptId!); } catch { /* reported below */ }
          res.status(400).json({ success: false, error: 'CREDENTIAL_BINDING_FAILED' }); return;
        }
        try { runtime.orchestrator.cancel(session.attemptId!); } catch { /* attempt bookkeeping only */ }
        const added = getConnectorAccountsView(serviceId).accounts.find((a) => a.slug === addSlug);
        res.json({ success: true, status: 'STORED', account: added ? { slug: added.slug, label: added.label } : { slug: addSlug }, fieldsReceived: result.fieldsReceived });
        return;
      }
    }
    let stored: { prior: any; connectionId: string } | undefined;
    try {
      stored = runtime.orchestrator.recordStoredCredential(session.attemptId!, result.credentialRef);
      bindPluginCredential(getConfig().getConfigDir(), session.serviceId!, result.credentialRef, session.attemptId!, plannedApiPin(attempt));
    } catch {
      // N4: correct the pending record first (restore the prior record or remove the one this request created).
      // The previous vault key/binding is never touched here.
      try { if (stored) runtime.orchestrator.revertStoredCredential(session.attemptId!, stored); } catch {
        res.status(503).json({ success: false, error: 'CREDENTIAL_CLEANUP_REQUIRED' }); return;
      }
      // Bind failed: remove the value we just wrote so no orphan secret remains.
      try { runtime.secureInput.clearReference(result.credentialRef, session.serviceId!, session.attemptId!); } catch {
        res.status(503).json({ success: false, error: 'CREDENTIAL_CLEANUP_REQUIRED' }); return;
      }
      res.status(400).json({ success: false, error: 'CREDENTIAL_BINDING_FAILED' }); return;
    }
    try {
      await runtime.orchestrator.continue(session.attemptId!, { credentialRef: result.credentialRef });
    } catch {
      // Stored and bound, but continuation failed: honest pending status; do not ask the user to re-enter the key.
      res.status(202).json({ success: true, status: 'STORED_CONNECTION_PENDING', fieldsReceived: result.fieldsReceived }); return;
    }
    res.json({ success: true, status: 'STORED', fieldsReceived: result.fieldsReceived });
  } catch { res.status(400).json({ success: false, error: 'SECURE_INPUT_INVALID' }); }
});

// ── Multi-account plugins ────────────────────────────────────────────────────
// Metadata only (labels/emails/usernames). Never returns credentials.
router.get('/api/connector-accounts/:id', (req, res) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, ...getConnectorAccountsView(req.params.id) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

// Arming add mode only routes the NEXT completed sign-in/credential to a new account slot.
// Same guard as plugin credential setup: paired device (revalidated) or exact-request desktop consent.
router.post('/api/connector-accounts/:id/add', (req, res, next) => requirePluginSetup(req, res, next), (req, res) => {
  try { res.json({ success: true, ...beginAddAccount(req.params.id, { label: req.body?.label, hint: req.body?.hint }) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connector-accounts/:id/cancel-add', (req, res, next) => requirePluginSetup(req, res, next), (req, res) => {
  try { cancelAddAccount(req.params.id); res.json({ success: true }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connector-accounts/:id/:slug/default', (req, res, next) => requirePluginDisconnect(req, res, next), (req, res) => {
  try { res.json({ success: true, ...makeDefaultConnectorAccount(req.params.id, req.params.slug) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connector-accounts/:id/:slug/remove', (req, res, next) => requirePluginDisconnect(req, res, next), (req, res) => {
  try { const removed = removeConnectorAccount(req.params.id, req.params.slug); res.json({ success: true, removed: { slug: removed.slug, label: removed.label }, ...getConnectorAccountsView(req.params.id) }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.get('/api/connections-v2', (_req, res) => {
  try { res.json({ success: true, connections: getConnectionRuntime().orchestrator.listConnections().map(redactProtectedRef) }); }
  catch (error: any) { res.status(500).json({ success: false, error: error?.message || String(error) }); }
});

router.get('/api/connections-v2/:id/tools', (req, res) => {
  try {
    const connection = getConnectionRuntime().orchestrator.listConnections().find((item) => item.id === req.params.id);
    if (!connection) { res.status(404).json({ success: false, error: 'Connection not found' }); return; }
    res.json({
      success: true,
      connectionId: connection.id,
      registeredTools: connection.registeredTools,
      availableTools: connection.availableTools ?? connection.registeredTools,
      exposedTools: connection.exposedTools,
      tools: connection.tools || [],
    });
  } catch (error: any) { res.status(500).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connections-v2/:id/tools', (req, res) => {
  try {
    const requested = req.body?.availableTools ?? req.body?.toolNames;
    if (!Array.isArray(requested)) { res.status(400).json({ success: false, error: 'availableTools must be an array' }); return; }
    const result = getConnectionRuntime().orchestrator.setToolAvailability(req.params.id, requested.map(String));
    res.json({
      success: true,
      connection: result.connection,
      rejectedTools: result.rejectedTools,
    });
  } catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});

router.post('/api/connections-v2/:id/disconnect', (req, res, next) => {
  // A paired phone may only tear down local-credential plugins; OAuth revocation, model endpoints etc. need the owner.
  const connection = getConnectionRuntime().orchestrator.listConnections().find(item => item.id === req.params.id);
  requirePluginDisconnect(req, res, next, undefined, !!connection && PAIRED_PLUGIN_DISCONNECT_ADAPTERS.has(connection.adapterId || ''));
}, async (req, res) => {
  try { await getConnectionRuntime().orchestrator.disconnect(req.params.id); res.json({ success: true }); }
  catch (error: any) { res.status(400).json({ success: false, error: error?.message || String(error) }); }
});
