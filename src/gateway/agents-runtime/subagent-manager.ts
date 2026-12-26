/**
 * subagent-manager.ts — Modular Dynamic Subagent System
 *
 * Allows primary agents to spawn/manage specialized subagents with:
 * - Dynamic tool sets
 * - Custom constraints and instructions
 * - Persistent config files user can edit
 * - Call-time or create-time parameters
 */

import fs from 'fs';
import path from 'path';
import { TaskRecord, createTask, loadTask } from '../tasks/task-store';
import { BackgroundTaskRunner } from '../tasks/background-task-runner';
import { ensureAgentWorkspace, getAgentById, getConfig } from '../../config/config.js';
import { appendSubagentChatMessage } from './subagent-chat-store';
import type { AgentIdentity, AgentPersonality } from '../../types.js';
import { buildAgentIdentity, renderIdentityPrompt } from '../../agents/identity-generator.js';
import { resolveConfiguredAgentRouting } from '../../agents/model-routing.js';
import { writeAgentPromptFile } from '../../agents/agent-prompt-file.js';

function supportsPersistentAgent(agent: SubagentDefinition) {
  const route = resolveConfiguredAgentRouting(getConfig().getConfig(), agent, { agentType: 'subagent', fallbackToPrimary: true });
  return route.reasoningSource === 'agent_override' && route.reasoningEffort === 'persistent';
}
function validatePersistentAgent(agent: SubagentDefinition) {
  if (!supportsPersistentAgent(agent)) throw new Error('Persistent requires openai_codex/gpt-6.3-astra.');
}

export interface SubagentDefinition {
  id: string;
  name: string;
  description: string;
  
  // Execution constraints
  max_steps: number;
  timeout_ms: number;
  model?: string;  // Override from main config
  reasoning_effort?: string;
  voice?: Record<string, any>;
  pet?: string;
  executionWorkspace?: string;
  allowedWorkPaths?: string[];
  
  // Capabilities
  // Runtime access is full standard core + category tool access.
  // The remaining lists are legacy metadata only.
  allowed_tools: string[];  // Optional minimal-agent allowlist; empty = full main-chat tool system (see agent-tool-policy.ts).
  forbidden_tools: string[];  // Explicit blacklist
  mcp_servers?: string[];    // Piece 4: MCP server IDs this subagent can use
  skillIds?: string[];       // Skill playbooks attached to this subagent
  
  // Behavior
  system_instructions: string;    // Detailed personality/rules
  constraints: string[];          // "Do not hallucinate", "Return ONLY facts", etc.
  success_criteria: string;       // "When to stop and return results"
  roleType?: string;              // Base preset role, e.g. researcher, analyst, operator
  teamRole?: string;              // Team-specific role title, e.g. Website/SEO Qualifier
  teamAssignment?: string;        // Team-specific job/mission for this agent
  baseRolePrompt?: string;        // Original preset prompt used to create this agent
  identity?: AgentIdentity;        // Name/personality layer used in prompts and UI
  
  // Metadata
  created_at: number;
  modified_at: number;
  created_by: 'user' | 'ai';
  version: string;
}

export interface SubagentContextReference {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface SubagentCallRequest {
  // Identify or create subagent
  subagent_id?: string;           // e.g., "news_researcher_v1"; generated for create_if_missing when omitted
  subagent_name?: string;         // If different from ID
  
  // Task for this subagent
  task_prompt: string;            // "Extract headlines from these 3 Reuters pages"
  context_data?: Record<string, any>;  // Snapshots, URLs, etc.
  run_now?: boolean;              // default true; set false to create/ensure without executing
  delivery_mode?: 'notify_main' | 'task_panel_only';
  
