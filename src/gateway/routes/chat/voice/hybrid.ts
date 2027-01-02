// All input is untrusted, including arguments supplied by the internal agent.
// Construct calls, never forward model-controlled tool names or option bags.
export const lookupName = 'voice_lookup';
const operations = ['search', 'page', 'memory', 'file', 'list', 'find', 'status', 'diff', 'log', 'work', 'issues', 'calendar', 'mail'];
export const lookupTool = {
  type: 'function', name: lookupName,
  description: 'One quick read for the current spoken question. search: public web (including current weather, markets or news); page: public URL; memory: recall; file/list: workspace relative path; find: literal workspace text; status/diff/log: Git; work: current call work; issues: owner/repo open PRs; calendar: upcoming events; mail: search. Never use for changes or substantial research.',
  parameters: { type: 'object', additionalProperties: false, required: ['operation','query'], properties: {
    operation: { type: 'string', enum: operations }, query: { type: 'string', description: 'Only the requested search terms, path or URL; empty for status. Never send private context to web search.' },
  } },
};
export function lookupCall(input: { operation?: string; query?: unknown }) {
  if (typeof input?.query !== 'string' || input.query.length > 500 || /[\x00-\x1f]/.test(input.query)) return;
  const query = input.query.trim();
  const call = (tool: string, args: Record<string, unknown>) => ({ action: 'call', tool, args });
  if (typeof input.operation !== 'string') return;
  switch (input.operation) {
    case 'search': if (query) return call('web_search', { query, max_results: 4 }); break;
    case 'page': if (/^https:\/\/[^\s@]+$/i.test(query)) return call('web_fetch', { url: query, max_chars: 3500 }); break;
    case 'memory': if (query) return call('memory', { action: 'recall', query, limit: 3 }); break;
    case 'file': case 'list': {
      if (!query || /^(?:[\\/]|[a-z]:)|[:\\]|(?:^|\/)\.[^/]+|(?:^|\/)(?:auth|credentials|secrets?)(?:\.|\/|$)|\.(?:pem|key|pfx)$/i.test(query)) return;
      return call('workspace_read', { action: input.operation === 'file' ? 'read' : 'list', path: query, num_lines: 60, max_entries: 30 });
    }
    case 'find': if (query) return call('workspace_read', { action: 'search', pattern: query, literal: true, max_results: 5 }); break;
    case 'status': case 'log': case 'diff': return call('workspace_git', { action: input.operation, limit: 5, max_chars: 3000 });
    case 'issues': if (/^[\w.-]+\/[\w.-]+$/.test(query)) { const [owner, repo] = query.split('/'); return call('connector_github', { action: 'list_prs', owner, repo, state: 'open' }); } break;
    case 'calendar': return call('connector_google_calendar_list_events', {});
    case 'mail': if (query) return call('connector_gmail', { action: 'list_emails', query, max_results: 3 }); break;
  }
}

export function lookupAnswer(tool: string, result: { result?: unknown; ok?: boolean; pending?: boolean; tool?: string }) {
  const raw = typeof result?.result === 'string' ? result.result.trim() : '';
  if (result?.ok !== true || result.pending || result.tool !== tool || !raw || /^(?:error|failed|no results|no strong match|\[error)/i.test(raw)) return;
  const web = tool === 'web_search' || tool === 'web_fetch';
  const urls = [...new Set(raw.match(/https?:\/\/[^\s<>"`\])]+/g) || [])].slice(0, 4);
  if (web && !urls.length) return;
  const lines = raw.split('\n').map((line: string) => line.trim()).filter((line: string) => line && !/^\[(?:web|\d+ quer)|^## Query|^https?:|^URL:|^Source:/i.test(line));
  const summary = lines.join(' ').replace(/&amp;/g, '&').replace(/https?:\/\/\S+|<[^>]*>|\[\d+\]|[*`#]/g, '').replace(/\s+/g,' ').trim().slice(0, 300);
  if (!summary || /(?:authorization:\s*bearer|-----BEGIN .*PRIVATE KEY|\b(?:sk|ghp|xoxb)[_-][\w-]{16,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=])/i.test(raw)) return;
  const content = web ? summary.replace(/[\[\]<>]/g, '') + '\n\n' + urls.join('\n') : '```text\n' + raw.slice(0,3500).replace(/`/g,'ˋ') + '\n```';
  return { content, speech: summary, tool };
}
