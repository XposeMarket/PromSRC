/**
 * mcp-manager.ts — Prometheus MCP Client
 *
 * Manages connections to external MCP (Model Context Protocol) servers.
 * Supports stdio child-process transport and HTTP/SSE transport.
 *
 * Config stored in ~/.prometheus/mcp-servers.json
 */

import { spawn, ChildProcess } from 'child_process';
import { buildMcpServerEnv } from './mcp-server-env.js';
import { resolveStdioLaunch } from './mcp-launch.js';
import path from 'path';
import fs from 'fs';
import { log } from '../security/log-scrubber';
import { SecretVault } from '../security/vault';
import { checkImportedMcpLaunch } from '../extensions/plugin-import/activation-gate.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type MCPTransport = 'stdio' | 'sse' | 'http';

import { runMcpTool, type ToolContext, type ProgressMap } from './mcp-tool-call';

export interface MCPServerConfig {
  toolTimeoutSec?: number;
  startupTimeoutSec?: number;
  id: string;
  name: string;
  enabled: boolean;
  transport: MCPTransport;
  // compatibility alias used by some MCP clients/configs
  type?: string;
  // stdio transport
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envPassthrough?: string[];
  /** Working directory for the stdio child (absolute). Imported plugins set it to their own package/data dir. */
  cwd?: string;
  // sse/http transport
  url?: string;
  headers?: Record<string, string>;
  // metadata
  description?: string;
}

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: any;
  outputSchema?: any;
  annotations?: Record<string, unknown>;
  execution?: Record<string, unknown>;
  serverId: string;
  serverName: string;
}

export interface MCPToolResult {
  content: Array<{
    type: string; text?: string; data?: string; mimeType?: string;
    uri?: string; name?: string; title?: string;
    resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
  }>;
  isError?: boolean;
}

interface PendingRequest {
  resolve: (v: any) => void;
  reject: (e: any) => void;
}

interface MCPSession {
  progress?: ProgressMap;
  /** The server said it can run tool calls as tasks. Without that, MCP forbids sending `task`. */
  taskCalls?: boolean;
  config: MCPServerConfig;
  process?: ChildProcess;
  tools: MCPTool[];
  status: 'connecting' | 'connected' | 'error' | 'disconnected';
  error?: string;
  requestId: number;
  pendingRequests: Map<number, PendingRequest>;
  buffer: string;
  initialized: boolean;
  toolsUpdatedAt?: number;
}

export async function readJsonRpcResponse(resp: Response, timeoutMs: number, notify?: (msg: any) => void): Promise<any> {
  const contentType = resp.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    return resp.json();
  }

  const reader = resp.body?.getReader();
  if (!reader) return {};

  const decoder = new TextDecoder();
  let buffer = '';
  const started = Date.now();
  const timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
    void reader.cancel().catch(() => {});
  }, Math.max(1000, timeoutMs)) : undefined;

  try {
    while (Date.now() - started < timeoutMs) {
      const { value, done } = await reader.read();
      if (done) { buffer += decoder.decode(); break; }
      buffer += decoder.decode(value, { stream: true });

      // A ReadableStream chunk is not an SSE event boundary. Only parse fully
      // framed events; providers commonly split large tools/list payloads in
      // the middle of JSON strings.
      while (true) {
        const boundary = buffer.match(/\r?\n\r?\n/);
        if (!boundary || boundary.index == null) break;
        const eventText = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const dataLines = eventText
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice('data:'.length).replace(/^ /, ''));
        if (!dataLines.length) continue;
        const data = dataLines.join('\n');
        if (data.trim() === '[DONE]') return {};
        try {
          const msg = JSON.parse(data);
          if (msg.method && msg.id === undefined) { notify?.(msg); continue; }
          return msg;
        }
        catch (error: any) { throw new Error(`Invalid complete MCP SSE JSON event (${Buffer.byteLength(data, 'utf8')} bytes): ${error?.message || error}`); }
      }
    }
    // Tolerate a final standards-compatible event whose stream closed without
    // a trailing blank line, but never parse a still-open partial chunk.
    const finalLines = buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).replace(/^ /, ''));
    if (finalLines.length) return JSON.parse(finalLines.join('\n'));
    throw new Error(`SSE response timeout after ${timeoutMs}ms`);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

export interface MCPServerStatus {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
  tools: number;
  toolNames?: string[];
  error?: string;
  /** Last connect hit 401/403 — server requires OAuth authorization. */
  needsOAuth?: boolean;
  /** OAuth tokens are stored for this server. */
  oauthConnected?: boolean;
  toolsUpdatedAt?: number;
}

// ─── Manager ──────────────────────────────────────────────────────────────────

export class MCPManager {
  private configPath: string;
  private configDir: string;
  private sessions = new Map<string, MCPSession>();
  private configs: MCPServerConfig[] = [];
  private readonly toolsChangedListeners = new Set<(serverId: string, tools: MCPTool[]) => void>();
  // Last WWW-Authenticate hint per server from a 401/403, used to bootstrap the
  // OAuth discovery flow.
  private oauthHints = new Map<string, { wwwAuthenticate: string }>();