  // Create new subagent if doesn't exist
  create_if_missing?: {
    name?: string;              // Display name (falls back to first line of description)
    description: string;
    // Legacy: individual tool names (metadata only)
    allowed_tools?: string[];
    forbidden_tools?: string[];
    executionWorkspace?: string;
    execution_workspace?: string;
    allowedWorkPaths?: string[];
    allowed_work_paths?: string[];
    mcp_servers?: string[];  // Piece 4
    skillIds?: string[];
    context_refs?: Array<{ title: string; content: string }>;
    system_instructions: string;
    heartbeat_instructions?: string;  // Written to HEARTBEAT.md
    constraints: string[];
    success_criteria: string;
    max_steps?: number;
    timeout_ms?: number;
    model?: string;
    reasoning_effort?: string;
    roleType?: string;          // Set when created from_role — drives model resolution
    teamRole?: string;
    teamAssignment?: string;
    baseRolePrompt?: string;
    identity?: Partial<AgentIdentity> & { personality?: Partial<AgentPersonality> };
    personality_style?: string;
    name_style?: string;
    is_team_manager?: boolean;  // If true, marks as team manager in config.json
  };
}

export interface SubagentResult {
  subagent_id: string;
  task_id: string;
  status: 'running' | 'complete' | 'failed' | 'paused' | 'spawned' | 'created';
  result_text: string;
  extracted_data?: Record<string, any>;
  error?: string;
}

const SUBAGENT_STORE_DIR = '.prometheus/subagents';

export const HEARTBEAT_SILENCE_RULE = [
  '- If no action was taken or nothing applies, reply exactly HEARTBEAT_OK and nothing else. This is the silence token and must not notify the user.',
  '- When creating or editing any HEARTBEAT.md for yourself or another agent, always keep this HEARTBEAT_OK silence rule in that file.',
].join('\n');

function ensureHeartbeatSilenceRule(content: string, title: string): string {
  const raw = String(content || '').trimEnd();
  const base = raw || `# HEARTBEAT.md - ${title}`;
  if (/heartbeat[\s_-]*ok/i.test(base) && /silence token|nothing else|must not notify/i.test(base)) {
    return `${base}\n`;
  }
  return `${base}\n\n## Silence Rule\n${HEARTBEAT_SILENCE_RULE}\n`;
}

export type DirectSubagentAssignmentValidation =
  | { ok: true }
  | { ok: false; code: 'INVALID_DELEGATION_ASSIGNMENT'; message: string };

/** Reject delegation prompts that ask the worker to create its own task. */
export function validateDirectSubagentAssignment(value: unknown): DirectSubagentAssignmentValidation {
  const assignment = String(value || '').trim();
  if (!assignment) {
    return { ok: false, code: 'INVALID_DELEGATION_ASSIGNMENT', message: 'A direct executable assignment is required.' };
  }

  const firstLine = assignment.split(/\r?\n/, 1)[0].trim().toLowerCase();
  const startsWithLifecycleVerb = /^(?:please\s+|now\s+|immediately\s+)*(?:create|start|spawn|launch|open|make|set\s+up)\b/.test(firstLine);
  const namesTaskLifecycle = /\b(?:new|fresh|brand[- ]new|independent|background|separate)\b[^.]{0,80}\b(?:task|run|job|thread)\b|\b(?:task|run|job|thread)\b[^.]{0,50}\b(?:now|itself|independent|separate)\b/.test(firstLine);
  if (startsWithLifecycleVerb && namesTaskLifecycle) {
    return {
      ok: false,
      code: 'INVALID_DELEGATION_ASSIGNMENT',
      message: 'The delegation tool already creates and starts exactly one task. Retry with the work itself as the assignment (for example, "Fix the plane controls and verify the Vita build"), not an instruction to create/start/spawn another task or run.',
    };
  }
  return { ok: true };
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(basePath: string, targetPath: string): boolean {
  const base = normalizePathForCompare(basePath);
  const target = normalizePathForCompare(targetPath);
  if (!base || !target) return false;
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class SubagentManager {
  private workspacePath: string;
  private storePath: string;
  private broadcastFn?: (data: any) => void;
  // Piece 3: references for launching real BackgroundTaskRunner
  private handleChatFn?: (...args: any[]) => Promise<any>;
  private telegramChannelRef?: any;

  constructor(
    workspacePath: string,
    broadcastFn?: (data: any) => void,
    handleChatFn?: (...args: any[]) => Promise<any>,
    telegramChannelRef?: any,
  ) {
    this.workspacePath = workspacePath;
    this.storePath = path.join(workspacePath, SUBAGENT_STORE_DIR);
    this.broadcastFn = broadcastFn;
    this.handleChatFn = handleChatFn;
    this.telegramChannelRef = telegramChannelRef ?? null;
    if (!fs.existsSync(this.storePath)) {
      fs.mkdirSync(this.storePath, { recursive: true });
    }
  }

  private normalizeWorkPath(raw: unknown): string {
    const value = String(raw || '').trim();
    if (!value) return '';
    return path.resolve(path.isAbsolute(value) ? value : path.join(this.workspacePath, value));
  }

  private normalizeAllowedWorkPaths(rawPaths?: unknown): string[] {
    const values = Array.isArray(rawPaths) ? rawPaths : [];
    const roots = [path.resolve(this.workspacePath)];
    for (const raw of values) {
      const resolved = this.normalizeWorkPath(raw);
      if (resolved) roots.push(resolved);
    }
    const seen = new Set<string>();
    return roots.filter((resolved) => {
      const key = normalizePathForCompare(resolved);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private normalizeExecutionWorkspace(rawPath: unknown, allowedWorkPaths: string[]): string {
    const resolved = this.normalizeWorkPath(rawPath) || path.resolve(this.workspacePath);
    if (!allowedWorkPaths.some((allowed) => isPathInside(allowed, resolved))) {
      throw new Error(`executionWorkspace must be inside allowedWorkPaths. Requested: ${resolved}. Allowed: ${allowedWorkPaths.join(', ')}`);
    }
    return resolved;
  }

  private contextRefsPath(agentDir: string): string {
    return path.join(agentDir, 'context-refs.json');
  }

  private normalizeContextRefInput(input: any): { title: string; content: string } | null {
    if (!input || typeof input !== 'object') return null;
    const title = String(input.title || '').trim();
    const content = String(input.content || '').trim();
    if (!title || !content) return null;
    return { title, content };
  }

  private makeContextRef(input: { title: string; content: string }): SubagentContextReference {
    const now = Date.now();
    return {
      id: `ref_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      title: input.title,
      content: input.content,
      createdAt: now,
      updatedAt: now,
    };
  }

  private loadContextRefsForAgentDir(agentDir: string): SubagentContextReference[] {
    const refsPath = this.contextRefsPath(agentDir);
    try {
      if (!fs.existsSync(refsPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(refsPath, 'utf-8'));
      const refs = Array.isArray(parsed?.refs) ? parsed.refs : [];
      return refs
        .map((ref: any) => ({
          id: String(ref?.id || '').trim(),
          title: String(ref?.title || '').trim(),
          content: String(ref?.content || '').trim(),
          createdAt: Number(ref?.createdAt) || Date.now(),
          updatedAt: Number(ref?.updatedAt) || Number(ref?.createdAt) || Date.now(),
        }))
        .filter((ref: SubagentContextReference) => ref.id && ref.title && ref.content);
    } catch {
      return [];
    }
  }

  private saveContextRefsForAgentDir(agentDir: string, refs: SubagentContextReference[]): void {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(this.contextRefsPath(agentDir), JSON.stringify({ refs }, null, 2), 'utf-8');
  }

  private applyContextRefsPatch(agentDir: string, patchValue: any, mode?: unknown): SubagentContextReference[] {
    if (patchValue === undefined) return this.loadContextRefsForAgentDir(agentDir);

    let refs = this.loadContextRefsForAgentDir(agentDir);
    const appendRefs = (items: any[]) => {
      const nextRefs = items
        .map((item) => this.normalizeContextRefInput(item))
        .filter(Boolean)
        .map((item) => this.makeContextRef(item as { title: string; content: string }));
      refs = [...refs, ...nextRefs];
    };

    if (Array.isArray(patchValue)) {
      refs = String(mode || '').toLowerCase() === 'replace' ? [] : refs;
      appendRefs(patchValue);
    } else if (patchValue && typeof patchValue === 'object') {
      if (Array.isArray(patchValue.replace)) {
        refs = [];
        appendRefs(patchValue.replace);
      }
      if (Array.isArray(patchValue.add)) {
        appendRefs(patchValue.add);
      }
      if (Array.isArray(patchValue.update)) {
        const byId = new Map(refs.map((ref) => [ref.id, ref]));
        for (const item of patchValue.update) {
          const id = String(item?.id || '').trim();
          const existing = id ? byId.get(id) : null;
          if (!existing) continue;
          const title = item.title !== undefined ? String(item.title || '').trim() : existing.title;
          const content = item.content !== undefined ? String(item.content || '').trim() : existing.content;
          if (!title || !content) continue;
          byId.set(id, { ...existing, title, content, updatedAt: Date.now() });
        }
        refs = refs.map((ref) => byId.get(ref.id) || ref);
      }
      const deletes = Array.isArray(patchValue.delete)
        ? patchValue.delete
        : Array.isArray(patchValue.remove)
          ? patchValue.remove
          : [];
      if (deletes.length > 0) {
        const ids = new Set(deletes.map((item: any) => String(typeof item === 'object' ? item?.id : item || '').trim()).filter(Boolean));
        refs = refs.filter((ref) => !ids.has(ref.id));
      }
    } else {
      throw new Error('context_refs must be an array or an object with add/update/delete/replace arrays');
    }

    this.saveContextRefsForAgentDir(agentDir, refs);
    return refs;
  }

  /**
   * Get or create a subagent and spawn it with a task
   */
  async callSubagent(
    request: SubagentCallRequest,
    parentTaskId: string,
  ): Promise<SubagentResult> {
    const subagentId = String(request.subagent_id || '').trim();
    if (!subagentId) throw new Error('subagent_id is required unless the caller generates one for create_if_missing');
    const runNow = request.run_now !== false;
    const taskPrompt = String(request.task_prompt || '').trim();
    if (runNow && !taskPrompt) {
      throw new Error('task_prompt is required when run_now=true');
    }
    if (runNow) {
      const assignmentValidation = validateDirectSubagentAssignment(taskPrompt);
      if (!assignmentValidation.ok) {
        throw new Error(`${assignmentValidation.code}: ${assignmentValidation.message}`);
      }
    }
    
    // Load existing or create new
    let definition = this.loadSubagent(subagentId);
    if (!definition && request.create_if_missing) {
      definition = this.createSubagent(subagentId, request.create_if_missing);
    }
    
    if (!definition) {
      throw new Error(`Subagent "${subagentId}" not found and no create_if_missing provided`);
    }

    // Create/ensure-only mode: do not enqueue or run anything.
    if (!runNow) {
      return {
        subagent_id: subagentId,
        task_id: '',
        status: 'created',
        result_text: `Subagent "${subagentId}" is ready (not executed).`,
        extracted_data: {
          skillIds: definition.skillIds || [],
          context_refs: this.listContextReferences(subagentId),
        },
      };
    }

    let agentArtifactWorkspace: string | undefined;
    try {
      const agentDef = getAgentById(subagentId);
      if (agentDef) agentArtifactWorkspace = ensureAgentWorkspace(agentDef);
    } catch { /* non-fatal */ }
    if (!agentArtifactWorkspace) {
      agentArtifactWorkspace = path.join(this.storePath, subagentId);
    }

    const allowedWorkPaths = this.normalizeAllowedWorkPaths(definition.allowedWorkPaths);
    const executionWorkspace = this.normalizeExecutionWorkspace(definition.executionWorkspace, allowedWorkPaths);

    // Build task for this subagent. Standalone subagents use a declared
    // allowlist for project edits, while their own subagent directory is the
    // artifact/log home.
    const subagentPrompt = this.buildSubagentPrompt(definition, taskPrompt, request.context_data, {
      mainWorkspace: executionWorkspace,
      artifactWorkspace: agentArtifactWorkspace,
      allowedWorkPaths,
    });
    const agentWorkspace = executionWorkspace;
    const agentDefinition = getAgentById(definition.id);
    const executorRouting = resolveConfiguredAgentRouting(getConfig().getConfig(), agentDefinition || definition, {
      agentType: 'subagent',
      fallbackToPrimary: true,
    });
    if (!executorRouting.model) {
      throw new Error(
        `No model is configured for subagent "${definition.id}". `
        + 'Choose a provider and model in Settings → Agents, or configure the global route in Settings → Models, then retry.',
      );
    }
    const parentTask = loadTask(parentTaskId);
    const parentTaskLink = parentTask ? parentTaskId : undefined;
    const originatingSessionId = parentTask ? undefined : parentTaskId;

    const subagentSessionId = `subagent_${subagentId}_${Date.now()}`;
    const subagentTask = createTask({
      title: `[Subagent] ${definition.name}`,
      prompt: subagentPrompt,
      originalAssignment: taskPrompt,
      sessionId: subagentSessionId,
      channel: 'web',
      subagentProfile: definition.id,  // Mark as a standalone subagent runtime.
      parentTaskId: parentTaskLink,
      originatingSessionId,
      suppressOriginDelivery: request.delivery_mode === 'task_panel_only',
      agentWorkspace,
      agentAllowedWorkPaths: allowedWorkPaths,
      executorProvider: executorRouting.model,
      executorReasoningEffort: executorRouting.reasoningEffort || undefined,
      plan: this.buildDefaultPlan(definition),
    });

    const shouldMirrorPromptToChat = String((request.context_data as any)?.trigger || '').toLowerCase() !== 'cron';
    if (shouldMirrorPromptToChat) {
      const chatMessage = appendSubagentChatMessage(subagentId, {
        role: 'user',
        content: taskPrompt,
        metadata: {
          source: 'main_agent_dispatch',
          taskId: subagentTask.id,
          parentTaskId: parentTaskLink,
          originatingSessionId,
        },
      });
      try {
        this.broadcastFn?.({
          type: 'subagent_chat_message',
          agentId: subagentId,
          message: chatMessage,
        });
      } catch {}
    }

    // Broadcast agent_spawned event to UI
    if (this.broadcastFn) {
      this.broadcastFn({
        type: 'agent_spawned',
        serverAgentId: subagentTask.id,
        name: definition.name,
        task: taskPrompt,
        isSubagent: true,
      });
    }

    // Piece 3: Actually launch BackgroundTaskRunner if handleChatFn is available
    if (this.handleChatFn) {
      const runner = new BackgroundTaskRunner(
        subagentTask.id,
        this.handleChatFn as any,
        this.broadcastFn ?? (() => {}),
        this.telegramChannelRef,
      );
      runner.start().catch((err: any) =>
        console.error(`[SubagentManager] Runner error for ${subagentTask.id}:`, err?.message)
      );

      return {
        subagent_id: subagentId,
        task_id: subagentTask.id,
        status: 'running',
        result_text: 'Subagent launched and running',
        extracted_data: undefined,
      };
    }

    // Fallback: no handleChatFn provided — task is queued for heartbeat pickup
    return {
      subagent_id: subagentId,
      task_id: subagentTask.id,
      status: 'spawned',
      result_text: 'Subagent queued for execution',
      extracted_data: undefined,
    };
  }

  /**
   * Load subagent definition from disk
   */
  private loadSubagent(id: string): SubagentDefinition | null {
    const configPath = path.join(this.storePath, id, 'config.json');
    try {
      if (!fs.existsSync(configPath)) return null;
      const content = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(content);
    } catch (err) {
      console.error(`[SubagentManager] Failed to load ${id}:`, err);
      return null;
    }
  }

  /**
   * Create and persist a new subagent definition
   */
  private createSubagent(id: string, params: SubagentCallRequest['create_if_missing']): SubagentDefinition {
    if (!params) throw new Error('create_if_missing required');
    const description = String(params.description || '').trim();
    const systemInstructions = String(params.system_instructions || '').trim();
    const successCriteria = String(params.success_criteria || '').trim();
    const constraints = Array.isArray(params.constraints) ? params.constraints.map((value: any) => String(value || '').trim()).filter(Boolean) : [];
    if (!description) throw new Error('create_if_missing.description is required');
    if (!systemInstructions) throw new Error('create_if_missing.system_instructions is required');
    if (!successCriteria) throw new Error('create_if_missing.success_criteria is required');
    const allowedWorkPaths = this.normalizeAllowedWorkPaths(params.allowedWorkPaths ?? params.allowed_work_paths);
    const executionWorkspace = this.normalizeExecutionWorkspace(params.executionWorkspace ?? params.execution_workspace, allowedWorkPaths);

    const identity = buildAgentIdentity({
      id,
      explicitName: params.name,
      description,
      roleType: params.roleType,
      teamRole: params.teamRole,
      teamAssignment: params.teamAssignment,
      identity: params.identity,
      personalityStyle: params.personality_style,
      nameStyle: params.name_style,
    });

    const definition: SubagentDefinition = {
      id,
      name: identity.displayName,
      description: params.description,
      max_steps: params.max_steps ?? 20,
      timeout_ms: params.timeout_ms ?? 300_000,
      model: params.model,
      reasoning_effort: params.reasoning_effort,
      voice: (params as any).voice && typeof (params as any).voice === 'object' ? (params as any).voice : undefined,
      executionWorkspace,
      allowedWorkPaths,
      allowed_tools: Array.isArray(params.allowed_tools) ? params.allowed_tools.map(String) : [],
      forbidden_tools: Array.isArray(params.forbidden_tools) ? params.forbidden_tools.map(String) : [],
      mcp_servers: Array.isArray(params.mcp_servers) ? params.mcp_servers.map(String) : [],
      skillIds: Array.isArray(params.skillIds) ? Array.from(new Set(params.skillIds.map((s: any) => String(s || '').trim()).filter(Boolean))) : [],
      system_instructions: systemInstructions,
      constraints,
      success_criteria: successCriteria,
      roleType: params.roleType,
      teamRole: params.teamRole,
      teamAssignment: params.teamAssignment,
      baseRolePrompt: params.baseRolePrompt,
      identity,
      created_at: Date.now(),
      modified_at: Date.now(),
      created_by: 'ai',
      version: '1.0',
    } as any;

    if (definition.reasoning_effort === 'persistent') validatePersistentAgent(definition);
    // Persist
    const agentDir = path.join(this.storePath, id);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, 'config.json'),
      JSON.stringify(definition, null, 2),
    );

    // Write the editable, per-agent identity contract.
    writeAgentPromptFile(agentDir, this.buildAgentPromptFile(definition));

    // Keep a legacy HEARTBEAT.md instructions file for schedule-job previews and imports.
    const heartbeatPath = path.join(agentDir, 'HEARTBEAT.md');
    const heartbeatContent = ensureHeartbeatSilenceRule(
      params.heartbeat_instructions
        ? String(params.heartbeat_instructions).trim()
        : [
          `# HEARTBEAT.md - ${definition.name}`,
          '',
          '## Heartbeat Checklist',
          '- Review queued one-off tasks (if any).',
          '- Perform only clearly actionable work from this role.',
          '- Write outputs to files in this workspace.',
          '- If no action was taken or nothing applies, reply exactly HEARTBEAT_OK and nothing else. This is the silence token and must not notify the user.',
          '- When creating or editing any HEARTBEAT.md for yourself or another agent, always keep this HEARTBEAT_OK silence rule in that file.',
        ].join('\n'),
      definition.name,
    );
    fs.writeFileSync(heartbeatPath, heartbeatContent, 'utf-8');

    const memoryPath = path.join(agentDir, 'MEMORY.md');
    if (!fs.existsSync(memoryPath)) {
      fs.writeFileSync(memoryPath, [
        `# MEMORY.md - ${definition.name}`,
        '',
        'Persistent notes for this standalone subagent.',
        '',
        'Use this for durable observations, decisions, open threads, and follow-up context that belongs to this subagent.',
      ].join('\n'), 'utf-8');
    }

    if (params.context_refs !== undefined) {
      this.applyContextRefsPatch(agentDir, params.context_refs, 'replace');
    }

    // Register into config.json agents array so agent_list() can see it
    this.registerInConfig(definition, { isTeamManager: params.is_team_manager === true });

    console.log(`[SubagentManager] Created new subagent: ${id}`);
    return definition;
  }

  /**
   * Build system prompt file that user can edit
   */
  private buildAgentPromptFile(def: SubagentDefinition): string {
    // This file is read into every run of the agent, so it only states things that are true
    // for every run. It does not say whether the agent is on a team (membership changes after
    // creation; the runtime actor line states it per run), and it does not print max_steps or
    // timeout_ms (stored, but nothing enforces them, so printing them told agents they had
    // 20 steps and 5 minutes). Sections with nothing in them are left out.
    const section = (heading: string, ...body: string[]): string[] => {
      const text = body.map((line) => String(line || '').trim()).filter(Boolean);
      return text.length ? ['', heading, ...text] : [];
    };
    const constraints = (def.constraints || []).map((c) => String(c || '').trim()).filter(Boolean);
    const forbidden = (def.forbidden_tools || []).map((t: string) => String(t || '').trim()).filter(Boolean);

    return [
      `# ${def.name}`,
      ``,
      def.description,
      ``,
      renderIdentityPrompt(def.identity),
      ...section(
        `## Base Preset Role`,
        def.roleType ? `Role: ${def.roleType}` : '',
        def.baseRolePrompt ? `Preset prompt:\n${def.baseRolePrompt}` : '',
      ),
      ...section(`## Team Role`, def.teamRole || ''),
      ...section(`## Team Assignment`, def.teamAssignment || ''),
      ``,
      `## How You Run`,
      `You run as your own agent with the standard Prometheus tools and rules. You do not inherit the main chat's persona, user profile or memory; your private MEMORY.md is your long-term memory.`,
      `Answer as this named agent and keep your own scratch files in your agent workspace when practical.`,
      ``,
      `## Instructions`,
      def.system_instructions,
      ...section(`## Constraints (DO NOT VIOLATE)`, ...constraints.map((c) => `- ${c}`)),
      ...section(`## Success Criteria`, def.success_criteria),
      ...section(`## Forbidden Tools`, ...forbidden.map((t: string) => `- ${t}`)),
      ``,
    ].join('\n');
  }

  /**
   * Build the task prompt that includes context data
   */
  private buildSubagentPrompt(
    def: SubagentDefinition,
    taskPrompt: string,
    contextData?: Record<string, any>,
    workspaceInfo?: { mainWorkspace: string; artifactWorkspace: string; allowedWorkPaths?: string[] },
  ): string {
    const contextSection = contextData
      ? `\n\nCONTEXT DATA:\n${JSON.stringify(contextData, null, 2)}`
      : '';
    const attachedSkills = Array.isArray(def.skillIds)
      ? Array.from(new Set(def.skillIds.map((s: any) => String(s || '').trim()).filter(Boolean)))
      : [];
    const attachedSkillsSection = attachedSkills.length
      ? [
          `ATTACHED SKILLS:`,
          `Before acting, call skill_read for each relevant attached skill ID and follow the loaded instructions.`,
          ...attachedSkills.map((id) => `- ${id}`),
          ``,
        ].join('\n')
      : '';

    return [
      `[SUBAGENT: ${def.name}]`,
      ``,
      `IDENTITY: Follow your AGENT.md identity. You are a standalone subagent unless this task explicitly says you are serving inside a managed team.`,
      ``,
      workspaceInfo
        ? [
            `WORKSPACE RULES:`,
            `- Default execution workspace: ${workspaceInfo.mainWorkspace}`,
            `- Allowed work paths:`,
            ...(workspaceInfo.allowedWorkPaths || [workspaceInfo.mainWorkspace]).map((p) => `  - ${p}`),
            `- Subagent artifact workspace for your own outputs, logs, and scratch files: ${workspaceInfo.artifactWorkspace}`,
            `- File tools and run_command must stay inside the allowed work paths.`,
            ``,
          ].join('\n')
        : '',
      attachedSkillsSection,
      `TASK STATUS: This task/run already exists. Execute the assignment directly. Do not create, start, spawn, or delegate another task merely to perform this assignment.`,
      `ASSIGNMENT: ${taskPrompt}`,
      contextSection,
      ``,
      ...((def.constraints || []).length
        ? [`CONSTRAINTS:`, def.constraints.map(c => `• ${c}`).join('\n'), ``]
        : []),
      `SUCCESS CRITERIA: ${def.success_criteria}`,
    ].join('\n');
  }

  /**
   * Build a default plan for subagent execution
   */
  private buildDefaultPlan(def: SubagentDefinition): any[] {
    return [
      {
        index: 0,
	        description: `Execute ${def.name}`,
        status: 'pending',
      },
      {
        index: 1,
        description: `Validate results against success criteria`,
        status: 'pending',
      },
      {
        index: 2,
        description: `Return extracted data to parent task`,
        status: 'pending',
      },
    ];
  }

  /**
   * Register a subagent definition into the global config.json agents array.
   * This keeps spawn_subagent and agent_list in sync.
   */
  private registerInConfig(def: SubagentDefinition, opts: { isTeamManager?: boolean } = {}): void {
    try {
      const configManager = getConfig();
      const config = configManager.getConfig();
      const agents: any[] = Array.isArray(config.agents) ? [...config.agents] : [];

      // Skip if already registered (idempotent)
      if (agents.some((a: any) => a.id === def.id)) return;

      const entry: any = {
        id: def.id,
        name: def.name,
        description: def.description,
        workspace: path.join(this.storePath, def.id),
        executionWorkspace: def.executionWorkspace || this.workspacePath,
        allowedWorkPaths: this.normalizeAllowedWorkPaths(def.allowedWorkPaths),
        skillIds: def.skillIds || [],
        model: def.model,
        reasoning_effort: def.reasoning_effort,
        maxSteps: def.max_steps,
        subagentType: 'dynamic',
        createdAt: def.created_at,
        createdBy: def.created_by,
      };

      if (opts.isTeamManager) entry.isTeamManager = true;
      if (def.roleType) entry.roleType = def.roleType;
      if (def.teamRole) entry.teamRole = def.teamRole;
      if (def.teamAssignment) entry.teamAssignment = def.teamAssignment;
      if (def.identity) entry.identity = def.identity;
      if (def.voice && typeof def.voice === 'object') entry.voice = def.voice;
      if (def.pet) entry.pet = def.pet;
	      agents.push(entry);
      configManager.updateConfig({ agents } as any);
      console.log(`[SubagentManager] Registered "${def.id}" into config.json (isTeamManager=${!!opts.isTeamManager})`);
    } catch (err: any) {
      console.warn(`[SubagentManager] Could not register "${def.id}" in config:`, err?.message ?? err);
    }
  }

  /**
   * Directly update a dynamic subagent profile and keep its persisted files plus
   * global config entry in sync. This is the API counterpart to spawn_subagent.
   */
  updateSubagent(id: string, patch: Record<string, any>): SubagentDefinition {
    const safeId = String(id || '').trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
      throw new Error('agent_id must contain only letters, numbers, underscores, or hyphens');
    }

    const existing = this.loadSubagent(safeId);
    if (!existing) {
      throw new Error(`Dynamic subagent "${safeId}" not found. Call agent_list first to confirm the ID.`);
    }

    const next: SubagentDefinition = { ...existing };

    // The global config entry is what model routing reads and what Settings edits. This agent's
    // own config.json can be older. When the patch does not set model or reasoning effort, mirror
    // the global entry, including a missing value: Settings removes the field to mean "inherit",
    // so absence is a choice too. Otherwise any unrelated update (new instructions, say) wrote the
    // older file value back over what was chosen in Settings. The agent's own file is only the
    // fallback when it has no global entry at all.
    try {
      const liveAgents: any[] = Array.isArray((getConfig().getConfig() as any).agents) ? (getConfig().getConfig() as any).agents : [];
      const liveEntry = liveAgents.find((a: any) => a?.id === safeId);
      const liveModel = String(liveEntry?.model || '').trim();
      const liveEffort = String(liveEntry?.reasoning_effort || '').trim();
      if (liveEntry) {
        if (patch.model === undefined) next.model = liveModel || undefined;
        if (patch.reasoning_effort === undefined && patch.reasoningEffort === undefined) {
          next.reasoning_effort = liveEffort || undefined;
        }
      }
    } catch {
      // No readable global config: fall back to this agent's own saved values.
    }

    const stringFields: Array<keyof SubagentDefinition> = [
      'description',
      'system_instructions',
      'success_criteria',
      'teamRole',
      'teamAssignment',
      'model',
      'executionWorkspace',
    ];

    if (patch.name !== undefined) {
      const newName = String(patch.name || '').trim();
      if (!newName) throw new Error('name cannot be empty');
      next.name = newName.slice(0, 80);
    }

    for (const field of stringFields) {
      if (patch[field] !== undefined) {
        const value = String(patch[field] ?? '').trim();
        if (field === 'model' && !value) {
          delete (next as any).model;
        } else {
          (next as any)[field] = value;
        }
      }
    }

	    const arrayFields = ['allowed_tools', 'forbidden_tools', 'constraints', 'skillIds'] as const;
    for (const field of arrayFields) {
      if (patch[field] !== undefined) {
        if (!Array.isArray(patch[field])) throw new Error(`${field} must be an array`);
        (next as any)[field] = patch[field].map((v: any) => String(v).trim()).filter(Boolean);
      }
    }

    if (patch.max_steps !== undefined) {
      const value = Math.max(1, Math.min(200, Math.floor(Number(patch.max_steps) || 0)));
      if (!value) throw new Error('max_steps must be a positive number');
      next.max_steps = value;
    }

    if (patch.timeout_ms !== undefined) {
      const value = Math.max(1_000, Math.min(86_400_000, Math.floor(Number(patch.timeout_ms) || 0)));
      if (!value) throw new Error('timeout_ms must be a positive number');
      next.timeout_ms = value;
    }

    const identityPatch = patch.identity && typeof patch.identity === 'object' ? patch.identity : undefined;
    const shouldRefreshIdentity = !!identityPatch
      || patch.personality_style !== undefined
      || patch.name_style !== undefined
      || patch.name !== undefined
      || patch.description !== undefined
      || patch.teamRole !== undefined
      || patch.teamAssignment !== undefined;
    if (shouldRefreshIdentity) {
      const mergedIdentity: any = identityPatch ? { ...(next.identity || {}), ...identityPatch } : { ...(next.identity || {}) };
      if (patch.name !== undefined && !identityPatch?.displayName) {
        mergedIdentity.displayName = next.name;
        mergedIdentity.shortName = next.name;
      }
      next.identity = buildAgentIdentity({
        id: next.id,
        explicitName: next.name,
        description: next.description,
        roleType: next.roleType,
        teamRole: next.teamRole,
        teamAssignment: next.teamAssignment,
        identity: mergedIdentity,
        personalityStyle: patch.personality_style,
        nameStyle: patch.name_style,
      });
      next.name = next.identity.displayName;
    }

    if (patch.allowedWorkPaths !== undefined || patch.allowed_work_paths !== undefined) {
      next.allowedWorkPaths = this.normalizeAllowedWorkPaths(patch.allowedWorkPaths ?? patch.allowed_work_paths);
    } else {
      next.allowedWorkPaths = this.normalizeAllowedWorkPaths(next.allowedWorkPaths);
    }
    if (patch.executionWorkspace !== undefined || patch.execution_workspace !== undefined || !next.executionWorkspace) {
      next.executionWorkspace = this.normalizeExecutionWorkspace(patch.executionWorkspace ?? patch.execution_workspace ?? next.executionWorkspace, next.allowedWorkPaths);
    } else {
      next.executionWorkspace = this.normalizeExecutionWorkspace(next.executionWorkspace, next.allowedWorkPaths);
    }

    if (patch.reasoning_effort !== undefined || patch.reasoningEffort !== undefined) {
      const reasoningEffort = String(patch.reasoning_effort ?? patch.reasoningEffort ?? '').trim().toLowerCase();
      const allowedReasoningEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
      if (!reasoningEffort) {
        delete next.reasoning_effort;
      } else if (!allowedReasoningEfforts.has(reasoningEffort)) {
        throw new Error(`reasoning_effort must be one of: ${Array.from(allowedReasoningEfforts).join(', ')}, or an empty string to clear`);
      } else {
        next.reasoning_effort = reasoningEffort;
      }
    }
    if (next.reasoning_effort === 'persistent') {
      if (patch.reasoning_effort !== undefined || patch.reasoningEffort !== undefined) validatePersistentAgent(next);
      else if (patch.model !== undefined && !supportsPersistentAgent(next)) delete next.reasoning_effort;
    }
    if (patch.pet !== undefined) {
      // Empty string (or an invalid id) clears the pet back to auto (hash of the agent id).
      const pet = String(patch.pet ?? '').trim().toLowerCase();
      if (/^[a-z0-9-]{1,24}$/.test(pet)) (next as any).pet = pet;
      else delete (next as any).pet;
    }
    if (patch.voice !== undefined) {
      if (patch.voice && typeof patch.voice === 'object') next.voice = patch.voice;
      else delete (next as any).voice;
    }

    next.modified_at = Date.now();

    const agentDir = path.join(this.storePath, safeId);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify(next, null, 2), 'utf-8');
    writeAgentPromptFile(agentDir, this.buildAgentPromptFile(next));

    if (patch.heartbeat_instructions !== undefined) {
      const heartbeat = ensureHeartbeatSilenceRule(String(patch.heartbeat_instructions || '').trim(), next.name);
      fs.writeFileSync(path.join(agentDir, 'HEARTBEAT.md'), heartbeat, 'utf-8');
    }

    if (patch.context_refs !== undefined) {
      this.applyContextRefsPatch(agentDir, patch.context_refs, patch.context_refs_mode);
    }

    const configManager = getConfig();
    const config = configManager.getConfig();
    const agents: any[] = Array.isArray(config.agents) ? [...config.agents] : [];
    const idx = agents.findIndex((a: any) => a.id === safeId);
    const entryPatch: any = {
      name: next.name,
      description: next.description,
      model: next.model,
      reasoning_effort: next.reasoning_effort,
      maxSteps: next.max_steps,
      subagentType: 'dynamic',
      executionWorkspace: next.executionWorkspace,
      allowedWorkPaths: next.allowedWorkPaths,
      skillIds: next.skillIds || [],
      voice: next.voice && typeof next.voice === 'object' ? next.voice : undefined,
      pet: next.pet || undefined,
      modifiedAt: next.modified_at,
	      teamRole: next.teamRole,
      teamAssignment: next.teamAssignment,
      identity: next.identity,
    };
    if (idx >= 0) {
      agents[idx] = { ...agents[idx], ...entryPatch };
    } else {
      agents.push({
        id: next.id,
        workspace: path.join(this.storePath, next.id),
        executionWorkspace: next.executionWorkspace,
        allowedWorkPaths: next.allowedWorkPaths,
        createdAt: next.created_at,
        createdBy: next.created_by,
        ...entryPatch,
      });
    }
    configManager.updateConfig({ agents } as any);

    console.log(`[SubagentManager] Updated subagent: ${safeId}`);
    return next;
  }

  listContextReferences(id: string): SubagentContextReference[] {
    const safeId = String(id || '').trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) return [];
    return this.loadContextRefsForAgentDir(path.join(this.storePath, safeId));
  }

  /**
   * List all available subagents
   */
  listSubagents(): Array<{ id: string; name: string; description: string }> {
    try {
      if (!fs.existsSync(this.storePath)) return [];
      const dirs = fs.readdirSync(this.storePath);
      return dirs
        .map(dir => {
          const config = this.loadSubagent(dir);
          return config
            ? { id: config.id, name: config.name, description: config.description }
            : null;
        })
        .filter(Boolean) as any;
    } catch {
      return [];
    }
  }

  /**
   * Delete a subagent
   */
  deleteSubagent(id: string): boolean {
    try {
      const agentDir = path.join(this.storePath, id);
      if (fs.existsSync(agentDir)) {
        fs.rmSync(agentDir, { recursive: true });
        console.log(`[SubagentManager] Deleted subagent: ${id}`);
        return true;
      }
      return false;
    } catch (err) {
      console.error(`[SubagentManager] Failed to delete ${id}:`, err);
      return false;
    }
  }

  /**
   * Reload a subagent config from disk (for user edits)
   */
  reloadSubagent(id: string): SubagentDefinition | null {
    return this.loadSubagent(id);
  }

  /**
   * Emit a log event from a subagent to the UI
   * Called by background task runner or subagent itself
   */
  emitAgentLog(serverAgentId: string, logType: string, content: string): void {
    if (this.broadcastFn) {
      this.broadcastFn({
        type: 'agent_log',
        serverAgentId,
        logType,
        content,
      });
    }
  }

  /**
   * Emit a completion event for a subagent
   */
  emitAgentCompleted(serverAgentId: string): void {
    if (this.broadcastFn) {
      this.broadcastFn({
        type: 'agent_completed',
        serverAgentId,
      });
    }
  }

  /**
   * Emit a pause/error event for a subagent
   */
  emitAgentPaused(serverAgentId: string, reason: string): void {
    if (this.broadcastFn) {
      this.broadcastFn({
        type: 'agent_paused',
        serverAgentId,
        reason,
      });
    }
  }
}

// ─── Tool Definition ──────────────────────────────────────────────────────────

export const subagentSpawnTool = {
  name: 'spawn_subagent',
  description:
    'Create a specialized sub-agent for a specific task (research, analysis, etc). The subagent runs as a full agent with explicit role guidance and constraints. Perfect for delegating work while maintaining quality control.',
  schema: {
    type: 'object',
    required: [],
    properties: {
      subagent_id: {
        type: 'string',
        description: 'Identifier for this subagent. Optional only when create_if_missing is supplied; Prometheus then generates a disposable-safe ID.',
      },
      task_prompt: {
        type: 'string',
        description: 'The task for this subagent to complete. Required when run_now is true.',
      },
      run_now: {
        type: 'boolean',
        description: 'If false, only create/ensure the subagent definition and do not execute a task (default true).',
      },
      personality_style: {
        type: 'string',
        description: 'Optional personality preset for newly created agents: steady, spark, austere, mentor, operator, critic, creative.',
      },
      name_style: {
        type: 'string',
        description: 'Optional naming hint for newly created agents. Keep names grounded and non-gimmicky.',
      },
      context_data: {
        type: 'object',
        description: 'Optional data to pass: snapshots, URLs, extracted text, etc.',
      },
      create_if_missing: {
        type: 'object',
        description: 'If subagent does not exist, create it with these parameters.',
        properties: {
          description: {
            type: 'string',
            description: 'What this subagent does',
          },
          name: {
            type: 'string',
            description: 'Optional display name. If omitted, Prometheus generates a tasteful human name.',
          },
          identity: {
            type: 'object',
            description: 'Optional explicit name/personality identity block.',
          },
          personality_style: {
            type: 'string',
            description: 'Optional personality preset: steady, spark, austere, mentor, operator, critic, creative.',
          },
          name_style: {
            type: 'string',
            description: 'Optional naming hint. Keep names grounded and non-gimmicky.',
          },
          teamRole: {
            type: 'string',
            description: 'Team-specific role title, e.g. "Website/SEO Qualifier" or "Lead Enricher".',
          },
          teamAssignment: {
            type: 'string',
            description: 'Concrete team-specific mission for this agent. This is persisted into AGENT.md alongside the base preset role.',
          },
          allowed_tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional minimal-agent allowlist of exact tool names. Leave empty (default) for the full main-chat tool system: core tools plus automatic and on-demand category activation.',
          },
          mcp_servers: {
            type: 'array',
            items: { type: 'string' },
            description: 'MCP server IDs this subagent can use (e.g., ["github", "brave_search"]). Tools from these servers will be injected as mcp__serverId__toolName.',
          },
          skillIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Skill IDs to attach to this subagent. The runtime will remind the agent to skill_read these playbooks before relevant work.',
          },
          context_refs: {
            type: 'array',
            items: {
              type: 'object',
              required: ['title', 'content'],
              properties: {
                title: { type: 'string' },
                content: { type: 'string' },
              },
            },
            description: 'Context reference cards to attach when creating this subagent.',
          },
          system_instructions: {
            type: 'string',
            description: 'Detailed instructions for how to behave and think',
          },
          constraints: {
            type: 'array',
            items: { type: 'string' },
            description: 'Hard rules: "extract ONLY facts", "no hallucination", "return max 5 items"',
          },
          success_criteria: {
            type: 'string',
            description: 'When to stop and return results',
          },
          max_steps: {
            type: 'number',
            description: 'Maximum tool calls before stopping (default 20)',
          },
          model: { type: 'string', description: 'Optional provider/model override.' },
          reasoning_effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
            description: 'Optional provider/model-aware reasoning effort.',
          },
        },
        required: ['description', 'system_instructions', 'constraints', 'success_criteria'],
      },
    },
  },
};
