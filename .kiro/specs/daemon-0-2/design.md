# Design Document

## Overview

### Purpose

This design rebuilds `@bitbreak/daemon` for SDK 0.2: one daemon hosts one SDK node for one data dir and one colony, and exposes every Node API operation through a local HTTP control API, a typed client and the `bitbreak` CLI. It keeps 0.1's process model, access token, sessions and config module, and replaces every route and command.

### Design Source

The requirements in [requirements.md](requirements.md) and the SDK spec `colony-core-0-2` on the SDK's `v0.2.0` branch. The SDK defines operations, views and error codes; this design maps them onto HTTP and the CLI. The scope is high-level: components, routes, commands, data shapes and behavioral contracts.

### Goals

- Every SDK operation reachable through the control API and the CLI, with the SDK's own error codes.
- Agents and people can hold a claim while they work, without renewing leases themselves.
- Colony secrets reach only the operator: through details files, never through ordinary responses.
- One version line: a 0.2.x client refuses a daemon of another line before it sends anything else.

### Non-Goals

- Compatibility with 0.1 routes, configuration or commands.
- The inbox and join directories of 0.1.
- Several colonies in one daemon. A second colony needs a second daemon with its own data dir (D15).
- Remote access to the control API.

### Key Decisions

| Decision | Rationale |
| --- | --- |
| Routes under `/v0.2/`, with an unprefixed health check that reports versions | The path names the version line, so a script written for 0.2 fails clearly against a 0.3 daemon, and any client can check versions first |
| Held claims for every claim made through the API, with sessions as an option | People claim with one CLI command and deliver with another, so the daemon must hold the claim between them. Sessions let an agent's claims stop as soon as the agent goes away. |
| A held claim the daemon stops renewing lapses rather than being released | The attempt counts, which bounds retries of a task that makes workers crash, and another member can claim it once the lease lapses |
| Colony details go to a details file on request | The details of a private colony hold its network key and password. The CLI always uses files, and the MCP server never asks for details in a response. |
| Follow and wait by long polling | Every HTTP client can long-poll; nothing else is needed for the CLI, the MCP server or scripts |
| Keep 0.1's server, token, sessions and config loading | They work, and they already handle the token's permissions on Linux, macOS and Windows |

## Architecture

```mermaid
flowchart LR
    cli["bitbreak CLI"] --> client["Daemon Client"]
    mcp["MCP server"] --> client
    script["Scripts, other languages"] --> api
    client --> api["Control API on 127.0.0.1"]
    subgraph daemon["Daemon process"]
        api --> holds["Held claims and sessions"]
        api --> node["SDK node"]
        holds --> node
        config["Config module and environment"] --> node
    end
    node --- data[("Data dir: node data, control.json, control.token, daemon.lock")]
    node <--> peers["Other members' nodes"]
```

| Component | Responsibility |
| --- | --- |
| Process | Takes the data dir lock, loads the config module and environment, starts the node with its handlers and acceptance functions, writes `control.json` and `control.token`, and stops cleanly |
| Control API | Checks the token and the Host header, parses requests, calls the node, and maps results and errors to HTTP |
| Held claims | Records every claim made through the API, renews it on the node every third of its lease, and stops at the hold limit, when its session ends, or when the claim ends |
| Sessions | Created by callers, kept alive by pings, and ended by a time to live after the last ping |
| Daemon Client | One typed method per route, finding the daemon from a data dir, checking the version line first, and raising typed errors |
| CLI | Parses commands, calls the client, prints text or JSON, writes and reads details files, and sets the exit code |

## Components and Interfaces

### Control API Routes

Ids in paths are entry hashes. A task can also be named as `<poster key>/<label>`.

