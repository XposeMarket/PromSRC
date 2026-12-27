// Shared by the desktop dock and the mobile Sources dialog. Hosts own state and navigation.
import { workspaceFilePathFromHref } from '../workspace-file-links.js';

export function createSourcePanelData({
  getChatSessionById, isAssistantLikeMessage, normalizeFileChangesPayload, sourcePanelState, sourceRecordsForThread
}) {
  function chatResourceLocatorLabel(resource) {
    const locator = resource?.locator || {};
    return String(
      locator.url
      || locator.path
      || resource?.metadata?.liveWorkspacePath
      || resource?.metadata?.workspacePath
      || locator.artifactId
      || locator.taskId
      || '',
    ).trim();
  }

  function chatResourceTitle(resource) {
    return String(
      resource?.title
      || resource?.metadata?.pageTitle
      || resource?.metadata?.name
      || resource?.kind
      || 'Source',
    ).trim() || 'Source';
  }

  function chatResourceUrl(resource) {
    const candidate = String(
      resource?.locator?.url
      || resource?.metadata?.sourceUrl
      || resource?.metadata?.url
      || '',
    ).trim();
    return /^https?:\/\//i.test(candidate) ? candidate : '';
  }

  function chatResourceFilePath(resource) {
    return String(
      resource?.locator?.path
      || resource?.metadata?.liveWorkspacePath
      || resource?.metadata?.workspacePath
      || resource?.metadata?.path
      || resource?.path
      || resource?.filePath
      || '',
    ).trim();
  }

  function sourcePanelTimestamp(value) {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value || '').trim())) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || numeric <= 0) return 0;
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function sourcePanelByteLabel(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function sourcePanelResourceSize(resource) {
    return sourcePanelByteLabel(
      resource?.size
      || resource?.metadata?.size
      || resource?.metadata?.sizeBytes
      || resource?.metadata?.byteLength
      || resource?.metadata?.bytes,
    );
  }

  function sourcePanelResourceIsLink(resource) {
    return Boolean(chatResourceUrl(resource))
      || ['link', 'web_page', 'browser_page'].includes(String(resource?.kind || '').toLowerCase());
  }

  function sourcePanelResourceBucket(resource) {
    if (sourcePanelResourceIsLink(resource)) return 'links';
    const kind = String(resource?.kind || '').toLowerCase();
    const origin = String(resource?.origin || '').toLowerCase();
    const direction = String(resource?.metadata?.direction || resource?.metadata?.role || '').toLowerCase();
    if (['artifact', 'creative_asset', 'tool_result', 'task'].includes(kind)
      || ['assistant_artifact', 'task_journal', 'tool_observation'].includes(origin)
      || ['output', 'generated', 'assistant'].includes(direction)) return 'outputs';
    return 'inputs';
  }

  function sourcePanelResourceItem(resource) {
    const id = String(resource?.id || '').trim();
    const url = chatResourceUrl(resource);
    const title = chatResourceTitle(resource);
    const key = `resource:${id || url || title}`;
    return {
      key,
      type: 'resource',
      resource,
      bucket: sourcePanelResourceBucket(resource),
      updatedAt: sourcePanelTimestamp(resource?.updatedAt || resource?.createdAt || resource?.lastVisitedAt),
    };
  }

  // Scheduled results often have no registry entry (especially older jobs). Show
  // references from the delivered reply, without attaching them to future turns.
  function withAutomatedReplySources(sessionId, resources) {
    const md = globalThis.marked;
    if (!sessionId.startsWith('auto_') || !md?.walkTokens || !md.lexer) return resources;
    const history = getChatSessionById(sessionId)?.history;
    if (!Array.isArray(history)) return resources;
    const seen = new Set(resources.map(chatResourceLocatorLabel));
    const extra = [];
    for (const m of history.slice(-100).reverse()) {
      if (!isAssistantLikeMessage(m) || m.streaming) continue;
      const text = String(m.body?.text ?? m.content ?? '').slice(0, 32000);
      try {
        md.walkTokens(md.lexer(text), token => {
          if (extra.length >= 100 || !['link', 'image'].includes(token.type)) return;
          let href = String(token.href || '').trim();
          const link = /^https?:\/\//i.test(href);
          if (link) {
            try {
              const url = new URL(href);
              if (url.username || url.password) return;
            } catch { return; }
          } else {
            if (/^file:/i.test(href)) return;
            href = workspaceFilePathFromHref(href);
            if (!href || /^[\/\\]|[:\\%]|(?:^|\/)\.\.(?:\/|$)/.test(href)) return;
          }
          if (seen.has(href)) return;
          seen.add(href);
          extra.push({ id: `reply:${href}`, threadId: sessionId, origin: 'assistant_reference',
            title: link ? token.text || href : href.split('/').pop(), kind: link ? 'link' : 'artifact',
            locator: link ? { url: href } : { path: href }, createdAt: m.timestamp, updatedAt: m.timestamp });
        });
      } catch { /* Malformed Markdown must not hide registered sources. */ }
      if (extra.length >= 100) break;
    }
    return resources.concat(extra);
  }

  function sourcePanelEditItems(sessionId = window.activeChatSessionId) {
    const session = getChatSessionById(String(sessionId || '').trim());
    const aggregate = new Map();
    const records = sessionId ? sourceRecordsForThread(sessionId) : new Map();
    const agentFiles = new Set();
    const addPayload = (payload, atValue, turn = 0, runId = '', label = '', startedAt = 0) => {
      if (Array.isArray(payload?.groups) && payload.groups.length) {
        for (const g of payload.groups) {
          const id = String(g.source || '').startsWith('background:') ? g.source.slice(11) : '';
          addPayload(g.fileChanges || g, atValue, turn, id, records.get(id)?.agentName || g.label, records.get(id)?.startedAt);
        }
        return;
      }
      const payloads = [normalizeFileChangesPayload(payload)];
      const generatedAt = sourcePanelTimestamp(payload?.generatedAt);
      const at = sourcePanelTimestamp(atValue) || generatedAt;
      payloads.filter(Boolean).forEach((data) => {
        data.files.forEach((file) => {
          const displayPath = String(file.displayPath || file.path || '').trim();
          if (!displayPath) return;
          const pathValue = String(file.path || displayPath).trim();
          const key = pathValue.replace(/\\/g, '/').toLowerCase();
          if (runId) {
            const fingerprint = JSON.stringify([runId, key, generatedAt]);
            if (agentFiles.has(fingerprint)) return;
            agentFiles.add(fingerprint);
          }
          const previous = aggregate.get(key);
          const next = previous || {
            key: `edit:${key}`,
            type: 'edit',
            title: displayPath.split(/[\\/]/).pop() || displayPath,
            path: pathValue,
            displayPath,
            insertions: 0,
            deletions: 0,
            status: 'modified',
            binary: false,
            updatedAt: 0,
            editCount: 0,
          };
          next.insertions += Math.max(0, Number(file.insertions) || 0);
          next.deletions += Math.max(0, Number(file.deletions) || 0);
          next.status = String(file.status || next.status || 'modified');
          next.binary = next.binary || file.binary === true;
          next.updatedAt = Math.max(next.updatedAt, at);
          next.editCount += 1;
          (next.events ||= []).push({ at, turn, runId, label, startedAt, status: file.status });
          aggregate.set(key, next);
        });
      });
    };
    const history = Array.isArray(session?.history) ? session.history : [];
    let turn = 0;
    history.forEach(message => {
      if (message?.role === 'user') turn++;
      if (!isAssistantLikeMessage(message) || !message?.fileChanges) return;
      addPayload(message.fileChanges, message.timestamp, turn);
    });
    for (const r of records.values()) if (r.fileChanges) addPayload(r.fileChanges, r.fileChanges.generatedAt || r.completedAt, 0, r.id, r.agentName, r.startedAt);
    return Array.from(aggregate.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.title.localeCompare(b.title));
  }

  function sourcePanelMatchesItem(item, query = sourcePanelState.query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return true;
    const resource = item?.resource;
    const haystack = [
      item?.title,
      item?.displayPath,
      item?.path,
      item?.message,
      item?.author,
      item?.status,
      item?.baselineKind,
      item?.workType,
      item?.workId,
      item?.agentName,
      item?.preview,
      resource && chatResourceTitle(resource),
      resource && chatResourceLocatorLabel(resource),
      resource?.mimeType,
      resource?.kind,
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(needle);
  }

  function sourcePanelWorkspaceFiles() {
    const context = sourcePanelState.codingContext;
    const files = Array.isArray(context?.files) ? context.files : [];
    return files.map((file) => ({
      key: `workspace-file:${file.id || file.path}`,
      type: 'workspace-file',
      title: file.displayPath || file.path || 'Changed file',
      path: file.path,
      displayPath: file.displayPath || file.path,
      status: file.status,
      insertions: Number(file.insertions || 0),
      deletions: Number(file.deletions || 0),
      baselineKind: file.baselineKind,
      baselineId: file.baselineId,
      root: file.repoRoot || context?.root || '',
      file,
      updatedAt: Number(file.updatedAt || context?.generatedAt || 0),
    }));
  }

  function sourcePanelResourceMeta(resource) {
    const url = chatResourceUrl(resource);
    if (url) {
      try { return new URL(url).hostname.replace(/^www\./i, ''); } catch { return url; }
    }
    const mime = String(resource?.mimeType || resource?.metadata?.mimeType || '').trim();
    const size = sourcePanelResourceSize(resource);
    return [mime || sourcePanelFileTag(resource), size].filter(Boolean).join(' • ');
  }

  function sourcePanelFileTag(resource) {
    const mime = String(resource?.mimeType || resource?.metadata?.mimeType || '').toLowerCase();
    const pathValue = chatResourceFilePath(resource) || chatResourceTitle(resource);
    const extension = String(pathValue).split(/[./\\]/).pop()?.trim().toLowerCase() || '';
    if (mime.includes('pdf') || extension === 'pdf') return 'pdf';
    if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(extension)) return 'img';
    if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv'].includes(extension)) return 'video';
    if (['html', 'htm'].includes(extension) || mime.includes('html')) return 'html';
    if (['js', 'jsx', 'ts', 'tsx', 'css', 'scss', 'json', 'py', 'go', 'rs', 'java', 'sql', 'md'].includes(extension)) return extension.slice(0, 3);
    return extension.slice(0, 4) || 'file';
  }

  function sourcePanelSnapshot() {
    return sourcePanelState.codingContext?.roots?.find((item) => item?.repository?.vcs?.kind === 'git')?.repository
      || sourcePanelState.codingContext?.roots?.[0]?.repository
      || sourcePanelState.git?.repository
      || sourcePanelState.git
      || null;
  }

  function sourcePanelRemoteRoot() {
    const roots = Array.isArray(sourcePanelState.codingContext?.roots) ? sourcePanelState.codingContext.roots : [];
    return roots.find((item) => item?.repository?.vcs?.kind === 'git' && item?.repository?.remoteUrl)
      || roots.find((item) => item?.repository?.vcs?.kind === 'git')
      || null;
  }

  function sourcePanelRootKey(value) {
    return String(value || '').trim().replace(/\\/g, '/').toLowerCase();
  }

  function sourcePanelCountLabel(value) {
    const count = Number(value) || 0;
    return count.toLocaleString();
  }

  function sourcePanelWorkItems(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
    const contextWork = Array.isArray(sourcePanelState.codingContext?.work) ? sourcePanelState.codingContext.work : [];
    if (!sessionId) return [];
    const items = [...sourceRecordsForThread(sessionId).values()].map((record) => ({
      key: `work:background:${record.id}`,
      type: 'work',
      title: record.agentName || 'Background agent',
      displayPath: `background • ${record.id}`,
      status: record.status || 'completed',
      updatedAt: Number(record.completedAt || record.updatedAt || 0),
      workType: 'background',
      workId: record.id, startedAt: record.startedAt,
      provider: record.providerId, model: record.model, effort: record.reasoningEffort,
      agentName: record.agentName,
      agentColor: record.agentColor, assignment: record.task || record.taskTitle, taskTitle: record.taskTitle,
      preview: record.result || record.error,
      completedAt: record.completedAt || record.updatedAt,
    }));
    const contextItems = contextWork.map((item) => ({
        key: `work:${item.type}:${item.id}`,
        type: 'work',
        title: item.title || (item.type === 'task' ? 'Background task' : 'Proposal'),
        displayPath: `${item.type} • ${item.id}`,
        status: item.status || 'linked',
        updatedAt: Number(item.updatedAt || item.createdAt || 0),
        workType: item.type,
        workId: item.id,
      }));
    const seen = new Set([...items, ...contextItems].map((item) => `${item.workType}:${item.workId}`));
    contextItems.forEach((item) => {
      if (!items.some((existing) => existing.workType === item.workType && existing.workId === item.workId)) items.push(item);
    });
    const session = getChatSessionById(String(sessionId || '').trim());
    const historySeen = new Set([...seen]);
    for (const message of Array.isArray(session?.history) ? session.history : []) {
      const candidates = [
        ['task', message?.taskId || message?.backgroundTaskId, message?.taskTitle || 'Background task'],
        ['proposal', message?.proposalId, message?.proposalTitle || 'Proposal'],
        ['subagent', message?.subagentId || message?.agentId, message?.subagentName || 'Subagent'],
        ['workgroup', message?.workgroupId || message?.voiceWorkgroupId, message?.workgroupTitle || 'Agent workgroup'],
      ];
      for (const [type, idValue, titleValue] of candidates) {
        const id = String(idValue || '').trim();
        if (!id || historySeen.has(`${type}:${id}`)) continue;
        historySeen.add(`${type}:${id}`);
        items.push({
          key: `work:${type}:${id}`,
          type: 'work',
          title: String(titleValue || type).trim(),
          displayPath: `${type} • ${id}`,
          status: String(message?.taskStatus || message?.status || 'linked').trim(),
          updatedAt: Number(message?.timestamp || 0),
          workType: type,
          workId: id,
        });
      }
    }
    return items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function sourcePanelProcessItems(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
    const sid = String(sessionId || '').trim();
    return (Array.isArray(sourcePanelState.processRuns) ? sourcePanelState.processRuns : [])
      .filter((run) => {
        const runSessionId = String(run?.sessionId || run?.codingSessionId || '').trim();
        if (sid && runSessionId !== sid) return false;
        return String(run?.mode || '').toLowerCase() === 'background';
      })
      .map((run) => ({
        key: `process:${String(run?.runId || run?.id || run?.command || '')}`,
        type: 'process',
        title: String(run?.command || run?.title || 'Background process').trim() || 'Background process',
        status: String(run?.state || 'running').trim().toLowerCase(),
        cwd: String(run?.cwd || run?.workspacePath || '').trim(),
        updatedAt: sourcePanelTimestamp(run?.updatedAt || run?.startedAt),
        run,
      }))
      .filter((item) => item.key !== 'process:')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  return { withAutomatedReplySources, chatResourceLocatorLabel, chatResourceTitle, chatResourceUrl, chatResourceFilePath, sourcePanelTimestamp, sourcePanelByteLabel, sourcePanelResourceSize, sourcePanelResourceIsLink, sourcePanelResourceBucket, sourcePanelResourceItem, sourcePanelEditItems, sourcePanelMatchesItem, sourcePanelWorkspaceFiles, sourcePanelResourceMeta, sourcePanelFileTag, sourcePanelSnapshot, sourcePanelRemoteRoot, sourcePanelRootKey, sourcePanelCountLabel, sourcePanelWorkItems, sourcePanelProcessItems };
}
