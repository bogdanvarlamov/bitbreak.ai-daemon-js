// SRT parsing, and the `translation` task contract, shared by the worker and translate-subtitles.mjs.
//
// Data:     { source_language: "English", target_language: "Spanish", lines: ["...", ...] }
//           Each entry is one subtitle cue's text. A cue with several lines keeps its "\n".
// Result:   a JSON array of strings, the translated cues, in the same order and the same count.

/** Parse SRT text into cues: { time, text }. Blocks without a timing line are skipped. */
export function parseSrt(srt) {
  const cues = [];
  const blocks = srt
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((l, i) => i > 0 || l.trim());
    const t = lines.findIndex((l) => l.includes('-->'));
    if (t === -1) continue;
    cues.push({
      time: lines[t].trim(),
      text: lines
        .slice(t + 1)
        .join('\n')
        .trim(),
    });
  }
  return cues;
}

/** Format cues as SRT, with new texts in place of the originals. Cues are renumbered from 1. */
export function formatSrt(cues, texts) {
  if (texts.length !== cues.length) throw new Error(`${texts.length} texts for ${cues.length} cues`);
  return cues.map((c, i) => `${i + 1}\n${c.time}\n${texts[i]}\n`).join('\n');
}

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const TRANSLATION_SYSTEM =
  'You translate film and TV subtitles. Translate the meaning naturally, and keep each line short ' +
  'enough to read on screen. Keep every line number, and keep <br> where it appears. ' +
  'Reply with the translated lines only.';

/** The user prompt for one `translation` task's data: numbered lines, with "<br>" for line breaks inside a cue. */
export function translationPrompt(data) {
  const { lines, source_language: from, target_language: to } = data;
  const numbered = lines.map((l, i) => `[${i + 1}] ${l.replace(/\n/g, ' <br> ')}`).join('\n');
  return (
    `Translate these ${lines.length} subtitle lines from ${from} to ${to}. ` +
    `Reply with exactly ${lines.length} lines, each starting with its number in brackets, as in the input.\n\n` +
    numbered
  );
}

/** Read the model's numbered reply back into `count` cue texts. Throws if any line is missing. */
export function parseTranslation(reply, count) {
  const found = new Map();
  let last = null;
  for (const raw of reply.replace(/\r\n?/g, '\n').split('\n')) {
    const m = raw.match(/^\s*\[(\d+)\]\s?(.*)$/);
    if (m) {
      last = Number(m[1]);
      if (!found.has(last)) found.set(last, m[2]);
    } else if (last !== null && raw.trim()) {
      found.set(last, `${found.get(last)} ${raw.trim()}`);
    }
  }
  const missing = [];
  const texts = [];
  for (let n = 1; n <= count; n++) {
    if (!found.has(n)) missing.push(n);
    else
      texts.push(
        found
          .get(n)
          .split(/\s*<br\s*\/?>\s*/i)
          .map((s) => s.trim())
          .join('\n')
          .trim(),
      );
  }
  if (missing.length) throw new Error(`the reply is missing line(s) ${missing.join(', ')} of ${count}`);
  return texts;
}
