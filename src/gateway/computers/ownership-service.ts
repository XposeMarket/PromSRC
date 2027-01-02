import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../../config/config';
import { getGatewayIdentity } from '../gateway-identity';
import { flushPendingSessionWrites, sessionHasUnsavedChanges } from '../session';
import { listLiveRuntimes } from '../live-runtime-registry';
import { resolveConfinedStoragePath } from '../storage/storage-paths';
import { fence, unfence, transferFor } from './ownership-fence';
import { collect, finishInstall, install, inventory, stage, stagedInventory, type StoreRoots } from './ownership-storage';
import { OwnershipJournal, preview, type Handoff, type Inventory, inventoryDigest } from './ownership';

export function localRoots(): StoreRoots {
  return { runtime: getConfig().getConfigDir(), workspace: getConfig().getWorkspacePath() };
}
function ledger(roots: StoreRoots, gateway: string) {
  return new OwnershipJournal(resolveConfinedStoragePath(roots.runtime, 'ownership/journal'), gateway);
}
export function transferPreview(kind: Handoff['kind'], subject: string, destination: string) {
  const roots = localRoots();
  const { bundle, members, placement } = collect(roots, kind, subject);
  const manifest = inventory(bundle);
  const plan = preview({ kind, subject, source: getGatewayIdentity().gatewayId, destination, epoch: 1 }, manifest);
  return { plan, manifest, members, placement, bytes: manifest.reduce((sum, entry) => sum + entry.bytes, 0) };
}
export function transferStatus(plan: Handoff) { return ledger(localRoots(), getGatewayIdentity().gatewayId).status(plan); }
export function quiescent(members: string[]) {
  const ids = new Set(members);
  if (listLiveRuntimes().some(run => run.sessionId && ids.has(run.sessionId) && (run.status || 'running') === 'running') || members.some(sessionHasUnsavedChanges)) throw new Error('Finish outstanding turns and saves before transferring');
}
/** Test-only adapter for a pre-authorized, exclusively held offline store. Never use with a running peer.
 * No route accepts roots, a peer identity, or a folder from an untrusted client. */
export async function handoffToStore(plan: Handoff, peer: { gateway: string; roots: StoreRoots; approvedFolder?: string }, action: 'start' | 'resume' | 'cancel') {
  const roots = localRoots();
  const source = ledger(roots, getGatewayIdentity().gatewayId);
  const target = ledger(peer.roots, peer.gateway);
  if (source.gateway !== plan.source || peer.gateway !== plan.destination || source.gateway === peer.gateway) throw new Error('Gateway identity changed');
  const state = source.status(plan);
  if (state === 'forwarded') {
    if (target.status(plan) !== 'active') throw new Error('Cannot confirm destination');
    if (transferFor(plan.kind, plan.subject, peer.roots.runtime)?.id === plan.id) {
      finishInstall(peer.roots, plan, inventory(collect(roots, plan.kind, plan.subject).bundle));
      unfence(peer.roots.runtime, plan);
    }
    return state;
  }
  if (action === 'start' && state) throw new Error('Already started; check status');
  if (action !== 'start' && !state) throw new Error('Unknown transfer');
  const release = () => unfence(roots.runtime, plan);
  const clear = () => unfence(peer.roots.runtime, plan);
  if (action === 'cancel' || state === 'cancelled') {
    source.cancel(plan, { release });
    target.discard(plan, { discard: clear }, source);
    return source.status(plan);
  }
  await flushPendingSessionWrites();
  const snapshot = () => {
    const result = collect(roots, plan.kind, plan.subject);
    if ([...result.bundle.keys()].some(k => k.startsWith('runtime/ownership-resources/'))) throw Error('Use paired gateways to restore linked resources');
    return result;
  };
  const { bundle, members, placement } = snapshot();
  const manifest: Inventory = inventory(bundle);
  if (inventoryDigest(manifest) !== plan.digest) throw new Error('Preview is stale');
  if (placement && !peer.approvedFolder) throw new Error('A verified destination checkout is required');
  const stagingRoot = resolveConfinedStoragePath(peer.roots.runtime, `ownership/stage/${plan.id}`);
  const staging = { runtime: path.join(stagingRoot, 'runtime'), workspace: path.join(stagingRoot, 'workspace') };
  const assertFree = () => {
    for (const entry of manifest) {
      const [scope, ...parts] = entry.key.split('/');
      if (fs.existsSync(resolveConfinedStoragePath(scope === 'runtime' ? peer.roots.runtime : peer.roots.workspace, parts.join('/')))) throw new Error('Destination already occupied');
    }
    if (peer.approvedFolder && (!path.isAbsolute(peer.approvedFolder) || !fs.lstatSync(peer.approvedFolder).isDirectory())) throw new Error('Invalid destination checkout');
  };
  const verifyFence = () => {
    if (transferFor(plan.kind, plan.subject, roots.runtime)?.id !== plan.id || members.some(id => transferFor('chat', id, roots.runtime)?.id !== plan.id)) throw new Error('Missing source write fence');
  };
  source.resume(plan, {
    freeze() { quiescent(members); assertFree(); fence(roots.runtime, plan, members); },
    inventory() { verifyFence(); quiescent(members); return inventory(snapshot().bundle); },
    release,
    retire: verifyFence,
  }, target, {
    stage() {
      assertFree();
      fence(peer.roots.runtime, plan, members);
      for (const dir of Object.values(staging)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      stage(staging, plan, bundle, manifest);
    },
    inventory: () => stagedInventory(staging, manifest),
    activate() { install(staging, peer.roots, plan, manifest, peer.approvedFolder); },
    discard: clear,
  });
  if (target.status(plan) === 'active') {
    finishInstall(peer.roots, plan, manifest);
    clear();
  }
  return source.status(plan);
}
