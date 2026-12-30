// A message sent to a busy team manager is handled in a follow-up run. That run must see the
// pictures sent with it, not the ones that came with the message that started the first run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-team-pictures-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

const picture = (name: string) => ({ base64: 'AAAA', mimeType: 'image/png', name });

async function main(): Promise<void> {
  const teams: typeof import('./managed-teams') = require('./managed-teams');
  const coordinator: typeof import('./team-coordinator') = require('./team-coordinator');
  const { handleManagerConversation, handleManagerConversationDetailed }: typeof import('./team-manager-runner') = require('./team-manager-runner');
  const team = teams.createManagedTeam({ name: 'Pictures', description: 'x', subagentIds: [] } as any);

  for (const [label, send] of [['chat', handleManagerConversation], ['stream', handleManagerConversationDetailed]] as const) {
    const seen: string[][] = [];
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    coordinator.setCoordinatorDeps({
      broadcastTeamEvent: () => {},
      handleChat: async (...args) => {
        seen.push((args[9] || []).map((item) => item.name));
        if (seen.length === 1) { started(); await held; }
        return { type: 'text', text: 'ok' };
      },
    });
    const first = send(team.id, 'What is in this picture?', undefined, false, { attachments: [picture('first.png')] });
    await running;
    await send(team.id, 'And this one?', undefined, false, { attachments: [picture('second.png')] });
    await send(team.id, 'Thanks', undefined, false, {});
    await send(team.id, 'Compare it with this', undefined, false, { attachments: [picture('third.png')] });
    finish();
    await first;
    assert.deepEqual(seen, [['first.png'], ['second.png', 'third.png']], `${label}: the follow-up run got the wrong pictures`);
  }
  console.log('PASS: a busy team manager gets the pictures of the queued messages');
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
