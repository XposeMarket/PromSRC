import * as fs from 'node:fs';
import * as path from 'node:path';
import { getInjectedMasterKey } from '../../security/vault-key-bootstrap';
import { getProcessSupervisor } from '../process/supervisor';
import { within } from './move-lock';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { getGatewayIdentity } from '../gateway-identity';
import { getLoadedSession, flushPendingSessionWrites, indexTransferredChats } from '../session';
import { invalidateProjectMembershipIndex, resolveAllowedProjectDirectory, listSessionProjectMembership } from '../projects/project-store';
import { resolveConfinedStoragePath } from '../storage/storage-paths';
import { mobileQueueBlocksNewTurn } from '../routes/chat/mobile-queue';
import { localRoots, quiescent, transferPreview } from './ownership-service';
import { fence, transferFor, unfence } from './ownership-fence';
import { collect, finishInstall, install, inventory, stage, stagedInventory } from './ownership-storage';
import { OwnershipJournal, inventoryDigest, type Handoff, type Inventory } from './ownership';

// The owner-proven client pairs the two signing keys via its independently
// authenticated connections. No worker tokens, network addresses or file roots.
import { maxBytes, parts } from './ownership-parts';
function keyPair(root: string) {
  const passphrase = getInjectedMasterKey();
  if (!passphrase && process.env.PROMETHEUS_PREVIEW_MODE !== '1') throw new Error('Protected storage required');
  const file = resolveConfinedStoragePath(root, 'ownership/relay-key.pem');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const key = generateKeyPairSync('ed25519').privateKey;
    fs.writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) }), { flag: 'wx', mode: 0o600 });
  }
  const key = createPrivateKey({ key: fs.readFileSync(file), format: 'pem', passphrase: passphrase || undefined });
  return { key, publicKey: createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') };
}
function requireFree(members: string[]) {
  quiescent(members);
  if (members.some(mobileQueueBlocksNewTurn)) throw new Error('Resolve queued messages first');
}
async function checkWork(placement: ReturnType<typeof collect>['placement']) {
  if (!placement) return;
  if (typeof placement === 'string') {
    const spot = { computer: '', folder: placement };
    if (getProcessSupervisor().list(500).some(run => run.state === 'running' && run.cwd && within(spot, { computer: '', folder: run.cwd }))) throw new Error('Stop work in the folder first');
    return;
  }
  const { getComputerHome } = await import('./runtime');
  const device = (await getComputerHome()).list().find(d => d.id === placement.computer);
  if (!device?.online || device.blockedBy || device.outOfReach.length || device.running.length) throw new Error('Reconnect the computer and resolve unfinished jobs first');
}
export async function relay(action: string, body: any) {
  const roots = localRoots();
  const gateway = getGatewayIdentity().gatewayId;
  const { key, publicKey } = keyPair(roots.runtime);
  if (action === 'identity') return { gateway, publicKey, version: 2, maxBytes };
  if (action === 'lookup') {
    if (!['chat', 'project'].includes(body.kind) || typeof body.subject !== 'string') throw Error('Invalid subject');
    const plan = transferFor(body.kind, body.subject);
    return { plan: plan?.source === gateway ? plan : null };
  }
  if (action === 'preview') {
    if (!['project', 'chat'].includes(body.kind) || body.source !== gateway) throw new Error('Wrong source');
    await flushPendingSessionWrites();
    const { plan, manifest, members, placement, bytes } = transferPreview(body.kind, body.subject, body.destination);
    await checkWork(placement);
    requireFree(members);
    if (bytes > maxBytes) throw new Error('Transfer exceeds relay limit');
    return { plan, bytes, records: manifest.length, chats: members.length, needsFolder: Boolean(placement) };
  }
  const p: Handoff = body.plan;
  const journal = new OwnershipJournal(resolveConfinedStoragePath(roots.runtime, 'ownership/journal'), gateway);
  const state = journal.status(p); // validates identity before constructing any paths
  const sending = p.source === gateway;
  const configFile = resolveConfinedStoragePath(roots.runtime, `ownership/relay/${p.id}.json`);
  const config = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const canonical = (phase: string) => Buffer.from(JSON.stringify(['prom-transfer-v1', p.id, p.source, p.destination, p.kind, p.subject, p.epoch, p.digest, phase]));
  const receipt = () => {
    const phase = journal.status(p);
    return { phase, signature: phase ? sign(null, canonical(phase), key).toString('base64') : '' };
  };
  if (action === 'status') return receipt();
  function check(phase: string) {
    const peer = createPublicKey({ key: Buffer.from(config().peerKey, 'base64'), format: 'der', type: 'spki' });
    if (peer.asymmetricKeyType !== 'ed25519' || !verify(null, canonical(phase), peer, Buffer.from(body.signature, 'base64'))) throw new Error('Invalid peer confirmation');
  }
  if (action === 'authorize') {
    if (body.confirm !== p.digest || typeof body.peerKey !== 'string' || body.peerKey.length !== 60 || body.peerKey === publicKey) throw new Error('Confirm both gateways');
    const folder = !sending && body.folder ? resolveAllowedProjectDirectory(body.folder) : '';
    if (folder && !fs.lstatSync(folder).isDirectory()) throw new Error('Select an existing checkout');
    const value = JSON.stringify({ plan: p, peerKey: body.peerKey, folder, origin: body.relayOrigin });
    fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(configFile)) fs.writeFileSync(configFile, value, { flag: 'wx', mode: 0o600 });
    if (fs.readFileSync(configFile, 'utf8') !== value) throw new Error('Approval changed');
    return receipt();
  }
  const approved = config();
  if (approved.origin !== body.relayOrigin || JSON.stringify(approved.plan) !== JSON.stringify(p)) throw new Error('Offer changed');
  const release = () => unfence(roots.runtime, p);
  const spool = parts(roots.runtime, p);
  if (sending) {
    if (action === 'part' && state === 'frozen' && transferFor(p.kind, p.subject)?.id === p.id) return { data: spool.part(body.index).toString('base64') };
    if (action === 'cancel') { journal.cancel(p, { release }); spool.clear(); return receipt(); }
    if (state === 'cancelled') throw new Error('Transfer cancelled');
    if (action === 'ack' && state === 'forwarded') return receipt();
    if (action === 'retire' && state === 'retired') return receipt();
    if (action === 'ack') {
      check('active');
      journal.acceptReceipt(p, 'active', { release, freeze() {}, retire() {}, inventory: () => [] });
      spool.clear();
      return receipt();
    }
    if (action !== 'start' && action !== 'retire') throw new Error('Invalid source action');
    await flushPendingSessionWrites();
    const capture = () => collect(roots, p.kind, p.subject);
    await checkWork(capture().placement);
    const { members, bundle, placement } = capture();
    if (inventoryDigest(inventory(bundle)) !== p.digest || inventory(bundle).reduce((n, f) => n + f.bytes, 0) > maxBytes) throw new Error('Preview changed');
    const verifyFence = () => {
      requireFree(members);
      if (transferFor(p.kind, p.subject)?.id !== p.id || members.some(id => transferFor('chat', id)?.id !== p.id)) throw new Error('Source not frozen');
    };
    const source = { freeze() { requireFree(members); fence(roots.runtime, p, members); }, release, retire: verifyFence,
      inventory() { verifyFence(); return inventory(capture().bundle); } };
    if (action === 'start') {
      if (journal.status(p) !== 'frozen') journal.start(p, source);
      verifyFence();
      return { ...receipt(), needsFolder: Boolean(placement), ...spool.pack(inventory(bundle), bundle) };
    }
    check('prepared');
    journal.acceptReceipt(p, 'prepared', source);
    return receipt();
  }
  const base = resolveConfinedStoragePath(roots.runtime, `ownership/relay-stage/${p.id}`);
  const staging = { runtime: path.join(base, 'runtime'), workspace: path.join(base, 'workspace') };
  const manifestFile = resolveConfinedStoragePath(roots.runtime, `ownership/relay/${p.id}.manifest`);
  const folder = approved.folder || undefined;
  if (folder && resolveAllowedProjectDirectory(folder) !== folder) throw new Error('Checkout access changed');
  if (action === 'discard') {
    check('cancelled');
    journal.acceptReceipt(p, 'cancelled', { discard: release, activate() {}, stage() {}, inventory: () => [] });
    spool.clear();
    fs.rmSync(base, { recursive: true, force: true });
    return receipt();
  }
  if (state === 'cancelled') throw Error('Transfer cancelled');
  if (action === 'receive' || action === 'upload') {
    check('frozen');
    if (state === 'active') throw Error('Already activated');
    if (action === 'receive') return { missing: spool.receive(body.manifest, body.hashes) };
    if (typeof body.data !== 'string' || body.data.length > 700000) throw Error('Invalid part');
    spool.part(body.index, body.data);
    return { index: body.index };
  }
  if (action === 'prepare') {
    check('frozen');
    if (body.needsFolder && !folder) throw new Error('Destination checkout required');
    const bundle = spool.unpack();
    for (const name of bundle.keys()) {
      if (!/^(?:runtime\/ownership-resources\/[\w-]+\/(?:index\.json|res_[\w-]+\.bin)|runtime\/(?:projects|sessions)\/[\w-]+\.json|workspace\/(?:projects\/[\w-]+\/(?:CONTEXT\.md|knowledge\/[\w .-]+)|audit\/chats\/(?:continuity|transcripts|compactions)\/[\w-]+\.(?:md|jsonl))|(?:runtime|workspace\/audit\/chats)\/tool-observations\/(?:[\w-]+\.jsonl|raw\/[\w-]+\/[\w-]+\.txt))$/.test(name)) throw new Error('Invalid portable record');
    }
    const manifest = inventory(bundle);
    if (inventoryDigest(manifest) !== p.digest) throw new Error('Corrupt transfer');
    for (const dir of Object.values(staging)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    stage(staging, p, bundle, manifest);
    const portable = collect(staging, p.kind, p.subject, true);
    if (inventoryDigest(inventory(portable.bundle)) !== p.digest) throw new Error('Unexpected records');
    const membership = listSessionProjectMembership();
    if (portable.members.some(id => getLoadedSession(id) || membership.has(id))) throw new Error('Chat already exists');
    for (const { key: name } of manifest) {
      const [scope, ...parts] = name.split('/');
      if (fs.existsSync(resolveConfinedStoragePath(scope === 'runtime' ? roots.runtime : roots.workspace, parts.join('/')))) throw new Error('Destination occupied');
    }
    if (!fs.existsSync(manifestFile)) fs.writeFileSync(manifestFile, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    journal.prepare(p, { stage() { fence(roots.runtime, p, portable.members); }, inventory: () => stagedInventory(staging, manifest), activate() {}, discard: release });
    return receipt();
  }
  if (action !== 'activate') throw new Error('Invalid destination action');
  check('retired');
  const manifest: Inventory = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const { members } = collect(staging, p.kind, p.subject, true);
  if (state !== 'active') {
    if (transferFor(p.kind, p.subject)?.id !== p.id || members.some(id => transferFor('chat', id)?.id !== p.id)) throw new Error('Destination not fenced');
    journal.acceptReceipt(p, 'retired', { stage() {}, inventory: () => stagedInventory(staging, manifest), activate() { install(staging, roots, p, manifest, folder); }, discard: release });
  }
  if (transferFor(p.kind, p.subject)?.id === p.id) {
    finishInstall(roots, p, manifest);
    if (p.kind === 'project') invalidateProjectMembershipIndex();
    release();
  }
  spool.clear();
  indexTransferredChats(members);
  return receipt();
}
