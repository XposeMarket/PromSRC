import { publicConnectionValue } from './serialize-public';
import { randomUUID } from 'crypto';
import { ConnectionAdapterRegistry } from './adapter-registry';
import { ConnectionActivityStore } from './activity-store';
import { ConnectionAttemptStore } from './attempt-store';
import { ConnectionStore } from './connection-store';
import { accountIdentitiesMatch } from './connector-contract';
import { invalidateConnectionToolSurfaceCache } from './tool-surface';
import { CONNECTION_STATE_TRANSITIONS } from './schema';

/** Adapters whose only proof of access is a stored credential; disconnecting them deletes it. */
const CREDENTIAL_ADAPTERS = new Set(['api-key', 'setup-token']);
/** How often an unchanged pending poll refreshes the attempt's updatedAt (its only store write). */
const PENDING_POLL_TOUCH_MS = 60_000;
import type {
  ConnectionAdapterResult, ConnectionAttempt, ConnectionPlan, ConnectionRecord,
  ConnectionDiscoveryResult, ConnectionStrategy, ConnectionVerificationResult,
} from './types';

export interface ConnectionPlanResolver {
  discover?(service: string): ConnectionDiscoveryResult;
  resolve(input: { serviceId: string; requestedCapabilities: string[]; readOnly: boolean; metadata?: Record<string, unknown> }): Promise<ConnectionPlan>;
}

export interface ConnectionOrchestratorOptions {
  attempts: ConnectionAttemptStore;
  connections: ConnectionStore;
  adapters: ConnectionAdapterRegistry;
  activity: ConnectionActivityStore;
  plans: ConnectionPlanResolver;
  validateCredentialReference?: (reference: string, serviceId: string, attemptId: string) => boolean;
  broadcast?: (event: Record<string, unknown>) => void;
}

export class ConnectionOrchestrator {
  private connectInFlight = new Map<string, Promise<ConnectionAttempt>>();
  private continueTail = new Map<string, Promise<void>>();
  constructor(private readonly options: ConnectionOrchestratorOptions) {}

  create(input: { serviceId: string; serviceName?: string; requestedCapabilities?: string[]; readOnly?: boolean; metadata?: Record<string, unknown> }): ConnectionAttempt {
    const discovery = this.options.plans.discover?.(input.metadata?.pluginKind ? `${input.metadata.pluginKind}:${input.serviceId}` : input.serviceId);
    if (discovery?.status === 'ambiguous') throw new Error('AMBIGUOUS_SERVICE: choose a kind-qualified selector from discovery.');
    const canonicalServiceId = discovery?.status === 'resolved' ? discovery.canonicalServiceId! : input.serviceId;
    const requestedCapabilities = input.requestedCapabilities || [];
    const reusable = this.options.attempts.list({ limit: 100 }).find((item) =>
      item.serviceId === canonicalServiceId
      && item.metadata?.pluginKind === discovery?.matches[0]?.pluginKind
      && !['connected', 'failed', 'cancelled'].includes(item.state)
      && !(item.state === 'awaiting_oauth' && Number(item.metadata?.oauthDiscoveryVersion || 0) < 2)
      && item.readOnly === (input.readOnly !== false)
      && JSON.stringify([...item.requestedCapabilities].sort()) === JSON.stringify([...requestedCapabilities].sort()));
    if (reusable) return reusable;
    const match = discovery?.status === 'resolved' ? discovery.matches[0] : undefined;
    const attempt = this.options.attempts.create({ ...input, serviceId: canonicalServiceId, serviceName: input.serviceName || match?.serviceName, pluginId: match?.pluginId, requestedCapabilities, readOnly: input.readOnly !== false, metadata: { ...(input.metadata || {}), pluginKind: match?.pluginKind, originalServiceQuery: input.serviceId } });
    this.record(attempt, 'attempt.created', `Connection requested for ${input.serviceName || input.serviceId}.`);
    return attempt;
  }

  getAttempt(id: string): ConnectionAttempt | undefined { return this.options.attempts.get(id); }
  listAttempts(limit = 50): ConnectionAttempt[] { return this.options.attempts.list({ limit }); }
  listConnections(): ConnectionRecord[] { return this.options.connections.list(); }

