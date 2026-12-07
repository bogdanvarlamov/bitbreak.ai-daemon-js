// Daemon tests: config loading, env mapping, the control API, claim holds for external workers,
// and a smoke test of every CLI command.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mock } from '@bitbreak/sdk';
import {
  DaemonClient,
  configFromEnv,
  loadConfigFile,
  mergeConfig,
  startDaemon,
  type RunningDaemon,
} from '../src/index.js';
import { dialAddr, fastOptions, startNode, stopAll, tmpDir, until } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliJs = path.resolve(here, '../dist/cli.js');
const T = { timeout: 90000 };

describe('config', () => {
  test('a config module with a mock worker completes a task', T, async () => {
    const dir = await tmpDir('cfg');
    const file = path.join(dir, 'bitbreak.config.mjs');
    const sdkUrl = import.meta.resolve('@bitbreak/sdk');
    fs.writeFileSync(
      file,
      `import { mock } from ${JSON.stringify(sdkUrl)};
export default () => ({
  node: { dataDir: ${JSON.stringify(path.join(dir, 'data'))}, group: 'cfg', writeAccess: { mode: 'open' }, scanMs: 300,
          network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' }, logger: { info() {}, warn() {}, error() {} } },
  workers: [{ types: ['generic'], handler: mock({ output: 'from config' }) }],
  control: { port: 0 },
});`,
    );
    const d = await startDaemon(await loadConfigFile(file));
    try {
      const r = await d.node.run({ task_id: 'c1', payload: {} }, { timeoutMs: 20000 });
      assert.equal(r.text, 'from config');
    } finally {
      await d.stop();
    }
  });

  test('BITBREAK_* variables map onto options', () => {
    const c = configFromEnv({
      BITBREAK_GROUP: 'team',
      BITBREAK_NETWORK: 'private',
      BITBREAK_ADMINS: 'a,b',
      BITBREAK_LEASE_MS: '1234',
      BITBREAK_INBOX_DIR: './in',
      BITBREAK_TCP_PORT: '5001',
    });
    assert.equal(c.node.group, 'team');
    assert.equal(c.node.network!.mode, 'private');
    assert.equal(c.node.network!.tcpPort, 5001);
    assert.deepEqual(c.node.writeAccess!.admins, ['a', 'b']);
    assert.equal(c.node.leaseMs, 1234);
    assert.equal(c.inboxDir, './in');
    const old = configFromEnv({ POC_GROUP: 'team', POC_PRIVATE: '1', POC_DB_PORT: '5001' });
    assert.deepEqual(old.node, {}, 'POC_* names are not read');
    const merged = mergeConfig({ node: { dataDir: 'x', group: 'file' } }, configFromEnv({ BITBREAK_GROUP: 'env' }));
    assert.equal(merged.node.group, 'env');
    assert.equal(merged.node.dataDir, 'x');
  });
});

