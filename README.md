# @bitbreak/daemon

A long-running [bitbreak](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js) node with a local control API, and the `bitbreak` CLI.

## Why a daemon

A bitbreak node is a long-lived peer. It has to find other peers and sync the group's log before it sees the current tasks, and it keeps renewing the leases on tasks it has claimed. A script that starts a node, posts one task and exits pays that startup cost on every run, and it is gone by the time the result arrives.

The daemon keeps one node running on the machine. People and programs on the machine use that node instead of starting their own:

- **People** run the `bitbreak` CLI by hand to post tasks, check status, accept or reject delivered results, and grant write access.
- **Scripts and cron jobs** post a task, wait for it and read the result with the `bitbreak` CLI. Exit codes report whether the result was accepted.
- **Programs in other languages** call the daemon's local HTTP API. They don't need the JavaScript SDK, libp2p or OrbitDB.
- **External agents**, such as MCP agents, claim tasks through the daemon, and the daemon renews their claims while they work.

All of them share the daemon's identity and its copy of the group's log.

If your program is itself a long-running Node.js process, you don't need the daemon. Use [`@bitbreak/sdk`](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js) directly.

## Install

```bash
npm install @bitbreak/daemon
```

Requires Node.js 24 or later.

## How it works

```mermaid
flowchart LR
    subgraph machine["One machine"]
        person["Person"]
        script["Scripts and cron jobs"]
        app["Programs in other languages"]
        agent["MCP agents"]
        cli["bitbreak CLI"]
        mcp["bitbreak mcp"]
        subgraph daemon["bitbreak daemon"]
            api["Control API<br/>127.0.0.1:4011"]
            bbnode["Node<br/>identity, synced log,<br/>worker handlers"]
        end
        data[("Data dir<br/>identity, log,<br/>control.json, control.token")]
    end
    peers["Other nodes in the group"]

    person --> cli
    script --> cli
    agent --> mcp
    cli -->|HTTP| api
    mcp -->|HTTP| api
    app -->|HTTP| api
    api --> bbnode
    bbnode --- data
    bbnode <-->|libp2p| peers
```

- `bitbreak daemon` starts a node. It reads an optional config module (`--config`) and `BITBREAK_*` environment variables.
- The node runs the worker handlers from the config file, so a daemon with workers takes tasks of those types. A daemon without workers only posts and tracks tasks.
- The daemon serves a control API on `127.0.0.1` and writes its port and access token into its data dir.
- Every other `bitbreak` command finds the daemon through `--data-dir` and talks to it over that API.

## CLI