| Method and path | Operation |
| --- | --- |
| `GET /health` | Daemon, SDK and protocol versions; no token needed |
| `GET /v0.2/key` | The member key |
| `GET /v0.2/status`, `GET /v0.2/ontology` | Node status; the ontology text |
| `POST /v0.2/colony/found`, `POST /v0.2/colony/open` | Found a colony, returning details or writing a details file; open one from details or a details file |
| `GET /v0.2/colony` | The colony's state |
| `POST /v0.2/invitations` | Invite a key, returning details or writing a details file |
| `POST /v0.2/join`, `POST /v0.2/leave` | Join with this key's invitation; leave |
| `GET /v0.2/documents`, `GET /v0.2/documents/{version}` | Documents with their versions; one version's text and decisions |
| `POST /v0.2/documents` | Propose a version |
| `POST /v0.2/documents/{version}/sign`, `.../decline` | Sign or decline |
| `POST /v0.2/tasks`, `GET /v0.2/tasks`, `GET /v0.2/tasks/{task}` | Post; list with filters; one task with its history |
| `GET /v0.2/tasks/{task}/wait` | Wait for a change or settlement |
| `GET /v0.2/tasks/{task}/result` | The accepted result: JSON for text, raw bytes otherwise |
| `POST /v0.2/tasks/{task}/withdraw` | Withdraw |
| `GET /v0.2/claimable` | Claimable tasks for given worker types, from the members the node trusts (`node.trust`): the tasks its handlers would take |
| `POST /v0.2/claims`, `GET /v0.2/claims` | Claim and hold, optionally in a session; list held claims |
| `POST /v0.2/claims/{claim}/deliver` | Deliver text as JSON or a file as raw bytes |
| `POST /v0.2/claims/{claim}/renew`, `.../fail`, `.../release` | Renew the lease (the daemon renews held claims itself); fail with a reason; release |
| `POST /v0.2/deliveries/{delivery}/judge` | Accept, send back or reject, with a note |
| `GET /v0.2/plans`, `POST /v0.2/plans`, `POST /v0.2/plans/{name}/tasks`, `POST /v0.2/plans/{name}/close` | Plan progress; post a plan; add a task; close it |
| `POST /v0.2/records` | Write a record |
| `POST /v0.2/blocks`, `GET /v0.2/blocks/{cid}` | Store raw bytes; fetch them |
| `GET /v0.2/needs` | What needs a member; with `wait`, waits for a change |
| `GET /v0.2/entries` | Follow from a cursor with a filter; with `wait`, waits for new entries |
| `GET /v0.2/invalid` | Invalid entries with their rules |
| `POST /v0.2/sessions`, `POST /v0.2/sessions/{id}/ping`, `DELETE /v0.2/sessions/{id}` | Sessions |

### Errors

Every error answer is `{ "error": { "code", "rule", "message" } }`.

| SDK or daemon code | HTTP status |
| --- | --- |
| `bad_request` (a malformed request) | 400 |
| `unauthorized` (no or wrong token) | 401 |
| `not_allowed` | 403 |
| `not_found`, `block_not_found` | 404 |
| `wrong_state`, `claimed`, `colony_mismatch`, `no_colony`, `daemon_running` | 409 |
| `invalid_reference`, `checks_failed`, `invalid_rules`, `unsupported_protocol`, `wrong_password` | 422 |
| Anything else | 500, with the message logged |

### CLI Commands

| Command | Does |
| --- | --- |
| `bitbreak daemon [--config file]` | Run the daemon |
| `bitbreak key` | Print the member key; works without a daemon |
| `bitbreak found <name> --details <file> [--private] [--password]` | Found a colony and write its details. `--password` prompts for the password. |
| `bitbreak open <details file>` | Open a colony |
| `bitbreak invite <key> --details <file>` | Invite a key and write the details to pass on |
| `bitbreak join [--name <name>]`, `bitbreak leave` | Join with this key's invitation, with the name others see; leave |
| `bitbreak colony` | The colony's state, members and roles |
| `bitbreak docs [kind]`, `bitbreak doc <version>` | Documents and versions; one version's text |
| `bitbreak propose <kind> <file or -> [--replaces <version>] [--reason done or dissolved]` | Propose a version. A closure names its reason. |
| `bitbreak sign <version>`, `bitbreak decline <version> --reason <text>` | Decide on a version |
| `bitbreak post <file or ->`, `bitbreak plan <file or ->` | Post a task or a plan |
| `bitbreak plan add <name> <file or ->`, `bitbreak plan close <name>` | Add to and close a plan |
| `bitbreak tasks [filters]`, `bitbreak task <task>` | List tasks; show one |
| `bitbreak claim <task>` | Claim and hold the task for this member |
| `bitbreak deliver <task> (--text <text> or --file <file> [--content-type <type>])` | Deliver on this member's held claim. A file's content type comes from its extension unless given. |
| `bitbreak fail <task> --reason <text>`, `bitbreak release <task>` | End this member's held claim |
| `bitbreak judge <task> (--accept or --send-back or --reject) [--note <text>]` | Judge the task's current delivery |
| `bitbreak withdraw <task> [--reason <text>]` | Withdraw a task |
| `bitbreak needs`, `bitbreak wait <task> [--timeout s]`, `bitbreak results <task> [--out file] [--delivery <id>]`, `bitbreak follow [--filter name]` | Read and wait. `--delivery` reads a delivery's result, so that a person can read it before judging. |
| `bitbreak record <kind> <file or ->` | Write a record |
| `bitbreak block put <file>`, `bitbreak block get <cid> [--out file]` | Store and fetch blocks |
| `bitbreak mcp` | Run the MCP server, if installed |

