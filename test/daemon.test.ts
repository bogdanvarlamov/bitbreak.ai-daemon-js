// The daemon process and access to its control API: the node with its config's handlers and
// acceptance functions, the data dir lock, the access token, the Host header and the health check.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PROTOCOL, SDK_VERSION, versionLine } from '@bitbreak/sdk';
import {
  CONTROL_FILE,
  DAEMON_VERSION,
  LOCK_FILE,
  TOKEN_FILE,
  loadConfigFile,
  mergeConfig,
  startDaemon,
  type RunningDaemon,
} from '../src/index.js';
import { testConfig, tmpDir, until } from './helpers.js';

const T = { timeout: 90000 };

describe('the daemon process', () => {
  test(
    "runs one node, with its config's handlers and acceptance functions, before and after it holds a colony",
    T,
    async () => {
      const dir = tmpDir('process');
      const dataDir = path.join(dir, 'data');
      const file = path.join(dir, 'bitbreak.config.mjs');
      fs.writeFileSync(
        file,
        `import { acceptIfChecksPass, mock } from ${JSON.stringify(import.meta.resolve('@bitbreak/sdk'))};
export default () => ({
  workers: [{ types: ['echo'], handler: mock({ output: 'from the config' }) }],
  judges: [{ types: ['echo'], accept: acceptIfChecksPass }],
});`,
      );
      const config = mergeConfig(await loadConfigFile(file), testConfig(dataDir, {}, 'process'));
      let d = await startDaemon(config);
      try {
        assert.equal((await d.node.status()).colony, null, 'the node starts without a colony');
        await d.node.found({ name: 'process', private: true });
        const id = await d.node.post({ label: 'echo-1', worker_type: 'echo', instructions: 'Say it.' });
        await until(
          async () => (await d.node.task(id))?.state === 'accepted',
          30000,
          'the config to do and judge the task',
        );
        assert.equal((await d.node.result(id)).text, 'from the config');

        await d.stop();
        for (const f of [CONTROL_FILE, TOKEN_FILE, LOCK_FILE])
          assert.ok(!fs.existsSync(path.join(dataDir, f)), `stopping removes ${f}`);
        d = await startDaemon(config);
        assert.equal((await d.node.status()).colony?.name, 'process', 'a restart opens the colony again');
        assert.equal((await d.node.task(id))?.state, 'accepted');
      } finally {
        await d.stop();
      }
    },
  );

  test(
    "refuses a second daemon on the data dir, naming its process, and takes over a dead process's lock",
    T,
    async () => {
      const dataDir = tmpDir('lock');
      const lock = path.join(dataDir, LOCK_FILE);
      const d = await startDaemon(testConfig(dataDir, {}, 'lock'));
      try {
        assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid));
        await assert.rejects(
          startDaemon(testConfig(dataDir, {}, 'lock-2')),
          (err: any) => err.code === 'daemon_running' && err.message.includes(`process ${process.pid}`),
        );
        assert.ok(fs.existsSync(path.join(dataDir, CONTROL_FILE)), "the refused daemon leaves the running one's files");
      } finally {
        await d.stop();
      }
      const gone = spawnSync(process.execPath, ['-e', '']).pid;
      fs.writeFileSync(lock, `${gone}\n`);
      const again = await startDaemon(testConfig(dataDir, {}, 'lock-3'));
      try {
        assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid));
      } finally {
        await again.stop();
      }
    },
  );
});

describe('access to the control API', () => {
  let d: RunningDaemon;
  before(async () => {
    d = await startDaemon(testConfig(tmpDir('access'), {}, 'access'));
  });
  after(async () => {
    await d?.stop();
  });

  /** A GET with exactly these headers; Node sends Host 127.0.0.1:<port> unless one is given. */
  const get = (route: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: d.port, path: route, headers }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(s) }));
      });
      req.on('error', reject);
      req.end();
    });
  const auth = () => ({ authorization: `Bearer ${d.token}` });

  test('the health check reports the versions without the token', async () => {
    const r = await get('/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { daemon: DAEMON_VERSION, sdk: SDK_VERSION, protocol: PROTOCOL });
    assert.equal(versionLine(DAEMON_VERSION), versionLine(PROTOCOL));
  });

  test('every other request needs the access token', async () => {
    const none = await get('/v0.2/key');
    assert.equal(none.status, 401);
    assert.deepEqual(none.body.error.code, 'unauthorized');
    assert.equal(none.body.error.rule, 'missing-token');
    const wrong = await get('/v0.2/key', { authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.rule, 'wrong-token');
    const unknown = await get('/v0.2/nope', auth());
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.rule, 'unknown-route');
    const old = await get('/v1/health', auth());
    assert.equal(old.status, 404);
    assert.match(old.body.error.message, /\/v0\.2\//);
  });

  test('a request for another host is refused, the health check too', async () => {
    for (const [route, headers] of [
      ['/health', { host: `evil.example:${d.port}` }],
      ['/v0.2/key', { host: 'evil.example', ...auth() }],
      ['/health', { host: `127.0.0.1:${d.port + 1}` }],
    ] as const) {
      const r = await get(route, headers);
      assert.equal(r.status, 403, `${route} for ${headers.host}`);
      assert.equal(r.body.error.code, 'not_allowed');
      assert.equal(r.body.error.rule, 'foreign-host');
    }
    assert.equal((await get('/health', { host: `localhost:${d.port}` })).status, 200);
  });

  test('control.json holds the port, and control.token is private to this user', () => {
    const info = JSON.parse(fs.readFileSync(path.join(d.dataDir, CONTROL_FILE), 'utf8'));
    assert.equal(info.port, d.port);
    assert.equal(info.pid, process.pid);
    const file = path.join(d.dataDir, TOKEN_FILE);
    assert.equal(fs.readFileSync(file, 'utf8'), d.token);
    if (process.platform === 'win32') {
      const acl = spawnSync('icacls', [file], { encoding: 'utf8' }).stdout;
      assert.doesNotMatch(acl, /\(I\)/, 'the token file still inherits permissions');
      assert.doesNotMatch(acl, /Everyone|BUILTIN\\Users/);
    } else {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
  });

  test('the API is not reachable on a non-loopback address', async (t) => {
    const ip = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!ip) return t.skip('no non-loopback IPv4 address on this machine');
    await assert.rejects(fetch(`http://${ip}:${d.port}/health`, { signal: AbortSignal.timeout(3000) }));
  });
});
