import { Router } from 'express';

import { getConfig } from '../../config/config';
import { getCurrentUserId } from './account.router';
import {
  confirmImportJob,
  createImportJob,
  deleteImportJob,
  getImportJob,
  isConversationAlreadyImported,
  listImportJobs,
  requestCancelImportJob,
  retryImportJob,
  rollbackImportJob,
} from '../imports/import-service';
import { discoverImportSources } from '../imports/import-discovery';
import { listAgentChats, listAgentGroups, listImportAgentsCached, preflightAgentSelection, warmAgentIndex, type AgentSelection } from '../imports/import-agents';
import {
  cancelSearchIndex,
  deleteAgentSearchIndex,
  deleteAllSearchIndexes,
  listIndexedAgents,
  searchAgentChats,
  searchIndexStatus,
  startSearchIndex,
} from '../imports/import-search';
import type { ConversationImportMode, ImportAdapterId, ImportJobKind, SetupImportScope } from '../imports/import-types';

export const router = Router();

function ownerId(): string {
  return getCurrentUserId() || 'local';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || 'Import operation failed.');
}

function normalizeAdapter(value: unknown): ImportAdapterId | undefined {
  const allowed: ImportAdapterId[] = [
    'chatgpt-export', 'generic-json', 'generic-jsonl', 'generic-markdown',
    'codex-local', 'claude-code-local', 'cursor-local', 'hermes-local',
    'openclaw-local', 'setup-config', 'unsupported',
  ];
  const item = String(value || '').trim() as ImportAdapterId;
  return allowed.includes(item) ? item : undefined;
}

function normalizeKind(value: unknown): ImportJobKind {
  return String(value || '').trim().toLowerCase() === 'setup' ? 'setup' : 'conversation';
}

function normalizeConversationMode(value: unknown): ConversationImportMode {
  // Project boundaries are detected automatically. Keep an explicit
  // `sessions` value for backwards-compatible API callers, but omit it from
  // the new General settings UI.
  return String(value || '').trim().toLowerCase() === 'sessions' ? 'sessions' : 'projects';
}

function normalizeSetupScope(value: unknown): SetupImportScope {
  return String(value || '').trim().toLowerCase() === 'all' ? 'all' : 'mcp';
}

router.get('/api/imports/jobs', (_req, res) => {
  try {
    res.json({ success: true, jobs: listImportJobs(ownerId()) });
  } catch (error) {
    res.status(500).json({ success: false, error: errorMessage(error) });
  }
});

/**
 * Read-only scan of bounded, well-known local agent locations. This never
 * stages or parses source files; the returned candidates still go through the
 * normal preview and explicit-confirmation import pipeline.
 */
router.get('/api/imports/discover', async (_req, res) => {
  try {
    res.json({ success: true, ...(await discoverImportSources()) });
  } catch (error) {
    res.status(500).json({ success: false, error: errorMessage(error) });
  }
});

/**
 * Agents & imports page. `GET /api/imports/agents` is metadata-only (same
 * guarantee as /discover). The per-agent routes below run only after the user
 * opens a row; they read bounded titles/previews and return them without
 * storing them anywhere.
 */
router.get('/api/imports/agents', async (req, res) => {
  try {
    // Reused for 5 min (discovery is 1.5-3 s of async disk work); ?refresh=1 is "Scan again".
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    res.json({ success: true, ...(await listImportAgentsCached({ refresh })) });
  } catch (error) {
    res.status(500).json({ success: false, error: errorMessage(error) });
  }
});