  /**
   * Set the complete model-facing tool allowlist for a connection. Read-only
   * tools remain in the automatic grant; write/unknown tools are available to
   * the model only when explicitly included here and still pass through the
   * normal per-call approval policy.
   */
  setToolAvailability(connectionId: string, toolNames: string[]): { connection: ConnectionRecord; rejectedTools: string[] } {
    const connection = this.options.connections.get(connectionId);
    if (!connection) throw new Error(`Unknown connection: ${connectionId}`);
    const registered = new Set(connection.registeredTools.map((tool) => String(tool || '').trim()).filter(Boolean));
    const requested = [...new Set((Array.isArray(toolNames) ? toolNames : [])
      .map((tool) => String(tool || '').trim())
      .filter(Boolean))].sort();
    const availableTools = requested.filter((tool) => registered.has(tool));
    const rejectedTools = requested.filter((tool) => !registered.has(tool));
    const riskByName = new Map((connection.tools || []).map((tool) => [tool.name, tool.risk]));
    const exposedTools = availableTools.filter((tool) => riskByName.get(tool) === 'read-only');
    const updated = this.options.connections.update(connectionId, {
      availableTools,
      exposedTools,
      exposed: exposedTools.length > 0,
    });
    invalidateConnectionToolSurfaceCache();
    this.options.activity.append({
      type: 'connection.updated',
      connectionId,
      serviceId: updated.serviceId,
      pluginId: updated.pluginId,
      message: `Updated tool availability for ${updated.serviceName || updated.serviceId}: ${availableTools.length}/${updated.registeredTools.length} enabled.`,
      details: { availableTools, exposedTools, rejectedTools },
    });
    this.emit({ type: 'connection_updated', connection: updated });
    return { connection: updated, rejectedTools };
  }

  discover(service: string): ConnectionDiscoveryResult {
    return this.options.plans.discover?.(service) || { status: 'research_required', query: service, matches: [], nextAction: 'research_official_sources' };
  }

  async plan(id: string): Promise<ConnectionAttempt> {
    let attempt = this.requireAttempt(id);
    if (attempt.plan || ['cancelled', 'connected', 'failed'].includes(attempt.state)) return attempt;
    attempt = this.transition(attempt, 'discovering', 'Discovering trusted connection options.');
    try {
      const discovery = this.options.plans.discover?.(attempt.metadata?.pluginKind ? `${attempt.metadata.pluginKind}:${attempt.serviceId}` : attempt.serviceId);
      if (discovery?.status === 'research_required' && attempt.metadata?.officialSource !== true) {
        return this.transition(this.options.attempts.update(id, { metadata: { ...(attempt.metadata || {}), discovery } }), 'research_required', 'No installed match was found. Research official sources before proposing a connection definition. For an API-key REST service, create it from its official API docs with plugin_ops(action:"create_api") (no code), then connect again.');
      }
      if (discovery?.status === 'ambiguous') {
        return this.transition(this.options.attempts.update(id, { metadata: { ...(attempt.metadata || {}), discovery } }), 'research_required', 'Multiple connection plugins match. Select one before continuing.');
      }
      const plan = await this.options.plans.resolve({ serviceId: attempt.serviceId, requestedCapabilities: attempt.requestedCapabilities, readOnly: attempt.readOnly !== false, metadata: attempt.metadata });
      if (plan.serviceId !== attempt.serviceId) throw new Error('SERVICE_IDENTITY_MISMATCH');
      attempt = this.options.attempts.update(id, { serviceId: plan.serviceId, serviceName: plan.serviceName, plan, pluginId: plan.pluginId, selectedStrategy: plan.strategy.id, state: 'planning', error: undefined });
      return this.transition(attempt, 'awaiting_approval', plan.summary);
    } catch (error: any) {
      return this.fail(attempt, 'DISCOVERY_FAILED', String(error?.message || error), true);
    }
  }

  /** Prepare a form, never launch OAuth, install a plugin, or grant consent. */
  async prepareInput(id: string): Promise<ConnectionAttempt> {
    const attempt = this.requireAttempt(id);
    if (attempt.state !== 'awaiting_approval' || !attempt.plan) return attempt;
    if (!['api-key', 'setup-token', 'connector-oauth'].includes(attempt.plan.strategy.adapter)) return attempt;
    const adapter = this.options.adapters.resolve(attempt.plan.strategy);
    if (!adapter.prepare) return attempt;
    const result = await adapter.prepare(this.context(attempt));
    // No adapter can use this route to register or authenticate a connection.
    if (result.state !== 'awaiting_secure_input' || result.connection) return attempt;
    return this.applyResult(attempt, { ...result, configuration: { ...result.configuration, inputPreparedOnly: true } }, adapter.id);
  }

