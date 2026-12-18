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
  API_PREFIX,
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

/** Every route openapi.yaml documents, as [method, path], with each path parameter as `x`. */
function documentedRoutes(): Array<[string, string]> {
  const routes: Array<[string, string]> = [];
  let route: string | null = null;
  for (const line of fs.readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8').split(/\r?\n/)) {
    const p = /^ {2}(\/\S*):\s*$/.exec(line);
    if (p) route = p[1].replace(/\{[^}]+\}/g, 'x');
    const m = /^ {4}(get|post|put|patch|delete):/.exec(line);
    if (m && route) routes.push([m[1].toUpperCase(), route]);
  }
  return routes;
}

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

  /**
   * A request with exactly these headers; Node sends Host 127.0.0.1:<port> unless one is given. A
   * POST carries a body that isn't JSON, so that a route that reads its body acts on nothing.
   */
  const send = (method: string, route: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: d.port, method, path: route, headers }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(s) }));
      });
      req.on('error', reject);
      req.end(method === 'POST' ? '{' : undefined);
    });
  const get = (route: string, headers: Record<string, string> = {}) => send('GET', route, headers);
  const auth = () => ({ authorization: `Bearer ${d.token}` });

  test('the health check reports the versions without the token', async () => {
    const r = await get('/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { daemon: DAEMON_VERSION, sdk: SDK_VERSION, protocol: PROTOCOL });
    assert.equal(versionLine(DAEMON_VERSION), versionLine(SDK_VERSION));
    assert.equal(versionLine(DAEMON_VERSION), versionLine(PROTOCOL));
  });

  test('every other request needs the access token', async () => {
    const none = await get(`/${API_PREFIX}/key`);
    assert.equal(none.status, 401);
    assert.deepEqual(none.body.error.code, 'unauthorized');
    assert.equal(none.body.error.rule, 'missing-token');
    const wrong = await get(`/${API_PREFIX}/key`, { authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.rule, 'wrong-token');
    const unknown = await get(`/${API_PREFIX}/nope`, auth());
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.rule, 'unknown-route');
    const old = await get('/v1/health', auth());
    assert.equal(old.status, 404);
    assert.ok(old.body.error.message.includes(`/${API_PREFIX}/`), old.body.error.message);
  });

  test('a request for another host is refused, the health check too', async () => {
    for (const [route, headers] of [
      ['/health', { host: `evil.example:${d.port}` }],
      [`/${API_PREFIX}/key`, { host: 'evil.example', ...auth() }],
      ['/health', { host: `127.0.0.1:${d.port + 1}` }],
    ] as const) {
      const r = await get(route, headers);
      assert.equal(r.status, 403, `${route} for ${headers.host}`);
      assert.equal(r.body.error.code, 'not_allowed');
      assert.equal(r.body.error.rule, 'foreign-host');
    }
    assert.equal((await get('/health', { host: `localhost:${d.port}` })).status, 200);
  });

  test('every route openapi.yaml documents refuses a request without the token, with a wrong one, or for another host', async () => {
    const routes = documentedRoutes();
    assert.ok(routes.length >= 40, `openapi.yaml documents ${routes.length} routes`);
    const wrongToken = { authorization: `Bearer ${'0'.repeat(d.token.length)}` };
    for (const [method, route] of routes) {
      const what = `${method} ${route}`;
      const foreign = await send(method, route, { host: `evil.example:${d.port}`, ...auth() });
      assert.deepEqual([foreign.status, foreign.body.error.rule], [403, 'foreign-host'], what);
      if (route === '/health') continue;
      const none = await send(method, route);
      assert.deepEqual([none.status, none.body.error.rule], [401, 'missing-token'], what);
      const wrong = await send(method, route, wrongToken);
      assert.deepEqual([wrong.status, wrong.body.error.rule], [401, 'wrong-token'], what);
    }
    assert.equal((await d.node.status()).colony, null, 'the refused requests founded and opened nothing');
    assert.deepEqual((await get(`/${API_PREFIX}/claims`, auth())).body, { claims: [] }, 'and claimed nothing');
    // With the token, each documented route is one the daemon has: what refused the requests was the access check.
    for (const [method, route] of routes) {
      const r = await send(method, route, auth());
      assert.notEqual(r.body?.error?.rule, 'unknown-route', `${method} ${route} is a route`);
    }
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
