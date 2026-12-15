# Requirements Document

## Introduction

`@bitbreak/daemon` 0.2.0 keeps one SDK 0.2 node running for one colony, and gives people, scripts, programs in other languages and the MCP server access to it through a local HTTP control API and the `bitbreak` CLI. Every operation of the SDK's Node API is available through both.

The SDK, daemon and MCP server share the 0.2 version line: every 0.2.x release of one works with every 0.2.x release of the others.

**Source:** the SDK spec `bitbreak-sdk-js/.kiro/specs/colony-core-0-2` on branch `v0.2.0`, `bitbreak-colony-core/design/release-0.2.md` and `bitbreak-colony-core/ontology.md` v0.2. The SDK spec defines every operation, error code and view; this document defines how the daemon exposes them.

**Not in scope:** compatibility with daemon 0.1 routes, configuration, CLI commands or data dirs; the inbox and join directories; working groups, recruiting and budding; one daemon serving several colonies.

## Glossary

| Term | Definition |
| --- | --- |
| Daemon | The long-running process that hosts one SDK node and its control API |
| Node | The SDK node the daemon hosts, for one data dir and one colony |
| Data Dir | The node's directory, which also holds the daemon's port and access token |
| Control API | The daemon's HTTP API on 127.0.0.1 |
| Access Token | The secret every control API request must carry, written to the data dir |
| CLI | The `bitbreak` command, which talks to the daemon through the control API |
| Daemon Client | The typed JavaScript client of the control API, used by the CLI and the MCP server |
| Config Module | An optional JavaScript module that sets node options, handlers and acceptance functions |
| Trust | The node setting `node.trust`: the members whose tasks the node takes, by default every member |
| Colony Details | What an inviter passes to an invitee: the colony's address, and for a private colony its network key and password |
| Details File | A file holding colony details, readable only by the operator's account |
| Held Claim | A claim made through the control API, whose lease the daemon renews for the caller |
| Session | A caller's registration that it is still working, kept alive by pings |
| Hold Limit | The longest time the daemon renews a held claim, by default 60 minutes |
| Version Line | The major and minor version shared by the SDK, daemon and MCP server, 0.2 |

## Requirements

### Requirement 1: Hosting the node

**User Story:** As an operator, I want one daemon to keep my node online, so that people and programs on my machine share one member and its synced log.

#### Acceptance Criteria

1.1 WHEN the daemon starts with a data dir, THE Daemon SHALL start one SDK node on it, whether or not the data dir holds a colony yet.
1.2 THE Daemon SHALL take node options, handlers and acceptance functions from an optional config module and from environment variables, with environment variables taking precedence.
1.3 THE Daemon SHALL run the config module's handlers and acceptance functions on its node.
1.4 IF another daemon already runs on the data dir, THEN THE Daemon SHALL refuse to start and say which process holds it.
1.5 WHEN the daemon stops, THE Daemon SHALL stop renewing held claims and stop the node.

### Requirement 2: Access to the control API

**User Story:** As an operator, I want only my own account to control the daemon, so that other users and remote machines can't act as my member.

#### Acceptance Criteria

2.1 THE Daemon SHALL listen on 127.0.0.1 only.
2.2 WHEN the daemon starts, THE Daemon SHALL write its port and a new access token into the data dir, with the token readable only by the operator's account.
2.3 IF a request lacks the access token, THEN THE Daemon SHALL refuse it, except the health check.
2.4 THE health check SHALL report the daemon version, the SDK version and the protocol version, without the access token.
2.5 THE Control API SHALL NOT return the member's private key or the access token.
2.6 THE Control API SHALL return colony details only from founding and inviting, and SHALL write them to a details file instead when the caller asks.

### Requirement 3: Operations

**User Story:** As a program on the operator's machine, I want every member operation through the control API, so that I don't need the JavaScript SDK.

#### Acceptance Criteria

3.1 THE Control API SHALL offer every operation of the SDK's Node API: the member key, found, open, invite, join, leave, propose, sign, decline, post, claim, renew, release, fail, deliver, judge, withdraw, the plan helpers, records, blocks, and every read.
3.2 THE Control API's routes SHALL sit under `/v0.2/`.
3.3 WHEN an operation fails, THE Control API SHALL answer with the SDK's error code and rule, and an HTTP status that matches the code.
3.4 THE Control API SHALL take and return JSON, except blocks and binary results, which it SHALL take and return as raw bytes with their content type.
3.5 THE Daemon SHALL publish an OpenAPI document that describes every route, its inputs, its outputs and its errors.
3.6 THE Control API SHALL list as claimable only the tasks that members the node trusts posted, the tasks the node's handlers would take, so that every caller follows the operator's trust setting.

