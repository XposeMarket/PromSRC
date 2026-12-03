// File-change cards belong to the turn that made the edits. A background
// worker's diff and checkpoint live on its own record (and its side sheet);
// they are never appended to, or restored from, the parent chat turn.

const hasFiles = (payload) => Array.isArray(payload?.files) && payload.files.length > 0;

/**
 * A group older clients wrote onto a parent turn is the parent's own only when
 * it is unambiguously `main` (source `main` with id absent or `main`, or no
 * source and id `main`). Worker, unknown and conflicting groups are not.
 */
export function isParentOwnedFileChangeGroup(group) {
  const source = String(group?.source || '').trim();
  const id = String(group?.id || '').trim();
  return source ? source === 'main' && (!id || id === 'main') : id === 'main';
}

// Product-owned agent transcripts (background worker panes, named subagent
// chats, team rooms, Prom Bot groups) never aggregated worker lanes; their
// grouped payloads (e.g. owner `Round N` groups) are the agent's own.
const AGENT_OWNED_SESSION = /^(background:|subagent_chat_|team_chat_|prom_bot_group_)/;

export function isAgentOwnedChatSession(sessionId) {
  return AGENT_OWNED_SESSION.test(String(sessionId || ''));
}

/** Transcript row payload: parent sessions get the parent filter, agent sessions render as-is. */
export function transcriptFileChanges(fileChanges, sessionId) {
  return isAgentOwnedChatSession(sessionId) ? fileChanges : parentOwnedFileChanges(fileChanges);
}

/**
 * Parent-turn boundary only (finalize and the parent transcript): the turn's
 * own file changes. Flat payloads pass through untouched; grouped payloads keep
 * only main groups, a top-level checkpoint goes to a lone main group (never by
 * array position), and worker-only payloads yield no card.
 */
export function parentOwnedFileChanges(fileChanges) {
  if (!fileChanges || typeof fileChanges !== 'object') return null;
  if (!Array.isArray(fileChanges.groups)) return hasFiles(fileChanges) ? fileChanges : null;
  const own = fileChanges.groups.filter(isParentOwnedFileChangeGroup)
    .map((group) => ({ group, data: group.fileChanges || group }))
    .filter(({ data }) => hasFiles(data));
  if (own.length > 1) return { groups: own.map(({ group, data }) => ({ ...group, fileChanges: data })) };
  const data = own[0]?.data;
  if (!data) return null;
  return fileChanges.checkpoint && !data.checkpoint ? { ...data, checkpoint: fileChanges.checkpoint } : data;
}
