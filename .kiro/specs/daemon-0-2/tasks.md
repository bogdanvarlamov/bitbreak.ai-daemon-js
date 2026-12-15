# Implementation Plan

## Overview

Rebuild `@bitbreak/daemon` 0.2.0 on branch `v0.2.0`, on SDK 0.2. Work starts once the SDK's Node API checkpoint (SDK task 7) passes, against a local build of the SDK. The process and access come first, then the routes, held claims, the client and the CLI, then end-to-end tests and documentation.

## Tasks

- [x] 1. Prepare the 0.2.0 package
  - [x] 1.1 Set the version to 0.2.0, depend on `@bitbreak/sdk` `^0.2.0` (a local build until it is published), and remove the 0.1 routes, commands, inbox and join directories, and their tests. _Requirements: 8.1_
  - [x] 1.2 Rework the config module and environment variables to the design's shape, with environment variables taking precedence. _Requirements: 1.2, 1.3_

- [x] 2. Process and access
  - [x] 2.1 Start one SDK node on the data dir, with or without a colony, run the configured handlers and acceptance functions, and stop cleanly. _Requirements: 1.1, 1.3, 1.5_
  - [x] 2.2 Add the data dir lock with the holder's process id, taking over a lock left by a dead process. _Requirements: 1.4_
  - [x] 2.3 Keep 0.1's loopback server, `control.json` and owner-only `control.token`; add the Host header check and the unprefixed health check with versions. _Requirements: 2.1, 2.2, 2.3, 2.4_

- [x] 3. Control API routes
  - [x] 3.1 Add the colony routes: key, status, ontology, found, open and colony, with details returned or written to a details file. _Requirements: 2.5, 2.6, 3.1, 3.2_
  - [x] 3.2 Add the membership and document routes: invitations, join, leave, documents, propose, sign and decline. _Requirements: 3.1, 3.2_
  - [x] 3.3 Add the task, plan, record and block routes, with raw bytes for blocks and binary results and deliveries. _Requirements: 3.1, 3.2, 3.4_
  - [x] 3.4 Add the reading routes: tasks, task, claimable, plans, result, needs, entries and invalid, with long polling for `needs`, `entries` and task waits. _Requirements: 3.1, 3.6, 5.1, 5.2, 5.3_
  - [x] 3.5 Map SDK errors to the design's error answers and statuses. _Requirements: 3.3_
  - [x] 3.6 Rewrite `openapi.yaml` for every route, input, output and error. _Requirements: 3.5_

- [x] 4. Held claims and sessions
  - [x] 4.1 Hold every claim made through the API: renew every third of the lease, stop at the hold limit (also per worker type) or when the claim ends, and then let the lease lapse. _Requirements: 4.1, 4.3, 4.4_
  - [x] 4.2 Keep sessions with pings and a time to live, and stop renewing a session's claims after its last ping. _Requirements: 4.2, 4.4_
  - [x] 4.3 List held claims with their sessions and the time their renewals stop. _Requirements: 4.5_
  - [x] 4.4 Unit tests for hold timing and session expiry with a fake clock. _Requirements: 4.1, 4.2, 4.3_

- [x] 5. Daemon Client
  - [x] 5.1 Write one typed method per route, finding the daemon from a data dir, and raise typed errors with code and rule. _Requirements: 7.1, 7.3_
  - [x] 5.2 Check the version line against the health check before the first request. _Requirements: 7.2, 8.2_

- [x] 6. The CLI
  - [x] 6.1 Implement every command in the design's table on the client, with `--data-dir`, `--json`, readable text and the exit codes. _Requirements: 6.1, 6.2, 6.5, 6.6_
  - [x] 6.2 Make `bitbreak key` work without a daemon, creating the key when the data dir has none. _Requirements: 6.3_
  - [x] 6.3 Write and read details files with owner-only permissions for found, invite and open. _Requirements: 2.6, 6.4_
  - [x] 6.4 Let `claim`, `deliver`, `fail` and `release` work across separate commands through held claims. _Requirements: 6.7_

- [x] 7. Checkpoint: build, lint and every unit test pass.

- [x] 8. End-to-end verification
  - [x] 8.1 Run three daemons on loopback: found through the CLI with two founding members, put a charter in force, invite and admit a third member, and run tasks through the API and the CLI, including a claim and a delivery made by separate commands. _Requirements: 9.1_
  - [x] 8.2 Test refusals without a token or with a foreign Host header, error codes and statuses, held claims with and without sessions, following with late entries, details files' permissions, and the version check. _Requirements: 9.2_

- [x] 9. Documentation and release
  - [x] 9.1 Rewrite the README: why a daemon, the control API, the CLI, configuration, and founding and joining a colony from the CLI. Update or remove the two examples to match. _Requirements: 3.5, 6.1_
  - [x] 9.2 Prepare the 0.2.0 release by hand, with no automatic version bumps: keep the version at 0.2.0, as task 1.1 sets it, and write the 0.2.0 entry in a new `CHANGELOG.md`, stating the 0.2 version line rule. Remove the changesets versioning: the `.changeset` directory with its pending 0.1 changesets, the `@changesets/cli` dependency and the changesets steps in the release workflow. Have the release workflow publish the committed version without bumping it, staged for 2FA approval by `scripts/stage-publish.mjs`. _Requirements: 8.1, 8.2_

- [x] 10. Checkpoint: build, lint, every test and the license check pass on Node 24.
