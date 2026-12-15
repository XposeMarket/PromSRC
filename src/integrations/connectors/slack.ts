// src/integrations/connectors/slack.ts
// Slack OAuth connector.
//
// SETUP REQUIRED:
//   1. Go to https://api.slack.com/apps → Create New App → From scratch
//   2. OAuth & Permissions → Add scopes: channels:history, channels:read,
//      chat:write, users:read, search:read, files:read
//   3. Use User Token Scopes for OAuth with search:read; manual bot tokens cannot search.
//   4. For user OAuth: OAuth & Permissions → Redirect URLs → add http://localhost:19421/auth/callback/slack
//   5. Set env vars: SLACK_CLIENT_ID and SLACK_CLIENT_SECRET

import { OAuthConnector, OAuthConnectorConfig, ConnectorTokens } from '../oauth-base.js';

export class SlackConnector extends OAuthConnector {
  constructor(configDir: string) {
    const cfg: OAuthConnectorConfig = {
      id: 'slack',
      name: 'Slack',
      authUrl: 'https://slack.com/oauth/v2/authorize',
      tokenUrl: 'https://slack.com/api/oauth.v2.access',
      clientId: process.env.SLACK_CLIENT_ID || '',
      clientSecret: process.env.SLACK_CLIENT_SECRET || '',
      scopes: ['channels:history', 'channels:read', 'chat:write', 'users:read', 'search:read', 'files:read', 'im:history'],
      useOfflineAccess: false,
      usePkce: false,
      callbackPort: 19421,
      callbackPath: '/auth/callback/slack',
    };
    super(cfg, configDir);
  }

  protected decorateAuthParams(params: URLSearchParams): void {
    // search:read requires a user token. Preserve the exact requested subset.
    const scopes = params.get('scope')?.split(/[ ,]+/).filter(Boolean) || [];
    if (!scopes.includes('search:read')) return;
    params.delete('scope');
    params.set('user_scope', scopes.join(','));
  }

  protected normalizeTokenResponse(data: any, refresh = false): any {
    if (!refresh && data?.ok === false) return {};
    if (refresh && (data?.ok === false || (!data?.access_token && !data?.authed_user?.access_token))) {
      throw new Error('Slack rejected the token request. Reconnect Slack in Connections.');
    }
    const user = data?.authed_user;
    if (!user?.access_token) return data;
    return { ...data, access_token: user.access_token, refresh_token: user.refresh_token,
      expires_in: user.expires_in, scope: user.scope };
  }

  protected async buildTokens(data: Record<string, any>): Promise<ConnectorTokens> {
    // Never pair a user access token with the bot's rotation credentials.
    const grant = data.authed_user?.access_token ? data.authed_user : data;
    return {
      access_token: grant.access_token,
      refresh_token: grant.refresh_token,
      expires_at: grant.expires_in ? Date.now() + grant.expires_in * 1000 : Date.now() + 365 * 24 * 60 * 60 * 1000,
      account_id: data.authed_user?.id,
      resource_id: data.team?.id,
      resource_name: data.team?.name,
      resource_kind: 'workspace',
    };
  }

  async authTest(): Promise<any> {
    return this.slackGet('auth.test');
  }

  private async slackGet(path: string, params: Record<string, string> = {}): Promise<any> {
    const token = await this.getValidAccessToken();
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`https://slack.com/api/${path}${qs ? '?' + qs : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json() as any;
    if (!data.ok) throw new Error(`Slack API error: ${data.error || 'unknown'}`);
    return data;
  }

  private async slackPost(path: string, body: any): Promise<any> {
    const token = await this.getValidAccessToken();
    const res = await fetch(`https://slack.com/api/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json() as any;
    if (!data.ok) throw new Error(`Slack API error: ${data.error || 'unknown'}`);
    return data;
  }

  async postMessage(channel: string, text: string, blocks?: any[]): Promise<any> {
    return this.slackPost('chat.postMessage', { channel, text, ...(blocks ? { blocks } : {}) });
  }

  async listChannels(limit = 100): Promise<any[]> {
    const data = await this.slackGet('conversations.list', { limit: String(limit), types: 'public_channel,private_channel' });
    return data.channels || [];
  }

  async getChannelHistory(channelId: string, limit = 20): Promise<any[]> {
    const data = await this.slackGet('conversations.history', { channel: channelId, limit: String(limit) });
    return data.messages || [];
  }

  async searchMessages(query: string, count = 20): Promise<any[]> {
    const data = await this.slackGet('search.messages', { query, count: String(count), sort: 'timestamp' });
    return data.messages?.matches || [];
  }

  async getUserInfo(userId: string): Promise<any> {
    const data = await this.slackGet('users.info', { user: userId });
    return data.user;
  }

  async getChannelInfo(channelId: string): Promise<any> {
    const data = await this.slackGet('conversations.info', { channel: channelId });
    return data.channel;
  }

  async uploadFile(channels: string, content: string, filename: string, title?: string): Promise<any> {
    return this.slackPost('files.upload', { channels, content, filename, title: title || filename });
  }
}
