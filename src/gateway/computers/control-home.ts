/**
 * Which chat may see and use which screen. This is a separate yes from running
 * commands, kept only in memory, and one chat at a time has a computer's screen.
 */
import { mono } from './executor';
import { ComputerError } from './protocol';

export type ControlSurface = 'screen' | 'browser';
type Grant = { chatId: string; deviceId: string; instanceId: string; mono: number; wall: number; ms: number };
type Holder = { chatId: string; label: string; since: number; at: number; busy: number };

/** After this long without a request, another chat may take over. */
const IDLE_MS = 3 * 60_000;
export const AGENT_CONTROL_MS = 60 * 60_000;

export class ControlDesk {
  private readonly grants = new Map<string, Grant>();
  private readonly holders = new Map<string, Holder>();
  private key(chatId: string, deviceId: string): string { return JSON.stringify([chatId, deviceId]); }

  /** Both clocks count, so neither sleep nor a changed clock makes it last longer. */
  private grant(chatId: string, device: { id: string; removedAt?: number; descriptor: { instanceId: string } }): Grant | null {
    const grant = this.grants.get(this.key(chatId, device.id));
    if (!grant) return null;
    if (!device.removedAt && device.descriptor.instanceId === grant.instanceId && Math.max(mono() - grant.mono, Date.now() - grant.wall) < grant.ms) return grant;
    this.grants.delete(this.key(chatId, device.id));
    return null;
  }

  allow(chatId: string, device: { id: string; descriptor: { instanceId: string } }, ms: number): void {
    this.grants.set(this.key(chatId, device.id), { chatId, deviceId: device.id, instanceId: device.descriptor.instanceId, mono: mono(), wall: Date.now(), ms });
  }

  /** Null without a yes. Otherwise throws once exactly that yes is over, also when there has been another one since. */
  check(chatId: string, device: { id: string; name: string; removedAt?: number; descriptor: { instanceId: string } }): (() => void) | null {
    const grant = this.grant(chatId, device);
    return grant && (() => { if (this.grant(chatId, device) !== grant) throw new ComputerError('ended', `This chat may no longer use the screen of ${device.name}.`); });
  }

  /** Two chats must never move one mouse. */
  take(chatId: string, label: string, device: { id: string; name: string }): () => void {
    const now = Date.now();
    const holder = this.holders.get(device.id);
    if (holder && holder.chatId !== chatId && (holder.busy || now - holder.at < IDLE_MS)) throw new ComputerError('screen_busy', `${holder.label} is using the screen of ${device.name}. Try again later.`);
    const mine: Holder = holder?.chatId === chatId ? holder : { chatId, label, since: now, at: now, busy: 0 };
    this.holders.set(device.id, mine);
    mine.busy += 1;
    return () => { mine.busy -= 1; mine.at = Date.now(); };
  }

  holder(deviceId: string): { chatId: string; label: string; since: number } | null {
    const holder = this.holders.get(deviceId);
    return holder && (holder.busy || Date.now() - holder.at < IDLE_MS) ? { chatId: holder.chatId, label: holder.label, since: holder.since } : null;
  }

  /** Lets go of the screen but keeps the yes. True when this chat had it. */
  release(chatId: string, deviceId: string): boolean {
    return this.holders.get(deviceId)?.chatId === chatId && this.holders.delete(deviceId);
  }

  /** Takes the yes away: for one chat, or for everyone. */
  end(deviceId: string, chatId?: string): void {
    for (const [key, grant] of this.grants) if (grant.deviceId === deviceId && (chatId === undefined || grant.chatId === chatId)) this.grants.delete(key);
    if (chatId === undefined || this.holders.get(deviceId)?.chatId === chatId) this.holders.delete(deviceId);
  }
}