  /** WWW-Authenticate hint captured from the last 401/403 for this server. */
  getOAuthHint(id: string): { wwwAuthenticate: string } | undefined {
    return this.oauthHints.get(id);
  }

  constructor(configDir: string) {
    this.configDir = configDir;
    this.configPath = path.join(configDir, 'mcp-servers.json');
    this.load();
  }

  /**
   * Resolve vault: references in an env map.
   * Values like "vault:integrations.github.pat" are decrypted at spawn time.
   * Missing or expired vault entries fail the MCP connection before spawning.
   */
  private resolveEnvSecrets(env: Record<string, string>): { env: Record<string, string>; missingRefs: string[] } {
    const out: Record<string, string> = {};
    const missingRefs: string[] = [];
    let vault: SecretVault | null = null;

    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && v.startsWith('vault:')) {
        const vaultKey = v.slice('vault:'.length).trim();
        try {
          if (!vault) vault = new SecretVault(this.configDir);
          const secret = vault.get(vaultKey, `mcp:${k}`);
          if (secret) {
            out[k] = secret.expose();
          } else {
            missingRefs.push(`${k}=${v}`);
            log.warn(`[MCP] vault ref "${v}" for env var "${k}" not found — skipping`);
          }
        } catch (e: any) {
          missingRefs.push(`${k}=${v}`);
          log.warn(`[MCP] Failed to resolve vault ref "${v}": ${e.message}`);
        }
      } else if (typeof v === 'string' && v.includes('${vault:')) {
        // Inline templates keep literal text around the secret, e.g. "Bearer ${vault:plugins.x.TOKEN}".
        let missing = false;
        const resolved = v.replace(/\$\{vault:([A-Za-z0-9_.:-]+)\}/g, (_m, vaultKey: string) => {
          try {
            if (!vault) vault = new SecretVault(this.configDir);
            const secret = vault.get(vaultKey, `mcp:${k}`);
            if (secret) return secret.expose();
          } catch (e: any) {
            log.warn(`[MCP] Failed to resolve vault ref "${vaultKey}": ${e.message}`);
          }
          missing = true;
          missingRefs.push(`${k}=vault:${vaultKey}`);
          return '';
        });
        if (!missing) out[k] = resolved;
      } else {
        out[k] = v;
      }
    }
    return { env: out, missingRefs };
  }

  /** Resolve ${vault:...} templates inside stdio args (imported plugins). */
  private resolveArgSecrets(args: string[]): { args: string[]; missingRefs: string[] } {
    const map: Record<string, string> = {};
    args.forEach((a, i) => { map[`arg${i}`] = a; });
    const r = this.resolveEnvSecrets(map);
    return { args: args.map((a, i) => r.env[`arg${i}`] ?? a), missingRefs: r.missingRefs };
  }

  static normalizeTransport(raw: any): MCPTransport {
    const t = String(raw || '').trim().toLowerCase();
    if (t === 'stdio') return 'stdio';
    if (t === 'sse') return 'sse';
    if (t === 'http' || t === 'streamable_http' || t === 'streamable-http') return 'http';
    return 'stdio';
  }

  private static toStringMap(raw: any): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[String(k)] = String(v);
    }
    return out;
  }

  static normalizeConfig(raw: any, fallbackId = ''): MCPServerConfig | null {
    if (!raw || typeof raw !== 'object') return null;
    const id = String((raw as any).id || fallbackId || '').trim();
    if (!id) return null;

    const name = String((raw as any).name || id).trim() || id;
    const enabled = (raw as any).enabled !== false;
    const hasCommand = typeof (raw as any).command === 'string' && !!String((raw as any).command).trim();
    const hasUrl = typeof (raw as any).url === 'string' && !!String((raw as any).url).trim();
    const transportRaw = (raw as any).transport ?? (raw as any).type ?? (hasCommand ? 'stdio' : (hasUrl ? 'http' : ''));
    const transport = MCPManager.normalizeTransport(transportRaw);

    const cfg: MCPServerConfig = { id, name, enabled, transport };
    if (Number.isFinite(raw.startupTimeoutSec)) cfg.startupTimeoutSec = Math.min(600, Math.max(5, Math.floor(raw.startupTimeoutSec)));
    if (Number.isFinite(raw.toolTimeoutSec)) cfg.toolTimeoutSec = Math.min(3600, Math.max(1, Math.floor(raw.toolTimeoutSec)));
    if ((raw as any).description) cfg.description = String((raw as any).description);

    if (transport === 'stdio') {
      if (hasCommand) cfg.command = String((raw as any).command).trim();
      if (Array.isArray((raw as any).args)) cfg.args = (raw as any).args.map((v: any) => String(v));
      const env = MCPManager.toStringMap((raw as any).env);
      if (Object.keys(env).length > 0) cfg.env = env;
      if (Array.isArray(raw.envPassthrough)) cfg.envPassthrough = raw.envPassthrough.filter((key: unknown): key is string => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
      // Only absolute working directories survive; relative/templated values are resolved by the importer.
      if (typeof raw.cwd === 'string' && raw.cwd.trim() && path.isAbsolute(raw.cwd.trim())) cfg.cwd = path.resolve(raw.cwd.trim());
    } else {
      if (hasUrl) cfg.url = String((raw as any).url).trim();
      const headers = MCPManager.toStringMap((raw as any).headers);
      if (Object.keys(headers).length > 0) cfg.headers = headers;
    }

    return cfg;
  }

  // ── Config ─────────────────────────────────────────────────────────────────

  load(): void {
    try {
      if (fs.existsSync(this.configPath)) {
        // PowerShell's Set-Content/Out-File -Encoding UTF8 writes a BOM, which
        // made JSON.parse throw "Unexpected token" and silently dropped every
        // configured MCP server.
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf-8').replace(/^\uFEFF/, ''));
        if (Array.isArray(raw)) {
          this.configs = raw
            .map((c, i) => MCPManager.normalizeConfig(c, `server_${i + 1}`))
            .filter((c): c is MCPServerConfig => !!c);
          return;
        }

        // Compatibility: accept Cursor/Supabase style object config:
        // { "mcpServers": { "supabase": { "url": "...", "type": "http" } } }
        const mcpServers = raw?.mcpServers;
        if (mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers)) {
          this.configs = Object.entries(mcpServers)
            .map(([id, cfg]) => MCPManager.normalizeConfig({ id, ...(cfg as any) }, String(id)))
            .filter((c): c is MCPServerConfig => !!c);
          return;
        }

        this.configs = [];
      }
    } catch (e: any) {
      console.warn('[MCP] Failed to load config:', e.message);
      this.configs = [];
    }
  }

  save(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.configs, null, 2), 'utf-8');
    } catch (e: any) {
      console.warn('[MCP] Failed to save config:', e.message);
    }
  }

  getConfigs(): MCPServerConfig[] { return this.configs; }

  /** Subscribe to a refreshed MCP tool list. Used by hosts that cache model
   * tool definitions and need to invalidate them after tools/list changes. */
  onToolsChanged(listener: (serverId: string, tools: MCPTool[]) => void): () => void {
    this.toolsChangedListeners.add(listener);
    return () => this.toolsChangedListeners.delete(listener);
  }

  // ── CRIT-02 fix: validate command before accepting MCP config ─────────────────
  // MCP stdio configs spawn real processes. Validate the command is in the
  // known-safe allowlist so a prompt-injected instruction cannot register
  // an arbitrary binary as an MCP server.
  static validateStdioCommand(command: string): { valid: boolean; reason?: string } {
    if (!command || typeof command !== 'string') {
      return { valid: false, reason: 'command must be a non-empty string' };
    }

    // Resolve just the base executable name (strip path prefix if present)
    const exe = path.basename(command).toLowerCase().replace(process.platform === 'win32' ? /\.(exe|cmd|bat|ps1)$/i : /\.exe$/i, '');

    const ALLOWED_EXECUTABLES = new Set([
      // Node / JS runtimes
      'node', 'nodejs', 'npx', 'tsx', 'ts-node',
      // Python runtimes
      'python', 'python3', 'python3.11', 'python3.12', 'uvx', 'uv',
      // Package runners
      'npx', 'pnpx', 'bunx', 'deno',
      // Common MCP server wrappers
      'mcp', 'mcp-server',
    ]);

    if (!ALLOWED_EXECUTABLES.has(exe)) {
      return {
        valid: false,
        reason: `Executable "${exe}" is not in the MCP allowed-command list. ` +
          `Allowed: ${[...ALLOWED_EXECUTABLES].join(', ')}`
      };
    }

    // Block shell metacharacters in command string itself
    if (/[;&|`$><]/.test(command)) {
      return { valid: false, reason: 'command contains shell metacharacters' };
    }

    return { valid: true };
  }

  // ── CRIT-02 / HIGH-04 fix: sanitize env vars ────────────────────────────
  // Prevent attackers from injecting PATH, NODE_OPTIONS, LD_PRELOAD, etc.
  static sanitizeEnv(env: Record<string, string>): Record<string, string> {
    // Explicitly blocked env vars that could hijack process execution
    const BLOCKED_ENV_KEYS = new Set([
      'PATH', 'NODE_OPTIONS', 'NODE_PATH',
      'LD_PRELOAD', 'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', // macOS
      'PYTHONPATH', 'PYTHONSTARTUP',
      'RUBYOPT', 'RUBYLIB',
      'PERL5OPT', 'PERL5LIB',
      'HOME', 'USERPROFILE',  // prevent redirecting home dir
      'TMPDIR', 'TEMP', 'TMP', // prevent temp dir hijacking
      'SHELL', 'COMSPEC',      // prevent shell override
    ]);

    const sanitized: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (BLOCKED_ENV_KEYS.has(k.toUpperCase()) || BLOCKED_ENV_KEYS.has(k)) {
        log.warn('[MCP] Blocked dangerous env var in server config:', k);
        continue;
      }
      sanitized[k] = String(v);
    }
    return sanitized;
  }

  upsertConfig(cfg: MCPServerConfig): void {
    const normalized = MCPManager.normalizeConfig(cfg, (cfg as any)?.id || '');
    if (!normalized) {
      throw new Error('[MCP] Rejected config: invalid server object');
    }

    // Validate stdio command before persisting
    if (normalized.transport === 'stdio') {
      if (!normalized.command) {
        throw new Error(`[MCP] Rejected config for "${normalized.id}": command is required for stdio transport`);
      }
      const validation = MCPManager.validateStdioCommand(normalized.command);
      if (!validation.valid) {
        throw new Error(`[MCP] Rejected config for "${normalized.id}": ${validation.reason}`);
      }
    }
    if ((normalized.transport === 'sse' || normalized.transport === 'http') && !normalized.url) {
      throw new Error(`[MCP] Rejected config for "${normalized.id}": url is required for ${normalized.transport} transport`);
    }

    const idx = this.configs.findIndex(c => c.id === normalized.id);
    if (idx >= 0) this.configs[idx] = normalized;
    else this.configs.push(normalized);
    const live = this.sessions.get(normalized.id);
    if (live) {
      live.config.toolTimeoutSec = normalized.toolTimeoutSec;
      live.config.startupTimeoutSec = normalized.startupTimeoutSec;
    }
    this.save();
    // Defer security logging to avoid blocking the API response with file I/O
    setImmediate(() => {
      const headerCount = Object.keys(normalized.headers || {}).length;
      log.security('[MCP] Config saved for server:', normalized.id, 'transport:', normalized.transport, `headers: ${headerCount}`);
    });
  }

  deleteConfig(id: string): boolean {
    const idx = this.configs.findIndex(c => c.id === id);
    if (idx < 0) return false;
    this.configs.splice(idx, 1);
    this.save();
    this.disconnect(id);
    return true;
  }

  private normalizeTools(rawTools: any[], cfg: MCPServerConfig): MCPTool[] {
    return (Array.isArray(rawTools) ? rawTools : [])
      .map((tool: any) => ({
        name: String(tool?.name || '').trim(),
        description: String(tool?.description || ''),
        inputSchema: tool?.inputSchema || { type: 'object', properties: {} },
        outputSchema: tool?.outputSchema,
        annotations: tool?.annotations && typeof tool.annotations === 'object' ? tool.annotations : undefined,
        execution: tool?.execution && typeof tool.execution === 'object' ? tool.execution : undefined,
        serverId: cfg.id,
        serverName: cfg.name,
      }))
      .filter((tool) => tool.name);
  }

  private async setSessionTools(session: MCPSession, tools: MCPTool[]): Promise<void> {
    const previous = JSON.stringify(session.tools);
    const next = JSON.stringify(tools);
    session.tools = tools;
    session.toolsUpdatedAt = Date.now();
    try {
      const { reconcileManagedConnectionTools } = await import('../connections/tool-surface.js');
      reconcileManagedConnectionTools(session.config.id, tools.map((tool) => tool.name));
    } catch { /* canonical records are optional for legacy MCP configs */ }
    if (previous === next) return;
    for (const listener of this.toolsChangedListeners) {
      try { listener(session.config.id, tools.slice()); } catch {}
    }
  }

  /** Build headers for a live HTTP MCP request, refreshing OAuth when needed. */
  private async buildHttpHeaders(session: MCPSession): Promise<Record<string, string>> {
    const resolvedHeaders = this.resolveEnvSecrets(session.config.headers || {});
    if (resolvedHeaders.missingRefs.length > 0) {
      throw new Error(`Missing vault secret(s): ${resolvedHeaders.missingRefs.join(', ')}`);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-03-26',
      ...resolvedHeaders.env,
      ...((session as any)._sessionHeaders || {}),
    };
    const hasConfiguredAuth = Object.keys(resolvedHeaders.env).some((key) => key.toLowerCase() === 'authorization');
    if (!hasConfiguredAuth) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'authorization') delete headers[key];
      }
      try {
        const { getValidMcpAccessToken } = await import('./mcp-oauth.js');
        const token = await getValidMcpAccessToken(session.config.id);
        if (token) headers.Authorization = `Bearer ${token}`;
      } catch { /* OAuth is optional for manually authenticated servers. */ }
    }
    return headers;
  }

  /** Re-run tools/list for a live session and replace its tool snapshot. */
  async refreshTools(id: string): Promise<{ success: boolean; tools?: MCPTool[]; error?: string }> {
    const session = this.sessions.get(id);
    if (!session) return { success: false, error: `MCP server "${id}" not connected` };
    if (session.status !== 'connected') return { success: false, error: `MCP server "${id}" is ${session.status}` };

    try {
      let rawTools: any[] = [];
      if (session.config.transport === 'stdio') {
        const result = await this.sendRequest(session, 'tools/list', {});
        rawTools = result?.tools || [];
      } else {
        const cfg = session.config;
        const headers = await this.buildHttpHeaders(session);
        const response = await fetch(cfg.url!, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: session.requestId++, method: 'tools/list', params: {} }),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const data = await readJsonRpcResponse(response, 15000);
        rawTools = data?.result?.tools || data?.tools || [];
      }
      await this.setSessionTools(session, this.normalizeTools(rawTools, session.config));
      return { success: true, tools: session.tools.slice() };
    } catch (error: any) {
      return { success: false, error: String(error?.message || error) };
    }
  }

  // ── Connection ─────────────────────────────────────────────────────────────

  async connect(id: string): Promise<{ success: boolean; tools?: MCPTool[]; error?: string }> {
    const cfg = this.configs.find(c => c.id === id);
    if (!cfg) return { success: false, error: 'Server config not found' };
    if (!cfg.enabled) return { success: false, error: 'Server is disabled' };
    // Imported-plugin servers must pass the activation gate on every launch, whichever
    // path set enabled:true (generic MCP save, agent upsert, startup auto-connect).
    let gate: string | null;
    try { gate = checkImportedMcpLaunch(cfg); } catch (e: any) { gate = `Imported plugin check failed: ${e?.message || e}`; }
    if (gate) return { success: false, error: gate };

    await this.disconnect(id);

    if (cfg.transport === 'stdio') return this.connectStdio(cfg);
    if (cfg.transport === 'sse' || cfg.transport === 'http') return this.connectSSE(cfg);
    return { success: false, error: `Unknown transport: ${cfg.transport}` };
  }

  private async connectStdio(cfg: MCPServerConfig, retry = false): Promise<{ success: boolean; tools?: MCPTool[]; error?: string }> {
    if (!cfg.command) return { success: false, error: 'No command specified' };

    const session: MCPSession = {
      config: cfg,
      tools: [],
      status: 'connecting',
      requestId: 1,
      pendingRequests: new Map(),
      buffer: '',
      initialized: false,
    };
    this.sessions.set(cfg.id, session);

    return new Promise((resolve) => {
      try {
        // HIGH-04: resolve vault: refs, then sanitize env vars
        const resolvedEnv = this.resolveEnvSecrets(cfg.env || {});
        if (resolvedEnv.missingRefs.length > 0) {
          session.status = 'error';
          session.error = `Missing vault secret(s): ${resolvedEnv.missingRefs.join(', ')}`;
          resolve({ success: false, error: session.error });
          return;
        }
        const safeUserEnv = MCPManager.sanitizeEnv(resolvedEnv.env);
        const env = buildMcpServerEnv({ env: safeUserEnv, envPassthrough: cfg.envPassthrough }, process.env);

        // CRIT-02: shell: false always — args are passed as a list, not a shell string.
        // This prevents metacharacter injection via cfg.args on all platforms.
        // A declared working directory that is missing fails the launch; never fall back to the gateway's cwd.
        if (cfg.cwd && !fs.existsSync(cfg.cwd)) {
          session.status = 'error';
          session.error = `Working directory not found: ${cfg.cwd}`;
          resolve({ success: false, error: session.error });
          return;
        }
        const cwd = cfg.cwd || undefined;
        const resolvedArgs = this.resolveArgSecrets(cfg.args || []);
        if (resolvedArgs.missingRefs.length > 0) {
          session.status = 'error';
          session.error = `Missing vault secret(s): ${resolvedArgs.missingRefs.join(', ')}`;
          resolve({ success: false, error: session.error });
          return;
        }
        const launch = resolveStdioLaunch(cfg.command!, env);
        // Do not include user argv: it may contain credentials or resolved vault references.
        const started = `Started: ${[launch.command, ...launch.args].join(' ')}`;
        const proc = spawn(launch.command, [...launch.args, ...resolvedArgs.args], {
          env,
          ...(cwd ? { cwd } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,  // SECURITY: never true — prevents shell injection via args
        });

        session.process = proc;

        const seconds = (cfg.startupTimeoutSec ?? 60) * (retry ? 2 : 1);
        const active = () => this.sessions.get(cfg.id) === session && session.status === 'connecting';
        const fail = (reason: string) => {
          clearTimeout(timeout);
          if (active()) {
            session.status = 'error';
            session.error = `${reason}\n${started}`;
            try { proc.kill(); } catch {}
          }
          resolve({ success: false, error: session.error || reason });
        };
        const timeout = setTimeout(() => {
          if (!active()) return fail('Connection cancelled');
          if (retry || !this.configs.includes(cfg)) return fail(`Connection timeout (${seconds}s${retry ? ' on retry' : ''})`);
          try {
            const gate = checkImportedMcpLaunch(cfg);
            if (gate) return fail(gate);
          } catch (err: any) { return fail(err.message); }
          session.status = 'disconnected';
          try { proc.kill(); } catch {}
          resolve(this.connectStdio(cfg, true));
        }, seconds * 1000);

        proc.stdout?.on('data', (chunk: Buffer) => {
          session.buffer += chunk.toString();
          this.processBuffer(session);
        });

        proc.stderr?.on('data', (chunk: Buffer) => {
          const msg = chunk.toString().trim();
          if (msg) console.log(`[MCP:${cfg.id}] ${msg.slice(0, 200)}`);
        });

        proc.on('error', (err) => {
          fail(err.message);
        });

        proc.on('close', (code) => {
          console.log(`[MCP:${cfg.id}] Process closed (exit ${code})`);
          if (!session.initialized) fail(`MCP server closed during startup (exit ${code})`);
          if (session.status !== 'error') session.status = 'disconnected';
          for (const [, p] of session.pendingRequests) p.reject(new Error('MCP server disconnected'));
          session.pendingRequests.clear();
        });

        // Initialize handshake
        this.sendRequest(session, 'initialize', {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {}, tasks: {} },
          clientInfo: { name: 'Prometheus', version: '1.0.0' },
        }, seconds * 1000).then(async (init) => {
          if (!active()) return;
          session.taskCalls = !!init?.capabilities?.tasks?.requests?.tools?.call;
          this.sendNotification(session, 'notifications/initialized', {});

          try {
            const toolsResult = await this.sendRequest(session, 'tools/list', {}, seconds * 1000);
            if (!active()) return;
            const tools = this.normalizeTools(toolsResult?.tools || [], cfg);
            await this.setSessionTools(session, tools);
            if (!active()) return;
            clearTimeout(timeout);
            session.status = 'connected';
            session.initialized = true;
            console.log(`[MCP:${cfg.id}] Connected — ${tools.length} tool(s): ${tools.map(t => t.name).join(', ')}`);
            resolve({ success: true, tools });
          } catch {
            if (!active()) return;
            clearTimeout(timeout);
            session.status = 'connected';
            session.initialized = true;
            resolve({ success: true, tools: [] });
          }
        }).catch(e => fail(e.message));

      } catch (e: any) {
        session.status = 'error';
        session.error = e.message;
        resolve({ success: false, error: e.message });
      }
    });
  }

  private async connectSSE(cfg: MCPServerConfig): Promise<{ success: boolean; tools?: MCPTool[]; error?: string }> {
    if (!cfg.url) return { success: false, error: 'No URL specified for SSE transport' };

    const session: MCPSession = {
      config: cfg, tools: [], status: 'connecting',
      requestId: 1, pendingRequests: new Map(), buffer: '', initialized: false,
    };
    this.sessions.set(cfg.id, session);

    // MCP Streamable HTTP protocol (2025-03-26+):
    //   1. POST initialize with Accept: application/json, text/event-stream
    //   2. Send notifications/initialized
    //   3. POST tools/list
    //   4. Track Mcp-Session-Id returned by server for all subsequent requests
    const MCP_PROTOCOL_VERSION = '2025-11-25';

    try {
      const resolvedHeaders = this.resolveEnvSecrets(cfg.headers || {});
      if (resolvedHeaders.missingRefs.length > 0) {
        session.status = 'error';
        session.error = `Missing vault secret(s): ${resolvedHeaders.missingRefs.join(', ')}`;
        return { success: false, error: session.error };
      }
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
        ...resolvedHeaders.env,
      };
      // OAuth: if this server was authorized via the browser flow, attach a fresh
      // bearer token (unless the user pinned an explicit Authorization header).
      const hasExplicitAuth = Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'authorization');
      if (!hasExplicitAuth) {
        try {
          const { getValidMcpAccessToken } = await import('./mcp-oauth.js');
          const token = await getValidMcpAccessToken(cfg.id);
          if (token) baseHeaders['Authorization'] = `Bearer ${token}`;
        } catch { /* oauth optional */ }
      }
      // Debug logging
      const headerKeys = Object.keys(baseHeaders).filter(k => k !== 'Content-Type' && k !== 'Accept' && k !== 'MCP-Protocol-Version');
      console.log(`[MCP:${cfg.id}] Connecting to ${cfg.url} with ${headerKeys.length} custom headers:`, headerKeys);

      const startupMs = (cfg.startupTimeoutSec ?? 60) * 1000;
      const signal = AbortSignal.timeout(startupMs);
      // Step 1: initialize handshake
      const initResp = await fetch(cfg.url, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {}, tasks: {} },
            clientInfo: { name: 'Prometheus', version: '2.0.0' },
          },
        }),
        signal,
      });

      if (!initResp.ok) {
        session.status = 'error';
        // Try to get more details from response body for debugging
        let bodyText = '';
        try {
          bodyText = await initResp.text();
        } catch {}
        const details = bodyText ? ` — ${bodyText.slice(0, 100)}` : '';
        session.error = `HTTP ${initResp.status} ${initResp.statusText}${details}`;
        // 401/403 → this server needs OAuth authorization. Record the
        // WWW-Authenticate hint so the OAuth flow can discover the auth server.
        if (initResp.status === 401 || initResp.status === 403) {
          (session as any)._needsOAuth = true;
          (session as any)._wwwAuthenticate = initResp.headers.get('www-authenticate') || '';
          this.oauthHints.set(cfg.id, { wwwAuthenticate: (session as any)._wwwAuthenticate });
        }
        console.warn(`[MCP:${cfg.id}] Connection failed: ${session.error}`);
        return { success: false, error: session.error };
      }

      // Capture session ID if server issued one
      const mcpSessionId = initResp.headers.get('mcp-session-id') || initResp.headers.get('Mcp-Session-Id');
      const init = await readJsonRpcResponse(initResp, startupMs);
      const sessionHeaders: Record<string, string> = { ...baseHeaders };
      if (init.result?.protocolVersion) sessionHeaders['MCP-Protocol-Version'] = init.result.protocolVersion;
      session.taskCalls = !!init.result?.capabilities?.tasks?.requests?.tools?.call;
      session.requestId = 3;
      if (mcpSessionId) sessionHeaders['Mcp-Session-Id'] = mcpSessionId;

      // Step 2: send notifications/initialized (fire-and-forget, expect 202)
      fetch(cfg.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});

      // Step 3: list tools
      const toolsResp = await fetch(cfg.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        signal,
      });

      if (!toolsResp.ok) {
        // Connected but tools/list failed — still mark as connected with 0 tools
        session.status = 'connected';
        session.initialized = true;
        // Persist session headers for future callTool requests
        (session as any)._sessionHeaders = sessionHeaders;
        console.log(`[MCP:${cfg.id}] HTTP connected (tools/list HTTP ${toolsResp.status}) — 0 tool(s)`);
        return { success: true, tools: [] };
      }

      const toolsData = await readJsonRpcResponse(toolsResp, startupMs);

      const tools = this.normalizeTools(toolsData?.result?.tools || [], cfg);
      await this.setSessionTools(session, tools);
      session.status = 'connected';
      session.initialized = true;
      (session as any)._sessionHeaders = sessionHeaders;
      console.log(`[MCP:${cfg.id}] HTTP connected — ${tools.length} tool(s): ${tools.map(t => t.name).join(', ')}`);
      return { success: true, tools };
    } catch (e: any) {
      session.status = 'error';
      session.error = e.message;
      return { success: false, error: e.message };
    }
  }

  async disconnect(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    session.status = 'disconnected';
    if (session.process) { try { session.process.kill(); } catch {} }
    this.sessions.delete(id);
  }

  async disconnectAll(): Promise<void> {
    for (const id of this.sessions.keys()) await this.disconnect(id);
  }

  // ── Tool execution ─────────────────────────────────────────────────────────

  async callTool(serverId: string, toolName: string, args: Record<string, any>, ctx: ToolContext = {}): Promise<MCPToolResult> {
    const session = this.sessions.get(serverId);
    if (!session) throw new Error(`MCP server "${serverId}" not connected`);
    if (session.status !== 'connected') throw new Error(`MCP server "${serverId}" is ${session.status}`);
    const support = session.taskCalls && session.tools.find(t => t.name === toolName)?.execution?.taskSupport;
    const params = { name: toolName, arguments: args, ...(['required', 'optional'].includes(String(support)) ? { task: {} } : {}) };
    const timeout = (session.config.toolTimeoutSec ?? 120) * 1000;
    const result = await runMcpTool(`mcp__${serverId}__${toolName}`, params, timeout, ctx,
      session.progress ??= new Map(),
      (method, body, signal) => this.toolRequest(session, method, body, signal),
      taskId => { void this.toolRequest(session, 'tasks/cancel', { taskId }, AbortSignal.timeout(5000)).catch(() => {}); });
    return { content: result?.content || [{ type: 'text', text: JSON.stringify(result) }], isError: result?.isError === true };
  }

  private async toolRequest(session: MCPSession, method: string, params: object, signal: AbortSignal) {
    const id = session.requestId++;
    const headers = session.config.transport === 'stdio' ? undefined : await this.buildHttpHeaders(session);
    signal.throwIfAborted();
    const cancel = () => {
      const reason = signal.reason?.message || 'Cancelled';
      const notice = { requestId: id, reason };
      if (headers) {
        void fetch(session.config.url!, { method: 'POST', headers, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: notice })
        }).then(r => r.body?.cancel()).catch(() => {});
      } else {
        session.pendingRequests.get(id)?.reject(signal.reason);
        this.sendNotification(session, 'notifications/cancelled', notice);
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      if (!headers) {
        return await new Promise((resolve, reject) => {
          const input = session.process?.stdin;
          if (!input?.writable) return reject(new Error('MCP server disconnected'));
          session.pendingRequests.set(id, { resolve, reject });
          input.write(body + '\n', error => { if (error) reject(error); });
        });
      }
      const resp = await fetch(session.config.url!, { method: 'POST', headers, body, signal });
      if (!resp.ok) throw new Error(`MCP ${method}: HTTP ${resp.status}`);
      const data = await readJsonRpcResponse(resp, Infinity, msg => this.handleMessage(session, msg));
      if (data.id !== id) throw new Error(`Unexpected MCP response for ${method}`);
      if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      return data.result;
    } finally {
      signal.removeEventListener('abort', cancel);
      session.pendingRequests.delete(id);
    }
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  getStatus(): MCPServerStatus[] {
    let hasMcpOAuthTokens: ((id: string) => boolean) | null = null;
    try { hasMcpOAuthTokens = require('./mcp-oauth.js').hasMcpOAuthTokens; } catch {}
    return this.configs.map(cfg => {
      const session = this.sessions.get(cfg.id);
      return {
        id: cfg.id,
        name: cfg.name,
        enabled: cfg.enabled,
        status: session?.status || 'disconnected',
        tools: session?.tools.length || 0,
        toolNames: session?.tools.map(t => t.name) || [],
        error: session?.error,
        needsOAuth: Boolean((session as any)?._needsOAuth) || this.oauthHints.has(cfg.id),
        oauthConnected: hasMcpOAuthTokens ? hasMcpOAuthTokens(cfg.id) : undefined,
        toolsUpdatedAt: session?.toolsUpdatedAt,
      };
    });
  }

  getAllTools(): MCPTool[] {
    const tools: MCPTool[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === 'connected') tools.push(...session.tools);
    }
    return tools;
  }

  async startEnabledServers(options: { startup?: boolean } = {}): Promise<void> {
    const enabled = this.configs.filter(c => c.enabled);
    if (enabled.length === 0) {
      console.log('[MCP] No enabled servers configured');
      return;
    }
    console.log(`[MCP] Auto-connecting ${enabled.length} enabled server(s)...`);
    // Preserve parallel handshakes so an offline server cannot stall the rest.
    await Promise.allSettled(enabled.map(c => {
      const state = this.sessions.get(c.id)?.status;
      if (options.startup && (state === 'connected' || state === 'connecting')) return;
      return this.connect(c.id);
    }));
    const status = this.getStatus();
    const connected = status.filter(s => s.status === 'connected');
    const failed = status.filter(s => s.status === 'error');

    console.log(`[MCP] ${connected.length}/${enabled.length} server(s) connected`);

    if (failed.length > 0) {
      console.warn(`[MCP] ${failed.length} server(s) failed to connect:`);
      for (const f of failed) {
        console.warn(`  - ${f.name} (${f.id}): ${f.error}`);
      }
    }
  }

  // ── JSON-RPC ───────────────────────────────────────────────────────────────

  private processBuffer(session: MCPSession): void {
    const lines = session.buffer.split('\n');
    session.buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { this.handleMessage(session, JSON.parse(trimmed)); } catch {}
    }
  }

  private handleMessage(session: MCPSession, msg: any): void {
    if (msg?.method === 'notifications/progress') {
      session.progress?.get(msg.params?.progressToken)?.(msg.params);
      return;
    }
    if (msg?.method === 'notifications/tools/list_changed') {
      void this.refreshTools(session.config.id);
      return;
    }
    if (msg.id !== undefined && session.pendingRequests.has(msg.id)) {
      const pending = session.pendingRequests.get(msg.id)!;
      session.pendingRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else pending.resolve(msg.result);
    }
  }

  private sendRequest(session: MCPSession, method: string, params: any, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = session.requestId++;
      const timeout = setTimeout(() => {
        if (session.pendingRequests.has(id)) {
          session.pendingRequests.delete(id);
          reject(new Error(`Request timeout: ${method}`));
        }
      }, timeoutMs);

      session.pendingRequests.set(id, {
        resolve: (v) => { clearTimeout(timeout); resolve(v); },
        reject: (e) => { clearTimeout(timeout); reject(e); },
      });

      const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      if (session.process?.stdin) {
        session.process.stdin.write(msg);
      } else {
        session.pendingRequests.delete(id);
        clearTimeout(timeout);
        reject(new Error('No stdin — process not running'));
      }
    });
  }

  private sendNotification(session: MCPSession, method: string, params: any): void {
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    if (session.process?.stdin) session.process.stdin.write(msg);
  }
}

// ── Singleton ──────────────────────────────────────────────────────────────────

let _mcpManager: MCPManager | null = null;

export function getMCPManager(): MCPManager {
  if (!_mcpManager) {
    const { getConfig } = require('../config/config');
    const configDir = getConfig().getConfigDir();
    _mcpManager = new MCPManager(configDir);
  }
  return _mcpManager;
}
