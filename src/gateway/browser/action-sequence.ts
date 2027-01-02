import { resolveSessionId } from './extraction';
import { callInHouseBrowser, getInHouseSession } from './inhouse';
import { buildInAppDispatchExpectation, getInAppSnapshotGeneration, getPlaywrightRefLabel, matchesInAppSnapshot } from './sessions';
import { sessions } from './state';

type Guard = () => Promise<boolean>;
type Result = { result: string; error: boolean };
type Dispatch = (tool: string, input: Record<string, unknown>, guard?: Guard) => Promise<Result>;
const fields = new Map([
  ['click', ['ref']], ['fill', ['ref', 'text']], ['type', ['text']],
  ['key', ['key']], ['scroll', ['direction']], ['drag', ['from_ref', 'to_ref']],
]);
const fail = (reason: string): Result => ({ error: true, result: `ERROR: ${reason}` });

// Compile the entire list before sending any input. Never forward arbitrary tool
// names, selectors, approval ids, nested sequences or dialog answers.
function compile(step: any, refs: number[]) {
  const keys = fields.get(step?.action);
  if (!keys || Object.keys(step).some(k => k !== 'action' && !keys.includes(k))) return null;
  const input: Record<string, unknown> = { observe: 'none' };
  for (const k of keys) {
    const value = step[k];
    if (k.endsWith('ref')) {
      if (!Number.isSafeInteger(value) || value < 1) return null;
      refs.push(value);
    } else if (typeof value !== 'string' || value.length > 10000
      || (k === 'key' && !/^(Tab|Escape|Arrow(Up|Down|Left|Right)|Home|End)$/.test(value))
      || (k === 'direction' && !['up', 'down'].includes(value))
      || (step.action === 'type' && (!value || /[\r\n]/.test(value)))) return null;
    input[k] = value;
  }
  return { tool: step.action === 'key' ? 'browser_press_key' : `browser_${step.action}`, input };
}

function pinPage(id: string, refs: number[]): Guard | null {
  const native = getInHouseSession(id);
  if (native) {
    const { activeTabId, profileId, url } = native;
    const generation = getInAppSnapshotGeneration(id);
    if (!activeTabId || !url || !native.lastSnapshotAt || !matchesInAppSnapshot(id, activeTabId, url)
      || buildInAppDispatchExpectation(id, refs, generation).error) return null;
    return async () => {
      const live = await callInHouseBrowser('state', { sessionId: id }, 3000);
      const current = getInHouseSession(id);
      return live?.sessionId === id && live.attached === true && live.activeTabId === activeTabId
        && live.url === url && !live.loading && (!live.profile || live.profile === profileId)
        && current?.activeTabId === activeTabId && current.profileId === profileId
        && current.url === url && getInAppSnapshotGeneration(id) === generation;
    };
  }
  const session = sessions.get(id);
  if (!session?.lastSnapshotAt || refs.some(ref => !getPlaywrightRefLabel(id, ref))) return null;
  const { page, lastSnapshotAt, lastSnapshot } = session;
  const url = lastSnapshot.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
  if (!url) return null;
  return async () => !getInHouseSession(id) && sessions.get(id) === session && session.page === page
    && !page.isClosed() && page.url() === url && session.lastSnapshotAt === lastSnapshotAt;
}

export async function runBrowserSequence(sessionId: string, args: any, dispatch: Dispatch, cancelled: () => boolean): Promise<Result> {
  const actions = args.actions;
  if (Object.keys(args).some(k => k !== 'actions') || !Array.isArray(actions) || actions.length < 2 || actions.length > 12) {
    return fail('Use only actions: [2–12 browser steps]. Use separate calls for approvals.');
  }
  const id = resolveSessionId(sessionId);
  const refs: number[] = [];
  const steps = [];
  for (const action of actions) {
    const step = compile(action, refs);
    if (!step || (step.tool === 'browser_drag' && !getInHouseSession(id))) {
      return fail(`Invalid or unsupported browser step ${steps.length + 1}. No input sent.`);
    }
    steps.push(step);
  }
  const page = pinPage(id, refs);
  if (!page) return fail('Observe the page again and use refs from that snapshot. No input sent.');
  const guard = async () => !cancelled() && await page().catch(() => false) && !cancelled();
  let done = 0;
  const stop = (reason: string) => fail(`${done}/${steps.length} steps confirmed. ${reason} Observe before retrying; do not replay completed input.`);
  for (const { tool, input } of steps) {
    if (cancelled()) return stop('Cancelled.');
    const out = await dispatch(tool, input, guard).catch(() => null);
    if (!out || out.error || !out.result || /^(ERROR|WARNING|NOTE:)|had no effect|page dialog|\bNOTE: /im.test(out.result)) {
      return stop(`Stopped at step ${done + 1} (${tool}). ${out?.error ? out.result.slice(0, 500) : 'Input outcome uncertain.'}`);
    }
    done++;
  }
  if (cancelled()) return stop('Cancelled before observation.');
  const snapshot = await dispatch('browser_snapshot', {}).catch(() => null);
  if (!snapshot?.result || snapshot.error) return stop('Final observation failed.');
  return { error: false, result: `${done}/${done} browser steps completed.\n${snapshot.result}` };
}
