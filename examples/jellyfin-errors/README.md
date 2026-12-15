# Example: a daily summary of Jellyfin errors on your phone

A homelab has a [Jellyfin](https://jellyfin.org) media server and a second machine that runs [llama.cpp](https://github.com/ggml-org/llama.cpp). The media server founds a private BitBreak colony and invites the model machine. Every morning, a cron job on the media server collects yesterday's errors from the Jellyfin log and posts them to the colony as a task. The model machine summarizes them with a local model and suggests fixes, and the media server's daemon accepts the summary. The cron job then sends it to your phone with [ntfy](https://ntfy.sh).

The media server needs no GPU, and the model machine needs no access to the media server's files. The two machines only share a colony: neither has an SSH key or an account on the other, and the model server stays on `localhost`. [Why BitBreak for this](#why-bitbreak-for-this), at the end, compares this setup with doing the same job over SSH or an exposed model API.

```mermaid
sequenceDiagram
    participant Cron as cron (media server)
    participant M as daemon (media server)
    participant O as daemon (model machine)
    participant LLM as llama.cpp server
    participant Phone as ntfy app

    Cron->>M: bitbreak post (yesterday's ERR and FTL lines)
    M-->>O: the task syncs through the colony's log
    O->>LLM: chat completion
    LLM-->>O: summary
    O-->>M: delivery
    M->>M: accept it if it passes the task's checks
    Cron->>M: bitbreak wait, then bitbreak results
    Cron->>Phone: the summary
```

## What you need

- **The media server:** Debian or Ubuntu, with Jellyfin installed from the [official repository](https://jellyfin.org/docs/general/installation/linux). That package writes its logs to `/var/log/jellyfin/log_YYYYMMDD.log`. If Jellyfin runs in Docker instead, point `JELLYFIN_LOG_DIR` at the `log` folder inside the container's config volume.
- **The model machine:** a Linux machine on the same LAN, with about 4 GB of free memory for the model. A GPU makes it faster but isn't required.
- **Your phone:** the ntfy app ([Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy), [iOS](https://apps.apple.com/us/app/ntfy/id1625396347)).
- **On both machines:** Node.js 24 or later, `sudo`, and TCP port 4001 open between the two machines.

The files in this folder:

| File | Where it goes | What it does |
|---|---|---|
| [`bitbreak.service`](bitbreak.service) | both machines | Runs the daemon under systemd as the `bitbreak` user. |
| [`llama.service`](llama.service) | model machine | Runs the llama.cpp server under systemd as the `llama` user, on `localhost` only. |
| [`worker.config.mjs`](worker.config.mjs) | model machine | Registers one `openaiChat` handler for the `summarization` worker type. |
| [`judge.config.mjs`](judge.config.mjs) | media server | Accepts each delivery on the media server's tasks that passes the task's checks, and sends back the others. |
| [`charter.md`](charter.md) | media server | The colony's charter: what the colony is for. |
| [`jellyfin-errors.sh`](jellyfin-errors.sh) | media server | The cron job. Collects the errors, posts the task, waits for the summary and sends it to ntfy. |
| [`sample.log`](sample.log) | media server | Made-up Jellyfin log lines, for testing before you rely on real logs. |

Get the files onto both machines by cloning this repository, or by downloading them from GitHub. The steps below assume they are in `~/bitbreak.ai-daemon-js/examples/jellyfin-errors`.

## 1. Start the llama.cpp server

On the model machine, install the `llama` command with llama.cpp's installer. It picks a build for your hardware (CUDA, ROCm, Vulkan or CPU) and installs it into `~/.local/bin`. Then copy it where a service can run it:

```bash
curl -LsSf https://llama.app/install.sh | sh
sudo install -m 755 ~/.local/bin/llama /usr/local/bin/llama
```

Run the server as its own unprivileged user, with the unit from this folder. On AMD or Intel GPUs, also add that user to the `render` and `video` groups so it can use the GPU.

```bash
sudo useradd --system --home-dir /var/lib/llama --create-home --shell /usr/sbin/nologin llama
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/llama.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now llama
```

The first start downloads [Gemma 3 4B](https://huggingface.co/ggml-org/gemma-3-4b-it-GGUF) from Hugging Face, about 2.5 GB. When `curl http://localhost:9931/health` prints `{"status":"ok"}`, the model is loaded. To use another model, change the `-hf` argument in `llama.service` and `OPENAI_MODEL` in step 3.

The server listens on `127.0.0.1:9931` only. The BitBreak daemon on the same machine calls it there, so the model server is never reachable from the network.

## 2. Install BitBreak on both machines

Create a `bitbreak` system user whose home is the daemon's data dir, install the package into `/opt/bitbreak`, and put the CLI on the `PATH`:

```bash
sudo useradd --system --home-dir /var/lib/bitbreak --create-home --shell /usr/sbin/nologin bitbreak
sudo mkdir -p /opt/bitbreak && cd /opt/bitbreak
sudo npm install @bitbreak/daemon
sudo ln -s /opt/bitbreak/node_modules/.bin/bitbreak /usr/local/bin/bitbreak
```

The config modules import `@bitbreak/sdk` and `@bitbreak/daemon`, so the package goes into a folder rather than being installed globally.

Run every `bitbreak` command as the `bitbreak` user, with `--data-dir /var/lib/bitbreak`. The CLI reads the daemon's access token from its data dir, and only the user that runs the daemon can read it. The steps below use a shell function for that, which you define in each terminal you use:

```bash
bb() { sudo -u bitbreak bitbreak "$@" --data-dir /var/lib/bitbreak; }
```

## 3. Configure and start the daemons

On both machines, create `/etc/bitbreak.env`. Keep every comment on its own line, because systemd does not strip comments at the end of a line.

```bash
BITBREAK_DATA_DIR=/var/lib/bitbreak
```

On the media server, add its config module, which accepts the summaries:

```bash
BITBREAK_ARGS="--config /opt/bitbreak/judge.config.mjs"
```

On the model machine, add the worker's config module and the model server:

```bash
BITBREAK_ARGS="--config /opt/bitbreak/worker.config.mjs"
OPENAI_BASE_URL=http://localhost:9931/v1
OPENAI_MODEL=ggml-org/gemma-3-4b-it-GGUF
```

If you add an `OPENAI_API_KEY` to the file, let only root and the `bitbreak` user read it: `sudo chown root:bitbreak /etc/bitbreak.env && sudo chmod 640 /etc/bitbreak.env`. The [package README](../../README.md#environment-variables) lists every `BITBREAK_*` variable.

Copy the config modules into place. On the media server:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/judge.config.mjs /opt/bitbreak/
```

On the model machine:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/worker.config.mjs /opt/bitbreak/
```

On both machines, install the systemd unit and start it:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/bitbreak.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bitbreak
journalctl -u bitbreak -f        # watch it start; Ctrl+C to stop watching
```

On its first start, each daemon makes its member key in `/var/lib/bitbreak`. Neither daemon is in a colony yet.

## 4. Found the colony on the media server

On the media server, found a private colony. Only nodes that hold its network key can connect to it, so other devices on the LAN can't read the log or post to it. The colony's details, which hold that network key, go to a file that only the `bitbreak` user can read.

```bash
bb found homelab --private --details /var/lib/bitbreak/homelab.details
```

The media server is the colony's only founding member, so its signature alone puts the charter in force. Propose [`charter.md`](charter.md), and sign the version it prints:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/charter.md /opt/bitbreak/
bb propose charter /opt/bitbreak/charter.md     # proposed charter version zdpu...
bb sign zdpu...
bb colony                                       # colony "homelab": active
```

The charter has no rules block, so the defaults apply: the founding members, here the media server, invite members and sign new versions of the charter, and each task's poster judges it.

## 5. Invite the model machine

On the model machine, print its member key:

```bash
bb key                                          # 02cd...
```

On the media server, invite that key, and print the details the invitation writes:

```bash
bb invite 02cd... --details /var/lib/bitbreak/model.details
sudo cat /var/lib/bitbreak/model.details         # one line: bitbreak-colony:...
```

The details hold the colony's network key, so treat them like a password: copy them to the model machine over SSH or by hand, not through a chat or a ticket. On the model machine, paste the line into a file only the `bitbreak` user can read, then press Enter and Ctrl+D:

```bash
sudo -u bitbreak sh -c 'umask 077 && cat > /var/lib/bitbreak/homelab.details'
```

Then open the colony and join it. The details carry the media server's addresses, so the model machine's node connects to it on port 4001. If it can't, add `BITBREAK_BOOTSTRAP=/ip4/<media server's LAN address>/tcp/4001` to `/etc/bitbreak.env` and restart the daemon.

```bash
bb open /var/lib/bitbreak/homelab.details       # opened colony "homelab" (active), with 1 member
bb needs                                        # your invitation zdpu..., from 03ab..., as a member: join with bitbreak join
bb join --name model-machine
```

Joining accepts the charter in force. On the media server, `bb colony` now lists both members. The model machine's daemon takes `summarization` tasks from now on.

## 6. Test it with the sample log

On your phone, open the ntfy app and subscribe to a topic. Topics on ntfy.sh are public, so pick a name nobody would guess, such as `homelab-7Kq2vX9p`.

On the media server, install the script, and run it once against [`sample.log`](sample.log):

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/{jellyfin-errors.sh,sample.log} /opt/bitbreak/
sudo chmod +x /opt/bitbreak/jellyfin-errors.sh
sudo -u bitbreak env TASK_LABEL=jellyfin-errors-test LOG_FILES=/opt/bitbreak/sample.log \
  NTFY_URL=https://ntfy.sh/homelab-7Kq2vX9p /opt/bitbreak/jellyfin-errors.sh
```

Within a minute or two, your phone shows a summary grouped by cause, such as failed transcodes, a full disk and failed metadata downloads. Without `NTFY_URL`, the script prints the summary instead.

To see the task, with its claims, delivery and verdict, run `bb task $(bb key)/jellyfin-errors-test`. The script posts each label only once, so to test again, pick a new `TASK_LABEL`.

The task asks for a summary of at most 3000 characters, short enough for one ntfy message. The media server's daemon sends a longer summary back with the failed check, and the model machine's next attempt gets that reason in its prompt. After 3 attempts, the task is stuck, and the script sends a failure message instead.

## 7. Run it every morning

The script reads Jellyfin's logs, which the Debian package keeps in `/var/log/jellyfin`, owned by `jellyfin:adm` with mode 750. Add the `bitbreak` user to the `adm` group, then check that it can read them:

```bash
sudo usermod -aG adm bitbreak
sudo -u bitbreak head -n 1 /var/log/jellyfin/log_*.log
```

Then add the cron job, for example in `/etc/cron.d/bitbreak-jellyfin`:

```bash
PATH=/usr/local/bin:/usr/bin:/bin
NTFY_URL=https://ntfy.sh/homelab-7Kq2vX9p
0 7 * * *  bitbreak  set -a; . /etc/bitbreak.env; set +a; /opt/bitbreak/jellyfin-errors.sh
```

At 07:00 every day, the script reads yesterday's log, keeps the `[ERR]` and `[FTL]` lines, and posts them. If yesterday had no errors, it posts nothing. If no summary is accepted within an hour, or the log files are missing, the script sends a high-priority failure message to ntfy instead.

## Why BitBreak for this

Without BitBreak, one machine usually reaches into the other. The media server logs in to the model machine over SSH, the model machine logs in to the media server to fetch the logs, or the model server listens on the LAN. You can lock each of these down, with forced-command SSH keys, firewall rules or an authenticating proxy, but you repeat that work for every pair of machines and every new job.

### Security

- **No machine logs in to another.** The machines only read and write a shared, signed log. There is no SSH key, shared account or remote shell between them. The llama.cpp server stays on `localhost`. On the LAN, it would need an API key and TLS, or anyone on the network could use your model and its built-in chat app.
- **Access is by member key, not by host.** The media server founded the colony and invited the model machine's key, and every node checks every entry against the colony's rules. An entry from a key that isn't a member doesn't count, whatever node wrote it.
- **Outsiders can't connect.** In a private colony, nodes without the network key cannot connect, so other devices on the LAN can't read the log or post to it.
- **Every task and result is signed and recorded.** The log shows who posted each task, which member claimed it, what it delivered, and the verdict.
- **Nothing runs privileged.** Both daemons run as the unprivileged `bitbreak` user. The control API listens on `127.0.0.1` only, behind a token that only that user can read.

### Setup, scale and reuse

- **Quick setup.** Each machine needs the package, one env file, a config module and the systemd unit. Then the media server founds the colony and invites the model machine, which joins. There are no SSH keys to distribute, and no proxy or TLS certificates to maintain.
- **Adding workers is one invitation.** A second model machine needs the same setup, an invitation and a join. Both machines then take `summarization` tasks, and whichever is free claims the next one. The cron job doesn't change, because it never names a host.
- **The worker is reusable.** Nothing in it is specific to Jellyfin. Other jobs, such as summaries of nginx or backup logs, can post `summarization` tasks to the same worker. A worker takes tasks from every member by default, so a machine that posts only needs to be a member. `BITBREAK_TRUST` on the model machine narrows that to the keys it lists.
- **Retries come built in.** If the model machine is off, the task waits in the log until it comes back. If a worker crashes mid-task, its lease lapses and the task is claimed again. A summary that fails its check goes back with the reason. The cron job only waits for the result.

### Keep in mind

- **Every member can read everything.** Each node keeps a copy of the whole log, so every machine in the colony can read every task and summary. Post only data that all members may see.
- **ntfy.sh topics are public.** Anyone who knows the topic name can read the summaries. For anything sensitive, use an [access-controlled topic](https://docs.ntfy.sh/config/#access-control) or a self-hosted ntfy server.
