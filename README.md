# @bitbreak/daemon

A long-running [BitBreak](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js) node for one colony, with a local control API and the `bitbreak` CLI.

The daemon hosts one [`@bitbreak/sdk`](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md) 0.4 node on one data dir. People, scripts, programs in other languages and the MCP server on the same machine reach that node through the control API on `127.0.0.1`, or through the `bitbreak` CLI, which is a client of that API. Every operation of the SDK's Node API is available through both.

## Why a daemon

A BitBreak node is a long-lived peer. It connects to the colony's other nodes and syncs the colony's log before it sees the current tasks, and it renews the lease of every task it has claimed while the work goes on. A script that starts a node, posts one task and exits pays that startup cost on every run, and it is gone by the time the result arrives.

The daemon keeps one node running for the member. Everything on the machine that acts for that member uses it:

- **People** take part in the colony from a terminal with the `bitbreak` CLI: they found it, invite and join, sign its documents, post, claim and deliver tasks, and judge deliveries.
- **Scripts and cron jobs** post a task, wait for it and read the result with the CLI. Exit codes say whether the result was accepted.
- **Programs in other languages** call the control API over HTTP. They don't need the JavaScript SDK, libp2p or OrbitDB.
- **Agents** claim tasks through the MCP server (`bitbreak mcp`) or the control API, and the daemon renews their claims while they work.

They all act as the same member, with the daemon's member key and its copy of the colony's log.

If your program is itself a long-running Node.js process, you don't need the daemon. Use `@bitbreak/sdk` directly.

One daemon serves one colony. To take part in a second colony, run a second daemon with its own data dir and control port.

## Install

```bash
npm install @bitbreak/daemon
```

