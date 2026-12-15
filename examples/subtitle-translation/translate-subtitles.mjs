#!/usr/bin/env node
// Find videos that have subtitles in SOURCE_LANG but none in TARGET_LANG, translate them through
// the colony, and write <video>.<TARGET_LANG>.srt next to each video, where Jellyfin finds it.
// Runs from cron on the media server as the bitbreak user, from /opt/bitbreak.
//
//   MEDIA_DIRS         library folders to scan, separated by ":" as in PATH (required)
//   TARGET_LANG        the language to translate to, as a code, e.g. es (required)
//   SOURCE_LANG        the language to translate from (default en). Reads <video>.<SOURCE_LANG>.srt,
//                      or <video>.srt when there is no language suffix.
//   MAX_FILES          how many files to translate per run (default 3)
//   CHUNK_SIZE         subtitle cues per task (default 40)
//   WAIT_SECONDS       how long to wait for each file (default 3600)
//   NTFY_URL           where to send a summary, e.g. https://ntfy.sh/<your-topic> (optional)
//   BITBREAK_DATA_DIR  the local daemon's data dir (default /var/lib/bitbreak)
//
// Each file becomes one plan, with one task per chunk. The model machine's worker translates the
// chunks in parallel, and the media server's daemon accepts each translation that passes its task's
// check. A rerun picks up a plan that is still running instead of posting it again.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DaemonClient, isMainModule } from '@bitbreak/daemon';
import { chunk, formatSrt, parseSrt } from './subtitles.mjs';

const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts']);
/** The longest a task wait waits before the daemon answers. */
const MAX_WAIT_MS = 120_000;

/** Videos under `dirs` that have a source subtitle file and no target one. */
export function findWork(dirs, sourceLang, targetLang) {
  const work = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (VIDEO.has(path.extname(e.name).toLowerCase())) {
        const base = p.slice(0, -path.extname(p).length);
        const target = `${base}.${targetLang}.srt`;
        if (fs.existsSync(target)) continue;
        const source = [`${base}.${sourceLang}.srt`, `${base}.srt`].find((f) => fs.existsSync(f));
        if (source) work.push({ video: p, source, target });
      }
    }
  };
  for (const d of dirs) walk(d);
  return work.sort((a, b) => a.video.localeCompare(b.video));
}

/** Whether a task is accepted, will not be accepted, or is still going (as the CLI's exit codes). */
function outcome(t) {
  if (t.state === 'accepted') return 'accepted';
  if (t.settled || t.stuck) return 'gave-up';
  return 'pending';
}

/** Wait for a task to be accepted or to give up, until the deadline. */
async function settle(client, task, deadline) {
  let t = await client.task(task);
  while (outcome(t) === 'pending' && Date.now() < deadline) {
    const left = Math.max(1, deadline - Date.now());
    t = await client.wait(t.id, { from: t.state, timeoutMs: Math.min(MAX_WAIT_MS, left) });
  }
  return t;
}

/**
 * Translate one file. Returns "written", "pending" (not done in time), "failed", or "skipped" (it
 * failed in an earlier run). Edit the source file to try it again.
 */
