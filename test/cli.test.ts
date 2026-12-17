// The CLI end to end, against real daemons and fake ones (9.2). Details files are readable only by
// the operator's account, also when the file was readable by others before, and their secrets reach
// no output. Refusals exit with 1 and print the control API's code and rule, and the API answers the
// codes the route tests don't reach with their statuses. A wrong token and a second daemon on a data
// dir are refused. The version check refuses a daemon of another version line before anything else.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { formatColonyDetails, parseColonyDetails } from '@bitbreak/sdk';
import { CONTROL_FILE, DAEMON_VERSION, TOKEN_FILE, startDaemon, type RunningDaemon } from '../src/index.js';
import {
  assertPrivate,
  call,
  cli,
  cliError,
  cliJson,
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

/** The secrets in a details file: the details, the network key and the password. */
function secretsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8').trim();
  const d = parseColonyDetails(text);
  return [text, d.networkKey, d.password].filter((s): s is string => !!s);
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

  test('details files are readable only by the operator, and their secrets reach no output', T, async () => {
    const nowhere = path.join(dir, 'nowhere', 'colony.details');
    await cliError(a.dataDir, ['found', 'secrets', '--details', nowhere], 'bad_request', 'invalid-details-file');
    assert.equal((await ok(get(a, 'status'))).colony, null, 'a details file it cannot write stops the founding');

    const file = path.join(dir, 'secrets.details');
    fs.writeFileSync(file, 'old');
    widen(file);
    const founded = await cli(a.dataDir, ['found', 'secrets', '--details', file, '--private', '--password', '--json'], {
      input: 'open sesame\n',
    });
    assert.equal(founded.code, 0, founded.stderr);
    assert.deepEqual(Object.keys(JSON.parse(founded.stdout)).sort(), ['colony', 'detailsFile']);
    assertPrivate(file);
    const secrets = secretsOf(file);
    assert.equal(secrets.length, 3, 'the details hold a network key and a password');
    assertNoSecrets(founded, secrets);

    const invitation = path.join(dir, 'b.details');
    fs.writeFileSync(invitation, 'old');
    widen(invitation);
    const invited = await cli(a.dataDir, ['invite', b.node.key, '--details', invitation]);
    assert.equal(invited.code, 0, invited.stderr);
    assert.ok(invited.stdout.includes(`the details are in ${invitation}, readable only by you`), invited.stdout);
    assertPrivate(invitation);
    assertNoSecrets(invited, secretsOf(invitation));
    const colony = await cli(a.dataDir, ['colony', '--json']);
    assert.equal(colony.code, 0, colony.stderr);
    assertNoSecrets(colony, secrets);
  });

  test(
    'refusals exit with 1 and print the code and rule, and the API answers them with their statuses',
    T,
    async () => {
      await cliError(b.dataDir, ['colony'], 'no_colony');
      const real = parseColonyDetails(fs.readFileSync(path.join(dir, 'b.details'), 'utf8'));
      const variant = (o: Partial<typeof real>) => formatColonyDetails({ ...real, ...o });
      const detailsFile = (name: string, details: string) => {
        const f = path.join(dir, name);
        fs.writeFileSync(f, details);
        return f;
      };
      const otherProtocol = variant({ protocol: 'bitbreak/0.1' });
      await refused(post(b, 'colony/open', { details: otherProtocol }), 422, 'unsupported_protocol');
      await cliError(
        b.dataDir,
        ['open', detailsFile('other-protocol.details', otherProtocol)],
        'unsupported_protocol',
        'unsupported-protocol',
      );
      await refused(
        post(b, 'colony/open', { details: variant({ password: 'not the words' }) }),
        422,
        'wrong_password',
        'wrong-password',
      );
      await cliError(
        b.dataDir,
        ['open', detailsFile('no-password.details', variant({ password: undefined }))],
        'wrong_password',
        'password-required',
      );
      assert.equal((await ok(get(b, 'status'))).colony, null, 'a refused open leaves no colony');

      assert.equal((await cli(b.dataDir, ['open', path.join(dir, 'b.details')])).code, 0);
      await until(async () => (await ok(get(b, 'needs'))).invitation, 30000, 'B to see its invitation');
      assert.equal((await cli(b.dataDir, ['join'])).code, 0);
      await until(
        async () => (await ok(get(a, 'colony'))).foundingMembers.includes(b.node.key),
        30000,
        'A to see B join',
      );

      const badRules = '# Charter\n\n```json bitbreak-rules\n{ "invite": "everyone" }\n```\n';
      await refused(post(a, 'documents', { kind: 'charter', text: badRules }), 422, 'invalid_rules', 'invalid-rules');
      await cliError(
        a.dataDir,
        ['propose', 'charter', detailsFile('bad-charter.md', badRules)],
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
      const again = path.join(dir, 'again.details');
      await cliError(a.dataDir, ['found', 'again', '--details', again], 'colony_mismatch');
      assert.ok(!fs.existsSync(again), 'a refused found writes no details file');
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
    const other = await fakeDaemon(versions(otherLine), { 'GET /v0.3/tasks': { tasks: [] } });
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
    const same = await fakeDaemon(versions(`${major}.${minor}.99`), { 'GET /v0.3/tasks': { tasks: [] } });
    assert.deepEqual(await cliJson(same.dataDir, ['tasks']), { tasks: [] });
    assert.deepEqual(same.seen, ['GET /health', 'GET /v0.3/tasks']);
    assert.deepEqual(same.tokens, [undefined, 'Bearer the-token']);
  });
});
