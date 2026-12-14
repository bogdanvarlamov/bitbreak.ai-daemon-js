// The subtitle translation example: SRT handling, the worker's reply parsing, and a full run of
// translate-subtitles.mjs against a daemon. The daemon runs this example's worker config, the
// media server's judge config from the Jellyfin errors example, and a fake model server, as the one
// member of a colony with that example's charter: here, the media server and the model machine are
// one member.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DaemonClient, loadConfigFile, startDaemon, type RunningDaemon } from '../../src/index.js';
import { testConfig, tmpDir } from '../../test/helpers.js';
// @ts-expect-error: plain JavaScript module without types
import { chunk, formatSrt, parseSrt, parseTranslation, translationPrompt } from './subtitles.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const jellyfin = path.join(here, '..', 'jellyfin-errors');
// A task the worker fails is claimed again after the SDK's 30 s retry delay.
const T = { timeout: 150000 };

const SRT = `\uFEFF1\r
00:00:01,000 --> 00:00:02,500\r
Hello.\r
\r
2\r
00:00:03,000 --> 00:00:05,000\r
Where are you going?\r
It's late.\r
\r
3\r
00:00:06,000 --> 00:00:07,000\r
Home.\r
`;

describe('subtitles', () => {
  test('parse and format keep timings and multi-line cues', () => {
    const cues = parseSrt(SRT);
    assert.equal(cues.length, 3);
    assert.equal(cues[1].time, '00:00:03,000 --> 00:00:05,000');
    assert.equal(cues[1].text, "Where are you going?\nIt's late.");
    const out = formatSrt(
      cues,
      cues.map((c: any) => c.text.toUpperCase()),
    );
    assert.equal(parseSrt(out)[1].text, "WHERE ARE YOU GOING?\nIT'S LATE.");
    assert.match(out, /^1\n00:00:01,000 --> 00:00:02,500\nHELLO\.\n\n2\n/);
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  });

  test('the prompt numbers lines, and the reply is read back or rejected', () => {
    const prompt = translationPrompt({
      source_language: 'English',
      target_language: 'Spanish',
      lines: ['Hi.', 'A\nB'],
    });
    assert.match(prompt, /from English to Spanish/);
    assert.match(prompt, /\[1\] Hi\.\n\[2\] A <br> B$/);
    assert.deepEqual(parseTranslation('[1] Hola.\n[2] A <br> B\n', 2), ['Hola.', 'A\nB']);
    assert.deepEqual(parseTranslation('Sure!\n[1] Hola.\n[2] Uno\ndos', 2), ['Hola.', 'Uno dos']);
    assert.throws(() => parseTranslation('[1] Hola.', 2), /missing line\(s\) 2 of 2/);
  });
});

describe('translate-subtitles.mjs', { concurrency: false }, () => {
  let model: http.Server;
  let d: RunningDaemon;
  let media: string;
  const seen = new Set<string>();

  before(async () => {
    // A fake OpenAI-compatible server. It answers "[n] ES:<text>", and drops the last line the
    // first time it sees a prompt, so the worker fails that task once and the retry succeeds.
    model = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const user = JSON.parse(body).messages[1].content as string;
        let lines = user.split('\n').filter((l) => /^\[\d+\]/.test(l));
        if (!seen.has(user)) {
          seen.add(user);
          lines = lines.slice(0, -1);
        }
        const reply = lines.map((l) => l.replace(/^(\[\d+\]) /, '$1 ES:')).join('\n');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(model.address() as any).port}/v1`;

    const worker = await loadConfigFile(path.join(here, 'worker.config.mjs'));
    const judge = await loadConfigFile(path.join(jellyfin, 'judge.config.mjs'));
    const dir = tmpDir('subs');
    d = await startDaemon(
      testConfig(path.join(dir, 'data'), { workers: worker.workers, judges: judge.judges }, 'subs'),
    );
    // A founder who founds alone puts the charter in force with its own signature.
    const client = new DaemonClient({ dataDir: d.dataDir });
    await client.found({ name: 'homelab', private: true });
    const { version } = await client.propose({
      kind: 'charter',
      text: fs.readFileSync(path.join(jellyfin, 'charter.md'), 'utf8'),
    });
    await client.sign(version);
    assert.equal((await client.colony()).state, 'active');

    media = path.join(dir, 'media');
    const movie = path.join(media, 'Movie (2020)');
    fs.mkdirSync(movie, { recursive: true });
    fs.writeFileSync(path.join(movie, 'Movie (2020).mkv'), '');
    fs.writeFileSync(path.join(movie, 'Movie (2020).en.srt'), SRT);
    fs.writeFileSync(path.join(movie, 'No subtitles.mp4'), '');
  });

  after(async () => {
    await d?.stop();
    model?.close();
  });

  test('writes the translated file next to the video, then has nothing left to do', T, async () => {
    // @ts-expect-error: plain JavaScript module without types
    const { main } = await import('./translate-subtitles.mjs');
    const env = {
      MEDIA_DIRS: media,
      TARGET_LANG: 'es',
      CHUNK_SIZE: '2',
      WAIT_SECONDS: '120',
      BITBREAK_DATA_DIR: d.dataDir,
    };
    const log: string[] = [];
    assert.equal(await main(env, (m: string) => log.push(m)), 0, log.join('\n'));
    assert.ok(
      log.some((l) => /posted Movie \(2020\)\.mkv: 3 cues in 2 tasks/.test(l)),
      log.join('\n'),
    );

    const out = fs.readFileSync(path.join(media, 'Movie (2020)', 'Movie (2020).es.srt'), 'utf8');
    const cues = parseSrt(out);
    assert.deepEqual(
      cues.map((c: any) => c.text),
      ['ES:Hello.', "ES:Where are you going?\nIt's late.", 'ES:Home.'],
    );
    assert.equal(cues[2].time, '00:00:06,000 --> 00:00:07,000');

    const [plan] = await d.node.plans();
    assert.deepEqual([plan.tasks.length, plan.progress.accepted, plan.complete], [2, 2, true]);
    // The model dropped the last line of each chunk once: the chunk of two cues came back with one
    // line, and the chunk of one cue came back empty. Each task failed once, and its retry succeeded.
    const tasks = await d.node.tasks({ plan: plan.name });
    const reason = (part: string) => tasks.find((t) => t.label === `${plan.name}-${part}`)?.lastReason ?? '';
    assert.match(reason('1'), /missing line\(s\) 2 of 2/);
    assert.match(reason('2'), /empty completion/);
    for (const t of tasks) {
      assert.deepEqual(
        t.claims.map((c) => c.ended),
        ['failed', 'delivered'],
      );
      assert.equal(t.deliveries[0].verdict?.verdict, 'accept', 'the judge config accepted the delivery');
    }

    const again: string[] = [];
    assert.equal(await main(env, (m: string) => again.push(m)), 0);
    assert.match(again[0], /^0 video\(s\)/);
  });
});