  /** Called only after an owner-authorized native app credential save. */
  confirmPreparedInputSaved(id: string): void {
    const attempt = this.requireAttempt(id);
    if (attempt.state !== 'awaiting_secure_input' || !attempt.metadata?.inputPreparedOnly) return;
    this.options.attempts.update(id, { metadata: { ...attempt.metadata, inputPreparedOnly: false } });
  }

  connect(id: string, input?: Record<string, unknown>): Promise<ConnectionAttempt> {
    const pending = this.connectInFlight.get(id); if (pending) return pending;
    const task = this.connectOnce(id, input).finally(() => this.connectInFlight.delete(id));
    this.connectInFlight.set(id, task); return task;
  }

  private async connectOnce(id: string, input?: Record<string, unknown>): Promise<ConnectionAttempt> {
    let attempt = this.requireAttempt(id);
    if (['cancelled', 'connected', 'failed'].includes(attempt.state)) return attempt;
    if (!attempt.plan) attempt = await this.plan(id);
    if (!attempt.plan || attempt.state === 'failed') return attempt;
    if (attempt.state === 'awaiting_approval' && input?.approved !== true) return attempt;
    if (attempt.state.startsWith('awaiting_') && attempt.state !== 'awaiting_approval') {
      if (attempt.state !== 'awaiting_secure_input' || !attempt.metadata?.inputPreparedOnly || input?.approved !== true) return attempt;
      attempt = this.options.attempts.update(id, { metadata: { ...attempt.metadata, inputPreparedOnly: false } });
    }
    const adapter = this.options.adapters.resolve(attempt.plan!.strategy);
    this.options.attempts.addProgress(attempt.id, { state: attempt.state, message: `Using ${adapter.displayName}.` });
    try {
      const result = await adapter.connect(this.context(attempt, input));
      return this.applyResult(attempt, result, adapter.id);
    } catch (error: any) {
      return this.fail(attempt, 'CONNECTION_FAILED', String(error?.message || error), true);
    }
  }

  /**
   * Continuations for one attempt run one at a time, each against the stored result of the one before.
   * Setup sheets poll every ~2 seconds and an agent check can land mid-poll; an overlapping continuation
   * that read adapter state while another was replacing it (e.g. restarting a sign-in flow) failed the attempt.
   */
  continue(id: string, input?: Record<string, unknown>): Promise<ConnectionAttempt> { return this.enqueue(id, () => this.continueOnce(id, input)); }

  /**
   * Re-issue the pending user action right before the user starts it. A sign-in link's time window begins when the
   * link is issued, which used to be at approval: a phone sign-in started minutes later ran out mid-login.
   * Queued with continuations because it replaces adapter state. Adapters without the hook keep their action.
   */
  refreshUserAction(id: string): Promise<ConnectionAttempt> { return this.enqueue(id, () => this.refreshOnce(id)); }

  private async refreshOnce(id: string): Promise<ConnectionAttempt> {
    const attempt = this.requireAttempt(id);
    // Refresh is not consent and not recovery: only an approved attempt already waiting on its user action qualifies.
    if (!attempt.plan || !attempt.requiredUserAction || attempt.state === 'awaiting_approval' || !attempt.state.startsWith('awaiting_')) return attempt;
    const adapter = this.options.adapters.resolve(attempt.plan.strategy);
    if (!adapter.refreshUserAction) return attempt;
    try { return this.applyResult(attempt, await adapter.refreshUserAction(this.context(attempt)), adapter.id); }
    catch (error: any) { return this.fail(attempt, 'CONNECTION_CONTINUE_FAILED', String(error?.message || error), true); }
  }

  private enqueue(id: string, run: () => Promise<ConnectionAttempt>): Promise<ConnectionAttempt> {
    const prior = this.continueTail.get(id) ?? Promise.resolve();
    const task = prior.then(run);
    const tail = task.then(() => undefined, () => undefined);
    this.continueTail.set(id, tail);
    void tail.then(() => { if (this.continueTail.get(id) === tail) this.continueTail.delete(id); });
    return task;
  }

