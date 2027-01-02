// Native GitHub connector runtime. See §23B. Auth stays in GitHubConnector.
import { jobWaitParameter, readJobStatus } from '../../../api-plugin/remote-job-wait.js';
import type { GitHubConnector } from '../../../../integrations/connectors/github.js';
import type { PrometheusExtensionApi, PrometheusExtensionDefinition } from '../../../runtime-api.js';
import { connectorConnected, connectorStatusLabel, connectorHasCredentials, getLiveConnector, notConnected, toolError, toolOk } from '../_runtime/connector-helpers.js';

/**
 * Agents frequently send GitHub's REST name `pull_number` (or `number`) instead of
 * the schema's `pr_number`. `Number(undefined)` is NaN, which GitHub answers with a
 * misleading 404. Accept the common aliases and reject anything that is not a
 * positive integer before making the API call.
 */
export function resolvePullRequestNumber(args: any): number | null {
  const raw = args?.pr_number ?? args?.pull_number ?? args?.prNumber ?? args?.pullNumber ?? args?.number;
  const text = String(raw ?? '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

const ID = 'github';
const NAME = 'GitHub';
const tools = [
  'connector_github_list_repos',
  'connector_github_list_issues',
  'connector_github_create_issue',
  'connector_github_create_repo',
  'connector_github_list_prs',
  'connector_github_create_pr',
  'connector_github_merge_pr',
  'connector_github_get_pr',
  'connector_github_list_commits',
  'connector_github_list_check_runs',
  'connector_github_get_file',
  'connector_github_search',
  'connector_github_update_pr',
  'connector_github_close_pr',
  'connector_github_update_issue',
  'connector_github_comment',
  'connector_github_create_review',
  'connector_github_list_review_comments',
  'connector_github_api_request',
];

const GITHUB_API_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MAX_GITHUB_API_PATH_CHARS = 2000;
const MAX_GITHUB_API_BODY_CHARS = 200_000;
const MAX_GITHUB_API_RESULT_CHARS = 60_000;
const WRITE_EFFECTS = { readOnly: false, localWrite: false, externalWrite: true, destructive: false, credentialUse: true, known: true };

/**
 * api_request bodies: models often pass a JSON-encoded string (Dec 8 2026: a /graphql
 * POST got GitHub 400 "Body should be a JSON object" because the string was re-serialized
 * as a JSON string literal). Decode such a string once; reject plain text with guidance.
 */
export function normalizeGitHubApiBody(body: unknown): { body: unknown } | { error: string } {
  if (typeof body !== 'string') return { body };
  const text = body.trim();
  if (text.startsWith('"')) {
    return { error: 'body looks double-JSON-encoded. Pass it as an object, e.g. {"query": "..."}.' };
  }
  if (!text.startsWith('{') && !text.startsWith('[')) {
    return { error: 'body must be a JSON object (or array), not a plain string. Pass it as an object, e.g. {"query": "..."}.' };
  }
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { error: 'body is a string that is not valid JSON. Pass it as an object, e.g. {"query": "..."}.' };
  }
}

/** Only relative api.github.com paths: no scheme, host, traversal, or control chars. */
export function validateGitHubApiPath(path: unknown): string | null {
  const value = typeof path === 'string' ? path.trim() : '';
  if (!value) return 'path is required, for example /repos/OWNER/REPO/pulls/12.';
  if (!value.startsWith('/') || value.startsWith('//')) return 'path must be a relative GitHub API path starting with a single /.';
  if (/[\s\x00-\x1f\\]/.test(value) || /:\/\//.test(value)) return 'path must not contain whitespace, backslashes, control characters, or a URL scheme.';
  if (value.split('?')[0].split('/').some((seg) => seg === '..' || seg === '.')) return 'path must not contain . or .. segments.';
  if (value.length > MAX_GITHUB_API_PATH_CHARS) return `path must be ${MAX_GITHUB_API_PATH_CHARS} characters or fewer.`;
  return null;
}

function cleanPatch<T extends Record<string, any>>(patch: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(patch)) if (value !== undefined && value !== null && value !== '') out[key] = value;
  return out as Partial<T>;
}

function resolveIssueNumber(args: any): number | null {
  return resolvePullRequestNumber({ pr_number: args?.issue_number ?? args?.issueNumber ?? args?.pr_number ?? args?.pull_number ?? args?.number });
}

const REVIEW_EVENTS = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'];
const REVIEW_SIDES = ['LEFT', 'RIGHT'];
const MAX_REVIEW_COMMENTS = 50;
const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]+$/;

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

