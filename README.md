# @bitbreak/daemon

A long-running [bitbreak](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js) node with a local control API, and the `bitbreak` CLI.

The daemon keeps one node running on a machine: connected to the group, with its log synced. Short-lived programs on the same machine, such as cron jobs, shell scripts or programs in other languages, use the node through the CLI or the control API. Neither needs to know about libp2p or OrbitDB.

```bash
npm install @bitbreak/daemon
```

## Example: a nightly log summary from cron

A server posts yesterday's error log every night. A machine with a model summarizes it, and cron mails the summary. The files are in [`examples/cron`](examples/cron).

```mermaid
sequenceDiagram
    participant Cron as cron (web server)
    participant H as daemon (web server)
    participant W as daemon (model machine)
    participant LLM as model server

    Cron->>H: bitbreak post (task: summarize the log)
    H-->>W: the task syncs through the group log
    W->>LLM: chat completion
    LLM-->>W: summary
    W-->>H: result
    H->>H: accept it
    Cron->>H: bitbreak wait, then bitbreak results
    Cron-->>Cron: prints the summary, and cron mails it
```

**1. Install on both machines.** The worker's config file imports `@bitbreak/sdk`, so install into a folder rather than globally:

```bash
sudo mkdir -p /opt/bitbreak && cd /opt/bitbreak
sudo npm install @bitbreak/daemon
export PATH=/opt/bitbreak/node_modules/.bin:$PATH
```

**2. On the web server, get its write identity.** It becomes the group's admin, and only admins and identities they grant may write to the group:

```bash
bitbreak identity --data-dir /var/lib/bitbreak     # prints "writeIdentity": "03ab..."
```

**3. Configure both daemons** with the same group, for example in `/etc/bitbreak.env`:

```bash
BITBREAK_GROUP=ops
BITBREAK_NETWORK=private
BITBREAK_ADMINS=03ab...                  # the web server's write identity, from step 2
BITBREAK_DATA_DIR=/var/lib/bitbreak
```

On the model machine, add where to find the web server, and the model endpoint:

```bash
BITBREAK_BOOTSTRAP=/ip4/10.0.0.5/tcp/4001    # the web server's address; mDNS also finds it on a LAN
OPENAI_BASE_URL=http://localhost:11434/v1     # any OpenAI-compatible server
OPENAI_MODEL=llama3.2
```

**4. Start the daemons**, under systemd or any process manager:

```bash
bitbreak daemon                                              # web server: posts work, runs nothing
bitbreak daemon --config /opt/bitbreak/worker.config.mjs     # model machine: takes "summarize" tasks
```

Copy [`worker.config.mjs`](examples/cron/worker.config.mjs) to `/opt/bitbreak` on the model machine. It registers one handler, `openaiChat`, for the `summarize` worker type.

**5. Grant the model machine write access**, so it can claim tasks and deliver results. Get its identity with `bitbreak identity` on that machine, then on the web server:

```bash
bitbreak grant 02cd...
```

**6. Add the cron job** on the web server. Copy [`nightly-summary.sh`](examples/cron/nightly-summary.sh) to `/opt/bitbreak` and make it executable, then:

```bash
# /etc/cron.d/bitbreak-summary
MAILTO=ops@example.com
PATH=/opt/bitbreak/node_modules/.bin:/usr/bin:/bin
0 2 * * *  root  set -a; . /etc/bitbreak.env; set +a; /opt/bitbreak/nightly-summary.sh
```

The script posts the day's task, runs `bitbreak wait`, and prints the summary with `bitbreak results`. cron mails anything a job prints to `MAILTO`. If no summary arrives within an hour, the script exits with `bitbreak wait`'s exit code, and cron mails the error instead. To try it without a journal, set `LOG_CMD="cat examples/cron/sample-errors.log"`.

## CLI

