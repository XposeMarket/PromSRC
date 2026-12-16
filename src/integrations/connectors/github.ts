// src/integrations/connectors/github.ts
// GitHub OAuth connector.
//
// SETUP REQUIRED:
//   1. https://github.com/settings/applications/new
//   2. Homepage URL: http://localhost:18789
//   3. Callback URL: http://localhost:19422/auth/callback/github
//   4. Set env vars: GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET

import { OAuthConnector, OAuthConnectorConfig, ConnectorTokens } from '../oauth-base.js';

export class GitHubConnector extends OAuthConnector {
  constructor(configDir: string) {
    const cfg: OAuthConnectorConfig = {
      id: 'github',
      name: 'GitHub',
      authUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      clientId: process.env.GITHUB_CLIENT_ID || '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
      scopes: ['repo', 'read:user', 'user:email', 'read:org'],
      // Desktop clients are public clients in practice; PKCE protects the
      // authorization-code exchange even when an OAuth App secret is present.
      usePkce: true,
      callbackPort: 19422,
      callbackPath: '/auth/callback/github',
      revokeUrl: 'https://api.github.com/applications/{client_id}/grant',
    };
    super(cfg, configDir);
  }

  protected async buildTokens(data: Record<string, any>): Promise<ConnectorTokens> {
    const tokens: ConnectorTokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : Date.now() + 365 * 24 * 60 * 60 * 1000,
      scope: data.scope,
      token_type: data.token_type,
    };
    try {
      const res = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${data.access_token}`, 'User-Agent': 'Prometheus-CIS' },
      });
      if (res.ok) {
        const user = await res.json() as any;
        tokens.account_email = user.email || user.login;
        tokens.account_id = String(user.id);
      }
    } catch {}
    return tokens;
  }

  // GitHub returns tokens in application/x-www-form-urlencoded unless Accept: application/json.
  // Must be public to match the base class signature.
  public async handleCallback(code: string, state: string): Promise<any> {
    const origFetch = global.fetch;
    const patchedFetch = async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('github.com/login/oauth/access_token')) {
        init = { ...init, headers: { ...(init?.headers as any), Accept: 'application/json' } };
      }
      return origFetch(url as any, init);
    };
    (global as any).fetch = patchedFetch;
    try {
      return await super.handleCallback(code, state);
    } finally {
      global.fetch = origFetch;
    }
  }

  /** Revoke the GitHub OAuth App grant before clearing the local vault token.
   * A missing/invalid provider app is surfaced to the canonical adapter, while
   * the orchestrator still clears the local session on disconnect. */
  public async revokeAccess(): Promise<void> {
    this.loadCredentialsFromVault();
    const tokens = this.loadTokens();
    if (!tokens?.access_token) return;
    if (!this.cfg.clientId || !this.cfg.clientSecret) {
      throw new Error('GitHub OAuth App credentials are required to revoke access remotely.');
    }
    const endpoint = `https://api.github.com/applications/${encodeURIComponent(this.cfg.clientId)}/grant`;
    const response = await fetch(endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64')}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Prometheus-CIS',
      },
      body: JSON.stringify({ access_token: tokens.access_token }),
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`GitHub token revocation failed (HTTP ${response.status}).`);
    }
  }

  private async ghGet(path: string): Promise<any> {
    const token = await this.getValidAccessToken();
    const res = await fetch(`https://api.github.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Prometheus-CIS', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error(`GitHub API error ${res.status}: ${await res.text().catch(() => '')}`);
    return res.json();
  }

  private async ghPost(path: string, body: any): Promise<any> {
    return this.ghWrite('POST', path, body);
  }

  private async ghWrite(method: 'POST' | 'PUT' | 'PATCH', path: string, body: any): Promise<any> {
    const token = await this.getValidAccessToken();
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Prometheus-CIS', Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`GitHub API error ${res.status}: ${await res.text().catch(() => '')}`);
    return res.json();
  }

  async getUser(): Promise<any> {
    return this.ghGet('/user');
  }

  async listRepos(perPage = 50): Promise<any[]> {
    return this.ghGet(`/user/repos?per_page=${perPage}&sort=updated`);
  }

  async getRepo(owner: string, repo: string): Promise<any> {
    return this.ghGet(`/repos/${owner}/${repo}`);
  }

  async listIssues(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open', perPage = 30, page = 1): Promise<any[]> {
    return this.ghGet(`/repos/${owner}/${repo}/issues?state=${state}&per_page=${perPage}&sort=updated${page > 1 ? `&page=${Math.floor(page)}` : ''}`);
  }

  async createIssue(owner: string, repo: string, title: string, body = '', labels: string[] = []): Promise<any> {
    return this.ghPost(`/repos/${owner}/${repo}/issues`, { title, body, labels });
  }

  async listPRs(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open', perPage = 30, options: PullListOptions = {}): Promise<any[]> {
    return this.ghGet(pullsListPath(owner, repo, state, perPage, options));
  }

  async getPR(owner: string, repo: string, prNumber: number): Promise<any> {
    return this.ghGet(`/repos/${owner}/${repo}/pulls/${prNumber}`);
  }

  async listCommits(owner: string, repo: string, perPage = 20, page = 1): Promise<any[]> {
    return this.ghGet(`/repos/${owner}/${repo}/commits?per_page=${perPage}${page > 1 ? `&page=${Math.floor(page)}` : ''}`);
  }

  async listCheckRuns(owner: string, repo: string, ref: string, perPage = 30): Promise<any[]> {
    const data = await this.ghGet(`/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=${perPage}`);
    return Array.isArray(data?.check_runs) ? data.check_runs : [];
  }

  async mergePullRequest(owner: string, repo: string, prNumber: number, options: { commitTitle?: string; commitMessage?: string; mergeMethod?: 'merge' | 'squash' | 'rebase' } = {}): Promise<any> {
    return this.ghWrite('PUT', `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
      commit_title: options.commitTitle,
      commit_message: options.commitMessage,
      merge_method: options.mergeMethod || 'merge',
    });
  }


  async createPullRequest(owner: string, repo: string, payload: { title: string; head: string; base: string; body?: string; draft?: boolean }): Promise<any> {
    return this.ghPost(`/repos/${owner}/${repo}/pulls`, payload);
  }

  /** PATCH a pull request: close/reopen (state), title, body, base. */
  async updatePullRequest(owner: string, repo: string, prNumber: number, patch: { state?: 'open' | 'closed'; title?: string; body?: string; base?: string }): Promise<any> {
    return this.ghWrite('PATCH', `/repos/${owner}/${repo}/pulls/${prNumber}`, patch);
  }

  /** PATCH an issue: close/reopen, title, body, labels, assignees. */
  async updateIssue(owner: string, repo: string, issueNumber: number, patch: { state?: 'open' | 'closed'; state_reason?: string; title?: string; body?: string; labels?: string[]; assignees?: string[] }): Promise<any> {
    return this.ghWrite('PATCH', `/repos/${owner}/${repo}/issues/${issueNumber}`, patch);
  }

  /** Comment on an issue or pull request (PRs share the issue comment API). */
  async createIssueComment(owner: string, repo: string, issueNumber: number, body: string): Promise<any> {
    return this.ghPost(`/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { body });
  }

  /**
   * Raw GitHub REST request against api.github.com for endpoints without a
   * first-class tool. Callers must validate the path; this never follows a
   * foreign host.
   */
  async apiRequest(method: string, path: string, body?: any, signal?: AbortSignal): Promise<{ status: number; ok: boolean; data: any }> {
    const token = await this.getValidAccessToken();
    const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'Prometheus-CIS',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      signal,
      body: hasBody ? JSON.stringify(body) : undefined,
    });
    const text = method === 'HEAD' ? '' : await res.text().catch(() => '');
    let data: any = text;
    if (text) { try { data = JSON.parse(text); } catch { /* keep text */ } }
    return { status: res.status, ok: res.ok, data };
  }

  async searchCode(query: string, perPage = 20): Promise<any[]> {
    const params = new URLSearchParams({ q: query, per_page: String(perPage) });
    const data = await this.ghGet(`/search/code?${params}`);
    return data.items || [];
  }

  async searchIssues(query: string, perPage = 20): Promise<any[]> {
    const q = /(?:^|\s)(?:is|type):(?:pr|issue)\b/i.test(query) ? query : `${query} is:issue`;
    const params = new URLSearchParams({ q, per_page: String(perPage) });
    const data = await this.ghGet(`/search/issues?${params}`);
    return data.items || [];
  }

  async searchRepos(query: string, perPage = 20): Promise<any[]> {
    const params = new URLSearchParams({ q: query, sort: 'stars', per_page: String(perPage) });
    const data = await this.ghGet(`/search/repositories?${params}`);
    return data.items || [];
  }

  async createRepo(name: string, options?: { description?: string; private?: boolean; autoInit?: boolean; homepage?: string }): Promise<any> {
    return this.ghPost('/user/repos', {
      name,
      description: options?.description || '',
      private: options?.private !== false,
      auto_init: options?.autoInit === true,
      homepage: options?.homepage || undefined,
    });
  }

  async getFileContents(owner: string, repo: string, path: string): Promise<{ content: string; sha: string }> {
    const data = await this.ghGet(`/repos/${owner}/${repo}/contents/${path}`);
    const content = Buffer.from(data.content, 'base64').toString('utf-8');
    return { content, sha: data.sha };
  }
}

export interface PullListOptions {
  sort?: 'created' | 'updated' | 'popularity' | 'long-running';
  direction?: 'asc' | 'desc';
  page?: number;
  base?: string;
  head?: string;
}

/**
 * Path for listing pull requests, newest first unless asked otherwise.
 * The old path sent `sort=updated` with no direction; GitHub then sorts
 * ascending, so `state: all` returned the oldest pull requests in the repo.
 */
export function pullsListPath(owner: string, repo: string, state: string, perPage: number, options: PullListOptions = {}): string {
  const params = new URLSearchParams({
    state,
    per_page: String(Math.max(1, Math.min(100, Math.floor(Number(perPage) || 30)))),
    sort: options.sort || 'created',
    direction: options.direction || 'desc',
  });
  const page = Math.floor(Number(options.page) || 1);
  if (page > 1) params.set('page', String(page));
  if (options.base) params.set('base', String(options.base));
  if (options.head) params.set('head', String(options.head));
  return `/repos/${owner}/${repo}/pulls?${params}`;
}