function reviewPrefix(args: any): { path: string } | { error: string } {
  const owner = typeof args?.owner === 'string' ? args.owner.trim() : '';
  const repo = typeof args?.repo === 'string' ? args.repo.trim() : '';
  if (!GITHUB_NAME_RE.test(owner) || !GITHUB_NAME_RE.test(repo)) return { error: 'owner and repo are required.' };
  const prNumber = resolvePullRequestNumber(args);
  if (prNumber === null) return { error: 'pr_number is required and must be a positive integer (pull request number).' };
  return { path: `/repos/${owner}/${repo}/pulls/${prNumber}` };
}

/** Pure request builder for create_review. Validates everything before any API call. */
export function buildGitHubReviewCall(args: any): { method: 'POST'; path: string; body: Record<string, unknown>; commentCount: number } | { error: string } {
  const prefix = reviewPrefix(args);
  if ('error' in prefix) return prefix;
  const summary = typeof args?.body === 'string' ? args.body.trim() : '';
  if (!summary) return { error: 'body is required: the review summary cannot be empty.' };
  const event = args?.event === undefined || args?.event === null || args?.event === '' ? 'COMMENT' : String(args.event).trim().toUpperCase();
  if (!REVIEW_EVENTS.includes(event)) return { error: `event must be one of ${REVIEW_EVENTS.join(', ')}.` };
  const rawComments = args?.comments ?? [];
  if (!Array.isArray(rawComments)) return { error: 'comments must be an array.' };
  if (rawComments.length > MAX_REVIEW_COMMENTS) return { error: `comments may contain at most ${MAX_REVIEW_COMMENTS} items.` };
  const comments: Record<string, unknown>[] = [];
  for (let i = 0; i < rawComments.length; i++) {
    const c: any = rawComments[i];
    const at = `comments[${i}]`;
    if (!c || typeof c !== 'object') return { error: `${at} must be an object.` };
    const path = typeof c.path === 'string' ? c.path.trim() : '';
    if (!path) return { error: `${at}.path is required.` };
    const line = positiveInt(c.line);
    if (line === null) return { error: `${at}.line must be a positive integer.` };
    const side = c.side === undefined || c.side === null || c.side === '' ? 'RIGHT' : String(c.side).trim().toUpperCase();
    if (!REVIEW_SIDES.includes(side)) return { error: `${at}.side must be LEFT or RIGHT.` };
    const text = typeof c.body === 'string' ? c.body.trim() : '';
    if (!text) return { error: `${at}.body is required.` };
    const out: Record<string, unknown> = { path, line, side, body: text };
    if (c.start_line !== undefined && c.start_line !== null) {
      const startLine = positiveInt(c.start_line);
      if (startLine === null || startLine > line) return { error: `${at}.start_line must be a positive integer no greater than line.` };
      out.start_line = startLine;
      const startSide = c.start_side === undefined || c.start_side === null || c.start_side === '' ? side : String(c.start_side).trim().toUpperCase();
      if (!REVIEW_SIDES.includes(startSide)) return { error: `${at}.start_side must be LEFT or RIGHT.` };
      out.start_side = startSide;
    }
    comments.push(out);
  }
  const path = `${prefix.path}/reviews`;
  const pathError = validateGitHubApiPath(path);
  if (pathError) return { error: pathError };
  const body: Record<string, unknown> = { event, body: summary, comments };
  const commitId = typeof args?.commit_id === 'string' ? args.commit_id.trim() : '';
  if (commitId) body.commit_id = commitId;
  return { method: 'POST', path, body, commentCount: comments.length };
}

