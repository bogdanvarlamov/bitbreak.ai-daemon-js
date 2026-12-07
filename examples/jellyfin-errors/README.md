# Example: a daily summary of Jellyfin errors on your phone

A homelab has a [Jellyfin](https://jellyfin.org) media server and a second machine that runs [llama.cpp](https://github.com/ggml-org/llama.cpp). Every morning, a cron job on the media server collects yesterday's errors from the Jellyfin log and posts them to a bitbreak group. The model machine summarizes them with a local model and suggests fixes. The cron job then sends the summary to your phone with [ntfy](https://ntfy.sh).

The media server needs no GPU, and the model machine needs no access to the media server's files. The two machines only share a bitbreak group: neither has an SSH key or an account on the other, and the model server stays on `localhost`. [Why bitbreak for this](#why-bitbreak-for-this), at the end, compares this setup with doing the same job over SSH or an exposed model API.

```mermaid
sequenceDiagram
    participant Cron as cron (media server)
    participant M as daemon (media server)
    participant O as daemon (model machine)
    participant LLM as llama.cpp server
    participant Phone as ntfy app

    Cron->>M: bitbreak post (yesterday's ERR and FTL lines)
    M-->>O: the task syncs through the group log
    O->>LLM: chat completion
    LLM-->>O: summary
    O-->>M: result
    M->>M: accept it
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

The first start downloads [Gemma 3 4B](https://huggingface.co/ggml-org/gemma-3-4b-it-GGUF) from Hugging Face, about 2.5 GB. When `curl http://localhost:9931/health` prints `{"status":"ok"}`, the model is loaded. To use another model, change the `-hf` argument in `llama.service` and `OPENAI_MODEL` in step 4.

The server listens on `127.0.0.1:9931` only. The bitbreak daemon on the same machine calls it there, so the model server is never reachable from the network.

## 2. Install bitbreak on both machines

Create a `bitbreak` system user whose home is the daemon's data dir, install the package into `/opt/bitbreak`, and put the CLI on the `PATH`:

```bash
sudo useradd --system --home-dir /var/lib/bitbreak --create-home --shell /usr/sbin/nologin bitbreak
sudo mkdir -p /opt/bitbreak && cd /opt/bitbreak
sudo npm install @bitbreak/daemon
sudo ln -s /opt/bitbreak/node_modules/.bin/bitbreak /usr/local/bin/bitbreak
```

The worker's config file imports `@bitbreak/sdk`, so the package goes into a folder rather than being installed globally.

Run every `bitbreak` command as the `bitbreak` user, with `--data-dir /var/lib/bitbreak`. The CLI reads the daemon's access token from its data dir, and only the user that runs the daemon can read it.

## 3. Get the media server's write identity and a swarm key

On the media server:

```bash
sudo -u bitbreak bitbreak identity --data-dir /var/lib/bitbreak   # prints "writeIdentity": "03ab..."
bitbreak gen-swarm-key                                            # prints 64 hex characters
```

The media server becomes the group's admin. Only admins, and identities they grant, may write to the group. The swarm key keeps other nodes out: a node without it cannot connect.

## 4. Configure both daemons

On both machines, create `/etc/bitbreak.env`. Keep every comment on its own line, because systemd does not strip comments at the end of a line.

```bash
BITBREAK_GROUP=homelab
BITBREAK_NETWORK=private
BITBREAK_DATA_DIR=/var/lib/bitbreak
# the swarm key from step 3, the same on both machines
BITBREAK_SWARM_KEY=5f2c...
# the media server's write identity from step 3
BITBREAK_ADMINS=03ab...
```

On the model machine, add the worker config, the media server's address, and the model server:

```bash
BITBREAK_ARGS="--config /opt/bitbreak/worker.config.mjs"
# the media server's LAN address; mDNS usually finds it without this
BITBREAK_BOOTSTRAP=/ip4/192.168.1.10/tcp/4001
OPENAI_BASE_URL=http://localhost:9931/v1
OPENAI_MODEL=ggml-org/gemma-3-4b-it-GGUF
```

The file holds the swarm key, so let only root and the `bitbreak` user read it:

```bash
sudo chown root:bitbreak /etc/bitbreak.env
sudo chmod 640 /etc/bitbreak.env
```

The [package README](../../README.md#environment-variables) lists every `BITBREAK_*` variable.

## 5. Start the daemons

On the model machine, copy the worker config:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/worker.config.mjs /opt/bitbreak/
```

On both machines, install the systemd unit and start it:

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/bitbreak.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bitbreak
journalctl -u bitbreak -f        # watch it connect; Ctrl+C to stop watching
```

The media server's daemon runs no workers. It only posts tasks and accepts results.

## 6. Grant the model machine write access

The model machine needs write access to claim tasks and deliver results. Get its identity on the model machine:

```bash
sudo -u bitbreak bitbreak identity --data-dir /var/lib/bitbreak   # prints "writeIdentity": "02cd..."
```

Then grant it on the media server:

```bash
sudo -u bitbreak bitbreak grant 02cd... --data-dir /var/lib/bitbreak
```

## 7. Test it with the sample log

On your phone, open the ntfy app and subscribe to a topic. Topics on ntfy.sh are public, so pick a name nobody would guess, such as `homelab-7Kq2vX9p`.

On the media server, install the script, and run it once against [`sample.log`](sample.log):

```bash
sudo cp ~/bitbreak.ai-daemon-js/examples/jellyfin-errors/{jellyfin-errors.sh,sample.log} /opt/bitbreak/
sudo chmod +x /opt/bitbreak/jellyfin-errors.sh
sudo -u bitbreak env TASK_ID=jellyfin-errors-test LOG_FILES=/opt/bitbreak/sample.log \
  NTFY_URL=https://ntfy.sh/homelab-7Kq2vX9p /opt/bitbreak/jellyfin-errors.sh
```

Within a minute or two, your phone shows a summary grouped by cause, such as failed transcodes, a full disk and failed metadata downloads. Without `NTFY_URL`, the script prints the summary instead.

To see the task, run `sudo -u bitbreak bitbreak status --data-dir /var/lib/bitbreak`. The script posts each task id only once, so to test again, pick a new `TASK_ID`.

## 8. Run it every morning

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

At 07:00 every day, the script reads yesterday's log, keeps the `[ERR]` and `[FTL]` lines, and posts them. If yesterday had no errors, it posts nothing. If no summary arrives within an hour, or the log files are missing, the script sends a high-priority failure message to ntfy instead.

## Why bitbreak for this

Without bitbreak, one machine usually reaches into the other. The media server logs in to the model machine over SSH, the model machine logs in to the media server to fetch the logs, or the model server listens on the LAN. You can lock each of these down, with forced-command SSH keys, firewall rules or an authenticating proxy, but you repeat that work for every pair of machines and every new job.

### Security

- **No machine logs in to another.** The machines only read and write a shared, signed log. There is no SSH key, shared account or remote shell between them. The llama.cpp server stays on `localhost`. On the LAN, it would need an API key and TLS, or anyone on the network could use your model and its built-in chat app.
- **Access is by identity, not by host.** Only the group's admin and the identities it grants can write to the log. By default, a worker takes tasks only from the group's admins and from its own node.
- **Outsiders can't join.** In private mode, nodes without the swarm key cannot connect, so other devices on the LAN can't read the log or post to it.
- **Every task and result is signed and recorded.** The log shows who posted each task, which worker claimed it, and what it delivered.
- **Nothing runs privileged.** Both daemons run as the unprivileged `bitbreak` user. The control API listens on `127.0.0.1` only, behind a token that only that user can read.

### Setup, scale and reuse

- **Quick setup.** Each machine needs the package, one env file and the systemd unit. Then the admin grants one identity. There are no keys to distribute, and no proxy or TLS certificates to maintain.
- **Adding workers is one grant.** A second model machine needs the same setup and one `bitbreak grant`. Both machines then take `summarization` tasks, and whichever is free claims the next one. The cron job doesn't change, because it never names a host.
- **The worker is reusable.** Nothing in it is specific to Jellyfin. Other jobs, such as summaries of nginx or backup logs, can post `summarization` tasks to the same worker. A machine that posts needs a grant, and its identity added to `BITBREAK_TRUST_REQUESTERS` on the model machine.
- **Retries come built in.** If the model machine is off, the task waits in the log until it comes back. If a worker crashes mid-task, its lease expires and the task is claimed again. The cron job only waits for the result.

### Keep in mind

- **Every member can read everything.** Each node keeps a copy of the whole log, so every machine in the group can read every task and summary. Post only data that all members may see.
- **ntfy.sh topics are public.** Anyone who knows the topic name can read the summaries. For anything sensitive, use an [access-controlled topic](https://docs.ntfy.sh/config/#access-control) or a self-hosted ntfy server.