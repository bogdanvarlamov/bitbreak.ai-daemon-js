// The daemon's configuration: BITBREAK_* environment variables, config modules, and which wins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { DEFAULT_DATA_DIR, configFromEnv, loadConfigFile, mergeConfig } from '../src/index.js';
import { tmpDir } from './helpers.js';

const KEY = 'a'.repeat(66);

describe('configuration', () => {
  test('BITBREAK_* variables map onto the config', () => {
    const c = configFromEnv({
      BITBREAK_DATA_DIR: './data',
      BITBREAK_CONTROL_PORT: '5011',
      BITBREAK_TCP_PORT: '5001',
      BITBREAK_WS_PORT: '5002',
      BITBREAK_ADMIT_TCP_PORT: '5004',
      BITBREAK_ADMIT_WS_PORT: '5003',
      BITBREAK_MDNS: '0',
      BITBREAK_BOOTSTRAP: '/ip4/10.0.0.1/tcp/4001/p2p/a, /ip4/10.0.0.2/tcp/4001/p2p/b',
      BITBREAK_TRUST: `${KEY},${'b'.repeat(66)}`,
      BITBREAK_HOLD_MS: '600000',
      BITBREAK_SESSION_TTL_MS: '10000',
      BITBREAK_VERBOSE: '1',
    });
    assert.deepEqual(c, {
      node: {
        dataDir: './data',
        network: {
          tcpPort: 5001,
          wsPort: 5002,
          admitTcpPort: 5004,
          admitWsPort: 5003,
          mdns: false,
          bootstrap: ['/ip4/10.0.0.1/tcp/4001/p2p/a', '/ip4/10.0.0.2/tcp/4001/p2p/b'],
        },
        trust: { members: [KEY, 'b'.repeat(66)] },
      },
      control: { port: 5011 },
      claims: { holdMs: 600000, sessionTtlMs: 10000 },
      verbose: true,
    });
    assert.equal(configFromEnv({ BITBREAK_TRUST: 'members' }).node!.trust, 'members');
    assert.equal(configFromEnv({ BITBREAK_MDNS: 'true' }).node!.network!.mdns, true);
  });

  test('variables that are unset, empty or from earlier versions set nothing', () => {
    assert.deepEqual(configFromEnv({}), {});
    assert.deepEqual(
      configFromEnv({
        BITBREAK_DATA_DIR: '',
        BITBREAK_GROUP: 'team',
        BITBREAK_MAX_HOLD_MS: '1000',
        BITBREAK_INBOX_DIR: './in',
        BITBREAK_JOIN_DIR: './join',
        BITBREAK_TRUST_REQUESTERS: 'any',
        BITBREAK_ENCRYPTION_PASSWORD: 'secret',
        BITBREAK_SWARM_KEY: 'f'.repeat(64),
        BITBREAK_NETWORK_KEY: 'f'.repeat(64),
        BITBREAK_PASSWORD: 'secret',
      }),
      {},
    );
  });

  test('a malformed number or flag is refused, naming the variable', () => {
    assert.throws(() => configFromEnv({ BITBREAK_HOLD_MS: '10m' }), /BITBREAK_HOLD_MS must be a whole number/);
    assert.throws(() => configFromEnv({ BITBREAK_CONTROL_PORT: '-1' }), /BITBREAK_CONTROL_PORT/);
    assert.throws(() => configFromEnv({ BITBREAK_MDNS: 'maybe' }), /BITBREAK_MDNS must be 1 or 0/);
  });

  test('environment variables take precedence over the config module', () => {
    const file = {
      node: { dataDir: './file-data', network: { tcpPort: 4001, bootstrap: ['/ip4/10.0.0.9/tcp/4001'] } },
      control: { port: 4011 },
      claims: { holdMs: 1000, holdMsByType: { translation: 2000 }, sessionTtlMs: 3000 },
      verbose: false,
    };
    const merged = mergeConfig(
      file,
      configFromEnv({
        BITBREAK_DATA_DIR: './env-data',
        BITBREAK_TCP_PORT: '5001',
        BITBREAK_CONTROL_PORT: '0',
        BITBREAK_HOLD_MS: '9000',
        BITBREAK_VERBOSE: '1',
      }),
    );
    assert.equal(merged.node!.dataDir, './env-data');
    assert.deepEqual(merged.node!.network, { tcpPort: 5001, bootstrap: ['/ip4/10.0.0.9/tcp/4001'] });
    assert.deepEqual(merged.control, { port: 0 });
    assert.deepEqual(merged.claims, { holdMs: 9000, holdMsByType: { translation: 2000 }, sessionTtlMs: 3000 });
    assert.equal(merged.verbose, true);
    assert.equal(mergeConfig().node!.dataDir, DEFAULT_DATA_DIR);
    assert.equal(mergeConfig({ node: { dataDir: './file-data' } }).node!.dataDir, './file-data');
  });

  test('a config module exports a config or a function that returns one', async () => {
    const dir = tmpDir('config');
    const workers = path.join(dir, 'workers.config.mjs');
    fs.writeFileSync(
      workers,
      `export default async () => ({
  workers: [{ types: ['translation'], handler: async () => ({ output: 'hola' }), concurrency: 2 }],
  judges: [{ types: ['translation'], accept: () => true }],
  claims: { holdMs: 5000 },
});`,
    );
    const c = await loadConfigFile(workers);
    assert.equal(c.workers![0].concurrency, 2);
    assert.deepEqual(c.workers![0].types, ['translation']);
    assert.equal(typeof c.judges![0].accept, 'function');
    assert.deepEqual(c.claims, { holdMs: 5000 });

    const plain = path.join(dir, 'plain.config.mjs');
    fs.writeFileSync(plain, `export default { control: { port: 0 } };`);
    assert.deepEqual(await loadConfigFile(plain), { control: { port: 0 } });

    const none = path.join(dir, 'none.config.mjs');
    fs.writeFileSync(none, `export const x = 1;`);
    await assert.rejects(loadConfigFile(none), /has no default export/);
    const bad = path.join(dir, 'bad.config.mjs');
    fs.writeFileSync(bad, `export default 42;`);
    await assert.rejects(loadConfigFile(bad), /must export a config object/);
    await assert.rejects(loadConfigFile(path.join(dir, 'missing.mjs')), /config file not found/);
  });
});
