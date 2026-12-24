/** Team context and argument handling for the team tools the executor answers itself. */
import path from 'path';
import { getAgentById } from '../../config/config';
import { listManagedTeams, getManagedTeam, appendTeamChat } from '../teams/managed-teams';
import { parseTeamMemberRoomSessionId, parseTeamMemberDirectSessionId } from '../teams/team-member-room';

const getTeamDispatchRuntime = () => require('../teams/team-dispatch-runtime') as typeof import('../teams/team-dispatch-runtime');
export const getBgAgentResults = () => getTeamDispatchRuntime()._bgAgentResults;
export const buildTeamDispatchTaskLazy: typeof import('../teams/team-dispatch-runtime')['buildTeamDispatchTask'] = (...args) => {
  const { buildTeamDispatchTask } = getTeamDispatchRuntime();
  return buildTeamDispatchTask(...args);
};

export function inferTeamNoteContext(sessionId: string): {
  teamId: string;
  authorType: 'manager' | 'subagent';
  authorId: string;
  conversationMode: 'manager' | 'member_room' | 'member_direct' | 'dispatch';
} | null {
  const sid = String(sessionId || '');
  if (sid.startsWith('team_coord_')) {
    const teamId = sid.replace(/^team_coord_/, '').trim();
    return teamId ? { teamId, authorType: 'manager', authorId: 'manager', conversationMode: 'manager' } : null;
  }
  if (sid.startsWith('team_dm_manager_')) {
    const match = sid.match(/^team_dm_manager_(.+?)___THREAD___(.+)$/);
    const teamId = String(match?.[1] || '').trim();
    return teamId ? { teamId, authorType: 'manager', authorId: 'manager', conversationMode: 'manager' } : null;
  }
  const roomSession = parseTeamMemberRoomSessionId(sid);
  if (roomSession) {
    return {
      teamId: roomSession.teamId,
      authorType: 'subagent',
      authorId: roomSession.agentId,
      conversationMode: 'member_room',
    };
  }
  const directSession = parseTeamMemberDirectSessionId(sid);
  if (directSession) {
    return {
      teamId: directSession.teamId,
      authorType: 'subagent',
      authorId: directSession.agentId,
      conversationMode: 'member_direct',
    };
  }
  if (sid.startsWith('team_dispatch_')) {
    const stripped = sid.replace(/^team_dispatch_/, '');
    const idx = stripped.lastIndexOf('_');
    const agentId = idx > 0 ? stripped.slice(0, idx) : stripped;
    const team = listManagedTeams().find((t: any) => Array.isArray(t.subagentIds) && t.subagentIds.includes(agentId));
    if (team) return { teamId: team.id, authorType: 'subagent', authorId: agentId, conversationMode: 'dispatch' };
  }
  // Fallback: dispatched members can run under task/background session ids that
  // do not carry the team_dispatch_ prefix. The dispatch runtime always binds a
  // runtime actor with teamId + agentId, so use it. Without this, talk_to_manager,
  // talk_to_teammate and share_artifact failed with "only works inside a team
  // subagent session" for dispatched members (Teams Gauntlet 2026-10-06).
  try {
    const { getRuntimeActorContext } = require('../runtime-actor');
    const actor = getRuntimeActorContext(sid);
    const actorTeamId = String(actor?.teamId || '').trim();
    const actorAgentId = String(actor?.agentId || '').trim();
    if (actorTeamId && actorAgentId) {
      if (actor?.kind === 'manager') return { teamId: actorTeamId, authorType: 'manager', authorId: 'manager', conversationMode: 'manager' };
      const team = getManagedTeam(actorTeamId) as any;
      if (team && Array.isArray(team.subagentIds) && team.subagentIds.includes(actorAgentId)) {
        return { teamId: actorTeamId, authorType: 'subagent', authorId: actorAgentId, conversationMode: 'dispatch' };
      }
    }
  } catch { /* runtime actor lookup is best-effort */ }
  return null;
}

/**
 * Resolve a teammate reference (id, display name, or a sloppy variant such as
 * "rhea", "tt_ reviewer", or a truncated id) to a real member id. Agents
 * naturally address teammates by display name; exact-id-only matching made
 * every such call fail (Teams Gauntlet 2026-10-06).
 */
