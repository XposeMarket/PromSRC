export type ResumeChannel = 'telegram' | 'discord' | 'whatsapp' | 'terminal';

export function isResumeChannel(value: unknown): value is ResumeChannel {
  return value === 'telegram' || value === 'discord' || value === 'whatsapp' || value === 'terminal';
}

/** The picker checks live hints first; only this part can be indexed on disk. */
export function persistedResumeChannel(id: string, channel: unknown, history: readonly { channel?: unknown }[]): ResumeChannel | null {
  if (channel === 'telegram' || id.startsWith('telegram_')) return 'telegram';
  if (channel === 'terminal' || id.startsWith('cli_') || id.startsWith('terminal_')) return 'terminal';
  if (id.startsWith('discord_')) return 'discord';
  if (id.startsWith('whatsapp_')) return 'whatsapp';
  for (const message of history) {
    const value = String(message?.channel || '').toLowerCase();
    if (isResumeChannel(value)) return value;
  }
  return null;
}