| Command | |
|---|---|
| `bitbreak daemon [--config file]` | Run a node. |
| `bitbreak post <file\|->` / `plan <file\|->` | Post a task or a plan. `-` reads it from stdin. |
| `bitbreak status [task_id] [--json]` | All tasks and plans, or one task as JSON. `--json` prints the full list as JSON. |
| `bitbreak wait <task_id> [--timeout seconds]` | Wait until the task is accepted, rejected or out of attempts (default timeout 600 s). Prints the task as JSON. |
| `bitbreak results <task_id> [--out file] [--any]` | Print or save the accepted result. |
| `bitbreak receive <task_id> --accept \| --reject [--reason] [--no-retry]` | Accept or reject a delivered result by hand. |
| `bitbreak grant <write identity...>` | Admins: let identities write. |
| `bitbreak identity` | Peer id and write identity. Works without a running daemon, so you can share an identity before first start. |
| `bitbreak gen-swarm-key` | A new swarm key. |
| `bitbreak mcp` | Run the MCP server ([`@bitbreak/mcp`](https://github.com/bogdanvarlamov/bitbreak.ai-mcp-js)). |

All of them take `--data-dir` (the daemon's data dir, default `BITBREAK_DATA_DIR` or `./bitbreak-data`) and `--group <working group id>`.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. For `wait` and `results`: the result was accepted. |
| 1 | Error: bad arguments, no daemon running, unknown task. |
| 2 | Not done yet: `wait` timed out, or `results` has no accepted result yet. Try again later. |
| 3 | Will not be done: the result was rejected, or the task failed with no attempts left. |

## Config

A config module exports the node options and the handlers to run:

```js
// bitbreak.config.mjs
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: { group: 'team', dataDir: './data' },
  workers: [{ types: ['write'], handler: openaiChat({ system: 'You are a copywriter.' }) }],
  reviewers: [],             // { type, accept } pairs, as node.review()
  inboxDir: './inbox',       // optional: post every *.json dropped here
  joinDir: './join',         // optional: join a working group from every invite dropped here
  control: { port: 4011 },
  claims: { maxHoldMs: 3600000, sessionTtlMs: 30000 },
});
```

The default export can also be a function, sync or async, that returns the config. `node` is required, but it can be `{}` when environment variables set everything.

## Environment variables

Environment variables override the config file. Each one also accepts the proof of concept's `POC_*` name, so an existing PoC `.env` keeps working.

| Variable | PoC name | Sets |
|---|---|---|
| `BITBREAK_GROUP` | `POC_GROUP` | `node.group` |
| `BITBREAK_DATA_DIR` | `POC_DATA_DIR` | `node.dataDir` (default `./bitbreak-data`) |
| `BITBREAK_NETWORK` | `POC_PRIVATE=1` | `node.network.mode` (`public` or `private`) |
| `BITBREAK_SWARM_KEY` | `POC_SWARM_KEY` | `node.network.swarmKey` |
| `BITBREAK_BOOTSTRAP` | `POC_BOOTSTRAP` | `node.network.bootstrap` (comma-separated) |
| `BITBREAK_MDNS` | `POC_MDNS` | `node.network.mdns` (`0` turns it off) |
| `BITBREAK_TCP_PORT` | `POC_DB_PORT` | `node.network.tcpPort` (default 4001) |
| `BITBREAK_WS_PORT` | `POC_WS_PORT` | `node.network.wsPort` (default 4002) |
| `BITBREAK_RENDEZVOUS_MS` | `POC_RENDEZVOUS_MS` | `node.network.rendezvousMs` |
| `BITBREAK_ENCRYPTION_PASSWORD` | `POC_ENCRYPTION_PASSWORD` | `node.encryption.password` |
| `BITBREAK_WRITE_ACCESS` | `POC_WRITE_ACCESS` | `node.writeAccess.mode` |
| `BITBREAK_ADMINS` | `POC_ADMINS` | `node.writeAccess.admins` (comma-separated) |
| `BITBREAK_TRUST_REQUESTERS` | none | `node.trust.requesters` (`admins`, `any`, or comma-separated identities) |
| `BITBREAK_DB_ADDRESS` | `POC_DB_ADDRESS` | `node.dbAddress` |
| `BITBREAK_REQUESTER_ID` | `POC_REQUESTER_ID` | `node.requesterId` |
| `BITBREAK_LEASE_MS` / `HEARTBEAT_MS` / `SCAN_MS` | `POC_LEASE_MS` / ... | lease, heartbeat and scan intervals |
| `BITBREAK_MAX_ATTEMPTS` | `POC_MAX_ATTEMPTS` | `node.maxAttempts` |
| `BITBREAK_INLINE_MAX_BYTES` | `POC_INLINE_MAX_BYTES` | `node.inlineMaxBytes` |
| `BITBREAK_MAX_OUTPUT_BYTES` | none | `node.maxOutputBytes` |
| `BITBREAK_OUTPUT_DIR` | `POC_OUTPUT_DIR` | `node.outputDir` (the `local` mirror) |
| `BITBREAK_SYNC_WAIT_MS` | `POC_SYNC_WAIT_MS` | `node.syncWaitMs` |
| `BITBREAK_CHANNEL` | `POC_CHANNEL` | `node.channel.name` (also `_CHANNEL_WRITE`, `_CHANNEL_ADMINS`, `_AUTO_APPLY`) |
| `BITBREAK_INBOX_DIR` | `POC_INBOX_DIR` | `inboxDir` |
| `BITBREAK_JOIN_DIR` | `POC_JOIN_DIR` | `joinDir` |
| `BITBREAK_CONTROL_PORT` | none | `control.port` (default 4011) |
| `BITBREAK_MAX_HOLD_MS` | none | `claims.maxHoldMs` |
| `BITBREAK_VERBOSE` | `POC_VERBOSE` | log heartbeats too |

The PoC's `POC_WORKER_TYPES` has no equivalent here: worker types come from the handlers in the config file.

## Control API

The daemon listens on `127.0.0.1` only, at the port in `<dataDir>/control.json`. Every request needs `Authorization: Bearer <token>`. The token is in `<dataDir>/control.token`, which only the current user can read (mode 600 on Linux and macOS, an ACL without inherited access on Windows). The routes are versioned under `/v1` and described in [`openapi.yaml`](openapi.yaml). `DaemonClient` wraps them for JavaScript.

External workers, such as MCP agents, open a session (`POST /v1/sessions`) and ping it. The daemon renews their claims while the session is alive, for up to `claims.maxHoldMs`. When the session stops pinging, renewal stops and the task becomes reclaimable once its lease expires.

## Develop

```bash
npm ci
npm test        # builds, then runs the tests
npm run lint
```

Node.js 24 or later. MIT licensed.