  private async continueOnce(id: string, input?: Record<string, unknown>): Promise<ConnectionAttempt> {
    const attempt = this.requireAttempt(id);
    // Continue is progress, not consent. Only the owner-gated connect route approves.
    if (['awaiting_approval', 'cancelled', 'connected', 'failed'].includes(attempt.state)) return attempt;
    if (!attempt.plan) throw new Error(`Connection attempt ${id} has no plan.`);
    if (attempt.metadata?.inputPreparedOnly && attempt.plan.strategy.adapter === 'connector-oauth') return attempt;
    const adapter = this.options.adapters.resolve(attempt.plan.strategy);
    if (!adapter.continue) return attempt;
    try { return this.applyResult(attempt, await adapter.continue(this.context(attempt, input), input), adapter.id); }
    catch (error: any) { return this.fail(attempt, 'CONNECTION_CONTINUE_FAILED', String(error?.message || error), true); }
  }

  async verify(id: string): Promise<ConnectionAttempt> {
    let attempt = this.requireAttempt(id);
    if (attempt.state === 'cancelled' || attempt.state === 'awaiting_approval') return attempt;
    // The OAuth callback completes out-of-band (loopback listener), so the
    // attempt is still awaiting_oauth until something calls continue(). Verify
    // used to fail with NO_CONNECTION even though tokens were already stored
    // (2026-09-25, Google Drive). Finish the pending step first.
    // Attempts already failed by the old verify (NO_CONNECTION) are recovered the same way.
    const staleNoConnection = attempt.state === 'failed' && ['NO_CONNECTION', 'CONNECTION_CONTINUE_FAILED'].includes(String(attempt.error?.code || ''));
    if (!attempt.connectionId && attempt.plan && (attempt.state === 'awaiting_oauth' || attempt.state === 'registering' || staleNoConnection)) {
      if (staleNoConnection) {
        // failed -> registering is not a legal edge; reopen via planning ->
        // awaiting_oauth (both allowed) so continue() can register the tokens.
        attempt = this.options.attempts.update(id, { state: 'planning', error: undefined });
        attempt = this.options.attempts.update(id, { state: 'awaiting_oauth' });
      }
      attempt = await this.continue(id);
      if (!attempt.connectionId) return attempt;
    }
    if (!attempt.connectionId || !attempt.plan) return this.fail(attempt, 'NO_CONNECTION', 'No registered connection is available to verify.', false);
    const connection = this.options.connections.get(attempt.connectionId);
    if (!connection) return this.fail(attempt, 'NO_CONNECTION', 'The connection record no longer exists.', false);
    const adapter = this.options.adapters.resolve(attempt.plan.strategy);
    attempt = this.transition(attempt, 'verifying', 'Verifying authentication, registration, exposure, and safe-read behavior.');
    const checks: ConnectionVerificationResult[] = adapter.verify
      ? await adapter.verify(this.context(attempt), connection)
      : [{ id: randomUUID(), check: 'adapter', passed: connection.authenticated && connection.registered, message: 'Adapter state verification.', verifiedAt: new Date().toISOString() }];
    if (this.requireAttempt(id).state === 'cancelled') return this.requireAttempt(id);
    const passed = checks.length > 0 && checks.every((check) => check.passed);
    const verifiedAt = new Date().toISOString();
    this.options.connections.update(connection.id, { verified: passed, health: passed ? 'healthy' : 'degraded', verification: checks, lastVerifiedAt: verifiedAt, lastHealthCheckAt: verifiedAt });
    return this.transition(attempt, passed ? 'connected' : 'degraded', passed ? 'Connection verified and ready.' : 'Connection is available but verification is incomplete.');
  }

  async repair(id: string): Promise<ConnectionAttempt> {
    const attempt = this.requireAttempt(id);
    if (['awaiting_approval', 'cancelled', 'failed'].includes(attempt.state)) return attempt;
    if (!attempt.plan || !attempt.connectionId) return this.fail(attempt, 'NO_CONNECTION', 'No connection is available to repair.', false);
    const connection = this.options.connections.get(attempt.connectionId);
    if (!connection) return this.fail(attempt, 'NO_CONNECTION', 'The connection record no longer exists.', false);
    const adapter = this.options.adapters.resolve(attempt.plan.strategy);
    if (!adapter.repair) return this.fail(attempt, 'REPAIR_UNSUPPORTED', `${adapter.displayName} does not provide an automated repair flow.`, false);
    try { return this.applyResult(attempt, await adapter.repair(this.context(attempt), connection), adapter.id); }
    catch (error: any) { return this.fail(attempt, 'REPAIR_FAILED', String(error?.message || error), true); }
  }