describe('control API', { concurrency: false }, () => {
  let d: RunningDaemon;
  let client: DaemonClient;
  before(async () => {
    const dir = await tmpDir('api');
    d = await startDaemon({
      node: fastOptions(dir, { group: 'api' }, 'api'),
      control: { port: 0 },
      workers: [{ types: ['generic'], handler: mock({ output: 'api result' }) }],
    });
    client = new DaemonClient({ dataDir: dir });
  });
  after(async () => {
    await d?.stop();
  });

  test('requests without the token, or with a wrong one, get 401', async () => {
    const none = await fetch(`http://127.0.0.1:${d.port}/v1/identity`);
    assert.equal(none.status, 401);
    const wrong = await fetch(`http://127.0.0.1:${d.port}/v1/identity`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`http://127.0.0.1:${d.port}/v1/health`, { headers: { authorization: `Bearer ${d.token}` } });
    assert.equal(ok.status, 200);
  });

  test('the token file is private to this user', () => {
    const file = path.join(d.dataDir, 'control.token');
    if (process.platform === 'win32') {
      const acl = spawnSync('icacls', [file], { encoding: 'utf8' }).stdout;
      assert.doesNotMatch(acl, /\(I\)/, 'token file still inherits permissions');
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
    await assert.rejects(fetch(`http://${ip}:${d.port}/v1/health`, { signal: AbortSignal.timeout(3000) }));
  });

  test('tasks: post, status, wait, result', async () => {
    const posted = await client.postTask({ task_id: 'a1', payload: {} });
    assert.equal(posted.task_id, 'a1');
    const waited = await client.wait('a1', { timeoutSeconds: 20 });
    assert.equal(waited.status, 'acknowledged');
    const r = await client.result('a1');
    assert.equal(r.text, 'api result');
    assert.equal((await client.task('a1')).status, 'acknowledged');
    assert.ok((await client.tasks()).tasks.some((t: any) => t.task_id === 'a1'));
    await assert.rejects(client.task('nope'), /no task "nope"/);
  });

  test('plans: post, list, get', async () => {
    await client.postPlan({ plan_id: 'pl', waves: [[{ task_id: 'pl-1', payload: {} }]] });
    await client.wait('pl-1', { timeoutSeconds: 20 });
    await until(async () => (await client.plan('pl')).completed, 10000, 'plan completes');
    assert.ok((await client.plans()).plans.some((p: any) => p.plan_id === 'pl'));
  });

  test('identity, items, groups and grants', async () => {
    const id = await client.identity();
    assert.equal(id.peerId, d.node.myId);
    const r = await client.handle({ task_id: 'it1', payload: {} });
    assert.match(r.result, /queued task it1/);
    assert.deepEqual((await client.groups()).groups, []);
    await assert.rejects(
      client.grant(['not-an-identity']),
      /no admin-controlled access list|not a write identity|only an admin/,
    );
  });

  test('manual receipt', async () => {
    await client.postTask({ task_id: 'm1', worker_type: 'nobody', payload: {} });
    await assert.rejects(client.receive('m1', { accept: true }), /nothing to acknowledge/);
  });

  test('external worker: session, claimable, claim, submit text and binary, fail, release', async () => {
    const { session_id } = await client.openSession('test');
    await client.postTask({ task_id: 'x1', worker_type: 'agent', payload: { q: 'hi' }, instructions: 'answer' });
    await client.postTask({ task_id: 'x2', worker_type: 'agent', payload: {} });
    await client.postTask({ task_id: 'x3', worker_type: 'agent', payload: {}, max_attempts: 1 });
    await client.postTask({ task_id: 'x4', worker_type: 'agent', payload: {} });
    const list = await client.claimable(['agent']);
    assert.deepEqual(list.tasks.map((t: any) => t.task_id).sort(), ['x1', 'x2', 'x3', 'x4']);
    assert.equal(list.tasks.find((t: any) => t.task_id === 'x1').instructions, 'answer');

    const c = await client.claim(session_id, 'x1', ['agent']);
    assert.deepEqual(c.task.payload, { q: 'hi' });
    await client.submit(session_id, 'x1', { output: 'agent text' });
    assert.equal((await client.wait('x1', { timeoutSeconds: 20 })).status, 'acknowledged');

    await client.claim(session_id, 'x2', ['agent']);
    const png = Buffer.alloc(40000, 1);
    await client.submit(session_id, 'x2', { output_base64: png.toString('base64'), contentType: 'image/png' });
    await client.wait('x2', { timeoutSeconds: 20 });
    const r2 = await client.result('x2');
    assert.equal(r2.contentType, 'image/png');
    assert.equal(Buffer.from(r2.base64, 'base64').length, 40000);

    await client.claim(session_id, 'x3', ['agent']);
    await client.fail(session_id, 'x3', 'cannot do it');
    assert.equal((await client.task('x3')).status, 'failed');

    await client.claim(session_id, 'x4', ['agent']);
    await client.release(session_id, 'x4');
    assert.equal((await client.task('x4')).status, 'queued');
    assert.equal((await client.task('x4')).attempts, 0);

    await assert.rejects(client.claim('bogus', 'x4', ['agent']), /unknown or expired session/);
    await assert.rejects(client.submit(session_id, 'x4', { output: 'x' }), /no claim on task/);
    await client.closeSession(session_id);
  });
});

describe('claim hold', { concurrency: false }, () => {
  test(
    'a connected session keeps its claim; a disconnected one is reclaimed; the cap stops renewal',
    { timeout: 120000 },
    async () => {
      const dir = await tmpDir('hold');
      const d = await startDaemon({
        node: fastOptions(dir, { group: 'hold', leaseMs: 2000, heartbeatMs: 500 }, 'hold'),
        control: { port: 0 },
        claims: { sessionTtlMs: 1500, maxHoldMsByType: { capped: 3000 } },
      });
      const client = new DaemonClient({ dataDir: dir });
      const other = await startNode('hold-other', {
        group: 'hold',
        leaseMs: 2000,
        network: { bootstrap: [dialAddr(d.node as any)] },
      });
      let pinging: NodeJS.Timeout | null = null;
      try {
        const { session_id } = await client.openSession();
        pinging = setInterval(() => client.ping(session_id).catch(() => {}), 300);
        await client.postTask({ task_id: 'held', worker_type: 'agent', payload: {} });
        await client.postTask({ task_id: 'cap', worker_type: 'capped', payload: {} });
        await until(() => other.task('held') && other.task('cap'), 20000, 'tasks replicate');
        await client.claim(session_id, 'held', ['agent']);
        await client.claim(session_id, 'cap', ['capped']);
        // Register the other worker only once it has seen both claims, or it would claim too.
        await until(
          () => other.task('held')?.status === 'claimed' && other.task('cap')?.status === 'claimed',
          20000,
          'claims replicate',
        );
        other.work({ types: ['agent', 'capped'], handler: mock({ output: 'other took it' }) });

        // The capped claim stops being renewed after 3 s even though the session is alive.
        await until(() => d.node.task('cap')?.status === 'acknowledged', 30000, 'capped claim reclaimed');
        // Well past several leases, the held claim is still ours.
        await new Promise((r) => setTimeout(r, 2000));
        assert.equal(d.node.task('held')!.status, 'claimed');
        assert.equal(d.node.task('held')!.claims.length, 1);

        // Disconnect: renewal stops, the lease expires, and the other worker reclaims.
        clearInterval(pinging);
        pinging = null;
        await until(() => d.node.task('held')?.status === 'acknowledged', 30000, 'disconnected claim reclaimed');
        assert.equal(d.node.task('held')!.worker_id, other.myId);
      } finally {
        if (pinging) clearInterval(pinging);
        await stopAll(other);
        await d.stop();
      }
    },
  );
});

describe('CLI', { concurrency: false }, () => {
  test('every command runs against a test daemon, and --help lists them', T, async () => {
    const dir = await tmpDir('cli');
    const d = await startDaemon({
      node: fastOptions(dir, { group: 'cli' }, 'cli'),
      control: { port: 0 },
      workers: [
        { types: ['generic'], handler: mock({ output: 'cli result' }) },
        {
          types: ['broken'],
          handler: async () => {
            throw new Error('boom');
          },
        },
      ],
    });
    // Async on purpose: the daemon runs in this process, so a blocking spawn would deadlock it.
    const run = (...args: string[]) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(process.execPath, [cliJs, ...args, '--data-dir', dir]);
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        child.on('close', (code) => resolve({ code, out }));
        child.stdin.end(args.includes('-') ? '{"task_id":"stdin-1","payload":{}}' : '');
      });
    try {
      const help = spawnSync(process.execPath, [cliJs, '--help'], { encoding: 'utf8' }).stdout;
      for (const c of [
        'daemon',
        'post',
        'plan',
        'status',
        'wait',
        'results',
        'receive',
        'grant',
        'identity',
        'gen-swarm-key',
        'mcp',
      ])
        assert.match(help, new RegExp(`\\b${c}\\b`));
      const taskFile = path.join(dir, 'task.json');
      fs.writeFileSync(taskFile, JSON.stringify({ task_id: 'cli-1', payload: {} }));
      const planFile = path.join(dir, 'plan.json');
      fs.writeFileSync(planFile, JSON.stringify({ plan_id: 'cli-plan', waves: [[{ task_id: 'cli-2', payload: {} }]] }));
      assert.match((await run('post', taskFile)).out, /cli-1/);
      assert.match((await run('post', '-')).out, /stdin-1/);
      assert.match((await run('plan', planFile)).out, /cli-plan/);
      await until(
        () => d.node.task('cli-1')?.status === 'acknowledged' && d.node.task('cli-2')?.status === 'acknowledged',
        20000,
        'tasks done',
      );
      assert.match((await run('status')).out, /task cli-1 \| acknowledged/);
      assert.match((await run('status', 'cli-1')).out, /"status": "acknowledged"/);
      const listed = JSON.parse((await run('status', '--json')).out);
      assert.ok(listed.tasks.some((t: any) => t.task_id === 'cli-1'));
      assert.ok(listed.plans.some((p: any) => p.plan_id === 'cli-plan'));

      // Exit codes for scripts: 0 accepted, 2 not done yet, 3 will not be done.
      const accepted = await run('wait', 'cli-1', '--timeout', '5');
      assert.equal(accepted.code, 0);
      assert.equal(JSON.parse(accepted.out).status, 'acknowledged');
      fs.writeFileSync(
        path.join(dir, 'idle.json'),
        JSON.stringify({ task_id: 'idle', worker_type: 'nobody', payload: {} }),
      );
      await run('post', path.join(dir, 'idle.json'));
      const pending = await run('wait', 'idle', '--timeout', '1');
      assert.equal(pending.code, 2);
      assert.equal(JSON.parse(pending.out).status, 'queued');
      const notYet = await run('results', 'idle');
      assert.equal(notYet.code, 2);
      assert.match(notYet.out, /task status: queued/);
      fs.writeFileSync(
        path.join(dir, 'broken.json'),
        JSON.stringify({ task_id: 'broken', worker_type: 'broken', payload: {}, max_attempts: 1 }),
      );
      await run('post', path.join(dir, 'broken.json'));
      const gaveUp = await run('wait', 'broken', '--timeout', '20');
      assert.equal(gaveUp.code, 3);
      assert.equal(JSON.parse(gaveUp.out).status, 'failed');
      assert.equal((await run('results', 'broken')).code, 3);
      assert.equal((await run('wait', 'nope', '--timeout', '1')).code, 1);
      assert.match((await run('results', 'cli-1')).out, /cli result/);
      const outFile = path.join(dir, 'out.txt');
      await run('results', 'cli-1', '--out', outFile);
      assert.equal(fs.readFileSync(outFile, 'utf8'), 'cli result');
      const rcv = await run('receive', 'cli-1', '--accept');
      assert.equal(rcv.code, 1);
      assert.match(rcv.out, /nothing to acknowledge/);
      assert.match((await run('grant', '02ab')).out, /error/);
      assert.match((await run('identity')).out, new RegExp(d.node.myId));
      assert.match(
        spawnSync(process.execPath, [cliJs, 'gen-swarm-key'], { encoding: 'utf8' }).stdout,
        /^[0-9a-f]{64}\s*$/,
      );
      assert.equal((await run('bogus')).code, 1);
    } finally {
      await d.stop();
    }
    // identity with no daemon running creates the identity and prints it.
    const fresh = await tmpDir('cli-fresh');
    const r = spawnSync(process.execPath, [cliJs, 'identity', '--data-dir', fresh], { encoding: 'utf8' });
    assert.match(r.stdout, /"writeIdentity": "[0-9a-f]{66}"/);
  });
});
