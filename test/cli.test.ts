// The CLI end to end, against real daemons and fake ones (9.2). Ticket files are readable only by
// the operator's account, also when the file was readable by others before, and their tickets and
// secrets reach no output. open waits for the inviter's approval and exits with 2 while it is pending. Refusals exit with 1 and print the control API's code and rule, and the API answers the
// codes the route tests don't reach with their statuses. A wrong token and a second daemon on a data
// dir are refused. The version check refuses a daemon of another version line before anything else.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { formatTicket, parseTicket } from '@bitbreak/sdk';
import { API_PREFIX, CONTROL_FILE, DAEMON_VERSION, TOKEN_FILE, startDaemon, type RunningDaemon } from '../src/index.js';
import {
  assertPrivate,
  call,
  cli,
  cliError,
  cliJson,
  holdsContentKey,
  ok,
  refused,
  testConfig,
  tmpDir,
  until,
  type CliRun,
} from './helpers.js';

const T = { timeout: 180000 };

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });
const post = (d: RunningDaemon, route: string, json: unknown = {}) => call(d, 'POST', route, { json });

/** Let every user read a file: mode 644, or on Windows an ACL entry for Everyone. */
function widen(file: string) {
  if (process.platform === 'win32') {
    const r = spawnSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(spawnSync('icacls', [file], { encoding: 'utf8' }).stdout, /Everyone/);
  } else {
    fs.chmodSync(file, 0o644);
    assert.notEqual(fs.statSync(file).mode & 0o077, 0);
  }
}

/** The secrets in a ticket file: the ticket, and the ticket key's secret in it. */
function secretsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8').trim();
  return [text, parseTicket(text).secret];
}

function assertNoSecrets(run: CliRun, secrets: string[]) {
  for (const s of secrets) assert.ok(!(run.stdout + run.stderr).includes(s), 'the output holds a secret');
}

