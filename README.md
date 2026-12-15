# @bitbreak/daemon

A long-running [BitBreak](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js) node for one colony, with a local control API and the `bitbreak` CLI.

The daemon hosts one [`@bitbreak/sdk`](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md) 0.2 node on one data dir. People, scripts, programs in other languages and the MCP server on the same machine reach that node through the control API on `127.0.0.1`, or through the `bitbreak` CLI, which is a client of that API. Every operation of the SDK's Node API is available through both.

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

Requires Node.js 24 or later. The package installs the `bitbreak` command; run it with `npx bitbreak`, or install the package with `--global` to put it on the `PATH`. A config module that imports `@bitbreak/sdk` or `@bitbreak/daemon` needs the package installed in its folder, as the [examples](#examples) do. `bitbreak mcp` needs [`@bitbreak/mcp`](https://github.com/bogdanvarlamov/bitbreak.ai-mcp-js) too.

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
- The node makes its member key in the data dir on its first start, before any colony exists, so that the key can be invited. A data dir holds at most one colony, once its member founds or opens one.
- The node runs the config module's handlers and acceptance functions. A daemon with handlers does tasks of their worker types, and one with acceptance functions gives verdicts on the deliveries its member judges. A daemon with neither serves only the people and programs that use it.
- The daemon serves the control API on `127.0.0.1`, and writes its port to `control.json` and a new access token to `control.token` in the data dir. Every other `bitbreak` command finds the daemon through that data dir.

## Found and join a colony from the CLI

Each operator runs a daemon on their own machine, with its own data dir, and leaves it running, in a terminal or as a service:

```bash
bitbreak daemon --data-dir ./bitbreak-data
```

Every other command finds that daemon through the same data dir: `--data-dir`, else `BITBREAK_DATA_DIR`, else `./bitbreak-data` in the current directory. The commands below use the default.

### With a co-founder

**1. The co-founder sends its member key to the founder.**

```bash
bitbreak key
# 02a1...
```

`bitbreak key` works without a daemon too. It makes the key when the data dir has none, so a key can be shared before its daemon first starts.

**2. The founder founds the colony and invites the co-founder.** `--private` admits only nodes that hold the colony's network key, and `--password` prompts for a password that encrypts the colony's entries and blocks. Both commands write the colony details to a file only the operator's account can read, and never print them.

```bash
bitbreak found essays --details essays.details --private --password
# founded colony "essays" (founding) at /orbitdb/zdpu...
bitbreak invite 02a1... --details ada.details
# invited 02a1...: invitation zdpu...
```

During founding, an invitation makes a founding member. The details in `ada.details` hold the colony's address, the founder's key, the addresses of the founder's node, and the colony's network key and password. Pass the file to the co-founder privately.

**3. The co-founder opens the colony and joins** once the invitation shows in `bitbreak needs`:

```bash
bitbreak open ada.details
# opened colony "essays" (founding), with 1 member
bitbreak needs
# your invitation zdpu..., from 03b2..., as a founding member: join with bitbreak join
bitbreak join --name Ada
```

**4. They put a charter in force.** The charter says what the colony is for. Its rules block names the roles and says who may invite, propose and sign documents, and write records; where it is silent, defaults apply. The [SDK README](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#charter-rules) describes the rules. A `charter.md` that makes Ada the colony's reviewer:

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

With both signatures, the charter is in force and the colony is active. `bitbreak colony` shows its state, members and roles.

A founder who founds alone invites nobody: their own signature puts the charter in force.

### Invite a member

Once the charter is in force, an invitation makes a member. By default the founding members may invite; the charter's `invite` rule can name others.

```bash
# the new member, before or after starting its daemon:
bitbreak key
# a member who may invite:
bitbreak invite 03c3... --details bea.details
# the new member, with its daemon running:
bitbreak open bea.details
bitbreak colony             # charter: zdpu... in force
bitbreak doc zdpu...        # read the charter
bitbreak join --name Bea    # joining accepts the charter in force
```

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
| `bitbreak found <name> --details <file> [--private] [--password]` | Found a colony and write its details to `<file>`, readable only by you. `--password` prompts for the password. |
| `bitbreak open <details file>` | Open a colony from a details file. |
| `bitbreak invite <key> --details <file>` | Invite a key, and write the details to pass on to `<file>`. |
| `bitbreak join [--name <name>]` | Join with this key's invitation, with the name others see. |
| `bitbreak leave` | Stop being a member. |
| `bitbreak colony` | The colony's state, members, roles and open invitations. |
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
| `bitbreak needs` | What needs you: tasks, verdicts, signatures and your invitation. |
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
| 2 | Not known yet: `wait` timed out, or `results` has no accepted result yet. Try again later. |
| 3 | It won't be done: the task was rejected or withdrawn, or is stuck (failed with no attempts left). |

## Configuration

Configure the daemon with a config module, with environment variables, or both. Environment variables override the config module, and `--data-dir` overrides both.

### Config module

```js
// bitbreak.config.mjs
import { acceptIfChecksPass, openaiChat } from '@bitbreak/sdk';
import { defineConfig } from '@bitbreak/daemon';

export default defineConfig({
  node: { network: { tcpPort: 4001, wsPort: 4002, mdns: true, bootstrap: [] }, trust: 'members' },
  workers: [{ types: ['translation'], handler: openaiChat({ system: 'You translate text.' }), concurrency: 4 }],
  judges: [{ types: ['translation'], accept: acceptIfChecksPass }],
  control: { port: 4011 }, // 0 picks a free port
  claims: { holdMs: 3600000, holdMsByType: {}, sessionTtlMs: 30000 },
});
```

Run it with `bitbreak daemon --config bitbreak.config.mjs`. Every key is optional, and the default export can also be a function, sync or async, that returns the config.

- `node` takes the SDK's node options: `dataDir`, `network`, `trust` and `logger`. Set the data dir with `--data-dir` or `BITBREAK_DATA_DIR` instead, so that the other commands find the daemon too. `trust` names the members whose tasks the node takes, by default every member: its handlers take only their tasks, and `GET /v0.2/claimable` lists only theirs, so that an agent on the MCP server and every other caller sees the tasks the handlers would take.
- `workers` are the worker types the node serves, each as the SDK's `node.work()` takes it: `types`, `handler`, and optionally `concurrency` (4), `leaseMs` (5 minutes) and `scanMs` (5 s). The SDK's built-in handlers call an OpenAI-compatible model (`openaiChat`), run a program (`command`) or call a service (`http`); see [Work: handlers](https://github.com/bogdanvarlamov/bitbreak.ai-sdk-js/blob/main/packages/sdk/README.md#work-handlers).
- `judges` are acceptance functions, each as `node.judgeWith()` takes it: `accept`, for the worker types in `types`, or for every type without it. They give verdicts only on deliveries this member judges, and run the task's checks first. A delivery that no function judges waits in `bitbreak needs` for a person or an agent.
- `control.port` is the control API's port, 4011 by default.
- `claims` sets the hold limit, also per worker type, and the session's time to live. See [Held claims and sessions](#held-claims-and-sessions).
- `verbose: true` logs debug lines too.

A colony's network key and password never come from the configuration. `found` and `open` write them into the data dir.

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
| `BITBREAK_MDNS` | `node.network.mdns` (`0` turns LAN discovery off) |
| `BITBREAK_BOOTSTRAP` | `node.network.bootstrap`: comma-separated addresses to dial, besides those in the colony details |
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
# {"daemon":"0.2.0","sdk":"0.2.0","protocol":"bitbreak/0.2"}
curl -H "Authorization: Bearer $token" http://127.0.0.1:$port/v0.2/needs
```

### Routes

Routes sit under `/v0.2/`, the version line. Ids in paths are entry hashes: a task is the hash of its post, a claim of its claim entry, a delivery of its delivery entry, and a document version of its proposal. A task can also be named `<poster key>/<label>`, with the slash encoded as `%2F`.

| Method and path | Operation |
|---|---|
| `GET /health` | Daemon, SDK and protocol versions; no token needed |
| `GET /v0.2/key` | The member key |
| `GET /v0.2/status`, `GET /v0.2/ontology` | Node status; the ontology text |
| `POST /v0.2/colony/found`, `POST /v0.2/colony/open` | Found a colony; open one from its details or a details file |
| `GET /v0.2/colony` | The colony's state, members, roles, documents and invitations |
| `POST /v0.2/invitations` | Invite a key |
| `POST /v0.2/join`, `POST /v0.2/leave` | Join with this key's invitation; leave |
| `GET /v0.2/documents`, `GET /v0.2/documents/{version}` | Documents with their versions; one version's text and decisions |
| `POST /v0.2/documents` | Propose a version |
| `POST /v0.2/documents/{version}/sign`, `.../decline` | Sign or decline |
| `POST /v0.2/tasks`, `GET /v0.2/tasks`, `GET /v0.2/tasks/{task}` | Post; list with filters; one task with its history |
| `GET /v0.2/tasks/{task}/wait` | Wait for a change or settlement |
| `GET /v0.2/tasks/{task}/result` | The accepted result, or a given delivery's |
| `POST /v0.2/tasks/{task}/withdraw` | Withdraw |
| `GET /v0.2/claimable` | Claimable tasks for given worker types, from the members the node trusts |
| `POST /v0.2/claims`, `GET /v0.2/claims` | Claim and hold, optionally in a session; list held claims |
| `POST /v0.2/claims/{claim}/deliver` | Deliver text as JSON, or a file as raw bytes |
| `POST /v0.2/claims/{claim}/renew`, `.../fail`, `.../release` | Renew the lease (the daemon renews held claims itself); fail with a reason; release |
| `POST /v0.2/deliveries/{delivery}/judge` | Accept, send back or reject, with a note |
| `GET /v0.2/plans`, `POST /v0.2/plans`, `POST /v0.2/plans/{name}/tasks`, `POST /v0.2/plans/{name}/close` | Plan progress; post a plan; add a task; close it |
| `POST /v0.2/records` | Write a record |
| `POST /v0.2/blocks`, `GET /v0.2/blocks/{cid}` | Store raw bytes; fetch them |
| `GET /v0.2/needs` | What needs a member; with `wait`, waits for something new |
| `GET /v0.2/entries` | Follow from a cursor with a filter; with `wait`, waits for new entries |
| `GET /v0.2/invalid` | Invalid entries with their rules |
| `POST /v0.2/sessions`, `POST /v0.2/sessions/{id}/ping`, `DELETE /v0.2/sessions/{id}` | Sessions |

- Requests and answers are JSON, except blocks, binary results and file deliveries, which travel as raw bytes with their content type. A text result comes back as JSON with its `text`. A binary result comes back as its bytes, with its task, delivery and result record in the `X-Bitbreak-Task`, `X-Bitbreak-Delivery` and `X-Bitbreak-Result` headers. A request body is at most 64 MiB.
- Colony details come back only from founding and inviting. Given `detailsFile`, an absolute path, the daemon writes them to that file, readable only by the operator's account, and answers with its path instead. The CLI always does this. Opening takes the details, or a details file.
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
| `invalid_reference`, `checks_failed`, `invalid_rules`, `unsupported_protocol`, `wrong_password` | 422 |
| Anything else: `internal` | 500, with the message in the daemon's log |

### Held claims and sessions

The daemon holds every claim made through `POST /v0.2/claims`: it renews the lease every third of its length, so neither a person between two commands nor an agent at work renews it. It stops renewing when:

- the claim is delivered, failed or released, or its task settles;
- the hold limit passes: `claims.holdMs`, 60 minutes by default, or `claims.holdMsByType` for the task's worker type;
- the session the claim was made in ends;
- the daemon stops. Held claims live in the daemon's memory, so a restarted daemon holds none.

Then the lease lapses rather than being released. The attempt counts, which bounds the retries of a task that makes its workers crash, and another member can claim the task once the lease's end and a grace of 30 s have passed.

A session is for a caller that can go away without saying so, such as an agent. `POST /v0.2/sessions` opens one, `POST /v0.2/sessions/{id}/ping` keeps it alive, and `DELETE /v0.2/sessions/{id}` ends it. It also ends `claims.sessionTtlMs` (30 s by default) after its last ping. A claim made with `{ "task": "...", "session": "<id>" }` is renewed only while its session lives. `GET /v0.2/claims` lists the held claims, each with its session, if any, and `renewsUntil`, the time its renewals stop.

### Following and waiting

Three routes long-poll, for up to 120 s each:

- `GET /v0.2/entries?cursor=<cursor>&wait=<ms>` returns the valid entries the cursor hasn't seen, in log order, with the cursor to pass next. A filter selects them: `named` (`laws`, `work`, `addressed-to-me` or `verdicts-i-owe`), `kind`, `signer`, `to`, `workerType` and `ref`. With `wait` and nothing new, it answers as soon as a matching entry arrives. An entry that arrives late is still returned, even when it sorts before entries already returned. `bitbreak follow` loops on this route.
- `GET /v0.2/needs?wait=<ms>&cursor=<cursor>` returns what needs the member, with a cursor. With `wait`, it answers once something the cursor doesn't hold needs the member.
- `GET /v0.2/tasks/{task}/wait?from=<state>&timeoutMs=<ms>` answers once the task settles or is stuck, once its state is no longer `from`, or when the time passes, 30 s by default.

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

The daemon is 0.2.0. It works with any 0.2.x release of `@bitbreak/sdk`, whose colonies use the protocol `bitbreak/0.2`. The SDK, the daemon and the MCP server share the 0.2 version line: every 0.2.x release of one works with every 0.2.x release of the others, and patch versions can differ. A change that breaks this is released as 0.3.0 of all three together, with its routes under `/v0.3/`.

`DaemonClient`, and so the CLI and the MCP server, reads `GET /health` before its first request, and refuses a daemon of another version line.

## Examples

Both examples use the same homelab: a [Jellyfin](https://jellyfin.org) media server, and a separate machine that runs a local model with llama.cpp. Each is a step-by-step walkthrough with the files it needs.

- **[A daily summary of Jellyfin errors](examples/jellyfin-errors/README.md).** The media server founds a private colony and invites the model machine. Every morning, a cron job on the media server posts yesterday's Jellyfin errors to the colony. The model machine summarizes them and suggests fixes, the media server's daemon accepts the summary, and the cron job sends it to your phone with ntfy. Start here: it sets up both machines, and explains what BitBreak adds over SSH or an exposed model API, in security, setup time and reuse.
- **[Translate Jellyfin subtitles](examples/subtitle-translation/README.md).** A nightly job finds videos with English subtitles and none in your language. It posts each file as a plan of small translation tasks, which the model machine works through in parallel, and writes the translated `.srt` file next to the video. It builds on the first example's colony.

## Develop

```bash
npm install
npm run lint        # eslint, prettier --check and the type check
npm test            # builds, then runs the unit, multi-daemon and CLI tests
npm run licenses    # the license check of the production dependencies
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

## Release

Versions are set by hand, with no automatic bumps. A release commit sets the version in `package.json` and adds the version's entry to [`CHANGELOG.md`](CHANGELOG.md). On every push to `main`, the release workflow builds, tests and checks licenses, then stages the committed version on npm with provenance if npm doesn't have it yet (`scripts/stage-publish.mjs`). A maintainer approves it with 2FA on npmjs.com, then runs the workflow again to tag it. A change that breaks compatibility moves the SDK, the daemon and the MCP server to the next minor version together.

The first 0.2 release needs SDK 0.2.0 on npm, and the dependency back on `^0.2.0` (see [Develop](#develop)): a package that depends on a file in `vendor/` can't be installed from npm.

## License

[MIT](LICENSE)
