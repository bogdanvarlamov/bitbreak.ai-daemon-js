// Test helpers: temporary directories, quiet loggers, fast loopback daemons, and waiting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from '@bitbreak/sdk';
import type { DaemonConfig } from '../src/index.js';

const ROOT = path.join(os.tmpdir(), 'bitbreak-daemon-tests');

/** A new empty directory under the system's temp dir. */
export function tmpDir(name: string): string {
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

/** The network options of a node on loopback: free ports and no LAN discovery. */
export const LOOPBACK = { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' };

/** A daemon config for tests: loopback networking, a free control port and a quiet logger. */
export function testConfig(dataDir: string, extra: DaemonConfig = {}, label = 'daemon'): DaemonConfig {
  return {
    ...extra,
    node: { network: LOOPBACK, logger: testLogger(label), ...extra.node, dataDir },
    control: { port: 0, ...extra.control },
  };
}

export interface Reply {
  status: number;
  headers: Headers;
  /** The parsed body of a JSON answer. */
  body: any;
  bytes: Buffer;
}

export interface CallOptions {
  json?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
  query?: Record<string, string | number | boolean | undefined>;
}

/** One control API request to a daemon in this process, with its token. `route` follows /v0.2/. */
export async function call(
  d: { port: number; token: string },
  method: string,
  route: string,
  opts: CallOptions = {},
): Promise<Reply> {
  const url = new URL(`http://127.0.0.1:${d.port}/v0.2/${route}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { authorization: `Bearer ${d.token}` };
  let body: Uint8Array | string | undefined;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.json);
  } else if (opts.bytes) {
    headers['content-type'] = opts.contentType ?? 'application/octet-stream';
    body = opts.bytes;
  }
  const res = await fetch(url, { method, headers, body });
  const bytes = Buffer.from(await res.arrayBuffer());
  const json = (res.headers.get('content-type') ?? '').startsWith('application/json');
  return {
    status: res.status,
    headers: res.headers,
    bytes,
    body: json ? JSON.parse(bytes.toString('utf8')) : undefined,
  };
}

/** The body of a request that must succeed. */
export async function ok(p: Promise<Reply>): Promise<any> {
  const r = await p;
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${r.bytes.toString('utf8')}`);
  return r.body;
}

export async function until<T>(
  fn: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  timeoutMs = 30000,
  what = 'condition',
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