describe('the CLI against real daemons', { concurrency: false }, () => {
  let dir: string;
  let a: RunningDaemon;
  let b: RunningDaemon;

  before(async () => {
    dir = tmpDir('cli');
    [a, b] = await Promise.all([
      startDaemon(testConfig(path.join(dir, 'a'), {}, 'a')),
      startDaemon(testConfig(path.join(dir, 'b'), {}, 'b')),
    ]);
  });
  after(async () => {
    await Promise.all([a?.stop(), b?.stop()]);
  });

  test('ticket files are readable only by the operator, and their secrets reach no output', T, async () => {
    for (const gone of [['--password'], ['--details', path.join(dir, 'x.details')]])
      await cliError(a.dataDir, ['found', 'secrets', ...gone], 'bad_request');
    const founded = await cliJson(a.dataDir, ['found', 'secrets', '--private']);
    assert.deepEqual(Object.keys(founded), ['colony']);
    assert.equal(founded.colony.private, true);

    const nowhere = path.join(dir, 'nowhere', 'b.ticket');
    await cliError(a.dataDir, ['invite', '--ticket', nowhere], 'bad_request', 'invalid-ticket-file');
    await cliError(a.dataDir, ['invite'], 'bad_request');
    for (const [option, value] of [
      ['--approval', 'sometimes'],
      ['--expires', '10x'],
      ['--until', 'soon'],
      ['--uses', '0'],
    ])
      await cliError(a.dataDir, ['invite', '--ticket', '-', option, value], 'bad_request');
    assert.deepEqual((await ok(get(a, 'colony'))).invitations, [], 'a refused invite writes no invitation');

    const file = path.join(dir, 'b.ticket');
    fs.writeFileSync(file, 'old');
    widen(file);
    const invited = await cli(a.dataDir, ['invite', '--ticket', file, '--expires', '1h', '--uses', '1']);
    assert.equal(invited.code, 0, invited.stderr);
    assert.match(invited.stdout, /^invitation \w+\r?\n/);
    assert.ok(invited.stdout.includes(`the ticket is in ${file}, readable only by you`), invited.stdout);
    assertPrivate(file);
    const secrets = secretsOf(file);
    assertNoSecrets(invited, secrets);
    for (const args of [['colony'], ['colony', '--json'], ['needs', '--json']]) {
      const r = await cli(a.dataDir, args);
      assert.equal(r.code, 0, r.stderr);
      assertNoSecrets(r, secrets);
    }
    const shown = (await cli(a.dataDir, ['colony'])).stdout;
    assert.match(shown, /network: private \(members only, bodies sealed with content keys\)/);
    assert.match(
      shown,
      /invitations with uses left:\r?\n {2}\w+ by \w+, as a founding member: 1 of 1 use left, expires /,
    );

    const printed = await cli(a.dataDir, ['invite', '--ticket', '-', '--approval', 'auto']);
    assert.equal(printed.code, 0, printed.stderr);
    assert.match(printed.stdout, /^bitbreak-invite:\S+\r?\n$/, '--ticket - prints the ticket alone');
    const both = await cliJson(a.dataDir, ['invite', '--ticket', '-']);
    assert.deepEqual(Object.keys(both).sort(), ['invitation', 'ticket']);
    assert.match((await cli(a.dataDir, ['uninvite', both.invitation])).stdout, /^revoked invitation \w+: entry \w+/);
  });

  test(
    'open waits for approval and exits with 2 while pending; refusals exit with 1 and print the code and rule',
    T,
    async () => {
      await cliError(b.dataDir, ['colony'], 'no_colony');
      const ticketFile = path.join(dir, 'b.ticket');
      const real = parseTicket(fs.readFileSync(ticketFile, 'utf8'));
      const writeFile = (name: string, text: string) => {
        const f = path.join(dir, name);
        fs.writeFileSync(f, text);
        return f;
      };
      const otherProtocol = formatTicket({ ...real, protocol: 'bitbreak/0.1' });
      await refused(post(b, 'colony/open', { ticket: otherProtocol }), 422, 'unsupported_protocol');
      await cliError(
        b.dataDir,
        ['open', writeFile('other-protocol.ticket', otherProtocol)],
        'unsupported_protocol',
        'unsupported-protocol',
      );
      await cliError(b.dataDir, ['open', writeFile('empty.ticket', '\n')], 'bad_request');
      await cliError(b.dataDir, ['open', writeFile('garbage.ticket', 'garbage')], 'bad_request', 'invalid-ticket');
      assert.equal((await ok(get(b, 'status'))).colony, null, 'a refused open leaves no colony');

      const request = crypto
        .createHash('sha256')
        .update(`${real.invitation}\n${b.node.key}`)
        .digest('hex')
        .slice(0, 12);
      const pending = await cli(b.dataDir, ['open', ticketFile, '--name', 'Bee', '--timeout', '0', '--json']);
      assert.equal(pending.code, 2, pending.stderr);
      assert.equal(pending.stdout, '');
      assert.ok(
        pending.stderr.includes(`admission request ${request}, for your member key ${b.node.key}`),
        pending.stderr,
      );
      const line = pending.stderr.split(/\r?\n/).find((l) => l.startsWith('{"error"'));
      assert.deepEqual(
        [JSON.parse(line!).error.code, JSON.parse(line!).error.rule],
        ['wrong_state', 'admission-pending'],
      );
      assertNoSecrets(pending, secretsOf(ticketFile));
      const needs = await cliJson(a.dataDir, ['needs']);
      assert.deepEqual(
        needs.admissions.map((r: any) => [r.id, r.key, r.name]),
        [[request, b.node.key, 'Bee']],
      );
      const listed = await cli(a.dataDir, ['needs']);
      assert.ok(
        listed.stdout.includes(`  ${request}  "Bee", key ${b.node.key}, invitation ${real.invitation}`),
        listed.stdout,
      );
      assert.match(
        (await cli(a.dataDir, ['admit', request])).stdout,
        new RegExp(`^admitted request ${request}: entry`),
      );
      const opened = await cli(b.dataDir, ['open', '-'], { input: fs.readFileSync(ticketFile, 'utf8') });
      assert.equal(opened.code, 0, opened.stderr);
      assert.match(opened.stdout, /^opened private colony "secrets" \(founding\), with 1 member/);
      assertNoSecrets(opened, secretsOf(ticketFile));

      await until(async () => (await ok(get(b, 'needs'))).admission, 30000, 'B to see its admission');
      assert.match(
        (await cli(b.dataDir, ['needs'])).stdout,
        /^your admission \w+, from \w+, as a founding member: join/,
      );
      assert.equal((await cli(b.dataDir, ['join'])).code, 0);
      await until(
        async () => (await ok(get(a, 'colony'))).foundingMembers.includes(b.node.key),
        30000,
        'A to see B join',
      );
      await until(() => holdsContentKey(b), 30000, 'B to hold a content key');

      const badRules = '# Charter\n\n```json bitbreak-rules\n{ "invite": "everyone" }\n```\n';
      await refused(post(a, 'documents', { kind: 'charter', text: badRules }), 422, 'invalid_rules', 'invalid-rules');
      await cliError(
        a.dataDir,
        ['propose', 'charter', writeFile('bad-charter.md', badRules)],
        'invalid_rules',
        'invalid-rules',
      );

      const { task } = await ok(
        post(a, 'tasks', {
          label: 'long',
          worker_type: 'writing',
          instructions: 'At length.',
          checks: { min_chars: 100 },
        }),
      );
      await until(
        async () => (await ok(get(b, 'claimable', { types: 'writing' }))).tasks.some((t: any) => t.id === task),
        30000,
        'B to see the task',
      );
      assert.equal((await cli(b.dataDir, ['claim', task])).code, 0);
      await until(async () => (await ok(get(a, `tasks/${task}`))).claims.length === 1, 30000, 'A to see the claim');
      await cliError(a.dataDir, ['claim', task], 'claimed', 'lease-live');
      const { delivery } = await cliJson(b.dataDir, ['deliver', task, '--text', 'Too short.']);
      await until(async () => (await ok(get(a, `tasks/${task}`))).current === delivery, 30000, 'A to see the delivery');
      await refused(
        post(a, `deliveries/${delivery}/judge`, { verdict: 'accept' }),
        422,
        'checks_failed',
        'checks-failed',
      );
      await cliError(a.dataDir, ['judge', task, '--accept'], 'checks_failed', 'checks-failed');
      await cliError(b.dataDir, ['judge', task, '--reject'], 'not_allowed', 'not-judge');
      await cliError(b.dataDir, ['deliver', task, '--text', 'Again.'], 'not_found', 'no-held-claim');
      await cliError(a.dataDir, ['task', 'nothere1'], 'not_found', 'unknown-task');
      await cliError(a.dataDir, ['plan', 'add', 'nothing', '-'], 'invalid_reference', 'unknown-plan', {
        input: JSON.stringify({ label: 'x', instructions: 'x' }),
      });
      await cliError(a.dataDir, ['found', 'again'], 'colony_mismatch');
      await cliError(a.dataDir, ['admit', 'nothere'], 'not_found', 'unknown-request');
      await cliError(b.dataDir, ['remove', b.node.key], 'wrong_state', 'use-leave');
      await cliError(a.dataDir, ['frobnicate'], 'bad_request');

      const text = await cli(a.dataDir, ['task', 'nothere1']);
      assert.deepEqual([text.code, text.stdout], [1, '']);
      assert.match(
        text.stderr,
        /^error: .+ \(not_found, rule unknown-task\)\r?\n$/,
        'without --json, one line of text',
      );
    },
  );
  test('a CLI with a wrong token, and a second daemon on a data dir, are refused', T, async () => {
    const stale = tmpDir('cli-stale');
    fs.copyFileSync(path.join(a.dataDir, CONTROL_FILE), path.join(stale, CONTROL_FILE));
    fs.writeFileSync(path.join(stale, TOKEN_FILE), '0'.repeat(a.token.length));
    await cliError(stale, ['colony'], 'unauthorized', 'wrong-token');

    const second = await cliError(a.dataDir, ['daemon'], 'daemon_running', 'data-dir-locked');
    assert.ok(second.message.includes(`process ${process.pid}`), second.message);
    assert.equal((await ok(get(a, 'key'))).key, a.node.key, 'the running daemon goes on');
  });
});

