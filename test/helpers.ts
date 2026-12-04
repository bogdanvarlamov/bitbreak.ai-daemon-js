// Test helpers: temporary data dirs, fast node options, and waiting.
// A copy of the SDK repo's test/helpers.ts, using the published @bitbreak/sdk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNode, type BitbreakNode, type NodeOptions, type Logger } from '@bitbreak/sdk';

const ROOT = path.join(os.tmpdir(), 'bitbreak-tests');

export async function tmpDir(name: string) {
  const dir = path.join(ROOT, `${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Collects log lines; prints them when BITBREAK_TEST_LOG=1. */
export function testLogger(label: string): Logger & { lines: string[] } {
  const lines: string[] = [];
  const out = (lvl: string) => (m: string) => {
    lines.push(m);
    if (process.env.BITBREAK_TEST_LOG === '1') console.log(`[${label}] ${lvl} ${m}`);
  };
  return { lines, debug: out('debug'), info: out('info'), warn: out('warn'), error: out('error') };
}

/** Options for a fast local node: private network, no mDNS, free ports, short leases. */
export function fastOptions(dataDir: string, extra: Partial<NodeOptions> = {}, label = 'node'): NodeOptions {
  return {
    group: 'test',
    dataDir,
    leaseMs: 4000,
    heartbeatMs: 1000,
    scanMs: 300,
    syncWaitMs: 5000,
    writeAccess: { mode: 'open' },
    ...extra,
    network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1', ...(extra.network || {}) },
    logger: extra.logger || testLogger(label),
  };
}

/** The node's TCP multiaddr on loopback, for other nodes' bootstrap lists. */
export function dialAddr(node: BitbreakNode) {
  const a = node.identity().addresses.find((x) => x.includes('/tcp/') && !x.includes('/ws'));
  if (!a) throw new Error('node has no TCP address');
  return a;
}

export async function startNode(name: string, extra: Partial<NodeOptions> = {}, dataDir?: string) {
  return createNode(fastOptions(dataDir || (await tmpDir(name)), extra, name));
}

export async function until<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 30000,
  what = 'condition',
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function stopAll(...nodes: Array<BitbreakNode | undefined>) {
  await Promise.all(nodes.filter(Boolean).map((n) => n!.stop().catch(() => {})));
}