  /** Close an unfinished attempt from any state: cancel where allowed, otherwise fail it. */
  abandon(id: string, reason = 'Abandoned stale setup attempt.'): ConnectionAttempt {
    const attempt = this.requireAttempt(id);
    if (['cancelled', 'connected', 'failed'].includes(attempt.state)) return attempt;
    if (CONNECTION_STATE_TRANSITIONS[attempt.state]?.includes('cancelled')) return this.cancel(id);
    this.fail(attempt, 'ABANDONED', reason, true);
    return this.requireAttempt(id);
  }

  cancel(id: string): ConnectionAttempt {
    const attempt = this.requireAttempt(id);
    if (['cancelled', 'connected', 'failed'].includes(attempt.state)) return attempt;
    const cancelled = this.transition(attempt, 'cancelled', 'Connection attempt cancelled.');
    if (attempt.plan) { const adapter = this.options.adapters.resolve(attempt.plan.strategy); try { void Promise.resolve(adapter.cancel?.(this.context(attempt))).catch(() => this.options.attempts.addProgress(id, { state: 'cancelled', message: 'Cancellation cleanup failed; the attempt remains cancelled.' })); } catch { /* terminal state is retained */ } }
    return cancelled;
  }

  async disconnect(connectionId: string): Promise<void> {
    const connection = this.options.connections.get(connectionId);
    if (!connection) throw new Error(`Unknown connection: ${connectionId}`);
    const candidates = this.options.attempts.list({ serviceId: connection.serviceId }).filter((item) => item.connectionId === connectionId && item.plan);
    // Use the attempt that owns the persisted reference, not whichever attempt happens to be first.
    const attempt = candidates.find((item) => Boolean(connection.credentialRef) && this.options.validateCredentialReference?.(connection.credentialRef as string, item.serviceId, item.id) === true) ?? candidates[0];
    if (attempt?.plan) {
      try {
        const adapter = this.options.adapters.resolve(attempt.plan.strategy);
        await adapter.disconnect?.(this.context(attempt), connection);
      } catch (error: any) {
        // Cleanup failure must never leave the connection enabled; the vault entry can be retried.
        console.warn(`[connections] disconnect cleanup failed for ${connectionId}:`, error?.message || error);
      }
    }
    // Credential-backed plugins (API key / setup token) return to a fresh "not set up" state:
    // the stored key is gone, so the record must not keep claiming it is configured or point at
    // the deleted reference. Registered tools stay so reconnecting only asks for credentials again.
    const credentialBacked = CREDENTIAL_ADAPTERS.has(connection.adapterId || attempt?.plan?.strategy.adapter || '');
    this.options.connections.update(connectionId, {
      enabled: false, authenticated: false, exposed: false, exposedTools: [], availableTools: [], authState: 'none', health: 'unavailable',
      ...(credentialBacked ? { configured: false, verified: false, credentialRef: undefined } : {}),
    });
    // Close every setup attempt still bound to this connection. A stale attempt stuck in
    // 'registering' (never verified) was being resumed by Connect after a disconnect and
    // showed "Saved. Setup is complete" instead of asking for credentials (Raul, 2026-11-12).
    for (const stale of this.options.attempts.list({ serviceId: connection.serviceId })) {
      if (stale.connectionId !== connectionId || stale.state === 'cancelled' || stale.state === 'failed') continue;
      if (CONNECTION_STATE_TRANSITIONS[stale.state]?.includes('cancelled')) this.transition(stale, 'cancelled', 'Closed because the connection was disconnected.');
      else this.fail(stale, 'DISCONNECTED', 'Closed because the connection was disconnected.', true);
    }
    invalidateConnectionToolSurfaceCache();
    this.options.activity.append({ type: 'connection.disconnected', connectionId, serviceId: connection.serviceId, pluginId: connection.pluginId, message: `Disconnected ${connection.serviceName || connection.serviceId}.` });
    this.emit({ type: 'connection_updated', connection: this.options.connections.get(connectionId) });
  }