async function translateFile(client, me, job, opts, log) {
  const srt = fs.readFileSync(job.source, 'utf8');
  const cues = parseSrt(srt);
  if (!cues.length) {
    log(`skipped ${job.source}: no subtitle cues found`);
    return 'skipped';
  }
  // The plan's name depends on the source file's path and contents, so an edited file is translated again.
  const hash = crypto.createHash('sha256').update(job.source).update(srt).digest('hex').slice(0, 12);
  const name = `subs-${opts.targetLang}-${hash}`;
  const parts = chunk(cues, opts.chunkSize);
  // A task is named by its poster's key and its label, which is unique among the poster's tasks.
  const labels = parts.map((_, i) => `${name}-${i + 1}`);
  const tasks = labels.map((label) => `${me}/${label}`);
  const title = path.basename(job.video);

  const earlier = (await client.plans()).plans.find((p) => p.poster === me && p.name === name);
  if (!earlier) {
    await client.postPlan({
      name,
      tasks: parts.map((part, i) => ({
        label: labels[i],
        worker_type: 'translation',
        instructions: `Subtitles of ${title}, part ${i + 1} of ${parts.length}, ${opts.sourceName} to ${opts.targetName}.`,
        data: {
          source_language: opts.sourceName,
          target_language: opts.targetName,
          lines: part.map((c) => c.text),
        },
        // The worker replies with a JSON array of the translated lines.
        checks: { json: true },
      })),
    });
    // Every task of the plan is posted. Closing it lets every member see when it is complete.
    await client.closePlan(name);
    log(`posted ${title}: ${cues.length} cues in ${parts.length} tasks (plan ${name})`);
  } else if (earlier.stuck.length) {
    log(`skipped ${title}: it failed in an earlier run (plan ${name})`);
    return 'skipped';
  } else {
    log(`waiting for ${title} (plan ${name}, posted earlier)`);
  }

  const deadline = Date.now() + opts.waitSeconds * 1000;
  const states = [];
  for (const task of tasks) states.push(await settle(client, task, deadline));
  const gaveUp = states.filter((t) => outcome(t) === 'gave-up');
  if (gaveUp.length) {
    log(`failed ${title}: ${gaveUp.map((t) => `${t.label}: ${t.lastReason || t.state}`).join('; ')}`);
    return 'failed';
  }
  if (states.some((t) => outcome(t) === 'pending')) {
    log(`not done in time: ${title}. The next run keeps waiting for it.`);
    return 'pending';
  }

  const texts = [];
  for (const t of states) {
    const r = await client.result(t.id);
    texts.push(...JSON.parse(r.text ?? Buffer.from(r.data).toString('utf8')));
  }
  const tmp = `${job.target}.tmp`;
  fs.writeFileSync(tmp, formatSrt(cues, texts));
  fs.renameSync(tmp, job.target);
  log(`wrote ${job.target}`);
  return 'written';
}

export async function main(env = process.env, log = console.log) {
  const dirs = (env.MEDIA_DIRS || '').split(path.delimiter).filter(Boolean);
  const targetLang = env.TARGET_LANG;
  if (!dirs.length || !targetLang) throw new Error('set MEDIA_DIRS and TARGET_LANG');
  const sourceLang = env.SOURCE_LANG || 'en';
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const opts = {
    sourceLang,
    targetLang,
    sourceName: names.of(sourceLang) || sourceLang,
    targetName: names.of(targetLang) || targetLang,
    chunkSize: Number(env.CHUNK_SIZE || 40),
    waitSeconds: Number(env.WAIT_SECONDS || 3600),
  };
  const maxFiles = Number(env.MAX_FILES || 3);
  const client = new DaemonClient({ dataDir: env.BITBREAK_DATA_DIR || '/var/lib/bitbreak' });
  const { key: me } = await client.key();

  const work = findWork(dirs, sourceLang, targetLang);
  log(`${work.length} video(s) with ${opts.sourceName} subtitles and none in ${opts.targetName}`);
  // Files that failed in an earlier run don't count toward MAX_FILES, so they can't block the rest.
  const done = { written: [], pending: [], failed: [], skipped: [] };
  for (const job of work) {
    if (done.written.length + done.pending.length + done.failed.length >= maxFiles) break;
    done[await translateFile(client, me, job, opts, log)].push(path.basename(job.video));
  }

  if (env.NTFY_URL && (done.written.length || done.failed.length)) {
    const lines = [
      done.written.length ? `Translated: ${done.written.join(', ')}` : '',
      done.failed.length ? `Failed: ${done.failed.join(', ')}` : '',
      done.pending.length ? `Still running: ${done.pending.join(', ')}` : '',
    ];
    await fetch(env.NTFY_URL, {
      method: 'POST',
      headers: { Title: `${opts.targetName} subtitles`, Priority: done.failed.length ? 'high' : 'default' },
      body: lines.filter(Boolean).join('\n'),
    });
  }
  return done.failed.length || done.pending.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    },
  );
}
