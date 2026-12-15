import path from 'node:path';
import { proposalLocator } from './handoff';
import fs from 'node:fs';
import { Journal, type Receipt, type Episode } from './journal';
import type { LearningToolResult } from '../learning/turn-recorder';

// Runtime identity is the timing object passed by the HTTP admission path. An
// internal run, queued replay or channel cannot opt in with text, flags or an ID.
const origins = new WeakMap<object, { scope: string; task: string; gen: string }>();
const active = new WeakMap<object, { j: Journal; id: string; start: number }>();
export function environment() {
  const config = require('../../config/config').getConfig();
  const root: string = config.getWorkspacePath();
  const accounts = require('../routes/account.router');
  const user = accounts.getCurrentUserId();
  if (!user && (accounts.isAccountRequired() || accounts.hasAccountSession())) throw Error('Account unavailable');
  const owner = user ? ['account', user] : ['local'];
  return { root, j: new Journal(config.getConfigDir(), JSON.stringify([owner, path.resolve(root)])) };
}
// Only direct, personal admissions. No proof is copied into a queue or prompt.
export function stampChat(
  req: import('express').Request,
  timing: { turnId: string },
  session: string,
  client: string | undefined,
  excluded: unknown,
) {
  try {
    if (
      excluded ||
      req.body?.callerContext ||
      req.body?.selectedSkillIds?.length ||
      req.body?.excludedSkillIds?.length
    )
      return;
    if (!require('../routes/secure-access.router').ownerSurfaceState(req).canApprove) return;
    if (require('../projects/project-store').findProjectBySessionId(session)) return;
    stampOrigin(timing, client || timing.turnId);
  } catch {
    /* No trusted proof, no intake. */
  }
}
export function stampOrigin(timing: object, task: string) {
  try {
    const { j } = environment();
    const s = j.view();
    if (s.mode !== 'off') origins.set(timing, { scope: j.scope, task, gen: s.gen });
  } catch {
    /* An unreadable store cannot enable intake. */
  }
}
export function startEpisode(timing: { turnId: string }, session: string, message: string, stamp: number) {
  const proof = origins.get(timing);
  if (!proof) return;
  origins.delete(timing);
  try {
    const { j, root } = environment();
    if (
      proof.scope !== j.scope ||
      proof.gen !== j.view().gen ||
      require('../session').getSessionExternalAgent(session)
    )
      return;
    if (
      require('../resources/reference-service').getReferenceService(root).metadata.forgottenSessions().has(session)
    )
      return;
    const id = j.admit({
      origin: 'owner',
      turn: timing.turnId,
      task: proof.task || timing.turnId,
      session,
      message,
      stamp,
    });
    if (id) active.set(timing, { j, id, start: stamp });
  } catch {
    /* Best effort, never interrupt the user turn. */
  }
}
const TARGET_ARGS = ['path', 'file', 'filename', 'filePath', 'file_path', 'url', 'to', 'destination', 'target', 'id'];
const ACTION_ARGS = ['action', 'operation', 'op', 'method', 'mode', 'command', 'kind', 'type'];
const stable = (value: unknown, depth = 0): unknown => {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => stable(v, depth + 1));
  return Object.keys(value as object)
    .sort()
    .slice(0, 64)
    .map((k) => [k, stable((value as any)[k], depth + 1)]);
};
// In-memory identity only; the receipt keeps tool names, never arguments.
// An effect is the tool, its action and its target. Without a known target the
// whole argument set is the identity, so a different query is a different effect.
export function effectKey(t: LearningToolResult): string {
  const args = t.args && typeof t.args === 'object' ? (t.args as Record<string, unknown>) : {};
  const action = ACTION_ARGS.filter((k) => typeof args[k] === 'string').map((k) => [k, args[k]]);
  const target = TARGET_ARGS.find((k) => typeof args[k] === 'string' && args[k]);
  return target
    ? JSON.stringify([t.name, action, target, args[target]])
    : JSON.stringify([t.name, 'args', stable(args)]);
}
export function extractReceipt(tools: LearningToolResult[], offered: string[], completed: boolean): Receipt {
  const errors = tools.filter((t) => t.error).map((t) => t.name);
  const read = tools
    .filter((t) => t.name === 'skill_read' && !t.error)
    .map((t) => String((t.args as any)?.id || (t.args as any)?.skill_id || (t.args as any)?.name || ''));
  // Recovery is tracked per intended effect (tool plus its target), so a later
  // success of a different tool or target never clears an earlier failure.
  const pending = new Map<string, string>();
  let recoveredAny = false;
  for (const t of tools) {
    const key = effectKey(t);
    if (t.error) pending.set(key, t.name);
    else if (pending.delete(key)) recoveredAny = true;
  }
  const unresolved = [...new Set(pending.values())];
  return {
    proposal: proposalLocator(tools),
    offered,
    read,
    errors,
    unresolved,
    tools: tools.length,
    recovered: recoveredAny && !unresolved.length,
    partial: !completed,
    outcome: completed && tools.at(-1)?.error ? 'failed' : 'unknown',
  };
}
export function endEpisode(
  timing: object,
  tools: LearningToolResult[],
  offered: string[],
  completed: boolean,
  workspace: string,
  routingMatched = false,
) {
  const entry = active.get(timing);
  if (!entry) return;
  active.delete(timing);
  try {
    const { root, j } = environment();
    if (j.scope !== entry.j.scope || path.resolve(workspace) !== path.resolve(root)) return;
    const receipt = extractReceipt(tools, offered, completed);
    receipt.duration = Date.now() - entry.start;
    receipt.routingUnknown = !routingMatched;
    entry.j.finish(entry.id, receipt);
  } catch {
    /* Missing terminal receipt remains unknown. */
  }
}
export function resolveOriginal(
  e: Pick<Episode, 'stamp' | 'version'>,
  history: unknown[],
  hash: (s: string) => string,
) {
  const found = history.filter((m: any) => m?.role === 'user' && m.timestamp === e.stamp) as any[];
  if (found.length !== 1 || typeof found[0].content !== 'string' || hash(found[0].content) !== e.version) return;
  return String(found[0].content);
}
export function originals(root: string, j: Journal) {
  const sessions = require('../session');
  const forgotten: Set<string> = require('../resources/reference-service')
    .getReferenceService(root)
    .metadata.forgottenSessions();
  const cache = new Map<string, unknown[]>();
  let bytes = 0;
  return (e: Episode) => {
    if (forgotten.has(e.session)) return;
    let history = cache.get(e.session);
    if (!history) {
      const loaded = sessions.getLoadedSession(e.session);
      if (loaded) {
        if (loaded.externalAgent || loaded.externalImport) return;
        history = loaded.history;
      } else {
        const file = sessions.getSessionPath(e.session);
        if (!fs.existsSync(file)) return;
        const stat = fs.lstatSync(file);
        bytes += stat.size;
        if (!stat.isFile() || bytes > 4 * 1024 * 1024) throw Error('Source window unavailable');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.externalAgent || data.externalImport) return;
        history = data.history;
      }
      if (!Array.isArray(history)) return;
      cache.set(e.session, history);
    }
    return resolveOriginal(e, history, (value) => j.fingerprint(value));
  };
}
export function revokeSession(session: string) {
  // Deleting a session or forgetting a reference takes priority even if the
  // optional index is unavailable. Original lookup separately checks tombstones.
  try {
    environment().j.revoke(session);
  } catch {
    /* no authority to resolve */
  }
}
