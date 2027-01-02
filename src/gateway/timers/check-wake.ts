import { createHash } from 'node:crypto';
import { getConfig } from '../../config/config';
import { listConnectorAccounts, runWithConnectorAccounts } from '../../connections/connector-accounts';
import { ensurePrometheusExtensionRuntimeLoaded } from '../../extensions/extension-bootstrap';
import { getExtensionRuntimeRegistry } from '../../extensions/runtime-registry';
import type { PrometheusToolExecutionResult } from '../../extensions/runtime-api';
import { getConnector } from '../../integrations/connector-registry';
import { canAutoWake } from '../process/exit-wake';
import { createMainChatTimer } from './timer-create';
import { listMainChatTimers, updateMainChatTimer, type MainChatTimer } from './timer-store';

// The timer itself is the durable deadline. Only the observation cache is lost on restart.
type Batch = { owner: string; repo: string; slug: string; identity: string; refs: string[] };
type Check = { id: number; status: string; conclusion: string | null };
const list = 'connector_github_list_check_runs';
const validPart = (s: string) => /^[\w-][\w.-]{0,99}$/.test(s);
const fullSha = (s: string) => /^[a-f0-9]{40}$/i.test(s);
const waiting = (t: MainChatTimer) => t.status === 'pending' && t.origin?.githubChecks && !t.origin.checksDone;

export function githubIdentity(slug: string): string {
  const account = slug ? listConnectorAccounts(getConfig().getConfigDir(), 'github').find(a => a.slug === slug)
    : getConnector('github')?.defaultAccountIdentity();
  const id = account?.accountId || account?.email;
  return id ? createHash('sha256').update(String(id)).digest('hex') : '';
}

function message(batch: Batch, status: string): string {
  return `GitHub check runs for ${batch.owner}/${batch.repo} (${batch.refs.join(', ')}): ${status}. Verify the exact commits using list_check_runs before reporting. Do not repeat the merge or assume new authorization.`;
}

export function attachCheckWake(sessionId: string, tool: string, args: any, result: PrometheusToolExecutionResult,
  slug: string, identity: string, broadcast?: (event: any) => void): void {
  if (result.error || args.wake_on_checks === false) return;
  const match = tool === 'connector_github_api_request' && String(args.method).toUpperCase() === 'PUT'
    ? /^\/repos\/([^/]+)\/([^/]+)\/pulls\/\d+\/merge$/.exec(String(args.path).trim()) : null;
  const ref = tool === list && args.wake_on_checks === true ? args.ref
    : match || tool === 'connector_github_merge_pr' ? result.extra?.mergedSha : undefined;
  if (ref === undefined) return;
  try {
    const owner = String(match?.[1] ?? args.owner), repo = String(match?.[2] ?? args.repo);
    if (!identity || !validPart(owner) || !validPart(repo) || !fullSha(ref) || !canAutoWake(sessionId, {})) throw new Error();
    const now = Date.now();
    const pending = listMainChatTimers({ sessionId }).filter(waiting);
    const group = pending.filter(t => {
      const b: Batch = t.origin!.githubChecks;
      return b.owner === owner && b.repo === repo && b.slug === slug && b.identity === identity;
    });
    let timer = group.find(t => t.origin!.githubChecks.refs.includes(ref));
    if (!timer) {
      const recent = group.find(t => !t.origin?.predecessorRuntimeId && now - Date.parse(t.createdAt) < 120_000 && t.origin!.githubChecks.refs.length < 12);
      const batch: Batch = { owner, repo, slug, identity, refs: [...(recent?.origin?.githubChecks.refs || []), ref] };
      const label = `GitHub checks: ${owner}/${repo} (${batch.refs.length})`;
      const instruction = message(batch, 'monitor expired; result unknown');
      const origin = { ...recent?.origin, githubChecks: batch };
      if (recent) timer = updateMainChatTimer(recent.id, { label, instruction, origin }, { onlyIfWaiting: true }) || undefined;
      else if (pending.length < 4) timer = createMainChatTimer({ sessionId, label, instruction, origin, fromGoalTurn: true, dueAt: new Date(now + 2 * 60 * 60_000) });
      if (!timer) throw new Error();
      broadcast?.({ type: recent ? 'timer_updated' : 'timer_created', timer, sessionId });
    }
    result.extra = { ...result.extra, wakeTimerId: timer.id };
    result.result += `\nGitHub checks wake armed for ${ref} (timer ${timer.id}, cancel with timer; two-hour limit). End the turn if only waiting remains.`;
  } catch {
    // Never turn a successful remote write into a retryable error.
    result.result += '\nNo GitHub checks wake confirmed. Check manually with a full SHA; do not repeat the write.';
  }
}