describe('the version check, through the CLI', () => {
  const [major, minor] = DAEMON_VERSION.split('.');
  const servers: http.Server[] = [];
  after(() => {
    for (const s of servers) s.close();
  });

  /** A server that answers GET /health with `health` and other requests from `answers`, and a data dir that names it. */
  async function fakeDaemon(health: [number, unknown], answers: Record<string, unknown> = {}) {
    const fake = { dataDir: tmpDir('cli-fake'), seen: [] as string[], tokens: [] as Array<string | undefined> };
    const server = http.createServer((req, res) => {
      const name = `${req.method} ${req.url}`;
      fake.seen.push(name);
      fake.tokens.push(req.headers.authorization);
      const [status, body] =
        name === 'GET /health'
          ? health
          : name in answers
            ? [200, answers[name]]
            : [404, { error: { code: 'not_found', rule: 'unknown-route', message: `no route ${name}` } }];
      res.writeHead(status as number, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(body));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    fs.writeFileSync(path.join(fake.dataDir, CONTROL_FILE), JSON.stringify({ port, pid: process.pid, startedAt: 0 }));
    fs.writeFileSync(path.join(fake.dataDir, TOKEN_FILE), 'the-token');
    return fake;
  }
  const versions = (daemon: string): [number, unknown] => [
    200,
    { daemon, sdk: daemon, protocol: `bitbreak/${daemon.split('.').slice(0, 2).join('.')}` },
  ];

  test('refuses a daemon of another version line, or one that reports none, before it sends anything else', async () => {
    const otherLine = `${major}.${Number(minor) + 1}.0`;
    const other = await fakeDaemon(versions(otherLine), { [`GET /${API_PREFIX}/tasks`]: { tasks: [] } });
    const err = await cliError(other.dataDir, ['tasks'], 'version_mismatch', 'version-line');
    assert.ok(err.message.includes(otherLine) && err.message.includes(DAEMON_VERSION), err.message);
    assert.deepEqual(
      [other.seen, other.tokens],
      [['GET /health'], [undefined]],
      'only the health check, without the token',
    );

    const older = await fakeDaemon([404, { error: 'not found' }]);
    await cliError(older.dataDir, ['tasks'], 'version_mismatch', 'version-line');
    assert.deepEqual(older.seen, ['GET /health']);
  });

  test('works with a daemon of its own line and another patch', async () => {
    const same = await fakeDaemon(versions(`${major}.${minor}.99`), { [`GET /${API_PREFIX}/tasks`]: { tasks: [] } });
    assert.deepEqual(await cliJson(same.dataDir, ['tasks']), { tasks: [] });
    assert.deepEqual(same.seen, ['GET /health', `GET /${API_PREFIX}/tasks`]);
    assert.deepEqual(same.tokens, [undefined, 'Bearer the-token']);
  });
});
