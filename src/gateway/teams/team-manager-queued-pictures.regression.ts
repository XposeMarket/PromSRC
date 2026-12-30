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
  const { handleManagerConversation, handleManagerConversationDetailed, triggerManagerReview }: typeof import('./team-manager-runner') = require('./team-manager-runner');
  const team = teams.createManagedTeam({ name: 'Pictures', description: 'x', subagentIds: [] } as any);

  // Holds the first run open while `queue` sends more messages, then returns what each run was given.
  const during = async (start: () => Promise<unknown>, queue: () => Promise<void>) => {
    const seen: string[][] = [];
    let context = '';
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    coordinator.setCoordinatorDeps({
      broadcastTeamEvent: () => {},
      handleChat: async (...args) => {
        seen.push((args[9] || []).map((item) => item.name));
        context = String(args[5]);
        if (seen.length === 1) { started(); await held; }
        return { type: 'text', text: 'ok' };
      },
    });
    const first = start();
    await running;
    await queue();
    finish();
    await first;
    return { seen, context };
  };

  for (const [label, send] of [['chat', handleManagerConversation], ['stream', handleManagerConversationDetailed]] as const) {
    const ask = (text: string, ...names: string[]) => send(team.id, text, undefined, false, { attachments: names.map(picture) });
    const start = () => ask('What is in this picture?', 'first.png');
    const { seen } = await during(start, async () => {
      await ask('And this one?', 'second.png');
      await ask('Thanks');
      await ask('Compare it with this', 'third.png');
    });
    assert.deepEqual(seen, [['first.png'], ['second.png', 'third.png']], `${label}: the follow-up run got the wrong pictures`);

    const review = await during(() => triggerManagerReview(team.id), async () => { await ask('Look at this', 'review.png'); });
    assert.deepEqual(review.seen, [[], ['review.png']], `${label}: a picture sent during a review was lost`);

    // The inbox keeps the newest 20 messages. A dropped message takes its pictures with it.
    const full = await during(start, async () => {
      for (let i = 1; i <= 22; i += 1) await ask(`message-${i}.`, ...(i === 4 ? [] : i === 5 ? ['5a.png', '5b.png'] : [`${i}.png`]));
    });
    assert.doesNotMatch(full.context, /message-2\./);
    assert.match(full.context, /message-3\./);
    assert.deepEqual(full.seen[1], ['3.png', '5a.png', '5b.png', ...Array.from({ length: 17 }, (_, i) => `${i + 6}.png`)], `${label}: pictures and messages no longer match`);
  }
  console.log('PASS: a busy team manager gets the pictures of the queued messages');
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
