/**
 * Who may see and use which screen, and who has it now. A yes for the screen is
 * separate from one for commands and kept only in memory. A chat's yes is for that
 * chat. Anyone else's is for the one run that asked, never for the next one.
 */
import crypto from 'crypto';
import { mono } from './executor';
import { ComputerError } from './protocol';
import type { Caller } from './workflows';

export type ControlSurface = 'screen' | 'browser';
type Target = { id: string; name: string; removedAt?: number; descriptor: { instanceId: string } };
type Grant = { owner: string; chatId: string; deviceId: string; instanceId: string; mono: number; wall: number; ms: number; timer: NodeJS.Timeout };
/** `session` names one stretch of use. The other computer starts clean for each, and one that ended never comes back. */
type Holder = { owner: string; chatId: string; label: string; session: string; since: number; busy: number; idle?: NodeJS.Timeout };

/** After this long without a request the screen is let go, with everything opened for it. */
const IDLE_MS = 10 * 60_000;
export const AGENT_CONTROL_MS = 60 * 60_000;

const turns = new WeakMap<AbortSignal, string>();
/** Without a turn to tie it to, a yes counts for one request. */
function ownerOf(caller: Caller, turn?: AbortSignal): string {
  if (caller.kind === 'chat') return JSON.stringify(['chat', caller.chatId]);
  let run = turn && turns.get(turn);
  if (!run) { run = crypto.randomUUID(); if (turn) turns.set(turn, run); }
  return JSON.stringify([caller.kind, caller.id, caller.chatId, run]);
}

export class ControlDesk {
  private readonly grants = new Map<string, Grant>();
  private readonly holders = new Map<string, Holder>();

  /** `close` tells the other computer that a session is over. */
  constructor(private readonly close: (deviceId: string, session: string) => void, private readonly idleMs = IDLE_MS) {}

  owner(caller: Caller, turn?: AbortSignal): string { return ownerOf(caller, turn); }
  private key(owner: string, deviceId: string): string { return JSON.stringify([owner, deviceId]); }

  /** Both clocks count, so neither sleep nor a changed clock makes it last longer. */
  private grant(owner: string, device: Target): Grant | null {
    const grant = this.grants.get(this.key(owner, device.id));
    if (!grant) return null;
    if (!device.removedAt && device.descriptor.instanceId === grant.instanceId && Math.max(mono() - grant.mono, Date.now() - grant.wall) < grant.ms) return grant;
    this.drop(grant);
    return null;
  }

  private drop(grant: Grant): void {
    clearTimeout(grant.timer);
    this.grants.delete(this.key(grant.owner, grant.deviceId));
    if (this.holders.get(grant.deviceId)?.owner === grant.owner) this.letGo(grant.deviceId);
  }

  allow(owner: string, chatId: string, device: Target, ms: number): void {
    const old = this.grants.get(this.key(owner, device.id));
    if (old) clearTimeout(old.timer);
    const grant: Grant = { owner, chatId, deviceId: device.id, instanceId: device.descriptor.instanceId, mono: mono(), wall: Date.now(), ms, timer: setTimeout(() => this.drop(grant), ms) };
    grant.timer.unref();
    this.grants.set(this.key(owner, device.id), grant);
  }

  /** Null without a yes. Otherwise throws once exactly that yes is over, also when there has been another one since. */
  check(owner: string, device: Target): (() => void) | null {
    const grant = this.grant(owner, device);
    return grant && (() => { if (this.grant(owner, device) !== grant) throw new ComputerError('ended', `The approval to use the screen of ${device.name} is over.`); });
  }

  /** Two chats must never move one mouse. */
  take(owner: string, chatId: string, label: string, device: Target): { session: string; done: () => void; check: () => void; drop: () => void } {
    const now = this.holders.get(device.id);
    if (now && now.owner !== owner) throw new ComputerError('screen_busy', `${now.label} is using the screen of ${device.name}. It is free again when that is done, or 10 minutes after the last use.`);
    const mine: Holder = now || { owner, chatId, label, session: crypto.randomUUID(), since: Date.now(), busy: 0 };
    this.holders.set(device.id, mine);
    clearTimeout(mine.idle);
    mine.busy += 1;
    return {
      session: mine.session,
      check: () => { if (this.holders.get(device.id) !== mine) throw new ComputerError('ended', `The use of the screen of ${device.name} was stopped.`); },
      // Only this session, never one that started since.
      drop: () => { if (this.holders.get(device.id) === mine) this.letGo(device.id); },
      done: () => {
        mine.busy -= 1;
        if (mine.busy || this.holders.get(device.id) !== mine) return;
        mine.idle = setTimeout(() => { if (this.holders.get(device.id) === mine) this.letGo(device.id); }, this.idleMs);
        mine.idle.unref();
      },
    };
  }

  holder(deviceId: string): { label: string; since: number } | null {
    const holder = this.holders.get(deviceId);
    return holder ? { label: holder.label, since: holder.since } : null;
  }

  /** Lets go of the screen at once, here and there. The yes stays. */
  letGo(deviceId: string, owner?: string): boolean {
    const holder = this.holders.get(deviceId);
    if (!holder || (owner !== undefined && holder.owner !== owner)) return false;
    clearTimeout(holder.idle);
    this.holders.delete(deviceId);
    this.close(deviceId, holder.session);
    return true;
  }

  /** Takes the yes away, for one chat or for everyone. Done when it returns. True when there was one. */
  end(deviceId: string, chatId?: string): boolean {
    const mine = [...this.grants.values()].filter((grant) => grant.deviceId === deviceId && (chatId === undefined || grant.chatId === chatId));
    for (const grant of mine) this.drop(grant);
    const holder = this.holders.get(deviceId);
    if (holder && (chatId === undefined || holder.chatId === chatId)) this.letGo(deviceId);
    return mine.length > 0;
  }
}