/** Pure request builder for list_review_comments (read-only GET). */
export function buildGitHubReviewCommentsCall(args: any): { method: 'GET'; path: string } | { error: string } {
  const prefix = reviewPrefix(args);
  if ('error' in prefix) return prefix;
  const perPage = args?.per_page === undefined || args?.per_page === null ? 30 : positiveInt(args.per_page);
  if (perPage === null) return { error: 'per_page must be a positive integer.' };
  const path = `${prefix.path}/comments?per_page=${Math.min(perPage, 100)}`;
  const pathError = validateGitHubApiPath(path);
  if (pathError) return { error: pathError };
  return { method: 'GET', path };
}

function gh(): GitHubConnector | undefined {
  return getLiveConnector<GitHubConnector>(ID);
}
async function withConn<T>(fn: (c: GitHubConnector) => Promise<T> | T) {
  if (!connectorConnected(ID)) return notConnected(NAME);
  const c = gh();
  if (!c) return toolError(`${NAME} is unavailable.`);
  return fn(c);
}

const ext: PrometheusExtensionDefinition = {
  id: ID,
  register(api: PrometheusExtensionApi) {
    api.registerConnector({
      id: ID, name: NAME, authType: 'oauth', capabilities: ['code-hosting'], toolNames: tools,
      isConnected: () => connectorConnected(ID), hasCredentials: () => connectorHasCredentials(ID),
      describeStatus: () => connectorStatusLabel(ID),
    });

    api.registerTool({
      name: 'connector_github_list_repos',
      description: '[GitHub] List repositories for the connected GitHub account, sorted by last updated.',
      parameters: { type: 'object', required: [], properties: { per_page: { type: 'number', description: 'Number of repos to return (default: 50)' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const repos = await c.listRepos(args.per_page || 50);
        if (!Array.isArray(repos)) return toolOk(repos as any);
        return toolOk(repos.map((r: any) => `${r.full_name} — ${r.description || 'no description'} (⭐${r.stargazers_count}, updated: ${r.updated_at?.slice(0, 10)})`).join('\n'));
      }),
    });

    api.registerTool({
      name: 'connector_github_list_issues',
      description: '[GitHub] List issues for a repository.',
      parameters: { type: 'object', required: ['owner', 'repo'], properties: { owner: { type: 'string', description: 'Repository owner (username or org)' }, repo: { type: 'string', description: 'Repository name' }, state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by state (default: open)' }, per_page: { type: 'number', description: 'Issues per page (default: 30, max: 100)' }, page: { type: 'number', description: 'Page number, starting at 1 (default: 1)' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const issues = await c.listIssues(args.owner, args.repo, args.state || 'open', args.per_page || 30, Number(args.page) || 1);
        if (!issues.length) return toolOk('No issues found.');
        return toolOk(issues.map((i: any) => `#${i.number} [${i.state}] ${i.title}\n  by ${i.user?.login} | ${i.created_at?.slice(0, 10)} | labels: ${i.labels?.map((l: any) => l.name).join(', ') || 'none'}`).join('\n'));
      }),
    });

    api.registerTool({
      name: 'connector_github_create_issue',
      description: '[GitHub] Create a new issue in a repository.',
      parameters: { type: 'object', required: ['owner', 'repo', 'title'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, title: { type: 'string', description: 'Issue title' }, body: { type: 'string', description: 'Issue description (markdown supported)' }, labels: { type: 'array', items: { type: 'string' }, description: 'Label names to apply' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const issue = await c.createIssue(args.owner, args.repo, args.title, args.body || '', args.labels || []);
        return toolOk(`Issue created: #${issue.number} — ${issue.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_create_repo',
      description: '[GitHub] Create a new repository for the connected GitHub account. Requires approval before execution.',
      parameters: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'Repository name' }, description: { type: 'string', description: 'Repository description' }, private: { type: 'boolean', description: 'Whether the repository should be private. Defaults to true.' }, auto_init: { type: 'boolean', description: 'Create the repository with an initial README commit.' }, homepage: { type: 'string', description: 'Optional homepage URL' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const repo = await c.createRepo(args.name, { description: args.description || '', private: args.private !== false, autoInit: args.auto_init === true, homepage: args.homepage || '' });
        return toolOk(`Repository created: ${repo.full_name} - ${repo.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_list_prs',
      description: '[GitHub] List pull requests for a repository, newest first by default. Use page to go further back.',
      parameters: { type: 'object', required: ['owner', 'repo'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by state (default: open)' }, per_page: { type: 'number', description: 'Pull requests per page (default: 30, max: 100)' }, page: { type: 'number', description: 'Page number, starting at 1 (default: 1)' }, sort: { type: 'string', enum: ['created', 'updated', 'popularity', 'long-running'], description: 'Sort field (default: created)' }, direction: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction (default: desc, newest first)' }, base: { type: 'string', description: 'Only pull requests into this base branch' }, head: { type: 'string', description: 'Only pull requests from this head, as owner:branch' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const prs = await c.listPRs(args.owner, args.repo, args.state || 'open', args.per_page || 30, { sort: args.sort, direction: args.direction, page: args.page, base: args.base, head: args.head });
        if (!prs.length) return toolOk('No pull requests found.');
        return toolOk(prs.map((p: any) => `#${p.number} [${p.merged_at ? 'merged' : p.state}] ${p.title}\n  by ${p.user?.login} | created ${p.created_at?.slice(0, 10)} | updated ${p.updated_at?.slice(0, 10)} | ${p.head?.ref} -> ${p.base?.ref} | ${p.draft ? 'DRAFT' : 'ready'}`).join('\n'));
      }),
    });

    api.registerTool({
      name: 'connector_github_create_pr',
      description: '[GitHub] Create a pull request. Requires approval before execution.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'title', 'head', 'base'],
        properties: {
          owner: { type: 'string', description: 'Repository owner (username or org)' },
          repo: { type: 'string', description: 'Repository name' },
          title: { type: 'string', description: 'Pull request title' },
          head: { type: 'string', description: 'Head branch, or owner:branch for a fork' },
          base: { type: 'string', description: 'Base branch to merge into' },
          body: { type: 'string', description: 'Pull request description (markdown supported)' },
          draft: { type: 'boolean', description: 'Create as a draft pull request. Defaults to false.' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const pr = await c.createPullRequest(args.owner, args.repo, {
          title: args.title,
          head: args.head,
          base: args.base,
          body: args.body || '',
          draft: args.draft === true,
        });
        return toolOk(`Pull request created: #${pr.number} — ${pr.html_url}`);
      }),
    });


    api.registerTool({
      name: 'connector_github_merge_pr',
      description: '[GitHub] Merge a pull request. Requires approval in Default permissions mode; Lite mode executes automatically.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'pr_number'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          pr_number: { type: 'number', description: 'Pull request number' },
          wake_on_checks: { type: 'boolean', description: 'Main chats monitor the merged SHA by default. Set false to opt out.' },
          merge_method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'Merge strategy (default: merge)' },
          commit_title: { type: 'string', description: 'Optional merge commit title' },
          commit_message: { type: 'string', description: 'Optional merge commit message' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: { readOnly: false, localWrite: false, externalWrite: true, destructive: false, credentialUse: true, known: true },
      execute: (args: any) => withConn(async (c) => {
        const prNumber = resolvePullRequestNumber(args);
        if (prNumber === null) return toolError('pr_number is required and must be a positive integer (pull request number).');
        const result = await c.mergePullRequest(args.owner, args.repo, prNumber, {
          mergeMethod: args.merge_method || 'merge',
          commitTitle: args.commit_title,
          commitMessage: args.commit_message,
        });
        if (!result.merged) return toolError(`Pull request was not merged: ${result.message || 'GitHub rejected the merge.'}`);
        return { ...toolOk(`Pull request merged: ${result.sha || 'success'}`), extra: { mergedSha: result.sha } };
      }),
    });


    api.registerTool({
      name: 'connector_github_update_pr',
      description: '[GitHub] Update a pull request: close or reopen it (state), or change its title, body, or base branch. Requires approval in Default permissions mode.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'pr_number'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          pr_number: { type: 'number', description: 'Pull request number' },
          state: { type: 'string', enum: ['open', 'closed'], description: 'Set to closed to close the PR, open to reopen it' },
          title: { type: 'string', description: 'New title' },
          body: { type: 'string', description: 'New description (markdown)' },
          base: { type: 'string', description: 'New base branch' },
          comment: { type: 'string', description: 'Optional comment posted before the update, e.g. "Superseded by #464"' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: WRITE_EFFECTS,
      execute: (args: any) => withConn(async (c) => {
        const prNumber = resolvePullRequestNumber(args);
        if (prNumber === null) return toolError('pr_number is required and must be a positive integer (pull request number).');
        const patch = cleanPatch({ state: args.state, title: args.title, body: args.body, base: args.base });
        if (patch.state && patch.state !== 'open' && patch.state !== 'closed') return toolError('state must be open or closed.');
        const comment = typeof args.comment === 'string' ? args.comment.trim() : '';
        if (!Object.keys(patch).length && !comment) return toolError('Nothing to update: pass state, title, body, base, or comment.');
        if (comment) await c.createIssueComment(args.owner, args.repo, prNumber, comment);
        if (!Object.keys(patch).length) return toolOk(`Commented on PR #${prNumber}.`);
        const pr = await c.updatePullRequest(args.owner, args.repo, prNumber, patch as any);
        return toolOk(`PR #${pr.number} [${pr.state}] ${pr.title}${comment ? ' (comment posted)' : ''}\n  ${pr.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_close_pr',
      description: '[GitHub] Close a pull request without merging, optionally leaving a comment first (e.g. "Superseded by #464"). Requires approval in Default permissions mode.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'pr_number'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          pr_number: { type: 'number', description: 'Pull request number' },
          comment: { type: 'string', description: 'Optional closing comment' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: WRITE_EFFECTS,
      execute: (args: any) => withConn(async (c) => {
        const prNumber = resolvePullRequestNumber(args);
        if (prNumber === null) return toolError('pr_number is required and must be a positive integer (pull request number).');
        const comment = typeof args.comment === 'string' ? args.comment.trim() : '';
        if (comment) await c.createIssueComment(args.owner, args.repo, prNumber, comment);
        const pr = await c.updatePullRequest(args.owner, args.repo, prNumber, { state: 'closed' });
        if (pr.state !== 'closed') return toolError(`GitHub did not close PR #${prNumber} (state: ${pr.state}).`);
        return toolOk(`Closed PR #${pr.number}: ${pr.title}${comment ? ' (comment posted)' : ''}\n  ${pr.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_update_issue',
      description: '[GitHub] Update an issue: close or reopen it, or change its title, body, labels, or assignees. Requires approval in Default permissions mode.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'issue_number'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          issue_number: { type: 'number', description: 'Issue number' },
          state: { type: 'string', enum: ['open', 'closed'], description: 'closed to close, open to reopen' },
          state_reason: { type: 'string', enum: ['completed', 'not_planned', 'reopened'], description: 'Optional reason for the state change' },
          title: { type: 'string', description: 'New title' },
          body: { type: 'string', description: 'New body (markdown)' },
          labels: { type: 'array', items: { type: 'string' }, description: 'Replace labels with this list' },
          assignees: { type: 'array', items: { type: 'string' }, description: 'Replace assignees with this list' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: WRITE_EFFECTS,
      execute: (args: any) => withConn(async (c) => {
        const issueNumber = resolveIssueNumber(args);
        if (issueNumber === null) return toolError('issue_number is required and must be a positive integer.');
        const patch = cleanPatch({ state: args.state, state_reason: args.state_reason, title: args.title, body: args.body, labels: Array.isArray(args.labels) ? args.labels : undefined, assignees: Array.isArray(args.assignees) ? args.assignees : undefined });
        if (!Object.keys(patch).length) return toolError('Nothing to update: pass state, title, body, labels, or assignees.');
        const issue = await c.updateIssue(args.owner, args.repo, issueNumber, patch as any);
        return toolOk(`#${issue.number} [${issue.state}] ${issue.title}\n  ${issue.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_comment',
      description: '[GitHub] Post a comment on an issue or pull request. Requires approval in Default permissions mode.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'issue_number', 'body'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          issue_number: { type: 'number', description: 'Issue or pull request number' },
          body: { type: 'string', description: 'Comment text (markdown)' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: WRITE_EFFECTS,
      execute: (args: any) => withConn(async (c) => {
        const issueNumber = resolveIssueNumber(args);
        if (issueNumber === null) return toolError('issue_number is required and must be a positive integer (issue or PR number).');
        const body = typeof args.body === 'string' ? args.body.trim() : '';
        if (!body) return toolError('body is required.');
        const comment = await c.createIssueComment(args.owner, args.repo, issueNumber, body);
        return toolOk(`Comment posted: ${comment.html_url}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_create_review',
      description: '[GitHub] Post a pull request review: a summary body, an event (COMMENT, REQUEST_CHANGES, or APPROVE), and optional inline comments pinned to path + line. Requires approval in Default permissions mode.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'pr_number', 'body'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          pr_number: { type: 'number', description: 'Pull request number' },
          body: { type: 'string', description: 'Review summary (markdown)' },
          event: { type: 'string', enum: REVIEW_EVENTS, description: 'COMMENT (default), REQUEST_CHANGES, or APPROVE' },
          commit_id: { type: 'string', description: 'Optional commit SHA the review applies to (defaults to the PR head)' },
          comments: {
            type: 'array',
            description: 'Inline comments, max 50. Each needs path, line, and body. side defaults to RIGHT. Use start_line (and start_side) for a multi-line range.',
            items: {
              type: 'object',
              required: ['path', 'line', 'body'],
              properties: {
                path: { type: 'string', description: 'File path in the diff' },
                line: { type: 'number', description: 'Line number in the file (positive integer)' },
                side: { type: 'string', enum: REVIEW_SIDES, description: 'RIGHT (new code, default) or LEFT (deleted code)' },
                start_line: { type: 'number', description: 'First line of a multi-line range (must be <= line)' },
                start_side: { type: 'string', enum: REVIEW_SIDES, description: 'Side for start_line (defaults to side)' },
                body: { type: 'string', description: 'Comment text (markdown)' },
              },
            },
          },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      sideEffects: WRITE_EFFECTS,
      execute: async (args: any) => {
        const call = buildGitHubReviewCall(args);
        if ('error' in call) return toolError(call.error);
        return withConn(async (c) => {
          const res = await c.apiRequest(call.method, call.path, call.body);
          if (!res.ok) {
            const detail = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            return toolError(`GitHub rejected the review (${res.status}): ${String(detail).slice(0, 2000)}`);
          }
          const review = res.data ?? {};
          return toolOk({ id: review.id, html_url: review.html_url, state: review.state, comments_posted: call.commentCount });
        });
      },
    });

    api.registerTool({
      name: 'connector_github_list_review_comments',
      description: '[GitHub] List inline review comments on a pull request (path, line, body, author). Read-only.',
      parameters: {
        type: 'object',
        required: ['owner', 'repo', 'pr_number'],
        properties: {
          owner: { type: 'string', description: 'Repository owner' },
          repo: { type: 'string', description: 'Repository name' },
          pr_number: { type: 'number', description: 'Pull request number' },
          per_page: { type: 'number', description: 'Number of comments (default: 30, max 100)' },
        },
      },
      connectorId: ID, capability: 'code-hosting',
      execute: async (args: any) => {
        const call = buildGitHubReviewCommentsCall(args);
        if ('error' in call) return toolError(call.error);
        return withConn(async (c) => {
          const res = await c.apiRequest(call.method, call.path);
          if (!res.ok) return toolError(`GitHub returned ${res.status} while listing review comments.`);
          const items: any[] = Array.isArray(res.data) ? res.data : [];
          return toolOk(items.map((x: any) => ({
            id: x.id,
            path: x.path,
            line: x.line ?? x.original_line ?? null,
            body: String(x.body ?? '').slice(0, 500),
            user: x.user?.login ?? null,
            html_url: x.html_url,
          })));
        });
      },
    });


    api.registerTool({
      name: 'connector_github_api_request',
      description: '[GitHub] Call any GitHub REST API endpoint not covered by a first-class tool (reviews, labels, releases, workflows, branches, reactions, etc.). Paths are restricted to api.github.com. GET/HEAD are read-only; other methods use the normal external-write approval gate.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative GitHub API path beginning with /, query string allowed, e.g. /repos/OWNER/REPO/pulls/12/reviews' },
          wait_ms: jobWaitParameter,
          wake_on_checks: { type: 'boolean', description: 'Only PUT pull-request merges: monitor the merged SHA in main chats unless false.' },
          method: { type: 'string', enum: GITHUB_API_METHODS, description: 'HTTP method, default GET' },
          body: { type: 'object', description: 'Optional JSON body for write methods. JSON object or array. A JSON-encoded string is decoded once.' },
        },
      },
      connectorId: ID, capability: 'api',
      execute: (args: any, context) => withConn(async (c) => {
        const path = typeof args?.path === 'string' ? args.path.trim() : '';
        const pathError = validateGitHubApiPath(path);
        if (pathError) return toolError(pathError);
        const method = String(args?.method || 'GET').trim().toUpperCase();
        if (!GITHUB_API_METHODS.includes(method)) return toolError(`method must be one of ${GITHUB_API_METHODS.join(', ')}.`);
        let body: unknown = args?.body;
        if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
          const normalized = normalizeGitHubApiBody(body);
          if ('error' in normalized) return toolError(normalized.error);
          body = normalized.body;
          let serialized: string | undefined;
          try { serialized = JSON.stringify(body); } catch { return toolError('body must be JSON-serializable.'); }
          if (serialized === undefined) return toolError('body must be a JSON value.');
          if (serialized.length > MAX_GITHUB_API_BODY_CHARS) return toolError(`body must be ${MAX_GITHUB_API_BODY_CHARS} characters or fewer.`);
        }
        return readJobStatus('github', method, path, args?.wait_ms, async (signal, observed) => {
          const res = await c.apiRequest(method, path, body, signal);
          observed?.(res.data?.status);
          let text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);
          // A job log says what failed at its end.
          if (text.length > MAX_GITHUB_API_RESULT_CHARS && /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/\d+\/logs$/.test(path.split('?')[0])) {
            text = `[first ${text.length - MAX_GITHUB_API_RESULT_CHARS} chars of the log left out]\n${text.slice(-MAX_GITHUB_API_RESULT_CHARS)}`;
          } else if (text.length > MAX_GITHUB_API_RESULT_CHARS) text = `${text.slice(0, MAX_GITHUB_API_RESULT_CHARS)}\n...[truncated ${text.length - MAX_GITHUB_API_RESULT_CHARS} chars]`;
          const head = `GitHub API ${method} ${path} -> ${res.status}`;
          if (res.ok && method === 'PUT' && res.data?.merged === true && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/.test(path))
            return { ...toolOk(`${head}\n${text}`), extra: { mergedSha: res.data.sha } };
          return res.ok ? toolOk(text ? `${head}\n${text}` : head) : toolError(`${head}\n${text}`);
        }, context?.signal);
      }),
    });

    api.registerTool({
      name: 'connector_github_get_pr',
      description: '[GitHub] Get a single pull request by number.',
      parameters: { type: 'object', required: ['owner', 'repo', 'pr_number'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, pr_number: { type: 'number', description: 'Pull request number' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const prNumber = resolvePullRequestNumber(args);
        if (prNumber === null) return toolError('pr_number is required and must be a positive integer (pull request number).');
        const pr = await c.getPR(args.owner, args.repo, prNumber);
        return toolOk(`#${pr.number} [${pr.state}] ${pr.title}\n  ${pr.html_url}\n  ${pr.head?.ref} -> ${pr.base?.ref}\n  ${pr.body || ''}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_list_commits',
      description: '[GitHub] List recent commits for a repository.',
      parameters: { type: 'object', required: ['owner', 'repo'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, per_page: { type: 'number', description: 'Commits per page (default: 20, max: 100)' }, page: { type: 'number', description: 'Page number, starting at 1 (default: 1)' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const commits = await c.listCommits(args.owner, args.repo, args.per_page || 20, Number(args.page) || 1);
        if (!commits.length) return toolOk('No commits found.');
        return toolOk(commits.map((item: any) => `${item.sha?.slice(0, 7)} ${item.commit?.message?.split('\n')[0] || ''} (${item.commit?.author?.name || item.author?.login || 'unknown'})`).join('\n'));
      }),
    });

    api.registerTool({
      name: 'connector_github_list_check_runs',
      description: '[GitHub] List check runs for a commit SHA or branch ref.',
      parameters: { type: 'object', required: ['owner', 'repo', 'ref'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, ref: { type: 'string', description: 'Commit SHA or branch name' }, wake_on_checks: { type: 'boolean', description: 'True with a full SHA to wake this main chat when check runs settle.' }, per_page: { type: 'number', description: 'Number of check runs (default: 30)' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const runs = await c.listCheckRuns(args.owner, args.repo, args.ref, args.per_page || 30);
        if (!runs.length) return toolOk('No check runs found.');
        const reply = toolOk(runs.map((run: any) => `${run.name}: ${run.status}/${run.conclusion || 'pending'} (check-run ${run.id}, ${run.html_url || run.details_url || ''})`).join('\n'));
        return { ...reply, extra: { checks: runs.map(({ id, status, conclusion }) => ({ id, status, conclusion })) } };
      }),
    });

    api.registerTool({
      name: 'connector_github_get_file',
      description: '[GitHub] Read a file from a repository path.',
      parameters: { type: 'object', required: ['owner', 'repo', 'path'], properties: { owner: { type: 'string', description: 'Repository owner' }, repo: { type: 'string', description: 'Repository name' }, path: { type: 'string', description: 'File path in the repository' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const file = await c.getFileContents(args.owner, args.repo, args.path);
        return toolOk(`sha: ${file.sha}\n\n${file.content}`);
      }),
    });

    api.registerTool({
      name: 'connector_github_search',
      description: '[GitHub] Search GitHub. Use type="repos" to find repos, type="code" to search code, type="issues" for issues.',
      parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: 'Search query (supports GitHub search syntax, e.g., "language:typescript stars:>100")' }, type: { type: 'string', enum: ['repos', 'code', 'issues'], description: 'What to search (default: repos)' }, per_page: { type: 'number', description: 'Results per page (default: 20)' } } },
      connectorId: ID, capability: 'code-hosting',
      execute: (args: any) => withConn(async (c) => {
        const type = args.type || 'repos';
        if (type === 'code') {
          const results = await c.searchCode(args.query, args.per_page || 20);
          return toolOk(results.map((r: any) => `${r.repository?.full_name}/${r.path} (${r.html_url})`).join('\n'));
        }
        if (type === 'issues') {
          const results = await c.searchIssues(args.query, args.per_page || 20);
          return toolOk(results.map((r: any) => `#${r.number} [${r.state}] ${r.title} ${r.html_url}`).join('\n') || 'No issues found.');
        }
        const results = await c.searchRepos(args.query, args.per_page || 20);
        return toolOk(results.map((r: any) => `${r.full_name} — ${r.description || 'no description'} (⭐${r.stargazers_count})`).join('\n'));
      }),
    });
  },
};

export default ext;
