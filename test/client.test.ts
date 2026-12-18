// The Daemon Client: finding the daemon from a data dir, the version check before the first
// request, and the control API's errors as typed errors. A fake daemon stands in for the real one,
// so that it can report another version line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { API_PREFIX, CONTROL_FILE, DAEMON_VERSION, DaemonClient, DaemonClientError, TOKEN_FILE } from '../src/index.js';
import { tmpDir } from './helpers.js';

const [major, minor] = DAEMON_VERSION.split('.');
const SAME_LINE = `${major}.${minor}.99`;
const OTHER_LINE = `${major}.${Number(minor) + 1}.0`;

interface Fake {
  dataDir: string;
  /** The requests it got, as `<method> <path>`. */
  seen: string[];
  authorizations: Array<string | undefined>;
}

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

/**
 * A server that answers GET /health with `health`, and other requests from `answers`, by
 * `<method> <path>`, else with a 404 error answer; and a data dir whose control.json names it.
 */
async function fakeDaemon(health: [number, unknown], answers: Record<string, [number, unknown]> = {}): Promise<Fake> {
  const fake: Fake = { dataDir: tmpDir('client'), seen: [], authorizations: [] };
  const server = http.createServer((req, res) => {
    const name = `${req.method} ${req.url}`;
    fake.seen.push(name);
    fake.authorizations.push(req.headers.authorization);
    const [status, body] =
      name === 'GET /health'
        ? health
        : (answers[name] ?? [
            404,
            { error: { code: 'not_found', rule: 'unknown-route', message: `no route ${name}` } },
          ]);
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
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

async function refusal(p: Promise<unknown>, code: string, rule?: string): Promise<DaemonClientError> {
  const err = await p.then(
    () => assert.fail(`expected ${code}`),
    (e) => e,
  );
  assert.ok(err instanceof DaemonClientError, String(err));
  assert.equal(err.code, code, err.message);
  if (rule !== undefined) assert.equal(err.rule, rule, err.message);
  return err;
}

describe('the Daemon Client', () => {
  test('checks the version line against the health check once, before its first request', async () => {
    const fake = await fakeDaemon(versions(SAME_LINE), { [`GET /${API_PREFIX}/key`]: [200, { key: 'k' }] });
    const client = new DaemonClient({ dataDir: fake.dataDir });
    assert.deepEqual(fake.seen, [], 'creating a client sends nothing');
    assert.deepEqual(await client.key(), { key: 'k' });
    assert.deepEqual(await client.key(), { key: 'k' });
    assert.deepEqual(fake.seen, ['GET /health', `GET /${API_PREFIX}/key`, `GET /${API_PREFIX}/key`]);
    assert.deepEqual(fake.authorizations, [undefined, 'Bearer the-token', 'Bearer the-token']);
    assert.equal((await client.connect()).daemon, SAME_LINE);
  });

  test('refuses a daemon of another version line before it sends anything else', async () => {
    const other = await fakeDaemon(versions(OTHER_LINE), { [`GET /${API_PREFIX}/key`]: [200, { key: 'k' }] });
    const err = await refusal(new DaemonClient({ dataDir: other.dataDir }).key(), 'version_mismatch', 'version-line');
    assert.ok(err.message.includes(OTHER_LINE) && err.message.includes(DAEMON_VERSION), err.message);
    assert.deepEqual(other.seen, ['GET /health']);

    const older = await fakeDaemon([404, { error: 'not found' }]);
    await refusal(new DaemonClient({ dataDir: older.dataDir }).status(), 'version_mismatch', 'version-line');
    assert.deepEqual(older.seen, ['GET /health']);
  });

  test('without a daemon on the data dir, fails with no_daemon', async () => {
    const empty = tmpDir('client-none');
    const err = await refusal(new DaemonClient({ dataDir: empty }).key(), 'no_daemon', 'no-control-file');
    assert.match(err.message, /bitbreak daemon --data-dir/);

    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const stale = tmpDir('client-stale');
    fs.writeFileSync(path.join(stale, CONTROL_FILE), JSON.stringify({ port }));
    await refusal(new DaemonClient({ dataDir: stale }).key(), 'no_daemon', 'unreachable');
  });

  test("raises the control API's code, rule and status as a typed error", async () => {
    const fake = await fakeDaemon(versions(SAME_LINE), {
      [`GET /${API_PREFIX}/tasks/poster%2Flabel`]: [
        409,
        { error: { code: 'wrong_state', rule: 'not-accepted', message: 'the task is not accepted' } },
      ],
      [`POST /${API_PREFIX}/leave`]: [500, 'not an error answer'],
    });
    const client = new DaemonClient({ dataDir: fake.dataDir });
    const err = await refusal(client.task('poster/label'), 'wrong_state', 'not-accepted');
    assert.equal(err.status, 409);
    assert.equal(err.message, 'the task is not accepted');
    const internal = await refusal(client.leave(), 'internal');
    assert.equal(internal.status, 500);
    assert.equal(internal.rule, null);
  });
});
