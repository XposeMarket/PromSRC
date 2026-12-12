/**
 * Agent tool policy: one resolver shared by every subagent / team-member runtime path.
 *
 * Default (no allowlist): the agent gets exactly the main-chat tool system, i.e. core tools
 * plus automatic keyword category activation from its actual task text, plus
 * request_tool_category for anything else. Nothing is pre-loaded "just in case".
 *
 * Minimal agent (allowed_tools set): the agent's config lists exact tool names. That list is
 * passed to handleChat as the tool filter; handleChat pre-activates the categories those names
 * live in, so e.g. allowed_tools:["workspace_run"] really exposes workspace_run even though the
 * task text never mentioned a terminal. The agent never sees any tool outside the list.
 */
import fs from 'fs';
import path from 'path';
import { resolveAgentWorkspace, getAgentById, getConfig } from '../../config/config';

export type SubagentProfile = 'file_editor' | 'researcher' | 'shell_runner' | 'reader_only';
const TOOL_PROFILES: Record<SubagentProfile, string[]> = {
  file_editor: ['read_file', 'create_file', 'replace_lines', 'insert_after', 'delete_lines', 'find_replace', 'list_files', 'mkdir', 'list_directory'],
  researcher: ['read_file', 'list_files', 'web_search', 'web_fetch'],
  shell_runner: ['terminal', 'run_command', 'start_process', 'process_status', 'process_log', 'process_wait', 'process_kill', 'process_submit', 'read_file', 'list_files'],
  reader_only: ['read_file', 'list_files'],
};

function cleanToolList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('Invalid agent tool policy list.');
  }
  return Array.from(new Set(value.map(item => item.trim())));
}

/** Undefined means unrestricted. Never return it merely because a policy read failed. */
export function resolveAgentToolFilter(agentId: string | undefined | null): string[] | undefined {
  const id = String(agentId || '').trim();
  if (agentId == null) return undefined; // Ordinary background task, not an agent.
  if (!id || /[\\/:\0]/.test(id) || id === '.' || id === '..') throw new Error('Invalid agent tool policy identity.');
  try {
    const agent = getAgentById(id);
    // Dynamic registrations are only an index. The manager writes the actual
    // policy (including an intentional []) to the agent's own config.json.
    if (agent && 'subagentType' in agent && agent.subagentType === 'dynamic') {
      const policy = JSON.parse(fs.readFileSync(path.join(resolveAgentWorkspace(agent), 'config.json'), 'utf8'));
      if (!Array.isArray(policy?.allowed_tools)) throw new Error('Missing dynamic policy');
      const tools = cleanToolList(policy.allowed_tools);
      if (tools.length) return tools;
      const fallback = cleanToolList('allowed_tools' in agent ? agent.allowed_tools : undefined);
      return fallback.length ? fallback : undefined;
    }
    const roots = new Set<string>();
    if (agent) roots.add(path.join(resolveAgentWorkspace(agent), 'config.json'));
    const cfg = getConfig();
    const root = String(cfg.getConfig()?.workspace?.path || cfg.getWorkspacePath?.() || '').trim();
    if (root) roots.add(path.join(root, '.prometheus', 'subagents', id, 'config.json'));
    roots.add(path.join(process.cwd(), '.prometheus', 'subagents', id, 'config.json'));
    for (const file of roots) {
      let raw: string;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (error: any) { if (error?.code === 'ENOENT') continue; throw error; }
      const policy = JSON.parse(raw);
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('Invalid policy');
      const tools = cleanToolList(policy.allowed_tools);
      if (tools.length) return tools;
      if (!agent) {
        if (!Array.isArray(policy.allowed_tools)) throw new Error('Unknown agent');
        return undefined; // explicit empty list, not a failed lookup
      }
      break;
    }
    if (!agent) {
      // Legacy subagent_spawn profiles are not registered agents. Never treat
      // arbitrary missing identities as profiles, or a damaged file as absent.
      if (Object.hasOwn(TOOL_PROFILES, id)) return [...TOOL_PROFILES[id as SubagentProfile]];
      throw new Error('Unknown agent');
    }
    const fallback = cleanToolList('allowed_tools' in agent ? agent.allowed_tools : undefined);
    return fallback.length ? fallback : undefined;
  } catch {
    throw new Error(`Cannot load tool policy for agent ${id}. Check the agent definition and config.json before retrying.`);
  }
}
