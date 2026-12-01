import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { getVault } from '../security/vault';
import { pluginCredentialState, setPluginCredentialState } from '../security/plugin-credential-state';
import { bindingKeyFor, bindingKeyForSlug } from './connector-accounts';
import { apiPluginPin } from '../extensions/api-plugin/api-spec';
/** `pin` (API plugins only): fingerprint of the hosts/auth style the owner approved when saving. */
type Binding = { reference: string; attemptId: string; pin?: string };

/** Current API-plugin pin for a service, from its installed manifest (undefined for other plugins). */
function currentApiPluginPin(serviceId: string): string | undefined {
  // Lazy: the extension registry imports this module's neighbours; keep binding importable on its own.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getExtensionDescriptor } = require('../extensions/registry') as typeof import('../extensions/registry');
    const api = getExtensionDescriptor(serviceId, 'connector')?.api;
    return api ? apiPluginPin(api) : undefined;
  } catch {
    return undefined; // Fail closed: an API plugin bound without a pin refuses requests until re-saved.
  }
}
function read(directory: string): Record<string, Binding> {
  try { return JSON.parse(fs.readFileSync(path.join(directory, 'plugin-credential-bindings.json'), 'utf8')); }
  catch (error: any) { if (error?.code === 'ENOENT') return {}; throw new Error('CREDENTIAL_BINDING_UNAVAILABLE'); }
}
/**
 * `approvedPin` is the API-plugin pin captured when the secure card was planned (the hosts the
 * owner was shown). If the manifest changed since, the save is refused so a key is never bound
 * to destinations the card did not display.
 */
export function bindPluginCredential(directory: string, serviceId: string, reference: string, attemptId: string, approvedPin?: string): void {
  const owners = JSON.parse(fs.readFileSync(path.join(directory, 'connection-credential-owners.json'), 'utf8'));
  if (owners[reference]?.serviceId !== serviceId || owners[reference]?.attemptId !== attemptId) throw new Error('CREDENTIAL_BINDING_MISMATCH');
  const pin = currentApiPluginPin(serviceId);
  if (pin && approvedPin !== pin) throw new Error('CREDENTIAL_BINDING_MISMATCH');
  const bindings = read(directory);
  setPluginCredentialState(directory, serviceId, true, 'replace-start');
  // Extra accounts bind under `<serviceId>::acct::<slug>` (active account scope); default keeps `serviceId`.
  const slot = bindingKeyFor(serviceId);
  const previous = bindings[slot];
  // The secure card named these hosts; the key is only usable while the manifest still matches them.
  bindings[slot] = pin ? { reference, attemptId, pin } : { reference, attemptId };
  const file = path.join(directory, 'plugin-credential-bindings.json');
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(bindings), { mode: 0o600 }); fs.renameSync(temp, file);
  if (previous && previous.reference !== reference) getVault(directory).delete(previous.reference.replace(/^vault:/, ''), 'protected-plugin:replace');
  setPluginCredentialState(directory, serviceId, false, 'stored-not-verified');
}
/** handled=true forbids falling back to stale legacy/env credentials. */
export function resolveBoundPluginCredential(directory: string, serviceId: string, field: string): { handled: boolean; value?: string } {
  try {
    if (pluginCredentialState(directory, serviceId).stopped) return { handled: true };
    const binding = read(directory)[bindingKeyFor(serviceId)];
    // Missing binding file with a generation > 0 means credentials were once stored: fail closed, never fall back to legacy/env.
    if (!binding) return { handled: pluginCredentialState(directory, serviceId).generation > 0 };
    const owners = JSON.parse(fs.readFileSync(path.join(directory, 'connection-credential-owners.json'), 'utf8'));
    if (owners[binding.reference]?.serviceId !== serviceId || owners[binding.reference]?.attemptId !== binding.attemptId) return { handled: true };
    const raw = getVault(directory).get(binding.reference.replace(/^vault:/, ''), 'protected-plugin:consumer')?.expose();
    const value = raw ? JSON.parse(raw)[field] : undefined;
    return { handled: true, value: typeof value === 'string' ? value : undefined };
  } catch { return { handled: true }; }
}
export function deleteBoundPluginCredential(directory: string, serviceId: string): void {
  setPluginCredentialState(directory, serviceId, true, 'deleted');
  const binding = read(directory)[serviceId];
  if (binding) getVault(directory).delete(binding.reference.replace(/^vault:/, ''), 'protected-plugin:delete');
  // Retain a tombstone binding so legacy/env fallback cannot silently reconnect.
}

/** Active-account binding state for an API plugin: whether a usable key is bound, and the pin it was saved under. */
export function boundPluginCredentialPin(directory: string, serviceId: string): { bound: boolean; pin?: string; reference?: string } {
  try {
    if (pluginCredentialState(directory, serviceId).stopped) return { bound: false };
    const binding = read(directory)[bindingKeyFor(serviceId)];
    return binding ? { bound: true, pin: binding.pin, reference: binding.reference } : { bound: false };
  } catch { return { bound: false }; }
}

export function hasBoundPluginCredential(directory: string, serviceId: string, slug = ''): boolean {
  try { return Boolean(read(directory)[bindingKeyForSlug(serviceId, slug)]); } catch { return false; }
}

/** Remove one extra account's binding + vault value. Never touches the default slot. */
export function deleteAccountPluginCredential(directory: string, serviceId: string, slug: string): void {
  if (!slug) throw new Error('DEFAULT_ACCOUNT_PROTECTED');
  const bindings = read(directory);
  const key = bindingKeyForSlug(serviceId, slug);
  const binding = bindings[key];
  if (!binding) return;
  delete bindings[key];
  const file = path.join(directory, 'plugin-credential-bindings.json');
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(bindings), { mode: 0o600 }); fs.renameSync(temp, file);
  getVault(directory).delete(binding.reference.replace(/^vault:/, ''), 'protected-plugin:account-remove');
}

/** Move an extra account's binding to another EMPTY extra slot. Never touches the default slot. */
export function moveAccountPluginCredential(directory: string, serviceId: string, from: string, to: string): void {
  if (!from || !to) throw new Error('DEFAULT_ACCOUNT_PROTECTED');
  const bindings = read(directory);
  const source = bindingKeyForSlug(serviceId, from);
  const destination = bindingKeyForSlug(serviceId, to);
  if (!bindings[source]) throw new Error('ACCOUNT_NOT_FOUND');
  if (bindings[destination]) throw new Error('ACCOUNT_SLOT_TAKEN');
  bindings[destination] = bindings[source];
  delete bindings[source];
  const file = path.join(directory, 'plugin-credential-bindings.json');
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(bindings), { mode: 0o600 }); fs.renameSync(temp, file);
}

/** Swap the default binding with an extra account's binding (make default). */
export function swapAccountPluginCredential(directory: string, serviceId: string, slug: string): void {
  const bindings = read(directory);
  const key = bindingKeyForSlug(serviceId, slug);
  if (!bindings[key]) throw new Error('ACCOUNT_NOT_FOUND');
  const previous = bindings[serviceId];
  bindings[serviceId] = bindings[key];
  if (previous) bindings[key] = previous; else delete bindings[key];
  const file = path.join(directory, 'plugin-credential-bindings.json');
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(bindings), { mode: 0o600 }); fs.renameSync(temp, file);
}
