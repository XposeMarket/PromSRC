import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { assertSafeStorageId, resolveConfinedStoragePath } from '../storage/storage-paths';
import type { Project } from '../projects/project-store';
import { exportSources, readSources, restoreSources } from './ownership-resources';
import type { Session } from '../session';
import { inventoryDigest, type Handoff, type Inventory } from './ownership';

export interface StoreRoots { runtime: string; workspace: string }
export type Bundle = Map<string, Buffer>;
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const MAX_BYTES = 128 * 1024 * 1024;
function file(roots: StoreRoots, key: string) {
  const [scope, ...parts] = key.split('/');
  if (scope !== 'runtime' && scope !== 'workspace') throw new Error('Unknown transfer scope');
  return resolveConfinedStoragePath(roots[scope], parts.join('/'), { createRoot: false });
}
export function inventory(bundle: Bundle): Inventory {
  return Array.from(bundle, ([key, data]) => ({ key, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }));
}
/** Only portable account records. No filesystem path from a transcript is ever opened.
 * The working checkout is a separate, locally approved binding, not part of the archive. */
export function collect(roots: StoreRoots, kind: Handoff['kind'], subject: string, staged = false) {
  assertSafeStorageId(subject);
  const bundle: Bundle = new Map();
  let bytes = 0;
  function add(key: string, optional = false) {
    const source = file(roots, key);
    if (optional && !fs.existsSync(source)) return;
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > MAX_BYTES) throw new Error('Nonportable file or transfer too large');
    const data = fs.readFileSync(source);
    if (data.length !== stat.size || bundle.has(key)) throw new Error('Changed or duplicate file');
    bundle.set(key, data);
    return data;
  }
  const projectKey = `runtime/projects/${subject}.json`;
  const project: Project | undefined = kind === 'project' ? JSON.parse(add(projectKey)!.toString()) : undefined;
  if (project) {
    if (project.id !== subject || project.externalImport || !Array.isArray(project.sessions) || !Array.isArray(project.knowledge)) throw new Error('Project requires manual review');
    const { id, name, instructions, memorySnapshot, contextVersion, sessions, pinnedAt, createdAt, updatedAt } = project;
    const knowledge = project.knowledge.map(({ path: _oldPath, ...entry }) => {
      if (!entry.relPath || /[\\/:]/.test(entry.relPath)) throw new Error('Invalid knowledge file');
      add(`workspace/projects/${id}/knowledge/${entry.relPath}`);
      return entry;
    });
    bundle.set(projectKey, json({ id, name, instructions, memorySnapshot, contextVersion, sessions, knowledge, pinnedAt, createdAt, updatedAt }));
    add(`workspace/projects/${id}/CONTEXT.md`, true);
  }
  const members = project ? project.sessions.map(s => assertSafeStorageId(s.id)) : [subject];
  const projects = file(roots, 'runtime/projects');
  for (const entry of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    if (!entry.endsWith('.json') || entry === `${project?.id}.json`) continue;
    const other: Project = JSON.parse(fs.readFileSync(file(roots, `runtime/projects/${entry}`), 'utf8'));
    if (other.sessions?.some(s => members.includes(s.id))) throw new Error('Move the containing project or detach this chat first');
  }
  let chatPlace: { computer: string; folder: string } | undefined;
  for (const id of members) {
    const key = `runtime/sessions/${id}.json`;
    const s: Session = JSON.parse(add(key)!.toString());
    if (s.id !== id || !Array.isArray(s.history) || s.externalAgent || s.externalImport || s.voiceRoom || s.canvasProjectLink || s.creativeReferences?.length || s.pendingCompaction || s.pendingMemoryFlush || s.snooze || (s.channel && !['web', 'mobile', 'terminal'].includes(s.channel))) throw new Error(`Chat ${id} has a nonportable binding or pending work`);
    if (!project && s.computer?.id) chatPlace = { computer: s.computer.id, folder: s.computer.folder };
    if (s.mainChatGoal && !['paused', 'blocked', 'done', 'cleared', 'failed'].includes(s.mainChatGoal.status)) throw new Error('Pause the active goal first');
    const sources = staged ? readSources(id, add) : exportSources(bundle, id, s.workspace || roots.workspace, MAX_BYTES - bytes);
    if (!staged) for (const [name, data] of bundle) if (name.startsWith(`runtime/ownership-resources/${id}/`)) bytes += data.length;
    if (bytes > MAX_BYTES) throw Error('Transfer too large');
    for (const message of s.history) for (const [key, value] of Object.entries(message)) {
      if (!/^(attachmentPreviews|attachments?|resources?|artifacts?|images?|files?|resourceIds)$/i.test(key)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (!item || item.dataUrl || item.base64 || item.content) continue;
        if (!sources.some(row => row.id === (item.resourceId || item.id || item) || (row.format && row.title === (item.name || item.title)))) throw Error('Attachment inventory required');
      }
    }
    const { history, title, autoTitleLocked, channel, createdAt, lastActiveAt, lastAssistantAt, pinnedAt, sidebarOrder, settledAt, mobileLastReadAt, contextTokenEstimate, latestContextSummary, contextStartIndex, contextStartMessageId, contextSummaryUpdatedAt, compactionTail, workingContextPackets, tags, userTurnCounter, mainChatGoal, mainChatGoalHistory } = s;
    bundle.set(key, json({ id, history, title, autoTitleLocked, channel, createdAt, lastActiveAt, lastAssistantAt, pinnedAt, sidebarOrder, settledAt, mobileLastReadAt, contextTokenEstimate, latestContextSummary, contextStartIndex, contextStartMessageId, contextSummaryUpdatedAt, compactionTail, workingContextPackets, tags, userTurnCounter, mainChatGoal, mainChatGoalHistory }));
    for (const [dir, ext] of [['transcripts', 'jsonl'], ['transcripts', 'md'], ['continuity', 'jsonl'], ['compactions', 'jsonl'], ['compactions', 'md']]) add(`workspace/audit/chats/${dir}/${id}.${ext}`, true);
    for (const scope of ['runtime', 'workspace/audit/chats']) {
      const base = `${scope}/tool-observations`;
      add(`${base}/${id}.jsonl`, true);
      const raw = `${base}/raw/${id}`;
      const dir = file(roots, raw);
      if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir).sort()) {
        if (!/^[\w-]+\.txt$/.test(name)) throw Error('Unexpected tool result file');
        add(`${raw}/${name}`);
      }
    }
  }
  inventoryDigest(inventory(bundle));
  return { bundle, members, placement: project?.place || project?.workspacePath || chatPlace };
}
/** Inactive, private staging. Only accept the exact key set authorized by preview. */
export function stage(roots: StoreRoots, offer: Handoff, bundle: Bundle, expected: Inventory) {
  if (inventoryDigest(expected) !== offer.digest || inventoryDigest(inventory(bundle)) !== offer.digest) throw new Error('Unexpected inventory');
  for (const { key } of expected) {
    const to = file(roots, key);
    if (fs.existsSync(to)) {
      if (!fs.readFileSync(to).equals(bundle.get(key)!)) throw new Error('Staged file changed');
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(to, 'wx', 0o600);
    try { fs.writeFileSync(fd, bundle.get(key)!); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}
export function stagedInventory(roots: StoreRoots, expected: Inventory) {
  return inventory(new Map(expected.map(({ key }) => [key, fs.readFileSync(file(roots, key))])));
}
/** Install only behind a destination read/write fence. Never replace a pre-existing record. */
export function finishInstall(destination: StoreRoots, offer: Handoff, expected: Inventory) {
  if (inventoryDigest(expected) !== offer.digest) throw new Error('Unexpected installation');
  for (const { key } of expected) {
    if (key.startsWith('runtime/ownership-resources/')) continue;
    const to = file(destination, key);
    const temp = `${to}.${offer.id}.install`;
    const prepared = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    if (!prepared) continue;
    const current = fs.lstatSync(to, { bigint: true });
    if (!prepared.isFile() || current.dev !== prepared.dev || current.ino !== prepared.ino) throw new Error('Installation changed before activation');
    fs.unlinkSync(temp);
  }
}
export function install(staging: StoreRoots, destination: StoreRoots, offer: Handoff, expected: Inventory, approvedFolder?: string) {
  if (inventoryDigest(stagedInventory(staging, expected)) !== offer.digest) throw new Error('Staged handoff corrupted');
  if (approvedFolder && (!path.isAbsolute(approvedFolder) || !fs.lstatSync(approvedFolder).isDirectory())) throw new Error('Invalid local project folder');
  const writes = expected.filter(f => !f.key.startsWith('runtime/ownership-resources/')).map(({ key }) => {
    const to = file(destination, key);
    let data: Buffer = fs.readFileSync(file(staging, key));
    if (key.startsWith('runtime/projects/')) {
      const project: Project = JSON.parse(data.toString());
      if (approvedFolder) project.workspacePath = approvedFolder;
      for (const item of project.knowledge) item.path = file(destination, `workspace/projects/${project.id}/knowledge/${item.relPath}`);
      data = json(project);
    } else if (key.startsWith('runtime/sessions/')) {
      const session = JSON.parse(data.toString());
      const workspace = approvedFolder || destination.workspace;
      const ids = restoreSources(session.id, workspace, offer.id, (name, optional) => {
        if (!expected.some(f => f.key === name)) { if (optional) return; throw Error('Missing asset'); }
        return fs.readFileSync(file(staging, name));
      });
      for (const message of session.history) {
        if (Array.isArray(message.resourceIds)) message.resourceIds = message.resourceIds.map((rid: string) => ids.get(rid) || rid);
        for (const field of ['resources','attachmentPreviews','attachments','artifacts']) {
          if (!Array.isArray(message[field])) continue;
          for (const item of message[field]) if (item && typeof item === 'object') {
            for (const k of ['resourceId','id']) if (ids.has(item[k])) item[k] = ids.get(item[k]);
            for (const k of ['workspacePath','path','filePath','absPath']) delete item[k];
          }
        }
      }
      data = json({ ...session, workspace });
    }
    const temp = `${to}.${offer.id}.install`;
    if (fs.existsSync(to)) {
      const existing = fs.lstatSync(to, { bigint: true });
      const prepared = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
      if (!prepared || !prepared.isFile() || existing.ino !== prepared.ino || existing.dev !== prepared.dev || !fs.readFileSync(to).equals(data)) throw new Error('Destination already occupied');
    }
    return { to, data, temp };
  });
  for (const { to, data, temp } of writes) {
    if (fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(temp)) {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    if (!fs.lstatSync(temp).isFile() || !fs.readFileSync(temp).equals(data)) throw new Error('Installation interrupted; recovery required');
    fs.linkSync(temp, to);
    if (!fs.readFileSync(to).equals(data)) throw new Error('Destination verification failed');
  }
}
