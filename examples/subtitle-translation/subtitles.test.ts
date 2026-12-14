// The subtitle translation example: SRT handling and the worker's reply parsing. The run of
// translate-subtitles.mjs against a daemon used the 0.1 control API, and comes back when the
// example moves to 0.2.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
// @ts-expect-error: plain JavaScript module without types
import { chunk, formatSrt, parseSrt, parseTranslation, translationPrompt } from './subtitles.mjs';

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
