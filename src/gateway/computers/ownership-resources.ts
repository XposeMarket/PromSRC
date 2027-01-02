import { getResourceStore, type ResourceKind } from '../resources/resource-store';
import type { Bundle } from './ownership-storage';
import { createHash } from 'node:crypto';

type Portable = { id: string; title: string; kind: ResourceKind; mimeType?: string; pinned: boolean; format?: 'binary' | 'text'; hash?: string; url?: string };
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const prefix = (id: string) => `runtime/ownership-resources/${id}/`;
const supported = new Set(['image','file','artifact','link','web_page','browser_page','tool_result','task','creative_asset']);
function validate(row: Portable) {
  if (!/^res_[a-zA-Z0-9_-]{1,128}$/.test(row.id) || !supported.has(row.kind) || typeof row.title !== 'string' || typeof row.pinned !== 'boolean') throw Error('Invalid linked source');
  if (row.url) {
    const url = new URL(row.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Nonportable link');
  }
  if (row.format && !['binary','text'].includes(row.format)) throw Error('Invalid snapshot');
  if (!row.format && !row.url && ['file','image','creative_asset'].includes(row.kind)) throw Error('Missing attachment snapshot');
}
// Resolve bytes only via the thread-scoped registry. Never open paths supplied in a message.
export function exportSources(bundle: Bundle, id: string, workspace: string, budget: number) {
  const store = getResourceStore(workspace);
  const rows: Portable[] = [];
  for (const item of store.listThreadResources(id, { limit: 12001 }).sort((a,b) => a.id.localeCompare(b.id))) {
    const row: Portable = { id: item.id, title: item.title, kind: item.kind, mimeType: item.mimeType, pinned: !!item.pinned, url: item.locator?.url };
    if (item.hasContent && item.currentVersionId) {
      const { version, bytes } = store.referenceContent(item.id, item.currentVersionId);
      if ((budget -= bytes.length) < 0) throw Error('Sources exceed transfer limit');
      row.format = version.snapshotKind === 'text' ? 'text' : 'binary';
      row.hash = digest(bytes);
      bundle.set(prefix(id) + row.id + '.bin', bytes);
    }
    validate(row);
    rows.push(row);
  }
  if (rows.length) bundle.set(prefix(id) + 'index.json', Buffer.from(JSON.stringify(rows)));
  return rows;
}
export function readSources(id: string, read: (key: string, optional?: boolean) => Buffer | undefined) {
  const data = read(prefix(id) + 'index.json', true);
  if (!data) return [];
  const rows: Portable[] = JSON.parse(data.toString());
  if (!Array.isArray(rows) || rows.length > 12000 || new Set(rows.map(r => r.id)).size !== rows.length) throw Error('Invalid source index');
  for (const row of rows) {
    validate(row);
    if (row.format && digest(read(prefix(id) + row.id + '.bin')!) !== row.hash) throw Error('Attachment changed');
  }
  return rows;
}
export function restoreSources(id: string, workspace: string, transfer: string, read: (key: string, optional?: boolean) => Buffer | undefined) {
  const rows = readSources(id, read);
  const mapping = new Map<string, string>();
  if (!rows.length) return mapping;
  const store = getResourceStore(workspace);
  for (const row of rows) {
    const bytes = row.format ? read(prefix(id) + row.id + '.bin') : undefined;
    const canonical = `transfer:${transfer}:${row.id}`;
    const result = store.attach({ threadId: id, title: row.title, mimeType: row.mimeType, pinned: row.pinned,
      kind: row.kind, origin: 'external_import', actor: 'owner', locator: { type: 'artifact', artifactId: canonical, canonical, ...(row.url ? { url: row.url } : {}) },
      snapshotKind: row.format, content: row.format === 'text' ? bytes!.toString('utf8') : bytes });
    mapping.set(row.id, result.resource.id);
    if (bytes && result.version?.contentHash !== row.hash) throw Error('Attachment not restored');
  }
  store.flushSync();
  for (const row of rows) if (row.format) {
    const rid = mapping.get(row.id)!;
    const version = store.getThreadResourceContent(id, rid).version;
    if (!version || store.referenceVersion(rid, version.id, true)?.contentHash !== row.hash) throw Error('Attachment not persisted');
  }
  return mapping;
}