async function readChecks(batch: Batch, ref: string): Promise<Check[]> {
  ensurePrometheusExtensionRuntimeLoaded();
  if (!batch.identity || githubIdentity(batch.slug) !== batch.identity) throw new Error();
  const result = await runWithConnectorAccounts(['github'], batch.slug, () => getExtensionRuntimeRegistry().executeTool(list,
    { owner: batch.owner, repo: batch.repo, ref, per_page: 100 }, AbortSignal.timeout(20_000)));
  if (result.error) throw new Error();
  return result.extra?.checks || [];
}

type Sample = { next: number; previous?: string; failures: number; busy?: boolean };
const samples = new Map<string, Sample>();

// One nonblocking read at a time per batch. Confirm the same terminal set twice:
// a workflow may enqueue downstream jobs after an earlier job completes.
export async function observeChecks(timer: MainChatTimer, read = readChecks, now = Date.now()): Promise<void> {
  if (!waiting(timer) || now >= Date.parse(timer.dueAt)) return;
  const batch: Batch = timer.origin!.githubChecks;
  const sample: Sample = samples.get(timer.id) || { next: 0, failures: 0 };
  if (sample.busy || sample.next > now) return;
  samples.set(timer.id, sample);
  sample.busy = true;
  sample.next = now + 30_000;
  let status = '';
  try {
    const snapshots: string[] = [];
    for (const ref of batch.refs) {
      const active = listMainChatTimers({ sessionId: timer.sessionId }).find(t => t.id === timer.id);
      if (!active || !waiting(active) || active.origin!.githubChecks.refs.length !== batch.refs.length) return;
      const checks = await read(batch, ref);
      if (checks.length >= 100) { status = 'page limit reached; verify all pages'; break; }
      if (!checks.length && now - Date.parse(timer.createdAt) >= 300_000) { status = 'no checks detected for at least one commit; outcome unknown'; break; }
      if (!checks.length || checks.some(c => c.status !== 'completed' || !c.conclusion)) { sample.previous = undefined; return; }
      snapshots.push(`${ref}:${checks.map(c => `${c.id}:${c.conclusion}`).sort().join(',')}`);
    }
    sample.failures = 0;
    const current = snapshots.join(';');
    if (!status && current === sample.previous) status = 'observed checks settled (including possible failures)';
    sample.previous = current;
  } catch {
    sample.previous = undefined;
    sample.next = now + 60_000 * ++sample.failures;
    if (sample.failures >= 3) status = 'monitor unavailable; outcome unknown';
  } finally { sample.busy = false; }
  if (!status) return;
  const latest = listMainChatTimers({ sessionId: timer.sessionId }).find(t => t.id === timer.id);
  if (!latest || !waiting(latest) || latest.origin!.githubChecks.refs.length !== batch.refs.length) return;
  updateMainChatTimer(timer.id, { dueAt: new Date().toISOString(), instruction: message(batch, status),
    origin: { ...latest.origin, checksDone: true } }, { onlyIfWaiting: true });
}

export function syncCheckWakes(): void {
  const pending = listMainChatTimers().filter(waiting);
  const ids = new Set(pending.map(t => t.id));
  for (const id of samples.keys()) if (!ids.has(id)) samples.delete(id);
  for (const timer of pending) void observeChecks(timer).catch(() => console.warn('[CheckWake] Will retry timer observation'));
}
