import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-telegram-format-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-telegram-outside-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const realFetch = globalThis.fetch;
  try {
    const { extractTelegramEmbeds, formatTelegramAiTextFromMarkdown: format, renderTelegramChunks, telegramHtmlToPlain } = await import('./telegram-format');
    const { planTelegramVideo, prepareTelegramVideo } = await import('./telegram-video');
    const { createTelegramStreamingMessage } = await import('./telegram-streaming-message');
    const { TelegramChannel } = await import('./telegram-channel');
    const { deliverToTargets } = await import('../delivery-router');
    const { resolveRuntimeBinary } = await import('../../runtime/dependencies');

    // A scheduled job puts an HTML title above a Markdown reply (Dec 27 2026).
    assert.equal(
      format('<b>Check-in</b>\n\n**Waiting on you**\n1. **Roblox:** press **Send**\n   - Tap `Create_account`\n- a < b & c'),
      '<b>Check-in</b>\n\n<b>Waiting on you</b>\n1. <b>Roblox:</b> press <b>Send</b>\n   ◦ Tap <code>Create_account</code>\n• a &lt; b &amp; c',
    );
    const cases: Array<[string, string]> = [
      ['## Plan **now**', '<b>Plan now</b>'],
      ['*soft* and _also_ and ~~gone~~', '<i>soft</i> and <i>also</i> and <s>gone</s>'],
      ['job_123_abc and 2 * 3 * 4', 'job_123_abc and 2 * 3 * 4'],
      ['[Site](https://a.com/x_y_z?a=1&b=2)', '<a href="https://a.com/x_y_z?a=1&amp;b=2">Site</a>'],
      ['See [notes](docs/a.md) at https://a.com/_b_', 'See notes at https://a.com/_b_'],
      ['```ts\nif (a < b) **x**\n```', '<pre>if (a &lt; b) **x**</pre>'],
      ['> one\n> **two**\nafter', '<blockquote>one\n<b>two</b></blockquote>\nafter'],
      ['- [x] done\n- [ ] next', '☑ done\n☐ next'],
      ['| Team | Pts |\n|---|---|\n| Reds | 4 |', '• <b>Reds</b> · Pts: 4'],
      ['| Item | Cost | Note |\n|:--|--:|:-:|\n| `a|b` | 5 | `x` |\n| c | `6` | |', '• <b><code>a|b</code></b> · Cost: 5 · Note: <code>x</code>\n• <b>c</b> · Cost: <code>6</code>'],
      ['Hi\n{{card:abc}}\n```followups\n["a"]\n```', 'Hi'],
      ['Could not run: a &amp; b', 'Could not run: a &amp; b'],
      ['<b>open **x**', '<b>open <b>x</b></b>'],
      ['![Clip](gone.mp4)', '🎬 Clip'],
    ];
    for (const [input, expected] of cases) assert.equal(format(input), expected, input);
    const started = Date.now();
    for (const text of ['a|b\n|' + '-'.repeat(4000) + 'x', '['.repeat(4000), '!['.repeat(2000), '<b>'.repeat(1300), '`'.repeat(4001), '**'.repeat(2000)]) format(text);
    assert.ok(Date.now() - started < 1500, 'malformed input stays fast');
    assert.equal(format(format('**a** & `b<c`')), format('**a** & `b<c`'), 'formatting twice changes nothing');

    // A code block cut by the message limit stays code in both messages.
    const halves = renderTelegramChunks('```\naaa\nbbb\n```\n**end**', (s) => [s.slice(0, 7), s.slice(8)]);
    assert.deepEqual(halves, ['<pre>aaa</pre>', '<pre>bbb</pre>\n<b>end</b>']);

    // Embeds: only real media inside the workspace, never from code.
    fs.writeFileSync(path.join(root, 'shot one.png'), 'png');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'x');
    fs.writeFileSync(path.join(outside, 'private.png'), 'png');
    const embedText = `A\n\n![Shot](shot%20one.png)\n\nB ![no](secret.txt) ![no](${path.join(outside, 'private.png').replace(/\\/g, '/')}) \`![no](shot%20one.png)\``;
    const found = extractTelegramEmbeds(embedText, root);
    assert.deepEqual(found.embeds.map((e) => [path.basename(e.absPath), e.caption]), [['shot one.png', 'Shot']]);
    assert.ok(!found.text.includes('![Shot]') && found.text.includes('`![no](shot%20one.png)`'));

    const longCaption = 'x'.repeat(501);
    const longPath = './'.repeat(501) + 'shot%20one.png';
    const longEmbed = extractTelegramEmbeds('![' + longCaption + '](' + longPath + ')', root);
    assert.equal(longEmbed.text, '');
    assert.equal(longEmbed.embeds[0].caption, longCaption);

    const replaced = createTelegramStreamingMessage({
      chatId: 1,
      apiCall: async method => {
        if (method === 'editMessageText') throw new Error('edit failed');
        return { message_id: 1 };
      },
    });
    replaced.update('Original response with a longer prefix');
    await replaced.flush();
    assert.ok(replaced.hasCommitted());
    replaced.update('New final');
    await replaced.end();
    assert.equal(replaced.undeliveredText(), 'New final');

    let bubbles = 0;
    const rotated = createTelegramStreamingMessage({
      chatId: 1, maxChars: 10,
      apiCall: async () => ({ message_id: ++bubbles }),
    });
    rotated.update('0123456789second');
    await rotated.flush();
    assert.equal(bubbles, 2);
    rotated.update('Rewritten final');
    await rotated.end();
    assert.equal(bubbles, 2);
    assert.equal(rotated.undeliveredText(), 'Rewritten final');

    // CI installs with --ignore-scripts, skipping ffprobe's executable-bit setup.
    if (process.platform !== 'win32') {
      const probe = resolveRuntimeBinary('ffprobe', { allowPathFallback: true });
      if (path.isAbsolute(probe) && !(fs.statSync(probe).mode & 0o100)) {
        const local = path.join(outside, 'ffprobe');
        fs.copyFileSync(probe, local);
        fs.chmodSync(local, 0o700);
        process.env.PROMETHEUS_FFPROBE_PATH = local;
      }
    }

    // Real encode: a video over the limit is compressed under it, keeping its shape.
    const clip = path.join(root, 'clip.mp4');
    execFileSync(resolveRuntimeBinary('ffmpeg', { allowPathFallback: true }), [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-minrate', '4M', '-maxrate', '4M', '-bufsize', '1M', '-pix_fmt', 'yuv420p', clip,
    ]);
    const limit = 400_000;
    assert.ok(fs.statSync(clip).size > limit);
    const fitted = await prepareTelegramVideo(clip, limit);
    assert.ok(fs.statSync(fitted.filePath).size <= limit);
    assert.ok(fitted.height > fitted.width && Math.round(fitted.duration) === 3);
    fitted.cleanup();
    assert.equal(fs.existsSync(fitted.filePath), false);
    assert.equal(fs.existsSync(clip), true, 'the original is never removed');
    assert.equal(planTelegramVideo(410, 49_000_000)?.shortSide, 720);
    assert.equal(planTelegramVideo(4 * 3600, 49_000_000), null);

    // The whole route, with only the network replaced.
    const uploads: Array<{ url: string; method: string; form: FormData }> = [];
    let reject: (method: string, form: FormData) => string = () => '';
    globalThis.fetch = (async (url: any, init: any) => {
      const method = String(url).split('/').pop()!;
      uploads.push({ url: String(url), method, form: init.body });
      const description = reject(method, init.body);
      return { json: async () => (description ? { ok: false, description } : { ok: true, result: {} }) };
    }) as any;
    const bot = Object.create(TelegramChannel.prototype);
    bot.config = { enabled: true, botToken: 'fixture', allowedUserIds: [10] };
    bot.workspaceRoot = root;
    bot.filePresented = new Set();
    const messages: any[] = [];
    bot.apiCall = async (_method: string, body: any) => { messages.push(body); };

    await bot.sendToAllowed('<b>Job</b>\n\n**Ready**\n\n![Episode **1**](clip.mp4)');
    assert.deepEqual(messages.splice(0).map((m) => m.text), ['<b>Job</b>\n\n<b>Ready</b>']);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].method, 'sendVideo');
    assert.equal(uploads[0].form.get('caption'), 'Episode <b>1</b>');
    assert.equal(uploads[0].form.get('height'), '640');
    assert.equal((uploads.splice(0)[0].form.get('video') as any).name, 'clip.mp4');

    // delivery_send from a chat that never used Telegram: a real upload, not a path in a message.
    const send = (extra: object) => deliverToTargets({ sessionId: 'mobile_no_telegram', target: 'telegram', text: '**Look**', ...extra }, { telegramChannel: bot });
    assert.equal((await send({ attachmentPath: clip })).ok, true);
    assert.deepEqual(uploads.splice(0).map((u) => [u.method, u.form.get('caption')]), [['sendVideo', '<b>Look</b>']]);
    assert.equal(messages.length, 0);
    await send({ attachmentPath: clip, batchId: 'b', batchIndex: 1, batchCount: 2 });
    assert.equal(uploads.splice(0)[0].form.get('caption'), null, 'a batch says its caption once');

    // A caption over Telegram's 1,024 limit goes out whole as a message.
    await send({ attachmentPath: clip, text: 'word '.repeat(400) });
    assert.equal(messages.splice(0).length, 1);
    assert.equal(uploads.splice(0)[0].form.get('caption'), null);

    bot.apiCall = async () => { throw new Error('refused'); };
    const lostCaption = await send({ attachmentPath: clip, text: 'word '.repeat(400) });
    assert.match(lostCaption.errors.join(), /only 0\/1 parts of its text/);
    assert.equal(uploads.splice(0).length, 1, 'the file is still sent once');
    bot.apiCall = async (_method: string, body: any) => { messages.push(body); };

    // Rejections: bad HTML retries plain, a refused video retries as a file, a real failure is reported.
    reject = (_method, form) => (form.get('parse_mode') ? "Bad Request: can't parse entities" : '');
    assert.equal((await send({ attachmentPath: clip })).ok, true);
    assert.deepEqual(uploads.splice(0).map((u) => u.form.get('caption')), ['<b>Look</b>', 'Look']);
    reject = (method) => (method === 'sendVideo' ? 'Bad Request: wrong file' : '');
    assert.equal((await send({ attachmentPath: clip })).ok, true);
    assert.deepEqual(uploads.splice(0).map((u) => u.method), ['sendVideo', 'sendDocument']);
    reject = () => 'Bad Request: refused';
    assert.match((await send({ attachmentPath: clip })).errors.join(), /refused/);
    const failedEmbed = await send({ text: 'Text\n\n![Clip](clip.mp4)' });
    assert.match(failedEmbed.errors.join(), /partial delivery \(1\/2 parts confirmed: clip\.mp4: .*refused/);
    assert.match(messages.at(-1).text, /not fully delivered here/);
    messages.length = 0;
    uploads.length = 0;
    reject = () => '';

    // Progress and tool messages never upload.
    await bot.sendMessage(10, '![Clip](clip.mp4)');
    assert.equal(messages.splice(0)[0].text, '🎬 Clip');
    assert.equal(uploads.length, 0);

    // Team events are previews of work in progress, so they never upload either.
    const { broadcastTeamEvent, setTelegramChannelForBroadcaster } = require('./broadcaster') as typeof import('./broadcaster');
    setTelegramChannelForBroadcaster(bot);
    broadcastTeamEvent({ type: 'team_dispatch', teamId: 't', agentId: 'a', task: '![Clip](clip.mp4)' });
    broadcastTeamEvent({ type: 'team_main_agent_message', teamId: 't', messageType: 'status', message: '![Clip](clip.mp4)' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    setTelegramChannelForBroadcaster(null);
    assert.equal(messages.splice(0).length, 2);
    assert.equal(uploads.length, 0);

    // A file the reply embeds is not presented a second time in the same turn.
    bot.filePresented.clear();
    await bot.sendRichMessage(10, '![Shot](shot%20one.png)');
    await bot.sendFilePresentation(10, 'shot one.png', 'created');
    assert.deepEqual(uploads.splice(0).map((u) => u.method), ['sendPhoto']);

    // Persona bots upload through their own token and topic.
    const { TelegramPersonaBotManager } = await import('./telegram-persona-bots');
    const persona = Object.create(TelegramPersonaBotManager.prototype);
    const personaTexts: string[] = [];
    persona.apiCall = async (_token: string, _method: string, body: any) => { personaTexts.push(body.text); };
    const { getConfig } = await import('../../config/config');
    const personaClip = path.join(getConfig().getWorkspacePath(), 'clip.mp4');
    if (!fs.existsSync(personaClip)) fs.copyFileSync(clip, personaClip);
    await persona.sendReply({ token: 'persona' }, 5, '**Done**\n\n![Episode](clip.mp4)', 7);
    assert.deepEqual(personaTexts, ['<b>Done</b>']);
    assert.deepEqual(uploads.splice(0).map((u) => [u.url.includes('/botpersona/'), u.method, u.form.get('message_thread_id')]), [[true, 'sendVideo', '7']]);

    // A long streamed reply arrives whole, in both transports.
    const long = Array.from({ length: 400 }, (_, i) => `- **Item ${i}:** value <${i}>`).join('\n');
    for (const useDraftStreaming of [false, true]) {
      const bubbles = new Map<number, string>();
      let drafts = 0;
      const stream = createTelegramStreamingMessage({
        chatId: 1,
        throttleMs: 100,
        useDraftStreaming,
        draftId: 1,
        renderText: (text) => ({ text: format(text), parseMode: 'HTML' }),
        splitText: (text) => bot.splitMessage(text, 4000)[0],
        apiCall: async (method, body: any) => {
          assert.ok(telegramHtmlToPlain(body.text).length <= 4096);
          if (method === 'sendMessageDraft') { drafts++; return true; }
          const id = body.message_id ?? bubbles.size + 1;
          bubbles.set(id, body.text);
          return { message_id: id };
        },
      });
      stream.update(long.slice(0, 1500));
      await stream.flush();
      stream.update(long.slice(0, 6000));
      await stream.flush();
      stream.update(long);
      await stream.end();
      assert.equal([...bubbles.values()].join('\n').replace(/\n+/g, '\n'), format(long));
      assert.equal(drafts > 0, useDraftStreaming);
    }
    // A code block cut between streamed messages stays code, and the text after it stays text.
    // A failed final send is reported as undelivered, never hidden by a draft or an earlier message.
    const code = '```\n' + Array.from({ length: 300 }, (_, i) => `**literal ${i}**`).join('\n') + '\n```\n**done**';
    for (const useDraftStreaming of [false, true]) {
      for (const failFrom of [99, 1, 2]) {
        const sent: string[] = [];
        let attempts = 0;
        const stream = createTelegramStreamingMessage({
          chatId: 1,
          useDraftStreaming,
          draftId: 1,
          renderText: (text) => ({ text: format(text), parseMode: 'HTML' }),
          splitText: (text) => bot.splitMessage(text, 4000)[0],
          apiCall: async (method, body: any) => {
            if (method === 'sendMessageDraft') return true;
            attempts++;
            if (sent.length + 1 >= failFrom) throw new Error('network down');
            sent.push(body.text);
            return { message_id: sent.length };
          },
        });
        if (useDraftStreaming) {
          stream.update(code.slice(0, 500));
          await stream.flush();
        }
        stream.update(code);
        await stream.end();
        assert.equal(stream.hasCommitted(), sent.length > 0);
        assert.ok(attempts < 8, 'retries are bounded');
        const all = [...sent, ...renderTelegramChunks(stream.undeliveredText(), (s) => bot.splitMessage(s, 4000))];
        assert.equal(stream.undeliveredText() === '', failFrom === 99);
        assert.ok(all.every((text) => text.startsWith('<pre>')) && all.at(-1)!.endsWith('</pre>\n<b>done</b>'));
        assert.equal(all.map(telegramHtmlToPlain).join('\n'), code.replace(/```\n?/g, '').replace('**done**', 'done'));
      }
    }
    console.log('telegram delivery format regression passed');
  } finally {
    globalThis.fetch = realFetch;
    const session = require('../session') as typeof import('../session');
    await session.flushPendingSessionWrites();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