export function resolveTeammateReference(team: any, raw: string): { ok: true; agentId: string } | { ok: false; error: string } {
  const ref = String(raw || '').trim();
  if (!ref) return { ok: false, error: 'talk_to_teammate requires agent_id (teammate id or display name) and message.' };
  const lower = ref.toLowerCase();
  if (lower === 'manager' || lower === 'all') return { ok: true, agentId: lower };
  const ids: string[] = Array.isArray(team?.subagentIds) ? team.subagentIds.map(String) : [];
  if (ids.includes(ref)) return { ok: true, agentId: ref };
  const squash = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = squash(ref);
  const candidates = ids.map((id) => {
    const agent = getAgentById(id) as any;
    return { id, name: String(agent?.name || '').trim() };
  });
  const exact = candidates.filter((c) => c.id.toLowerCase() === lower || (c.name && c.name.toLowerCase() === lower) || squash(c.id) === want || (c.name && squash(c.name) === want));
  if (exact.length === 1) return { ok: true, agentId: exact[0].id };
  const fuzzy = want.length >= 3
    ? candidates.filter((c) => squash(c.id).startsWith(want) || want.startsWith(squash(c.id).slice(0, Math.max(6, want.length - 8))) || (c.name && squash(c.name).startsWith(want)))
    : [];
  if (exact.length === 0 && fuzzy.length === 1) return { ok: true, agentId: fuzzy[0].id };
  const roster = candidates.map((c) => `${c.name || c.id} (${c.id})`).join(', ');
  return {
    ok: false,
    error: `${ref} ${exact.length + fuzzy.length > 1 ? 'matches more than one member' : 'is not a member'} of team "${team?.name || team?.id}". Members: ${roster}. Use "manager" or "all" for the manager or a broadcast.`,
  };
}

/** Accept share_artifact args flat or nested under artifact:{...}; derive name from path. */
export function normalizeShareArtifactArgs(args: any): { name: string; type: string; description: string; content?: string; path?: string } {
  const nested = args && typeof args.artifact === 'object' && args.artifact && !Array.isArray(args.artifact) ? args.artifact : {};
  const pick = (key: string) => (args?.[key] ?? nested?.[key]);
  const p = pick('path') ?? pick('file') ?? pick('filename');
  const pathStr = p != null ? String(p).trim() : '';
  let artifactName = String(pick('name') ?? pick('title') ?? '').trim();
  if (!artifactName && pathStr) artifactName = path.basename(pathStr.replace(/[\\/]+$/, '')) || pathStr;
  const content = pick('content') ?? pick('summary');
  return {
    name: artifactName,
    type: String(pick('type') || (pathStr ? 'file' : 'data')).trim(),
    description: String(pick('description') ?? '').trim(),
    content: content != null ? (typeof content === 'string' ? content : JSON.stringify(content)) : undefined,
    path: pathStr || undefined,
  };
}

/**
 * Team members cannot create proposals directly (the manager owns caps and
 * approval). Previously the call just returned BLOCKED; now the full proposal
 * payload is queued to the manager inbox and the manager is woken to submit it.
 */
export function routeMemberProposalToManager(deps: any, teamId: string, fromAgentId: string, args: any): { ok: boolean; message: string } {
  try {
    const title = String(args?.title || '').trim();
    const summary = String(args?.summary || '').trim();
    if (!title || !summary) {
      return { ok: false, message: 'ERROR: write_proposal from a team member still needs title and summary; it is forwarded to the manager for submission.' };
    }
    const payload: Record<string, any> = {};
    for (const key of ['type', 'execution_mode', 'priority', 'title', 'summary', 'details', 'affected_files', 'execution_steps', 'estimated_impact', 'risk_tier', 'requires_build', 'executor_prompt']) {
      if (args?.[key] !== undefined) payload[key] = args[key];
    }
    payload.executor_agent_id = String(args?.executor_agent_id || fromAgentId);
    const fromName = String((getAgentById(fromAgentId) as any)?.name || fromAgentId);
    const body = [
      `[PROPOSAL REQUEST from ${fromName}] Review this and, if sound, submit it with write_proposal (executor_agent_id is pre-filled).`,
      '```json',
      JSON.stringify(payload, null, 2).slice(0, 12000),
      '```',
    ].join('\n');
    const { queueManagerMessage } = require('../teams/managed-teams');
    const ok = queueManagerMessage(teamId, fromAgentId, body);
    if (!ok) return { ok: false, message: 'ERROR: Could not queue the proposal for the manager.' };
    try {
      const { scheduleTeamManagerAutoWake } = require('../teams/team-manager-autowake');
      scheduleTeamManagerAutoWake(teamId, `${fromName} submitted a proposal request.`);
    } catch { /* manager wake is best-effort */ }
    try {
      const chatMsg = appendTeamChat(teamId, { from: 'subagent', fromName, fromAgentId, content: `Proposal request sent to manager: ${title}` } as any);
      deps?.broadcastTeamEvent?.({ type: 'team_chat_message', teamId, chatMessage: chatMsg, text: chatMsg?.content || '' });
    } catch { /* non-fatal */ }
    return { ok: true, message: `Proposal "${title}" forwarded to the team manager, who submits proposals for this team. The manager has been woken; you do not need to resend it.` };
  } catch (err: any) {
    return { ok: false, message: `ERROR: proposal routing failed: ${err?.message || err}` };
  }
}