Requires Node.js 24 or later. The package installs the `bitbreak` command; run it with `npx bitbreak`, or install the package with `--global` to put it on the `PATH`. A config module that imports `@bitbreak/sdk` or `@bitbreak/daemon` needs the package installed in its folder. `bitbreak mcp` needs [`@bitbreak/mcp`](https://github.com/bogdanvarlamov/bitbreak.ai-mcp-js) too.

## How it works

```mermaid
flowchart LR
    subgraph machine["One machine"]
        person["Person"]
        script["Scripts and cron jobs"]
        app["Programs in other languages"]
        agent["Agents"]
        cli["bitbreak CLI"]
        mcp["bitbreak mcp"]
        subgraph daemon["bitbreak daemon"]
            api["Control API<br/>127.0.0.1:4011"]
            holds["Held claims<br/>and sessions"]
            bbnode["Node<br/>member key, colony log,<br/>handlers, acceptance functions"]
        end
        data[("Data dir<br/>member key, log, blocks,<br/>control.json, control.token,<br/>daemon.lock")]
    end
    peers["Other members' nodes"]

    person --> cli
    script --> cli
    agent --> mcp
    cli -->|HTTP| api
    mcp -->|HTTP| api
    app -->|HTTP| api
    api --> holds
    api --> bbnode
    holds --> bbnode
    bbnode --- data
    bbnode <-->|libp2p| peers
```

- `bitbreak daemon` takes the data dir's lock, so that only one daemon runs on it, and starts the node. It reads an optional config module (`--config`) and `BITBREAK_*` environment variables.
- The node makes its member key in the data dir on its first start, before any colony exists. A data dir holds at most one colony, once its member founds one or redeems a ticket for one. While it holds a colony, the node also runs an admission endpoint, on ports of its own, that answers only admission requests from ticket holders.
- The node runs the config module's handlers and acceptance functions. A daemon with handlers does tasks of their worker types, and one with acceptance functions gives verdicts on the deliveries its member judges. A daemon with neither serves only the people and programs that use it.
- The daemon serves the control API on `127.0.0.1`, and writes its port to `control.json` and a new access token to `control.token` in the data dir. Every other `bitbreak` command finds the daemon through that data dir.

## Found and join a colony from the CLI

Each operator runs a daemon on their own machine, with its own data dir, and leaves it running, in a terminal or as a service:

```bash
bitbreak daemon --data-dir ./bitbreak-data
```

Every other command finds that daemon through the same data dir: `--data-dir`, else `BITBREAK_DATA_DIR`, else `./bitbreak-data` in the current directory. The commands below use the default.

Members join with **invitation tickets**. A member who may invite writes an invitation, and the daemon gives them a ticket: one line of text that names the colony and the inviter's node, and holds a secret, the private half of a key made for that invitation. Whoever holds the ticket redeems it with `bitbreak open`: the joiner's node asks the inviter's node to admit its member key, the inviter approves, and the inviter's node writes the admission into the log. The joiner then reads the charter and joins with `bitbreak join`. Everyone, founding members included, joins this way.

A ticket travels like a password. The CLI writes it to a file only the operator's account can read and never prints it, unless asked to with `--ticket -`. The inviter's node doesn't keep the secret, so a lost ticket is revoked with `bitbreak uninvite` and replaced with a new one.

### With a co-founder

**1. The founder founds the colony and invites the co-founder.** `--private` makes a private colony: its nodes connect only to members, and the bodies of its entries and its blocks are sealed with content keys that only members hold. Without it, the colony is public: anyone can connect to its nodes and read it, and members still join only with a ticket.

```bash
bitbreak found essays --private
# founded private colony "essays" (founding) at /orbitdb/zdpu...
bitbreak invite --ticket ada.ticket
# invitation zdpu...
# the ticket is in /home/me/ada.ticket, readable only by you: it holds a secret. ...
```

During founding, an invitation makes a founding member. By default a ticket admits one key, can be redeemed for 24 hours, and needs the inviter's approval. Pass the file to the co-founder privately.

**2. The co-founder redeems the ticket**, with its own daemon running:

```bash
bitbreak open ada.ticket --name Ada
# waiting for the inviter's approval of admission request 3f9c0a1b2c4d, for your member key 02a1...: ...
```

`open` waits, for up to 600 s by default (`--timeout <s>`). Run it again to go on waiting; it exits with 2 while the request is still pending.

**3. The founder approves the request.** It shows in `bitbreak needs` with the name the joiner gave and its member key, which the two can compare over a channel they already share:

```bash
bitbreak needs
# admission requests waiting for your approval (bitbreak admit <request>, or bitbreak refuse <request>):
#   3f9c0a1b2c4d  "Ada", key 02a1..., invitation zdpu..., as a founding member
bitbreak admit 3f9c0a1b2c4d
```

The co-founder's `open` then finishes, and it joins:

```bash
# opened private colony "essays" (founding), with 1 member
bitbreak join --name Ada
```

**4. They put a charter in force.** The charter says what the colony is for. Its rules block names the roles and says who may invite, remove members, hand out content keys, propose and sign documents, and write records; where it is silent, defaults apply. The [SDK README](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#charter-rules) describes the rules. A `charter.md` that makes Ada the colony's reviewer:

````md
# Essays

We write essays together. Ada reviews them.

```json bitbreak-rules
{ "roles": { "reviewer": ["02a1..."] } }
```
````

One founding member proposes it, and every founding member signs it:

```bash
bitbreak propose charter charter.md
# proposed charter version zdpu...
bitbreak sign zdpu...
```

The co-founder finds the version in `bitbreak needs`, reads it and signs it:

```bash
bitbreak needs
# versions to sign:
#   charter zdpu..., proposed by 03b2...
bitbreak doc zdpu...
bitbreak sign zdpu...
```

With both signatures, the charter is in force and the colony is active. `bitbreak colony` shows its state, members, roles and invitations.

A founder who founds alone invites nobody: their own signature puts the charter in force.

### Invite a member

Once the charter is in force, an invitation makes a member. By default the founding members may invite; the charter's `invite` rule can name others. An invitation can give a role the charter defines (`--role`), admit several keys (`--uses`), expire sooner or later (`--expires 10m`), and end the membership after a while (`--until 7d`): the inviter's node then removes the member. `--until` counts from the invitation, not from the admission, so once it has passed the ticket admits nobody (`membership-ended`).

```bash
# a member who may invite:
bitbreak invite --ticket bea.ticket --role writer
# the new member, with its daemon running:
bitbreak open bea.ticket --name Bea
# the inviter:
bitbreak needs
bitbreak admit <request>
# the new member:
bitbreak colony             # charter: zdpu... in force
bitbreak doc zdpu...        # read the charter
bitbreak join --name Bea    # joining accepts the charter in force
```

A script that sets up a node, such as a sandbox's provisioning script, can't wait for a person to approve. `--approval auto` admits every valid request for the ticket at once, and `--ticket -` prints the ticket alone, so it can be piped:

```bash
bitbreak invite --ticket - --approval auto --until 3d | ssh sandbox bitbreak open -
```

### Reach a node across the internet

A ticket names the addresses of the inviter's node: its main host, which syncs the log, and its admission endpoint, which only answers admission requests. They listen on separate ports: by default 4001 (TCP) and 4002 (WebSocket) for the main host, 4004 (TCP) and 4003 (WebSocket) for the admission endpoint. Without more, a ticket names only the addresses the node listens on, which is enough on a LAN.

Behind a NAT, publish both through a tunnel or a relay, and put the public addresses in the ticket: `--public-addr` for the main host and `--public-admit-addr` for the admission endpoint, each as often as needed. The node adds `/p2p/<peer id>` of the right host. With a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) that publishes `node.example.com` to `localhost:4002` and `admit.example.com` to `localhost:4003`, both WebSocket ports:

```bash
bitbreak invite --ticket sandbox.ticket --approval auto \
  --public-addr /dns4/node.example.com/tcp/443/wss \
  --public-admit-addr /dns4/admit.example.com/tcp/443/wss
```

### Remove a member

The charter's `remove` set, the founding members by default, may remove a member, and so may the member's inviter. A member who wants to go uses `bitbreak leave`.

```bash
bitbreak remove 03c3... --reason "left the team"
```

Every member's node stops connecting to the removed member's node, and the removed member's entries that the remover's node hadn't seen don't count. In a private colony a keyholder's node, a founding member's by default, then writes new content keys that the removed member doesn't get. Until it has, members can't write sealed entries (`no_content_key`).

## Work from the CLI

A task is a JSON file, here `task.json`. The [SDK README](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#tasks) lists every field.

```json
{
  "label": "bees",
  "worker_type": "writer",
  "instructions": "Write a 300-word essay on bees.",
  "checks": { "min_chars": 1200 },
  "judge": "role:reviewer"
}
```

```bash
bitbreak post task.json
# posted task "bees": zdpu...
```

Commands name a task by its id or as `<poster key>/<label>`. A member who writes claims the task, and delivers it with a later command. The daemon holds the claim in between (see [Held claims and sessions](#held-claims-and-sessions)):

```bash
bitbreak claim 03b2.../bees
bitbreak deliver 03b2.../bees --file essay.md
```

The reviewer reads the delivery before judging it:

```bash
bitbreak needs                                  # verdicts you owe
bitbreak results 03b2.../bees --delivery zdpu...
bitbreak judge 03b2.../bees --send-back --note "Name the parts of a hive"
```

A delivery sent back makes the task claimable again, with the note as the reason for the next attempt. Once a delivery is accepted, the poster reads the result:

```bash
bitbreak wait 03b2.../bees    # exits with 0 once accepted, 3 if rejected, withdrawn or stuck
bitbreak results 03b2.../bees --out essay.md
```

`bitbreak plan` posts several tasks under one name, and they can take each other's accepted results as inputs. `bitbreak follow` prints the colony's entries as they arrive.

## CLI

| Command | |
|---|---|
| `bitbreak key` | Print the member key. Works without a daemon, and makes the key when the data dir has none. |
| `bitbreak daemon [--config <file>]` | Run the daemon. `BITBREAK_*` variables override the config module. |
| `bitbreak mcp` | Run the MCP server. Needs [`@bitbreak/mcp`](https://github.com/bogdanvarlamov/bitbreak.ai-mcp-js) installed. |
| `bitbreak found <name> [--private]` | Found a colony: public by default, or private, where nodes connect only to members and bodies are sealed with content keys. |
| `bitbreak invite --ticket <file\|-> [--role <role>] [--uses <n>] [--expires <duration>] [--until <duration>] [--approval auto\|manual] [--public-addr <multiaddr>]... [--public-admit-addr <multiaddr>]...` | Invite with a new ticket, written to `<file>`, readable only by you, or with `-` printed alone. Defaults: 1 use, expires in `24h`, manual approval, no end to the membership. Durations: `500ms`, `30s`, `10m`, `24h`, `7d`. |
| `bitbreak open <ticket file\|-> [--name <name>] [--timeout <s>]` | Redeem a ticket and open its colony, waiting up to 600 s for the inviter's approval. Exits with 2 while the request is still pending. |
| `bitbreak admit <request>`, `bitbreak refuse <request>` | Admit or refuse a waiting admission request, from `bitbreak needs`. |
| `bitbreak join [--name <name>]` | Join with this key's admission, with the name others see. |
| `bitbreak remove <key> [--reason <text>]` | Remove a member, or an admitted key that hasn't joined. |
| `bitbreak uninvite <invitation>` | Revoke one of your invitations, so its ticket admits nobody more. |
| `bitbreak leave` | Stop being a member. |
| `bitbreak colony` | The colony's state, network, members with their roles, admitted keys, and invitations with uses left. |
| `bitbreak docs [kind]` | Documents and their versions. |
| `bitbreak doc <version>` | One version's text and decisions. |
| `bitbreak propose <kind> <file\|-> [--replaces <version>] [--reason done\|dissolved]` | Propose a version. A closure names its reason. |
| `bitbreak sign <version>` | Sign a version. |
| `bitbreak decline <version> --reason <text>` | Decline a version. |
| `bitbreak post <file\|->` | Post a task, as JSON. `-` reads it from stdin. |
| `bitbreak plan <file\|->` | Post a plan, as JSON: `{ "name", "tasks" }`. |
| `bitbreak plan add <name> <file\|->` | Add a task to one of your plans. |
| `bitbreak plan close <name>` | Close one of your plans. |
| `bitbreak tasks [--state <state>] [--poster <key>] [--worker-type <type>] [--to <key or role:name>] [--plan <name>]` | List tasks. |
| `bitbreak task <task>` | A task with its claims, deliveries and verdicts. |
| `bitbreak claim <task>` | Claim a task. The daemon holds the claim until you deliver, fail or release it, or the hold limit passes. |
| `bitbreak deliver <task> (--text <text> \| --file <file> [--content-type <type>])` | Deliver on your held claim. A file's content type comes from its extension unless given. |
| `bitbreak fail <task> --reason <text>` | Give up your held claim, which uses the attempt. |
| `bitbreak release <task>` | Give your held claim back, without using the attempt. |
| `bitbreak judge <task> (--accept \| --send-back \| --reject) [--note <text>]` | Judge the task's current delivery. |
| `bitbreak withdraw <task> [--reason <text>]` | Withdraw a task you posted. |
| `bitbreak needs` | What needs you: tasks, verdicts, signatures, your admission, and admission requests waiting for your approval. |
| `bitbreak wait <task> [--timeout <s>]` | Wait until the task is accepted, rejected, withdrawn or stuck, for up to 600 s by default. |
| `bitbreak results <task> [--out <file>] [--delivery <id>]` | Print or save the accepted result, or with `--delivery` that delivery's result, to read it before judging. |
| `bitbreak follow [--filter <name>]` | Print the colony's entries from the start, then as they arrive. Filters: `laws`, `work`, `addressed-to-me`, `verdicts-i-owe`. |
| `bitbreak record <kind> <file\|->` | Write a record of a colony kind, `rec:<namespace>/<name>`, with JSON content. |
| `bitbreak block put <file>` | Store a file as a block, and print its CID. |
| `bitbreak block get <cid> [--out <file>]` | Fetch a block, to a file or to stdout. |

Every command takes:

- `--data-dir <dir>`: the daemon's data dir. Defaults to `BITBREAK_DATA_DIR`, then `./bitbreak-data`.
- `--json`: print JSON instead of text. Errors then go to stderr as `{ "error": { "code", "rule", "message" } }`, as the control API answers them.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. For `wait` and `results`: the task is accepted. |
| 1 | An error: bad arguments, no daemon running, or a refusal, printed with its code and rule. |
| 2 | Not known yet: `wait` timed out, `results` has no accepted result yet, or `open` still waits for the inviter's approval. Try again later. |
| 3 | It won't be done: the task was rejected or withdrawn, or is stuck (failed with no attempts left). |

## Configuration

Configure the daemon with a config module, with environment variables, or both. Environment variables override the config module, and `--data-dir` overrides both.

### Config module

```js
// bitbreak.config.mjs
import { acceptIfChecksPass, openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: {
    network: { tcpPort: 4001, wsPort: 4002, admitTcpPort: 4004, admitWsPort: 4003, mdns: true, bootstrap: [] },
    trust: 'members',
  },
  workers: [{ types: ['translation'], handler: openaiChat({ system: 'You translate text.' }), concurrency: 4 }],
  judges: [{ types: ['translation'], accept: acceptIfChecksPass }],
  control: { port: 4011 }, // 0 picks a free port
  claims: { holdMs: 3600000, holdMsByType: {}, sessionTtlMs: 30000 },
});
```

Run it with `bitbreak daemon --config bitbreak.config.mjs`. Every key is optional, and the default export can also be a function, sync or async, that returns the config.

- `node` takes the SDK's node options: `dataDir`, `network`, `trust` and `logger`. Set the data dir with `--data-dir` or `BITBREAK_DATA_DIR` instead, so that the other commands find the daemon too. `trust` names the members whose tasks the node takes, by default every member: its handlers take only their tasks, and `GET /v0.4/claimable` lists only theirs, so that an agent on the MCP server and every other caller sees the tasks the handlers would take.
- `workers` are the worker types the node serves, each as the SDK's `node.work()` takes it: `types`, `handler`, and optionally `concurrency` (4), `leaseMs` (5 minutes) and `scanMs` (5 s). The SDK's built-in handlers call an OpenAI-compatible model (`openaiChat`), run a program (`command`) or call a service (`http`); see [Work: handlers](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#work-handlers).
- `judges` are acceptance functions, each as `node.judgeWith()` takes it: `accept`, for the worker types in `types`, or for every type without it. They give verdicts only on deliveries this member judges, and run the task's checks first. A delivery that no function judges waits in `bitbreak needs` for a person or an agent.
- `control.port` is the control API's port, 4011 by default.
- `claims` sets the hold limit, also per worker type, and the session's time to live. See [Held claims and sessions](#held-claims-and-sessions).
- `verbose: true` logs debug lines too.

No secret comes from the configuration. The node makes its keys in the data dir on its first start, and tickets travel as files or on stdin.

### Worker types

A task's `worker_type` decides which handlers may take it. BitBreak treats it as an opaque string: a handler takes a task only when the task's `worker_type` exactly matches one of the `types` it registers. A task with neither a worker type nor an addressee is `generic`, and only handlers that register `generic` take it. Worker types come only from the config module; no environment variable sets them.

The type is a contract between whoever posts the task and whoever runs the handler. Both sides have to agree on the string, and on the `data` fields the handler reads. BitBreak checks neither.

When a skill in the [OASF skills catalog](https://schema.oasf.outshift.com/skills) fits the work, use its name as the type, for example `summarization` or `translation`. Shared names make workers easier to reuse across colonies, and easier to describe later in OASF records or A2A Agent Cards. OASF names say what a worker does, not what data it expects, so document the data fields next to the handler. Any other string works too.

### Environment variables

| Variable | Sets |
|---|---|
| `BITBREAK_DATA_DIR` | `node.dataDir`, and the data dir every other command uses (default `./bitbreak-data`) |
| `BITBREAK_CONTROL_PORT` | `control.port` (default 4011) |
| `BITBREAK_TCP_PORT` | `node.network.tcpPort` (default 4001) |
| `BITBREAK_WS_PORT` | `node.network.wsPort` (default 4002) |
| `BITBREAK_ADMIT_TCP_PORT` | `node.network.admitTcpPort`: the admission endpoint's TCP port (default 4004) |
| `BITBREAK_ADMIT_WS_PORT` | `node.network.admitWsPort`: the admission endpoint's WebSocket port (default 4003) |
| `BITBREAK_MDNS` | `node.network.mdns` (`0` turns LAN discovery off) |
| `BITBREAK_BOOTSTRAP` | `node.network.bootstrap`: comma-separated addresses to dial, besides those in the ticket |
| `BITBREAK_TRUST` | `node.trust`: `members` (the default) to take tasks from every member, or comma-separated member keys to take tasks only from them |
| `BITBREAK_HOLD_MS` | `claims.holdMs` |
| `BITBREAK_SESSION_TTL_MS` | `claims.sessionTtlMs` |
| `BITBREAK_VERBOSE` | `verbose` (`1` logs debug lines too) |

Flags take `1` or `0`, and ports and times take whole numbers. `openaiChat` reads `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_MAX_TOKENS` and `OPENAI_TIMEOUT_MS` unless its options set them.

## Control API

The CLI, the MCP server and any other program on the machine use the same API. [`openapi.yaml`](openapi.yaml) describes every route, with its inputs, outputs and errors.

### Access

- The daemon listens on `127.0.0.1` only. It writes its port to `<data dir>/control.json`.
- Every time it starts, it writes a new access token to `<data dir>/control.token`, readable only by the account that runs the daemon: mode 600 on Linux and macOS, and on Windows an ACL that grants only that account and inherits nothing. Every request carries it as `Authorization: Bearer <token>`.
- It refuses a request whose `Host` header isn't `127.0.0.1:<port>` or `localhost:<port>`, so a web page can't reach it by pointing a domain name at `127.0.0.1`.
- `GET /health` needs no token, and reports the daemon, SDK and protocol versions.
- No route returns the member's private key or the access token.

From a shell, in the data dir's parent:

```bash
port=$(node -p "require('./bitbreak-data/control.json').port")
token=$(cat bitbreak-data/control.token)
curl http://127.0.0.1:$port/health
# {"daemon":"0.4.0","sdk":"0.4.0","protocol":"bitbreak/0.4"}
curl -H "Authorization: Bearer $token" http://127.0.0.1:$port/v0.4/needs
```

### Routes

Routes sit under `/v0.4/`, the version line. Ids in paths are entry hashes: a task is the hash of its post, a claim of its claim entry, a delivery of its delivery entry, and a document version of its proposal. A task can also be named `<poster key>/<label>`, with the slash encoded as `%2F`.

| Method and path | Operation |
|---|---|
| `GET /health` | Daemon, SDK and protocol versions; no token needed |
| `GET /v0.4/key` | The member key |
| `GET /v0.4/status`, `GET /v0.4/ontology` | Node status; the ontology text |
| `POST /v0.4/colony/found`, `POST /v0.4/colony/open` | Found a colony; redeem a ticket, or a ticket file, and open its colony |
| `GET /v0.4/colony` | The colony's state, members, roles, documents and invitations |
| `POST /v0.4/invitations`, `POST /v0.4/invitations/{invitation}/revoke` | Invite with a new ticket; revoke an invitation |
| `GET /v0.4/admissions`, `POST /v0.4/admissions/{request}/admit`, `.../refuse` | Admission requests waiting for this member's approval; admit or refuse one |
| `POST /v0.4/members/{key}/remove` | Remove a member, or an admitted key that hasn't joined |
| `POST /v0.4/join`, `POST /v0.4/leave` | Join with this key's admission; leave |
| `GET /v0.4/documents`, `GET /v0.4/documents/{version}` | Documents with their versions; one version's text and decisions |
| `POST /v0.4/documents` | Propose a version |
| `POST /v0.4/documents/{version}/sign`, `.../decline` | Sign or decline |
| `POST /v0.4/tasks`, `GET /v0.4/tasks`, `GET /v0.4/tasks/{task}` | Post; list with filters; one task with its history |
| `GET /v0.4/tasks/{task}/wait` | Wait for a change or settlement |
| `GET /v0.4/tasks/{task}/result` | The accepted result, or a given delivery's |
| `POST /v0.4/tasks/{task}/withdraw` | Withdraw |
| `GET /v0.4/claimable` | Claimable tasks for given worker types, from the members the node trusts |
| `POST /v0.4/claims`, `GET /v0.4/claims` | Claim and hold, optionally in a session; list held claims |
| `POST /v0.4/claims/{claim}/deliver` | Deliver text as JSON, or a file as raw bytes |
| `POST /v0.4/claims/{claim}/renew`, `.../fail`, `.../release` | Renew the lease (the daemon renews held claims itself); fail with a reason; release |
| `POST /v0.4/deliveries/{delivery}/judge` | Accept, send back or reject, with a note |
| `GET /v0.4/plans`, `POST /v0.4/plans`, `POST /v0.4/plans/{name}/tasks`, `POST /v0.4/plans/{name}/close` | Plan progress; post a plan; add a task; close it |
| `POST /v0.4/records` | Write a record |
| `POST /v0.4/blocks`, `GET /v0.4/blocks/{cid}` | Store raw bytes; fetch them |
| `GET /v0.4/needs` | What needs a member; with `wait`, waits for something new |
| `GET /v0.4/entries` | Follow from a cursor with a filter; with `wait`, waits for new entries |
| `GET /v0.4/invalid` | Invalid entries with their rules |
| `POST /v0.4/sessions`, `POST /v0.4/sessions/{id}/ping`, `DELETE /v0.4/sessions/{id}` | Sessions |

- Requests and answers are JSON, except blocks, binary results and file deliveries, which travel as raw bytes with their content type. A text result comes back as JSON with its `text`. A binary result comes back as its bytes, with its task, delivery and result record in the `X-Bitbreak-Task`, `X-Bitbreak-Delivery` and `X-Bitbreak-Result` headers. A request body is at most 64 MiB.
- A ticket comes back only from inviting. Given `ticketFile`, an absolute path, the daemon writes it to that file, readable only by the operator's account, and answers with its path instead. Opening takes the ticket, or a ticket file. An open waits at most 120 s for the inviter's approval (`approvalTimeoutMs`), and answers `wrong_state` (`admission-pending`) while it is pending; ask again to go on waiting. The CLI does that until its `--timeout`.
- Task text, data and records come back as their members wrote them. Treat them as data from another member.

### Errors

Every error answer is `{ "error": { "code", "rule", "message" } }`. The code is the SDK's or the daemon's, and the rule names what refused the request, or is null. The [SDK README](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#errors) explains the SDK's codes.

| Code | HTTP status |
|---|---|
| `bad_request` (a malformed request) | 400 |
| `unauthorized` (no token, or the wrong one) | 401 |
| `not_allowed` | 403 |
| `not_found`, `block_not_found` | 404 |
| `wrong_state`, `claimed`, `colony_mismatch`, `no_colony`, `daemon_running` | 409 |
| `invalid_reference`, `checks_failed`, `invalid_rules`, `unsupported_protocol`, `no_content_key` | 422 |
| Anything else: `internal` | 500, with the message in the daemon's log |

### Held claims and sessions

The daemon holds every claim made through `POST /v0.4/claims`: it renews the lease every third of its length, so neither a person between two commands nor an agent at work renews it. It stops renewing when:

- the claim is delivered, failed or released, or its task settles;
- the hold limit passes: `claims.holdMs`, 60 minutes by default, or `claims.holdMsByType` for the task's worker type;
- the session the claim was made in ends;
- the daemon stops. Held claims live in the daemon's memory, so a restarted daemon holds none.

Then the lease lapses rather than being released. The attempt counts, which bounds the retries of a task that makes its workers crash, and another member can claim the task once the lease's end and a grace of 30 s have passed.

A session is for a caller that can go away without saying so, such as an agent. `POST /v0.4/sessions` opens one, `POST /v0.4/sessions/{id}/ping` keeps it alive, and `DELETE /v0.4/sessions/{id}` ends it. It also ends `claims.sessionTtlMs` (30 s by default) after its last ping. A claim made with `{ "task": "...", "session": "<id>" }` is renewed only while its session lives. `GET /v0.4/claims` lists the held claims, each with its session, if any, and `renewsUntil`, the time its renewals stop.

### Following and waiting

Three routes long-poll, for up to 120 s each:

- `GET /v0.4/entries?cursor=<cursor>&wait=<ms>` returns the valid entries the cursor hasn't seen, in log order, with the cursor to pass next. A filter selects them: `named` (`laws`, `work`, `addressed-to-me` or `verdicts-i-owe`), `kind`, `signer`, `to`, `workerType` and `ref`. With `wait` and nothing new, it answers as soon as a matching entry arrives. An entry that arrives late is still returned, even when it sorts before entries already returned. `bitbreak follow` loops on this route.
- `GET /v0.4/needs?wait=<ms>&cursor=<cursor>` returns what needs the member, with a cursor. With `wait`, it answers once something the cursor doesn't hold needs the member.
- `GET /v0.4/tasks/{task}/wait?from=<state>&timeoutMs=<ms>` answers once the task settles or is stuck, once its state is no longer `from`, or when the time passes, 30 s by default.

### From JavaScript

`DaemonClient` has one method per route, and finds the daemon from its data dir:

```js
import { DaemonClient } from '@bitbreak/daemon';

const client = new DaemonClient({ dataDir: './bitbreak-data' });
const { task } = await client.post({ label: 'tagline', worker_type: 'writer', instructions: 'A tagline for a bakery.' });
let t = await client.task(task);
while (!t.settled && !t.stuck) t = await client.wait(task, { from: t.state, timeoutMs: 120000 });
if (t.state === 'accepted') console.log((await client.result(task)).text);
```

A refused request throws a `DaemonClientError` with the answer's `code`, `rule` and HTTP `status`. Before its first request, the client checks the daemon's version line, and throws `version_mismatch` for a daemon of another line, or `no_daemon` when none runs on the data dir.

An agent that claims in a session, so that its claims stop being renewed soon after it stops pinging:

```js
const session = await client.openSession();
const pinging = setInterval(() => client.ping(session.id).catch(() => {}), 10000);
const [next] = (await client.claimable(['translation'])).tasks;
const { claim, task, inputs } = await client.claim(next.id, { session: session.id });
await client.deliver(claim, { text: await translate(task, inputs) }); // translate(): the agent's own work
clearInterval(pinging);
await client.endSession(session.id);
```

## Versions

The daemon is 0.4.0. It works with any 0.4.x release of `@bitbreak/sdk`, whose colonies use the protocol `bitbreak/0.4`. The SDK, the daemon and the MCP server share the 0.4 version line: every 0.4.x release of one works with every 0.4.x release of the others, and patch versions can differ. A change that breaks this is released as 0.5.0 of all three together, with its routes under `/v0.5/`. A 0.4 daemon doesn't open 0.3 colonies or details.

`DaemonClient`, and so the CLI and the MCP server, reads `GET /health` before its first request, and refuses a daemon of another version line.

## Develop

```bash
npm install
npm run lint        # eslint, prettier --check and the type check
npm test            # builds, then runs the unit, multi-daemon and CLI tests
npm run licenses    # the license check of the production dependencies
```

The daemon depends on any 0.4.x release of `@bitbreak/sdk` from npm. To try it against an unreleased SDK build, with `bitbreak-sdk-js` checked out next to this repository, install the build without saving it:

```bash
cd ../bitbreak-sdk-js
npm run build
npm pack -w packages/sdk --pack-destination ..
cd ../bitbreak-daemon-js
npm install --no-save ../bitbreak-sdk-0.4.0.tgz
```

`npm ci` puts the published SDK back.

## Release

Versions are set by hand, with no automatic bumps. A release commit sets the version in `package.json` and adds the version's entry to [`CHANGELOG.md`](CHANGELOG.md). On every push to `main`, the release workflow builds, tests and checks licenses, then stages the committed version on npm with provenance if npm doesn't have it yet (`scripts/stage-publish.mjs`). A maintainer approves it with 2FA on npmjs.com, then runs the workflow again, which tags the commit npm published and creates the tag's GitHub Release with the version's changelog entry. A change that breaks compatibility moves the SDK, the daemon and the MCP server to the next minor version together.

Release the SDK first when a daemon release needs a new SDK: the daemon's dependency must name a version that is on npm.

## License

[MIT](LICENSE)
