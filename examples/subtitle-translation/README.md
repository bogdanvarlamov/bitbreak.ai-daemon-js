# Example: translate Jellyfin subtitles with a local model

Many movies and shows come with English subtitles only. This example finds the videos in a [Jellyfin](https://jellyfin.org) library that have English subtitles but none in your language. It has a local model translate them, and writes the result next to each video as `<video>.<language>.srt`, an external subtitle file that Jellyfin picks up.

It uses the same two machines and the same colony as the [Jellyfin errors example](../jellyfin-errors/README.md): the media server, and a model machine running [llama.cpp](https://github.com/ggml-org/llama.cpp). Only subtitle text leaves the media server. The model machine never sees the video files or the library.

```mermaid
sequenceDiagram
    participant Cron as cron (media server)
    participant M as daemon (media server)
    participant O as daemon (model machine)
    participant LLM as llama.cpp server

    Cron->>M: find videos with .en.srt and no .es.srt
    Cron->>M: post a plan: one task per 40 subtitle lines
    M-->>O: the tasks sync through the colony's log
    par up to 4 tasks at a time
        O->>LLM: translate 40 numbered lines
        LLM-->>O: translated lines
        O->>O: check every line came back, or fail and retry
    end
    O-->>M: deliveries
    M->>M: accept each one that passes its check
    Cron->>M: wait for every task, then read the results
    Cron->>Cron: write Movie.es.srt next to Movie.mkv
```

## How it works

[`translate-subtitles.mjs`](translate-subtitles.mjs) runs from cron on the media server. For each video that needs a translation, it:

1. Reads the source subtitles: `<video>.en.srt`, or `<video>.srt` when the file has no language suffix.
2. Splits the cues into chunks of 40, and posts one [plan](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#plans) with one `translation` task per chunk. The task's data holds only the cue texts, never the timings.
3. Waits for every task to be accepted, using the `DaemonClient` from `@bitbreak/daemon`.
4. Puts the translated texts back with the original timings, and writes `<video>.es.srt`.

On the model machine, the worker in [`worker.config.mjs`](worker.config.mjs) sends each chunk to the model as numbered lines, and reads the numbered reply back. If a line is missing from the reply, the handler fails the task, and the worker claims it again, up to 3 attempts. It delivers the translated lines as a JSON array. On the media server, the daemon's [`judge.config.mjs`](../jellyfin-errors/judge.config.mjs) accepts each delivery that passes its task's check that it is JSON. [`subtitles.mjs`](subtitles.mjs) holds the parsing, the prompt, and the task's data format, and both machines use it.

The worker type is `translation`, the [OASF skill](https://schema.oasf.outshift.com/skills) of that name. Any other job in the colony can use the same worker, as long as it sends the same data.

## What you need

- **The two machines from the Jellyfin errors example**, set up through [its step 5](../jellyfin-errors/README.md#5-invite-the-model-machine): BitBreak installed on both, the llama.cpp server running, the media server's daemon running `judge.config.mjs`, and both machines members of the colony. Skip its cron job if you only want subtitles.
- **A Jellyfin library with external English subtitles**, as `.en.srt` or `.srt` files next to the videos. Subtitles embedded inside `.mkv` files aren't read.

The files in this folder:

| File | Where it goes | What it does |
|---|---|---|
| [`worker.config.mjs`](worker.config.mjs) | model machine | Registers the `translation` handler. |
| [`subtitles.mjs`](subtitles.mjs) | both machines | SRT parsing, the prompt, and the task's data format. |
| [`translate-subtitles.mjs`](translate-subtitles.mjs) | media server | The cron job. Finds the work, posts the plans, and writes the `.srt` files. |

The steps below assume this repository is cloned to `~/bitbreak.ai-daemon-js` on both machines, and use the `bb` shell function from the Jellyfin errors example:

```bash
bb() { sudo -u bitbreak bitbreak "$@" --data-dir /var/lib/bitbreak; }
```

## 1. Add the translation worker

On the model machine, copy the worker and the shared module into their own folder:

```bash
sudo mkdir -p /opt/bitbreak/subtitle-translation
sudo cp ~/bitbreak.ai-daemon-js/examples/subtitle-translation/{worker.config.mjs,subtitles.mjs} /opt/bitbreak/subtitle-translation/
```

A daemon loads one config module. If the model machine doesn't run the Jellyfin errors worker, point `BITBREAK_ARGS` in `/etc/bitbreak.env` at the new config:

```bash
BITBREAK_ARGS="--config /opt/bitbreak/subtitle-translation/worker.config.mjs"
```

If it already runs the Jellyfin errors worker, keep one config, and list both workers in it. For example, in `/opt/bitbreak/worker.config.mjs`:

```js
import { defineConfig } from '@bitbreak/daemon';
import errors from './worker.errors.mjs'; // the Jellyfin errors config, renamed
import subtitles from './subtitle-translation/worker.config.mjs';

export default defineConfig({ workers: [...errors.workers, ...subtitles.workers] });
```

Then restart the daemon, and check that it started without errors:

```bash
sudo systemctl restart bitbreak
journalctl -u bitbreak -n 20
```

The media server needs no change: its daemon's `judge.config.mjs` judges every task its member posts, the translations included.

## 2. Let the bitbreak user write to the library

On the media server, the script runs as the `bitbreak` user. It needs to read the library folders and write the new `.srt` files into them. Give it access with an ACL, so the folders' owner and Jellyfin's own access stay as they are. With a library in `/srv/media/movies`:

```bash
sudo setfacl -R -m u:bitbreak:rwX /srv/media/movies
sudo find /srv/media/movies -type d -exec setfacl -d -m u:bitbreak:rwX {} +
```

The second command sets a default ACL on every folder, so files and folders added later get the same access. Repeat both for each library folder.

## 3. Translate one movie

On the media server, copy the script and the shared module:

```bash
sudo mkdir -p /opt/bitbreak/subtitle-translation
sudo cp ~/bitbreak.ai-daemon-js/examples/subtitle-translation/{translate-subtitles.mjs,subtitles.mjs} /opt/bitbreak/subtitle-translation/
```

Pick one movie folder that has an `.en.srt` file, and translate it to Spanish:

```bash
sudo -u bitbreak env MEDIA_DIRS="/srv/media/movies/Some Movie (2020)" TARGET_LANG=es MAX_FILES=1 \
  node /opt/bitbreak/subtitle-translation/translate-subtitles.mjs
```

The script prints the plan it posted, such as `subs-es-3f2a9c81d0b4`, then waits. In another terminal, watch the plan's tasks:

```bash
bb tasks --plan subs-es-3f2a9c81d0b4
```

Each line is one chunk, with its state: `queued`, `claimed`, `delivered`, then `accepted`. When the script finishes, `Some Movie (2020).es.srt` sits next to the video. Jellyfin lists it after the next library scan, or right away if you run **Scan All Libraries** from the dashboard.

Play a few minutes with the new subtitles before you translate the whole library. A 4B model makes mistakes, especially with slang and names. A larger model, set in `llama.service` and `OPENAI_MODEL`, translates better but takes longer.

## 4. Run it every night

Add the cron job on the media server, for example in `/etc/cron.d/bitbreak-subtitles`:

```bash
PATH=/usr/local/bin:/usr/bin:/bin
MEDIA_DIRS=/srv/media/movies:/srv/media/shows
TARGET_LANG=es
NTFY_URL=https://ntfy.sh/homelab-7Kq2vX9p
0 1 * * *  bitbreak  set -a; . /etc/bitbreak.env; set +a; node /opt/bitbreak/subtitle-translation/translate-subtitles.mjs
```

Each night, the script translates up to `MAX_FILES` videos (default 3), so a large library is worked through over several nights. It sends a summary to ntfy when it wrote or failed a file. Other settings:

| Variable | Default | |
|---|---|---|
| `SOURCE_LANG` | `en` | The language to translate from. |
| `CHUNK_SIZE` | `40` | Subtitle cues per task. Larger chunks give the model more context, but a missing line fails more work. |
| `WAIT_SECONDS` | `3600` | How long to wait for each file. A file that isn't done keeps running, and the next run picks it up instead of posting it again. |

A file whose translation failed is skipped on later runs, so it doesn't block the rest. To try it again, edit its source `.srt` file. The plan's name comes from the file's path and contents, so a changed file gets a new plan.

## Why BitBreak for this

- **The library stays on the media server.** The model machine gets subtitle text and nothing else. It has no access to the video files, no account on the media server, and no way to write into the library. Only the cron job on the media server writes files.
- **One worker, many jobs.** The `translation` worker knows nothing about Jellyfin or subtitle files. Any member of the colony can send it numbered lines in the same data format, and get translated lines back.
- **Parallel work and retries come built in.** A film becomes dozens of tasks. The worker runs up to 4 at a time, and a task whose reply is missing a line is claimed again. A second model machine needs only the same worker config, an invitation and a join, and then both machines share the chunks.
- **Progress is visible.** `bb tasks --plan <name>` shows the state of each chunk of a plan, and a rerun continues a plan that is still running.

Every member of the colony can read the subtitle text in the log. That is usually fine for subtitles, but keep it in mind before you invite machines you don't control.