router.get('/api/imports/agents/:agentId/groups', async (req, res) => {
  try {
    const listing = await warmAgentIndex(String(req.params.agentId || ''));
    res.json({ success: true, ...listAgentGroups(String(req.params.agentId || ''), {}, listing) });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.get('/api/imports/agents/:agentId/chats', async (req, res) => {
  try {
    const listing = await warmAgentIndex(String(req.params.agentId || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      ...listAgentChats(String(req.params.agentId || ''), {
        offset: Number(req.query.offset || 0),
        limit: Number(req.query.limit || 50),
        group: typeof req.query.group === 'string' ? req.query.group : undefined,
        preview: String(req.query.preview || '') === '1',
      }, listing),
    });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

/**
 * Stage 2 search. Title search reads only bounded heads (titles) and stores
 * nothing. Message search uses the opt-in local index (import-search.sqlite).
 * Query text and snippets are never logged; responses are never cached.
 */
router.get('/api/imports/agents/:agentId/search', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    res.json({
      success: true,
      ...(await searchAgentChats(String(req.params.agentId || ''), {
        q,
        scope: String(req.query.scope || '') === 'all' ? 'all' : 'title',
        offset: Number(req.query.offset || 0),
        limit: Number(req.query.limit || 50),
      })),
    });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.get('/api/imports/agents/:agentId/search-index', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const id = String(req.params.agentId || '');
    let listing;
    try { listing = await warmAgentIndex(id); } catch { /* vanished sources remain deletable */ }
    let status = searchIndexStatus(id, {}, listing?.files);
    if (req.query.refresh === '1' && status.enabled && listing) status = startSearchIndex(id, {}, listing);
    res.json({ success: true, status });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

/** Explicit user action only: turns message search on for this agent and builds (or joins) its index. */
router.post('/api/imports/agents/:agentId/search-index', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const listing = await warmAgentIndex(String(req.params.agentId || ''));
    res.json({ success: true, status: startSearchIndex(String(req.params.agentId || ''), {}, listing) });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.post('/api/imports/agents/:agentId/search-index/cancel', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const agentId = String(req.params.agentId || '');
    res.json({ success: true, ...cancelSearchIndex(agentId), status: searchIndexStatus(agentId) });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

/** Switch off: deletes this agent's index rows. Works for agents no longer detected. */
router.delete('/api/imports/agents/:agentId/search-index', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json({ success: true, ...deleteAgentSearchIndex(String(req.params.agentId || '')) });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.get('/api/imports/search-index', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json({ success: true, ...listIndexedAgents() });
  } catch (error) {
    res.status(500).json({ success: false, error: errorMessage(error) });
  }
});

/** "Delete search index" in the tools area: wipes every agent's index. */
router.delete('/api/imports/search-index', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json({ success: true, ...deleteAllSearchIndexes() });
  } catch (error) {
    res.status(500).json({ success: false, error: errorMessage(error) });
  }
});

function normalizeSelection(body: any): AgentSelection {
  const list = (value: unknown, max: number): string[] => Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].slice(0, max)
    : [];
  return { groups: list(body?.groups, 2_000), chats: list(body?.chats, 10_000), exclude: list(body?.exclude, 10_000) };
}

/** Exact counts for the confirmation dialog, plus the bounded job requests to send to POST /api/imports/jobs. */
router.post('/api/imports/agents/:agentId/preflight', async (req, res) => {
  try {
    const listing = await warmAgentIndex(String(req.params.agentId || ''));
    const owner = ownerId();
    const workspacePath = getConfig().getWorkspacePath();
    const result = preflightAgentSelection(
      String(req.params.agentId || ''),
      normalizeSelection(req.body),
      (input) => isConversationAlreadyImported({ ...input, ownerId: owner, workspacePath }),
      {}, listing,
    );
    res.json({ success: true, preflight: result });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.post('/api/imports/jobs/:id/cancel', (req, res) => {
  try {
    res.json({ success: true, job: requestCancelImportJob(String(req.params.id || ''), ownerId()) });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.get('/api/imports/jobs/:id', (req, res) => {
  try {
    const job = getImportJob(String(req.params.id || ''), ownerId());
    if (!job) {
      res.status(404).json({ success: false, error: 'Import job not found.' });
      return;
    }
    res.json({ success: true, job });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

/**
 * Stage and parse an import. No active Prometheus state is changed here.
 * Desktop builds can pass a local sourcePath; browser clients can pass a
 * bounded sourceText/sourceBase64 payload.
 */
router.post('/api/imports/jobs', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sourcePath = typeof body.sourcePath === 'string' ? body.sourcePath.trim() : undefined;
    const sourceText = typeof body.sourceText === 'string' ? body.sourceText : undefined;
    const sourceBase64 = typeof body.sourceBase64 === 'string' ? body.sourceBase64 : undefined;
    const sourceFiles = Array.isArray(body.sourceFiles)
      ? body.sourceFiles.filter((value: unknown): value is string => typeof value === 'string').map((value: string) => value.trim()).filter(Boolean).slice(0, 8_000)
      : undefined;
    if (!sourcePath && sourceText === undefined && sourceBase64 === undefined) {
      res.status(400).json({ success: false, error: 'Provide a local source path or upload source data.' });
      return;
    }
    const created = await createImportJob({
      ownerId: ownerId(),
      workspacePath: getConfig().getWorkspacePath(),
      kind: normalizeKind(body.kind),
      sourcePath,
      sourceText,
      sourceBase64,
      sourceLabel: typeof body.sourceLabel === 'string' ? body.sourceLabel.trim() : undefined,
      requestedAdapter: normalizeAdapter(body.adapter || body.requestedAdapter),
      sourceAccountId: typeof body.sourceAccountId === 'string' ? body.sourceAccountId.trim() : undefined,
      overwrite: body.overwrite === true,
      conversationMode: normalizeKind(body.kind) === 'conversation' ? normalizeConversationMode(body.conversationMode) : undefined,
      setupScope: normalizeKind(body.kind) === 'setup' ? normalizeSetupScope(body.setupScope) : undefined,
      sourceFiles,
    });
    res.status(created.idempotent ? 200 : 201).json({ success: true, idempotent: created.idempotent, job: created.job });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.post('/api/imports/jobs/:id/confirm', async (req, res) => {
  try {
    if (req.body?.confirm !== true) {
      res.status(400).json({ success: false, error: 'Explicit confirmation is required.' });
      return;
    }
    const conversationIds = Array.isArray(req.body?.conversationIds)
      ? req.body.conversationIds
        .filter((value: unknown): value is string => typeof value === 'string')
        .map((value: string) => value.trim())
        .filter(Boolean)
        .slice(0, 10_000)
      : undefined;
    const job = await confirmImportJob(String(req.params.id || ''), ownerId(), conversationIds);
    res.json({ success: true, job });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.post('/api/imports/jobs/:id/retry', async (req, res) => {
  try {
    const job = await retryImportJob(String(req.params.id || ''), ownerId());
    res.json({ success: true, job });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.post('/api/imports/jobs/:id/rollback', (req, res) => {
  try {
    if (req.body?.confirm !== true) {
      res.status(400).json({ success: false, error: 'Explicit rollback confirmation is required.' });
      return;
    }
    const job = rollbackImportJob(String(req.params.id || ''), ownerId());
    res.json({ success: true, job });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});

router.delete('/api/imports/jobs/:id', (req, res) => {
  try {
    deleteImportJob(String(req.params.id || ''), ownerId());
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error) });
  }
});