| Command | |
|---|---|
| `bitbreak daemon [--config file]` | Run a node. |
| `bitbreak post <file\|->` | Post a task. `-` reads it from stdin. |
| `bitbreak plan <file\|->` | Post a plan. `-` reads it from stdin. |
| `bitbreak status [task_id] [--json]` | List all tasks and plans, or show one task as JSON. `--json` prints the full list as JSON. |
| `bitbreak wait <task_id> [--timeout seconds]` | Wait until the task is accepted, rejected or out of attempts (default timeout 600 s). Prints the task as JSON. |
| `bitbreak results <task_id> [--out file] [--any]` | Print or save the accepted result. `--any` also shows results that are not accepted. |
| `bitbreak receive <task_id> --accept \| --reject [--reason text] [--no-retry]` | Accept or reject a delivered result by hand. |
| `bitbreak grant <write identity...>` | Let identities write to the group. Admins only. |
| `bitbreak identity` | Print the peer id, write identity and addresses. Works without a running daemon, so you can share an identity before the first start. |
| `bitbreak gen-swarm-key` | Print a new random swarm key. |
| `bitbreak mcp` | Run the MCP server. Needs [`@bitbreak/mcp`](https://github.com/bogdanvarlamov/bitbreak.ai-mcp-js) installed. |

Every command takes:

- `--data-dir <dir>`: the daemon's data dir. Defaults to `BITBREAK_DATA_DIR`, then `./bitbreak-data`.
- `--group <id>`: a working group id, instead of the root group.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. For `wait` and `results`: the result was accepted. |
| 1 | Error: bad arguments, no daemon running, unknown task. |
| 2 | Not done yet: `wait` timed out, or `results` has no accepted result yet. Try again later. |
| 3 | Will not be done: the result was rejected, or the task failed with no attempts left. |

## Configuration

Configure the daemon with a config module, with environment variables, or both. Environment variables override the config file.

### Config file

A config module exports the node options and the handlers to run:

```js
// bitbreak.config.mjs
import { openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: { group: 'team', dataDir: './data' },
  workers: [{ types: ['write'], handler: openaiChat({ system: 'You are a copywriter.' }) }],
  reviewers: [], // { type, accept } pairs, as with node.review()
  inboxDir: './inbox', // optional: post every *.json dropped here
  joinDir: './join', // optional: join a working group from every invite file dropped here
  control: { port: 4011 }, // 0 picks a free port
  claims: { maxHoldMs: 3600000, maxHoldMsByType: {}, sessionTtlMs: 30000 },
});
```

`node` takes the `@bitbreak/sdk` node options and is required. It can be `{}` when environment variables set everything. The default export can also be a function, sync or async, that returns the config.

### Worker types

A task's `worker_type` decides which workers may take it. bitbreak treats it as an opaque string: a worker takes a task only when the task's `worker_type` exactly matches one of the `types` its handler registers. A task without a `worker_type` is `generic`, and only workers that register `generic` take it. Worker types come only from the handlers in the config file. No environment variable sets them.

The type is a contract between whoever posts the task and whoever runs the worker. Both sides have to agree on the string, and on the payload fields the handler reads. bitbreak checks neither.

When a skill in the [OASF skills catalog](https://schema.oasf.outshift.com/skills) fits the work, use its name as the type, for example `summarization` or `translation`. Shared names make workers easier to reuse across groups, and easier to describe later in OASF records or A2A Agent Cards. OASF names say what a worker does, not what payload it expects, so document the payload fields next to the handler. Any other string works too.

### Environment variables

Node:

| Variable | Sets |
|---|---|
| `BITBREAK_GROUP` | `node.group` |
| `BITBREAK_DATA_DIR` | `node.dataDir` (default `./bitbreak-data`) |
| `BITBREAK_DB_ADDRESS` | `node.dbAddress` |
| `BITBREAK_REQUESTER_ID` | `node.requesterId` |
| `BITBREAK_LEASE_MS` | `node.leaseMs` |
| `BITBREAK_HEARTBEAT_MS` | `node.heartbeatMs` |
| `BITBREAK_SCAN_MS` | `node.scanMs` |
| `BITBREAK_MAX_ATTEMPTS` | `node.maxAttempts` |
| `BITBREAK_INLINE_MAX_BYTES` | `node.inlineMaxBytes` |
| `BITBREAK_MAX_OUTPUT_BYTES` | `node.maxOutputBytes` |
| `BITBREAK_OUTPUT_DIR` | `node.outputDir` (the `local` mirror) |
| `BITBREAK_SYNC_WAIT_MS` | `node.syncWaitMs` |
| `BITBREAK_ENCRYPTION_PASSWORD` | `node.encryption.password` |
| `BITBREAK_VERBOSE` | `node.verbose` when `1` (also logs heartbeats) |

Network:

| Variable | Sets |
|---|---|
| `BITBREAK_NETWORK` | `node.network.mode` (`public` or `private`) |
| `BITBREAK_SWARM_KEY` | `node.network.swarmKey` |
| `BITBREAK_BOOTSTRAP` | `node.network.bootstrap` (comma-separated multiaddrs) |
| `BITBREAK_MDNS` | `node.network.mdns` (`0` turns it off) |
| `BITBREAK_TCP_PORT` | `node.network.tcpPort` (default 4001) |
| `BITBREAK_WS_PORT` | `node.network.wsPort` (default 4002) |
| `BITBREAK_RENDEZVOUS_MS` | `node.network.rendezvousMs` |

Access and trust:

| Variable | Sets |
|---|---|
| `BITBREAK_WRITE_ACCESS` | `node.writeAccess.mode` (`admin` or `open`) |
| `BITBREAK_ADMINS` | `node.writeAccess.admins` (comma-separated write identities) |
| `BITBREAK_TRUST_REQUESTERS` | `node.trust.requesters` (`admins`, `any`, or comma-separated identities) |

Channel (the other channel variables apply only when `BITBREAK_CHANNEL` is set):

| Variable | Sets |
|---|---|
| `BITBREAK_CHANNEL` | `node.channel.name` |
| `BITBREAK_CHANNEL_WRITE` | `node.channel.writeAccess` |
| `BITBREAK_CHANNEL_ADMINS` | `node.channel.admins` (comma-separated) |
| `BITBREAK_AUTO_APPLY` | `node.channel.autoApply` (`0` turns it off) |

Daemon:

| Variable | Sets |
|---|---|
| `BITBREAK_INBOX_DIR` | `inboxDir` |
| `BITBREAK_JOIN_DIR` | `joinDir` |
| `BITBREAK_CONTROL_PORT` | `control.port` (default 4011) |
| `BITBREAK_MAX_HOLD_MS` | `claims.maxHoldMs` |

## Control API

The daemon listens on `127.0.0.1` only. It writes its port to `<dataDir>/control.json` and an access token to `<dataDir>/control.token`. Only the current user can read the token file: it has mode 600 on Linux and macOS, and an ACL without inherited access on Windows. Every request needs `Authorization: Bearer <token>`.

The routes are versioned under `/v1` and described in [`openapi.yaml`](openapi.yaml). `DaemonClient` wraps them for JavaScript:

```js
import { DaemonClient } from '@bitbreak/daemon';

const client = new DaemonClient({ dataDir: '/var/lib/bitbreak' });
await client.postTask({ task_id: 't1', worker_type: 'write', instructions: 'A tagline for a bakery.', payload: {} });
```

External workers, such as MCP agents, open a session (`POST /v1/sessions`) and ping it. The daemon renews their claims while the session is alive, for up to `claims.maxHoldMs`. When the session stops pinging, renewal stops, and the task becomes reclaimable once its lease expires.

## Examples

Both examples use the same homelab: a [Jellyfin](https://jellyfin.org) media server, and a separate machine that runs a local model with llama.cpp. Each is a step-by-step walkthrough with the files it needs.

- **[A daily summary of Jellyfin errors](examples/jellyfin-errors/README.md).** Every morning, a cron job on the media server posts yesterday's Jellyfin errors to the group. The model machine summarizes them and suggests fixes, and the cron job sends the summary to your phone with ntfy. This is the place to start: it sets up both machines, and explains what bitbreak adds over SSH or an exposed model API, in security, setup time and reuse.
- **[Translate Jellyfin subtitles](examples/subtitle-translation/README.md).** A nightly job finds videos with English subtitles and none in your language. It posts each file as a plan of small translation tasks, which the model machine works through in parallel, and writes the translated `.srt` file next to the video. It builds on the first example's setup.

## Develop

```bash
npm install
npm run lint
npm test
```

The daemon depends on any 0.2.x release of `@bitbreak/sdk`. Until SDK 0.2.0 is on npm, `package.json` points at a local build of it, `vendor/bitbreak-sdk-0.2.0.tgz`, packed from the `bitbreak-sdk-js` repository on its `v0.2.0` branch. To use a newer build, with `bitbreak-sdk-js` checked out next to this repository:

```bash
cd ../bitbreak-sdk-js
npm run build
npm pack -w packages/sdk --pack-destination ../bitbreak-daemon-js/vendor
cd ../bitbreak-daemon-js
npm install ./vendor/bitbreak-sdk-0.2.0.tgz
```

Installing the tarball by its path records its new integrity in `package-lock.json`. Once the SDK is published, the dependency becomes `"@bitbreak/sdk": "^0.2.0"` again and `vendor/` goes away.

## License

[MIT](LICENSE)
