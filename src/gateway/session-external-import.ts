import type { ExternalImportBinding } from './imports/import-types';

/** Compact import provenance a live-session index row stores (no job id, dedupe key or counts). */
export type ExternalImportSummary = Pick<ExternalImportBinding, 'version' | 'source' | 'continuation' | 'sourceResume' | 'importedAt'>;

function normalizeImportSourceIdentity(input: any): ExternalImportBinding['source'] | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const source = input.source && typeof input.source === 'object' ? input.source : {};
  const provider = String(source.provider || '').trim().slice(0, 120);
  const adapter = String(source.adapter || '').trim().slice(0, 120);
  if (!provider || !adapter) return undefined;
  const sourceLabel = String(source.sourceLabel || provider || 'Imported source').trim().slice(0, 240);
  return {
    provider,
    adapter: adapter as any,
    sourceLabel,
    ...(String(source.sourceAccountId || '').trim() ? { sourceAccountId: String(source.sourceAccountId).trim().slice(0, 240) } : {}),
    ...(String(source.sourceConversationId || '').trim() ? { sourceConversationId: String(source.sourceConversationId).trim().slice(0, 300) } : {}),
    ...(String(source.sourceSessionKey || '').trim() ? { sourceSessionKey: String(source.sourceSessionKey).trim().slice(0, 300) } : {}),
    ...(String(source.sourceFile || '').trim() ? { sourceFile: String(source.sourceFile).trim().slice(0, 500) } : {}),
    inputDigest: String(source.inputDigest || '').trim().slice(0, 160),
    importedAt: String(source.importedAt || input.importedAt || '').trim().slice(0, 80) || new Date().toISOString(),
  };
}

/** Full binding as stored in a transcript (and in index rows rebuilt from one). */
export function normalizeExternalImport(input: any): ExternalImportBinding | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const jobId = String(input.jobId || '').trim().slice(0, 160);
  const dedupeKey = String(input.dedupeKey || '').trim().slice(0, 160);
  if (!jobId || !dedupeKey) return undefined;
  const source = normalizeImportSourceIdentity(input);
  if (!source) return undefined;
  return {
    version: 1,
    jobId,
    dedupeKey,
    source,
    continuation: 'prometheus',
    sourceResume: 'unsupported',
    importedMessageCount: Math.max(0, Math.floor(Number(input.importedMessageCount) || 0)),
    importedEventCount: Math.max(0, Math.floor(Number(input.importedEventCount) || 0)),
    importedResourceCount: Math.max(0, Math.floor(Number(input.importedResourceCount) || 0)),
    importedAt: String(input.importedAt || input.source?.importedAt || '').trim() || new Date().toISOString(),
  };
}

/**
 * Index-row import provenance. Rows rebuilt from a transcript carry the full
 * binding; rows written from a live session carry the compact summary. Keep
 * whichever shape was written so a load + save of the index round-trips.
 */
export function normalizeExternalImportSummary(input: any): ExternalImportSummary | ExternalImportBinding | undefined {
  const full = normalizeExternalImport(input);
  if (full) return full;
  const source = normalizeImportSourceIdentity(input);
  if (!source) return undefined;
  return {
    version: 1,
    source,
    continuation: 'prometheus',
    sourceResume: 'unsupported',
    importedAt: String(input.importedAt || input.source?.importedAt || '').trim().slice(0, 80) || source.importedAt,
  };
}