  private context(attempt: ConnectionAttempt, input?: Record<string, unknown>) {
    if (attempt.metadata?.pluginKind && input) input = Object.fromEntries(Object.entries(input).filter(([key]) => ['credentialRef', 'approved'].includes(key)));
    if (input?.credentialRef !== undefined && (typeof input.credentialRef !== 'string' || this.options.validateCredentialReference?.(input.credentialRef, attempt.serviceId, attempt.id) !== true)) {
      throw new Error('Credential reference was not issued for this connection attempt. Enter credentials through its secure card.');
    }
    return { attempt, credentialRef: typeof input?.credentialRef === 'string' ? input.credentialRef : undefined, configuration: input, emitProgress: (message: string, details?: Record<string, unknown>) => { this.options.attempts.addProgress(attempt.id, { state: this.requireAttempt(attempt.id).state, message, details }); this.emitAttempt(attempt.id); } };
  }

  private applyResult(attempt: ConnectionAttempt, result: ConnectionAdapterResult, adapterId: string): ConnectionAttempt {
    const current = this.requireAttempt(attempt.id);
    if (current.state === 'cancelled') return current;
    if (result.error) return this.fail(attempt, result.error.code, result.error.message, result.error.retryable !== false);
    let connectionId = attempt.connectionId;
    if (result.connection && attempt.plan) {
      const now = new Date().toISOString();
      const incomingAccount = result.connection.account;
      const existingAccountRecord = this.options.connections.findByService(attempt.serviceId)
        .find((item) => item.enabled && item.account && incomingAccount);
      if (existingAccountRecord && !accountIdentitiesMatch(existingAccountRecord.account, incomingAccount)) {
        return this.fail(attempt, 'ACCOUNT_MISMATCH', 'The provider returned a different account than the existing connection. Disconnect the existing account before connecting another one.', true);
      }
      const record = this.options.connections.upsert({
        pluginId: attempt.plan.pluginId || attempt.pluginId || 'core', serviceId: attempt.serviceId, serviceName: attempt.serviceName,
        strategyId: attempt.plan.strategy.id, adapterId, installed: true, enabled: true, configured: true,
        authenticated: false, registered: false, exposed: false, verified: false, authState: 'pending', health: 'unknown',
        grantedCapabilities: attempt.requestedCapabilities, registeredTools: [], exposedTools: [], createdAt: now,
        ...result.connection,
      } as any);
      connectionId = record.id;
    }
    const state = result.userAction ? (result.state || this.userActionState(result.userAction.type)) : (result.state || 'verifying');
    // A pending poll that stays in the same awaiting_* step reports no new action. Keep the one the user is
    // acting on (sign-in link, device code, login prompt): replacing it with nothing left the setup sheet on
    // "Preparing connection…" with no way forward (mcp-oauth, device-code, browser and CLI login).
    const samePendingStep = state === current.state && state.startsWith('awaiting_');
    const requiredUserAction = result.userAction ?? (samePendingStep ? current.requiredUserAction : undefined);
    // Nothing changed: no progress entry for every 2-second poll. A successful poll is still activity, and
    // ConnectionStartService abandons attempts whose updatedAt is 15+ minutes old, so refresh it at most once a minute.
    if (samePendingStep && !result.connection && !result.configuration && connectionId === current.connectionId
      && JSON.stringify(requiredUserAction ?? null) === JSON.stringify(current.requiredUserAction ?? null)) {
      return Date.now() - Date.parse(current.updatedAt) > PENDING_POLL_TOUCH_MS ? this.options.attempts.update(attempt.id, {}) : current;
    }
    const next = this.options.attempts.update(attempt.id, { state, requiredUserAction, connectionId, metadata: { ...(attempt.metadata || {}), ...(result.configuration || {}) } });
    this.options.attempts.addProgress(next.id, { state, message: result.userAction ? `User action required: ${result.userAction.label}` : 'Connection adapter completed.' });
    this.emitAttempt(next.id);
    return this.requireAttempt(next.id);
  }