Every command takes `--data-dir` and `--json`. Exit codes follow Requirement 6.5.

### Configuration

```js
export default defineConfig({
  node: { network: { tcpPort: 4001, wsPort: 4002, mdns: true, bootstrap: [] }, trust: 'members' },
  workers: [{ types: ['translation'], handler: openaiChat({ system: '...' }), concurrency: 4 }],
  judges: [{ types: ['translation'], accept: acceptIfChecksPass }],
  control: { port: 4011 },
  claims: { holdMs: 3600000, holdMsByType: {}, sessionTtlMs: 30000 },
});
```

Environment variables override it: `BITBREAK_DATA_DIR`, `BITBREAK_CONTROL_PORT`, `BITBREAK_TCP_PORT`, `BITBREAK_WS_PORT`, `BITBREAK_MDNS`, `BITBREAK_BOOTSTRAP`, `BITBREAK_TRUST`, `BITBREAK_HOLD_MS`, `BITBREAK_SESSION_TTL_MS` and `BITBREAK_VERBOSE`. A colony's network key and password come from the data dir, written by found or open, never from the environment.

## Data Models

| Shape | Fields |
| --- | --- |
| Health | `daemon`, `sdk`, `protocol` versions |
| Held claim | `claim`, `task`, `session` or null, `since`, `renewsUntil`, `lastRenewal` |
| Session | `id`, `createdAt`, `lastPing`, `ttlMs` |
| Follow page | `entries` in log order, `cursor` for the next call |
| Details file | The SDK's colony details string, in a file with owner-only permissions |

Views, tasks, entries and errors use the SDK's shapes as JSON.

## Error Handling

- The control API never throws past a request: every failure becomes an error answer.
- A renewal that fails, because the claim ended or the node can't write, removes the held claim and logs why.
- If the config module fails to load, the daemon exits with its error before taking the lock.
- If the data dir is locked by a live process, the daemon exits with `daemon_running`. A lock left by a dead process is taken over.

## Security

- **Network:** the control API binds to 127.0.0.1, and refuses requests whose Host header isn't `127.0.0.1` or `localhost` with its port, which blocks DNS rebinding from a browser.
- **Token:** a new random token on every start, in `control.token`, mode 600 on Linux and macOS and an owner-only ACL on Windows, as in 0.1. Requests carry `Authorization: Bearer <token>`.
- **Secrets:** no route returns the member's private key or the token. Colony details come back only from found and invite, and go to a details file with the same protections when the caller names one.
- **Untrusted content:** task text, data and records are returned as stored. The MCP server marks them as third-party content for agents.

## Testing Strategy

- Unit tests for the error mapping, the held-claim timing with a fake clock, session expiry and the version check in the client.
- Integration tests with three daemons in one process on loopback with ephemeral ports, for the founding-to-work scenario of 9.1.
- CLI tests that spawn the built CLI against those daemons and check output and exit codes, including a claim and a delivery made by separate commands.
- Tests for refusing missing tokens and foreign Host headers, details files' permissions, and following with late entries.

## Requirements Traceability

| Requirement | Components |
| --- | --- |
| 1. Hosting the node | Process, Configuration |
| 2. Access to the control API | Control API, Security |
| 3. Operations | Control API Routes, Errors |
| 4. Claims held for callers | Held claims, Sessions |
| 5. Following and waiting | Routes `entries`, `needs`, `tasks/{task}/wait` |
| 6. The CLI | CLI Commands |
| 7. The Daemon Client | Daemon Client |
| 8. Versions | Health, Daemon Client, package versions |
| 9. Verification | Testing Strategy |
