# @bitbreak/daemon

## 0.4.0

Built on `@bitbreak/sdk` 0.4, whose colonies use the protocol `bitbreak/0.4`: members join with invitation tickets, a private colony's nodes connect only to members and seal its content under content keys, and members can be removed. A 0.4 daemon doesn't open 0.3 colonies or details, and 0.3 clients don't talk to it.

- **Founding.** `bitbreak found <name> [--private]` and `POST /v0.4/colony/found { name, private }`. A private colony is members-only and encrypted; a public one is open to read, as in 0.3. `--password` is gone.
- **Inviting with tickets.** `bitbreak invite --ticket <file|-> [--role] [--uses] [--expires] [--until] [--approval auto|manual] [--public-addr]... [--public-admit-addr]...` and `POST /v0.4/invitations`. The ticket goes to a file only the operator's account can read, or with `-` alone to stdout. Durations are `500ms`, `30s`, `10m`, `24h` or `7d`. `--public-addr` and `--public-admit-addr` add the addresses where others reach the node and its admission endpoint, such as a tunnel's. `bitbreak uninvite <invitation>` and `POST /v0.4/invitations/{invitation}/revoke` revoke one.
- **Redeeming.** `bitbreak open <ticket file|-> [--name] [--timeout <s>]` and `POST /v0.4/colony/open { ticket | ticketFile }`. While the inviter decides, the CLI shows the request id and the member key, asks again in requests of up to 120 s, and exits with 2 if the request still waits at the timeout (600 s by default). The API answers `409 wrong_state` `admission-pending` instead of holding the request.
- **Approving and removing.** `bitbreak needs` lists the admission requests waiting for the member; `bitbreak admit <request>` and `bitbreak refuse <request>`, and `GET /v0.4/admissions`, `POST /v0.4/admissions/{request}/admit` and `.../refuse`, decide them. `bitbreak remove <key> [--reason]` and `POST /v0.4/members/{key}/remove` remove a member or an admitted key.
- **The admission host.** The node's admission endpoint listens on TCP 4004 and WebSocket 4003 by default; `BITBREAK_ADMIT_TCP_PORT` and `BITBREAK_ADMIT_WS_PORT` set them.
- **Errors.** `no_content_key` (422) replaces `wrong_password`: the node holds no content key it may write or read under yet.
- **Routes move to `/v0.4/`.** `DaemonClient` gains `invite(request)`, `uninvite`, `admissions`, `admit`, `refuse` and `remove`, and `found` and `open` take the 0.4 requests.
- Removed with 0.3: colony details and details files (`--details`, `detailsFile`), `--password`, and `invite <key>`.

## 0.3.0

Built on `@bitbreak/sdk` 0.3, whose colonies use the protocol `bitbreak/0.3`. A 0.3 daemon doesn't open 0.2 colonies, and 0.2 clients don't talk to it.

- **Plans of any size.** `POST /v0.3/plans/{name}/close` and `bitbreak plan close` close a plan with a record that names only the plan, so a plan of more than 1,000 tasks closes and completes.
- **Routes move to `/v0.3/`.** Every route but `GET /health` sits under the new version line's prefix. `DaemonClient` and the CLI use it, and refuse a daemon of another line.
- **No examples in this repository.** The Jellyfin error summary and subtitle translation walkthroughs moved to their own colony repository, `bitbreak-colony-jellyfin-homelab`.

## 0.2.0

The daemon's first release on npm, built on `@bitbreak/sdk` 0.2. One daemon hosts one SDK node for one data dir and one colony, and offers every operation of the SDK's Node API through a local control API, a typed client and the `bitbreak` CLI. It replaces the 0.1 daemon of this repository, and 0.1 routes, commands, configuration and data dirs don't work with it.

- **The 0.2 version line.** The daemon, `@bitbreak/sdk` and `@bitbreak/mcp` share their major and minor version: every 0.2.x release of one works with every 0.2.x release of the others, and patch versions can differ. The daemon depends on any 0.2.x release of the SDK, and a 0.2.x daemon accepts every control API request that a 0.2.x client makes. A change that breaks this is released as 0.3.0 of all three together.
- **The process.** One SDK node per data dir, with or without a colony yet, and a lock that refuses a second daemon on the data dir and names the process that holds it. The config module (`node`, `workers`, `judges`, `control`, `claims`) runs handlers and acceptance functions on the node, and `BITBREAK_*` environment variables override it.
- **The control API.** It listens on 127.0.0.1 only, writes a new owner-only token to `control.token` on every start, and refuses requests with a foreign Host header. `GET /health` reports the daemon, SDK and protocol versions without the token. Every other route sits under `/v0.2/`, and `openapi.yaml` describes them all. Errors carry the SDK's code and rule, with an HTTP status that matches the code. Blocks, binary results and file deliveries travel as raw bytes. Colony details come back only from founding and inviting, or go to an owner-only details file.
- **Held claims and sessions.** The daemon renews every claim made through the API until the claim ends, its session stops pinging, or the hold limit passes (60 minutes by default, also per worker type), and then lets its lease lapse.
- **Following and waiting.** Long polls for entries from a cursor, for what needs a member, and for a task to change or settle.
- **`DaemonClient`.** One typed method per route. It finds the daemon from a data dir, checks the daemon's version line before its first request, and throws `DaemonClientError` with the code and rule.
- **The `bitbreak` CLI.** A command for everything a member does: the member key (also without a daemon), found, open, invite, join and leave, documents, tasks and plans, claims held across separate commands, verdicts, waiting, results, following, records and blocks. Every command takes `--json`, and exits with 0 when done, 1 on an error, 2 when the outcome isn't known yet and 3 when it won't be done.
- **Examples.** A daily summary of Jellyfin errors, and the translation of Jellyfin subtitles, in a colony of a media server and a model machine.
- Removed with 0.1: the `/v1` routes; groups, working groups and write access grants; the `status`, `receive`, `grant`, `identity` and `gen-swarm-key` commands and `--group`; the inbox and join directories; and the 0.1 environment variables.