  private userActionState(type: string): ConnectionAttempt['state'] {
    if (type === 'oauth') return 'awaiting_oauth';
    if (type === 'secure-input') return 'awaiting_secure_input';
    if (type === 'device-code') return 'awaiting_device_code';
    if (type === 'browser-login') return 'awaiting_browser_login';
    if (type === 'cli-login') return 'awaiting_cli_login';
    if (type === 'external-admin-approval') return 'awaiting_external_admin';
    if (type === 'continue-on-desktop') return 'awaiting_approval';
    return 'awaiting_approval';
  }

  private transition(attempt: ConnectionAttempt, state: ConnectionAttempt['state'], message: string): ConnectionAttempt {
    const preservesAction = state.startsWith('awaiting_');
    const next = this.options.attempts.update(attempt.id, { state, ...(!preservesAction ? { requiredUserAction: undefined } : {}) });
    const updated = this.options.attempts.addProgress(next.id, { state, message });
    this.record(updated, state === 'connected' ? 'attempt.completed' : 'attempt.updated', message);
    return updated;
  }

  private fail(attempt: ConnectionAttempt, code: string, message: string, retryable: boolean): ConnectionAttempt {
    const current = this.requireAttempt(attempt.id);
    if (current.state === 'cancelled') return current;
    const failed = this.options.attempts.update(attempt.id, { state: 'failed', error: { code, message, retryable, phase: attempt.state, occurredAt: new Date().toISOString() } });
    this.record(failed, 'error', message);
    return failed;
  }

  /** Persist a manageable pending record before adapter continuation can fail. Returns the prior record (null when created here) for revert. */
  recordStoredCredential(id: string, credentialRef: string): { prior: ConnectionRecord | null; connectionId: string } {
    const attempt = this.requireAttempt(id);
    if (!attempt.plan || !['api-key', 'setup-token'].includes(attempt.plan.strategy.adapter) || this.options.validateCredentialReference?.(credentialRef, attempt.serviceId, id) !== true) throw new Error('CREDENTIAL_BINDING_MISMATCH');
    const pluginId = attempt.plan.pluginId || attempt.pluginId || 'core';
    const prior = this.options.connections.findByService(attempt.serviceId).find((item) => item.pluginId === pluginId && item.strategyId === attempt.plan!.strategy.id) ?? null;
    const record = this.options.connections.upsert({
      pluginId, serviceId: attempt.serviceId, serviceName: attempt.serviceName,
      strategyId: attempt.plan.strategy.id, adapterId: attempt.plan.strategy.adapter, installed: true, enabled: true,
      configured: true, authenticated: false, registered: false, exposed: false, verified: false,
      authState: 'pending', health: 'unknown', grantedCapabilities: attempt.requestedCapabilities,
      registeredTools: [], exposedTools: [], credentialRef,
    });
    this.options.attempts.update(id, { connectionId: record.id });
    this.emitAttempt(id);
    return { prior, connectionId: record.id };
  }

  /** N4: after a bind failure, restore the prior record exactly, or delete the record this call created.
   *  Never touches vault keys: the old key/binding is left as-is (fail closed via binding checks). */
  revertStoredCredential(id: string, stored: { prior: ConnectionRecord | null; connectionId: string }): void {
    if (stored.prior) {
      const { id: _id, schemaVersion: _schema, createdAt: _created, ...patch } = stored.prior;
      this.options.connections.update(stored.prior.id, patch);
      this.options.attempts.update(id, { connectionId: stored.prior.id });
    } else {
      this.options.connections.delete(stored.connectionId);
      this.options.attempts.update(id, { connectionId: undefined });
    }
    this.emitAttempt(id);
  }

  private requireAttempt(id: string): ConnectionAttempt { const attempt = this.options.attempts.get(id); if (!attempt) throw new Error(`Unknown connection attempt: ${id}`); return attempt; }
  private record(attempt: ConnectionAttempt, type: string, message: string): void { this.options.activity.append({ type, attemptId: attempt.id, connectionId: attempt.connectionId, serviceId: attempt.serviceId, pluginId: attempt.pluginId, message }); this.emitAttempt(attempt.id); }
  private emitAttempt(id: string): void { this.emit({ type: 'connection_attempt_updated', attempt: this.options.attempts.get(id) }); }
  private emit(event: Record<string, unknown>): void { try { this.options.broadcast?.(publicConnectionValue(event)); } catch {} }
}
