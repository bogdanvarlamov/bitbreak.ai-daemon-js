#!/usr/bin/env node
// Find videos that have subtitles in SOURCE_LANG but none in TARGET_LANG, translate them through
// the group, and write <video>.<TARGET_LANG>.srt next to each video, where Jellyfin finds it.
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
// Each file becomes one plan, with one task per chunk. The model machine's worker translates
// the chunks in parallel. A rerun picks up a plan that is still running instead of posting it again.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DaemonClient, isMainModule } from '@bitbreak/daemon';
import { chunk, formatSrt, parseSrt } from './subtitles.mjs';

const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts']);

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

/** Whether a task is accepted, will not be done, or is still going (as the CLI's exit codes). */
function outcome(t) {
  if (t.status === 'acknowledged') return 'accepted';
  if (t.status === 'rejected') return 'gave-up';
  if (t.status === 'failed' && t.max_attempts && (t.attempts ?? 0) >= t.max_attempts) return 'gave-up';
  return 'pending';
}

async function settle(client, id, deadline) {
  // A plan's tasks appear in the log shortly after the plan is posted.
  let t;
  for (;;) {
    try {
      t = await client.task(id);
      break;
    } catch (e) {
      if (e.status !== 404 || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  while (outcome(t) === 'pending' && Date.now() < deadline) {
    const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    t = await client.wait(id, { timeoutSeconds: Math.min(120, left), fromStatus: t.status });
  }
  return t;
}

/**
 * Translate one file. Returns "written", "pending" (not done in time), "failed", or "skipped" (it
 * failed in an earlier run). Edit the source file to try it again.
 */
async function translateFile(client, job, opts, log) {
  const srt = fs.readFileSync(job.source, 'utf8');
  const cues = parseSrt(srt);
  if (!cues.length) {
    log(`skipped ${job.source}: no subtitle cues found`);
    return 'skipped';
  }
  // The plan id depends on the source file's path and contents, so an edited file is translated again.
  const hash = crypto.createHash('sha256').update(job.source).update(srt).digest('hex').slice(0, 12);
  const planId = `subs-${opts.targetLang}-${hash}`;
  const parts = chunk(cues, opts.chunkSize);
  const ids = parts.map((_, i) => `${planId}-${i + 1}`);
  const title = path.basename(job.video);

  let exists = true;
  try {
    await client.plan(planId);
  } catch (e) {
    if (e.status !== 404) throw e;
    exists = false;
  }
  if (!exists) {
    await client.postPlan({
      plan_id: planId,
      waves: [
        parts.map((part, i) => ({
          task_id: ids[i],
          worker_type: 'translation',
          instructions: `Subtitles of ${title}, part ${i + 1} of ${parts.length}, ${opts.sourceName} to ${opts.targetName}.`,
          payload: {
            source_language: opts.sourceName,
            target_language: opts.targetName,
            lines: part.map((c) => c.text),
          },
        })),
      ],
    });
    log(`posted ${title}: ${cues.length} cues in ${parts.length} tasks (plan ${planId})`);
  } else {
    const earlier = await Promise.all(ids.map((id) => client.task(id)));
    if (earlier.some((t) => outcome(t) === 'gave-up')) {
      log(`skipped ${title}: it failed in an earlier run (plan ${planId})`);
      return 'skipped';
    }
    log(`waiting for ${title} (plan ${planId}, posted earlier)`);
  }

  const deadline = Date.now() + opts.waitSeconds * 1000;
  const states = [];
  for (const id of ids) states.push(await settle(client, id, deadline));
  if (states.some((t) => outcome(t) === 'gave-up')) {
    const bad = states.filter((t) => outcome(t) === 'gave-up').map((t) => `${t.task_id}: ${t.error || t.status}`);
    log(`failed ${title}: ${bad.join('; ')}`);
    return 'failed';
  }
  if (states.some((t) => outcome(t) === 'pending')) {
    log(`not done in time: ${title}. The next run keeps waiting for it.`);
    return 'pending';
  }

  const texts = [];
  for (const id of ids) {
    const r = await client.result(id);
    texts.push(...JSON.parse(r.text ?? Buffer.from(r.base64, 'base64').toString('utf8')));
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

  const work = findWork(dirs, sourceLang, targetLang);
  log(`${work.length} video(s) with ${opts.sourceName} subtitles and none in ${opts.targetName}`);
  // Files that failed in an earlier run don't count toward MAX_FILES, so they can't block the rest.
  const done = { written: [], pending: [], failed: [], skipped: [] };
  for (const job of work) {
    if (done.written.length + done.pending.length + done.failed.length >= maxFiles) break;
    done[await translateFile(client, job, opts, log)].push(path.basename(job.video));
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
