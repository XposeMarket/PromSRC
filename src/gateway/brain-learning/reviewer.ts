import { DAY, Journal, digest } from './journal';
import { select, validateReview } from './observe';
// No provider is implicitly authorized. This port deliberately cannot receive
// source strings or tools. Local rules remain available without any transport.
interface MeteredRoute {
  grant: () => boolean;
  maxInput: number;
  maxOutput: number;
  inputTokens: (payload: string) => number;
  send: (payload: string, maxOutput: number) => Promise<string>;
}
export async function runReview(j: Journal, route?: MeteredRoute) {
  const s = j.view(),
    now = j.clock(),
    packet = select(s, now);
  if (s.mode === 'off' || !packet.length) return 'quiet';
  if (
    !route ||
    !route.grant() ||
    !Number.isSafeInteger(route.maxInput) ||
    !Number.isSafeInteger(route.maxOutput) ||
    route.maxInput > 30000 ||
    route.maxOutput > 2000 ||
    route.maxOutput <= 0
  )
    return 'deferred';
  const payload = JSON.stringify(
    packet.map(({ id, lane, kind, sources }) => ({ id, lane, kind, count: sources.length })),
  );
  const input = route.inputTokens(payload);
  if (!Number.isSafeInteger(input) || input <= 0 || input > route.maxInput) return 'deferred';
  const reserved = j.transact((current) => {
    if (
      current.gen !== s.gen ||
      digest(packet) !== digest(select(current, now)) ||
      !route.grant() ||
      (current.dispatch && now - current.dispatch.at < DAY)
    )
      return false;
    current.dispatch = { gen: s.gen, at: now, state: 'reserved' };
    return true;
  });
  if (!reserved) return 'spent';
  let result: 'invalid' | 'complete' | 'uncertain' = 'uncertain';
  try {
    if (route.grant())
      result = validateReview(await route.send(payload, route.maxOutput), packet) ? 'complete' : 'invalid';
  } catch {
    /* Unknown dispatch is spent. */
  }
  return j.transact((current) => {
    if (
      current.gen !== s.gen ||
      current.dispatch?.at !== now ||
      !route.grant() ||
      digest(packet) !== digest(select(current, now))
    )
      return 'stale';
    current.dispatch.state = result;
    return result;
  });
}