### Requirement 4: Claims held for callers

**User Story:** As an agent or a person working outside the node, I want the daemon to keep my claim alive while I work, so that I don't have to renew leases myself.

#### Acceptance Criteria

4.1 WHEN a caller claims a task through the control API, THE Daemon SHALL renew the lease until the claim is delivered, failed or released, or the hold limit passes.
4.2 WHERE the caller made the claim in a session, THE Daemon SHALL renew it only while the session pings, and SHALL stop within the session's time to live after the last ping.
4.3 WHEN the daemon stops renewing a claim, THE Daemon SHALL let its lease lapse, so that another member can claim the task.
4.4 THE Daemon SHALL let the operator set the hold limit, also per worker type, and the session's time to live.
4.5 THE Control API SHALL report each held claim with its session, if any, and the time its renewals stop.

### Requirement 5: Following and waiting

**User Story:** As a caller, I want to follow the colony and wait for changes, so that I react to new work without reading everything again.

#### Acceptance Criteria

5.1 THE Control API SHALL let a caller follow entries from a cursor, with a filter, waiting up to a time limit for new ones, and SHALL return the entries and the next cursor.
5.2 THE Control API SHALL let a caller wait, up to a time limit, for a task to change state or to settle.
5.3 THE Control API SHALL let a caller wait, up to a time limit, for something new to need a given member.

### Requirement 6: The CLI

**User Story:** As a person, I want a command for everything a member does, so that I can take part in a colony from a terminal.

#### Acceptance Criteria

6.1 THE CLI SHALL offer commands to show the member key; found and open a colony; invite, join and leave; propose, sign and decline documents, and show documents; show the colony; post tasks and plans, add to and close plans; claim, deliver, fail, release, judge and withdraw tasks; show what needs the member, show tasks, wait for a task, show results and follow entries; write records; store and fetch blocks; run the daemon; and run the MCP server.
6.2 THE CLI SHALL find the daemon through `--data-dir`, by default the `BITBREAK_DATA_DIR` environment variable, then `./bitbreak-data`.
6.3 THE command that shows the member key SHALL work without a running daemon, and SHALL create the key when the data dir has none.
6.4 THE founding and inviting commands SHALL write colony details to a details file the user names, and THE opening command SHALL read them from one.
6.5 THE CLI SHALL exit with 0 when done (for waiting and results: accepted), 1 on an error, 2 when the outcome isn't known yet, and 3 when it won't be done (rejected, withdrawn or stuck).
6.6 THE CLI SHALL print readable text, or JSON when given `--json`.
6.7 WHEN a person claims a task through the CLI, THE Daemon SHALL hold the claim as in Requirement 4, so that the person can deliver it with a later command.

### Requirement 7: The Daemon Client

**User Story:** As the author of the CLI or the MCP server, I want a typed client of the control API, so that every caller uses the same routes and errors.

#### Acceptance Criteria

7.1 THE Daemon SHALL export a typed client with a method for every route, which finds the daemon from a data dir.
7.2 WHEN the client first contacts a daemon, THE Daemon Client SHALL check that the daemon's version line equals its own, and SHALL fail with a version error otherwise.
7.3 THE Daemon Client SHALL raise the control API's error code and rule as a typed error.

### Requirement 8: Versions

**User Story:** As a user, I want the daemon to work with every 0.2.x SDK and MCP server, so that I install one version line.

#### Acceptance Criteria

8.1 THE Daemon SHALL be released as 0.2.x, and SHALL depend on any 0.2.x release of the SDK.
8.2 A 0.2.x release SHALL accept every control API request that another 0.2.x release's client makes. A change that breaks this SHALL be released as 0.3.0 of the SDK, the daemon and the MCP server together.

### Requirement 9: Verification

**User Story:** As a maintainer, I want tests with real daemons, so that the control API and CLI keep working end to end.

#### Acceptance Criteria

9.1 THE test suite SHALL run three daemons on loopback, found a colony through the CLI with two founding members, put a charter in force, invite and admit a third member, and run tasks through the control API and the CLI, including a claim and a delivery made with separate CLI commands.
9.2 THE test suite SHALL cover refusing requests without the access token, error codes and statuses, held claims with and without sessions, following with late entries, details files, and the version check.
