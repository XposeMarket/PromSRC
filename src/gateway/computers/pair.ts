/**
 * Adding a computer with the code its own Prometheus shows for pairing a phone.
 * Home claims that code there, that computer's owner presses Allow, and it joins
 * with a key of its own. No password, token or line to paste goes either way.
 */
import crypto from 'crypto';
import type { ComputerHome } from './home';
import { ComputerError, normalizeEndpoint } from './protocol';

const ASK_MS = 1_500;
const WAIT_MS = 10 * 60_000;
/** One that worked stays this long, so a phone that waits for it can tell it from one that was stopped. */
const TOLD_MS = 10 * 60_000;
export type Pairing = { id: string; name: string; state: 'waiting' | 'joining' | 'done' | 'failed'; error: string };
type Running = Pairing & { stop: AbortController };
const running = new Map<string, Running>();

export const pairings = (): Pairing[] => [...running.values()].map(({ id, name, state, error }) => ({ id, name, state, error }));
export function stopPairing(id?: string): void {
  for (const item of [...running.values()]) if (id === undefined || item.id === id) { item.stop.abort(); running.delete(item.id); }
}

/** The whole link, what the QR code holds, or the short code with the address shown beside it. */
export function readCode(given: unknown, address?: unknown): { code: string; origin: string; name: string } {
  let text = String(given ?? '').trim();
  let origin = String(address ?? '').trim();
  try {
    const link = new URL(text);
    if (/^https?:$/.test(link.protocol)) { origin = link.origin; text = link.searchParams.get('pair')?.trim() || ''; }
  } catch { /* not a link */ }
  let name = '';
  try {
    const held = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (held?.audience === 'prometheus-mobile-pairing') {
      if (Number(held.expiresAt) < Date.now()) throw new ComputerError('expired', 'That pairing code has expired. Show a new one on that computer.');
      [text, origin, name] = [String(held.challenge || ''), String(held.origin || ''), String(held.name || '').slice(0, 60)];
    }
  } catch (error) { if (error instanceof ComputerError) throw error; }
  if (!text || text.length > 200) throw new ComputerError('bad_code', 'Enter the pairing code or link that the other computer shows in Settings > Devices.');
  if (!origin) throw new ComputerError('no_address', 'Enter the address shown beside the code too, or paste the whole pairing link.');
  try { return { code: text, origin: normalizeEndpoint(origin), name }; } catch (error) {
    if (error instanceof ComputerError && error.code === 'insecure_endpoint') throw new ComputerError('insecure_endpoint', 'That computer can only be reached without encryption. Turn on "Pair from anywhere" there and show a new code, or add it with a line to paste.');
    throw error;
  }
}

async function ask(origin: string, route: string, secret: string, body: object | undefined, signal: AbortSignal, ms = 15_000): Promise<any> {
  let answer: Response;
  try {
    answer = await fetch(origin + route, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
      headers: { 'Content-Type': 'application/json', 'X-Pairing-Device-Fingerprint': secret }, body: body && JSON.stringify(body),
    });
  } catch { throw new ComputerError('unreachable', 'That computer cannot be reached from here right now. Check that it is awake and online.'); }
  const value: any = await answer.json().catch(() => null);
  if (!answer.ok && !value?.status) throw new ComputerError('failed', String(value?.error || `That computer answered with an error (${answer.status}).`).slice(0, 300));
  return value || {};
}

/** Claims the code at once, so a wrong one is told right away. The rest goes on until its owner answers there. */
export async function startPairing(home: ComputerHome, endpoint: string, wanted: { code: string; origin: string; name: string }): Promise<Pairing> {
  if (wanted.origin === endpoint) throw new ComputerError('same_computer', 'That is the code of this computer. Use the one the other computer shows.');
  if ([...running.values()].filter((item) => item.state !== 'done').length >= 5) throw new ComputerError('too_many', 'Several computers are being added already. Finish or cancel one first.');
  const stop = new AbortController();
  // Only who claimed the code hears how it went.
  const secret = crypto.randomBytes(24).toString('base64url');
  const claimed = await ask(wanted.origin, '/api/pairing/claim', secret, {
    code: wanted.code, deviceName: home.name, deviceFingerprint: secret, home: { endpoint, homeKey: home.homeKey, name: home.name },
  }, stop.signal);
  if (claimed.computer !== true || !claimed.requestId) throw new ComputerError('old_program', 'Update Prometheus on that computer first. If it now asks to pair a phone, choose Deny.');
  const item: Running = { id: crypto.randomUUID(), name: String(claimed.gateway?.name || wanted.name || 'That computer').slice(0, 60), state: 'waiting', error: '', stop };
  running.set(item.id, item);
  void finish(home, endpoint, wanted.origin, String(claimed.requestId), secret, item).then(() => { item.state = 'done'; setTimeout(() => running.delete(item.id), TOLD_MS).unref(); }).catch((error) => {
    if (stop.signal.aborted) {
      running.delete(item.id);
      // So nobody there allows something that has ended.
      void ask(wanted.origin, `/api/pairing/withdraw/${encodeURIComponent(String(claimed.requestId))}`, secret, {}, new AbortController().signal).catch(() => { /* it ends by itself in a few minutes */ });
      return;
    }
    item.state = 'failed';
    item.error = error instanceof Error ? error.message : 'It did not work.';
  });
  return pairings().find((entry) => entry.id === item.id)!;
}

async function finish(home: ComputerHome, endpoint: string, origin: string, requestId: string, secret: string, item: Running): Promise<void> {
  const { signal } = item.stop;
  const end = Date.now() + WAIT_MS;
  let deviceKey = '';
  while (!deviceKey) {
    if (signal.aborted) throw new ComputerError('ended', 'Cancelled.');
    if (Date.now() > end) throw new ComputerError('not_answered', `Nobody pressed Allow on ${item.name}. Show a new code there and try again.`);
    // Out of reach for a moment is not an answer.
    const answer = await ask(origin, `/api/pairing/poll/${encodeURIComponent(requestId)}`, secret, undefined, signal).catch((error) => { if (error?.code === 'unreachable') return {}; throw error; });
    if (answer.status === 'denied') throw new ComputerError('denied', `${item.name} did not allow it.`);
    if (['expired', 'not_found', 'wrong_device'].includes(answer.status)) throw new ComputerError('expired', 'That pairing code has expired. Show a new one on that computer.');
    if (answer.status === 'approved') {
      if (!/^[A-Za-z0-9_-]{40,120}$/.test(String(answer.deviceKey))) throw new ComputerError('failed', 'That computer did not send a valid key.');
      deviceKey = answer.deviceKey;
    } else await new Promise((resolve) => setTimeout(resolve, ASK_MS));
  }
  item.state = 'joining';
  const join = home.createJoin({ chatId: 'default', name: item.name, endpoint, deviceKey });
  const done = await ask(origin, `/api/pairing/join/${encodeURIComponent(requestId)}`, secret, { joinId: join.id }, signal, 150_000);
  if (done.success !== true) throw new ComputerError('failed', String(done.error || 'It did not work.').slice(0, 300));
  // The owner's yes to add it said that chats may work there.
  const device = home.withKey(deviceKey);
  if (device && !signal.aborted) await home.setDevice(device.id, { chats: true }, { owner: true, lifting: home.lifts(device, { chats: true }), asked: home.limited(device.id) });
}
