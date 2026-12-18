// Test helpers: temporary directories, quiet loggers, fast loopback daemons, control API requests,
// bringing a member in with a ticket, the built CLI in a process of its own, and waiting.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from '@bitbreak/sdk';
import { API_PREFIX, type DaemonConfig } from '../src/index.js';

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

/** The network options of a node on loopback: free ports, for the admission endpoint too, and no LAN discovery. */
export const LOOPBACK = {
  mdns: false,
  tcpPort: 0,
  wsPort: 0,
  admitTcpPort: 0,
  admitWsPort: 0,
  listenHost: '127.0.0.1',
};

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

/** One control API request to a daemon in this process, with its token. `route` follows /<API_PREFIX>/. */
export async function call(
  d: { port: number; token: string },
  method: string,
  route: string,
  opts: CallOptions = {},
): Promise<Reply> {
  const url = new URL(`http://127.0.0.1:${d.port}/${API_PREFIX}/${route}`);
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

/** Assert that a request is refused with this status, code and, when given, rule. */
export async function refused(p: Promise<Reply>, status: number, code: string, rule?: string) {
  const r = await p;
  assert.equal(r.status, status, r.bytes.toString('utf8'));
  assert.equal(r.body.error.code, code, r.body.error.message);
  if (rule !== undefined) assert.equal(r.body.error.rule, rule, r.body.error.message);
  assert.equal(typeof r.body.error.message, 'string');
}

/** A daemon in this process: its control API and its member key. */
export interface TestDaemon {
  port: number;
  token: string;
  node: { key: string };
}

/** Whether a daemon's member holds a content key: a key.epoch or key.grant entry wraps one for it. */
export async function holdsContentKey(d: TestDaemon): Promise<boolean> {
  const page = await ok(call(d, 'GET', 'entries?kind=key.epoch&kind=key.grant&limit=1000'));
  return page.entries.some((e: any) => Object.hasOwn(e.body.wraps ?? {}, d.node.key));
}

/**
 * `inviter` invites with a ticket that it approves automatically, and `joiner` redeems it and
 * joins, through the control API. Resolves once the inviter sees the join and, in a private colony,
 * the joiner holds a content key to write under. Returns the invitation.
 */
export async function bringIn(inviter: TestDaemon, joiner: TestDaemon, invite: Record<string, unknown> = {}) {
  const { invitation, ticket } = await ok(
    call(inviter, 'POST', 'invitations', { json: { approval: 'auto', ...invite } }),
  );
  const { colony } = await ok(call(joiner, 'POST', 'colony/open', { json: { ticket } }));
  await ok(call(joiner, 'POST', 'join', { json: {} }));
  await until(
    async () => (await ok(call(inviter, 'GET', 'colony'))).members.some((m: any) => m.key === joiner.node.key),
    30000,
    'the inviter to see the joiner join',
  );
  if (colony.private) await until(() => holdsContentKey(joiner), 30000, 'the joiner to hold a content key');
  return invitation as string;
}

/** Assert that only this user can read a file: mode 600, or on Windows an ACL without inherited entries or other users. */
export function assertPrivate(file: string) {
  if (process.platform === 'win32') {
    const acl = spawnSync('icacls', [file], { encoding: 'utf8' }).stdout;
    assert.doesNotMatch(acl, /\(I\)/, `${file} still inherits permissions`);
    assert.doesNotMatch(acl, /Everyone|BUILTIN\\Users/);
  } else {
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
}

/** The built CLI. npm test builds it before it runs the tests. */
export const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/**
 * Start the built CLI on a data dir, in a process of its own. The daemons of a test run in the
 * test's process, so the CLI must never run synchronously: that would block them.
 */
export function spawnCli(dataDir: string, args: string[]): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [CLI, ...args, '--data-dir', dataDir], { windowsHide: true });
}

export interface CliRun {
  /** The exit code; null when the command was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a CLI command to its end, with `input` on its stdin. It is killed after `timeoutMs`. */
export function cli(
  dataDir: string,
  args: string[],
  { input = '', timeoutMs = 60000 }: { input?: string; timeoutMs?: number } = {},
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawnCli(dataDir, args);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/** Run a CLI command with --json that must exit with 0, and parse what it printed. */
export async function cliJson(dataDir: string, args: string[], opts?: { input?: string }): Promise<any> {
  const r = await cli(dataDir, [...args, '--json'], opts);
  assert.equal(r.code, 0, `bitbreak ${args.join(' ')} exited with ${r.code}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/**
 * Run a CLI command with --json that must exit with 1, print nothing to stdout, and print an error
 * answer with this code and, when given, rule to stderr. Returns the error.
 */
export async function cliError(
  dataDir: string,
  args: string[],
  code: string,
  rule?: string,
  opts?: { input?: string },
): Promise<{ code: string; rule: string | null; message: string }> {
  const r = await cli(dataDir, [...args, '--json'], opts);
  const what = `bitbreak ${args.join(' ')}`;
  assert.equal(r.code, 1, `${what} exited with ${r.code}: ${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, '', `${what} printed to stdout`);
  const line = r.stderr.split(/\r?\n/).find((l) => l.startsWith('{"error"'));
  assert.ok(line, `${what} printed no error answer: ${r.stderr}`);
  const { error } = JSON.parse(line);
  assert.equal(error.code, code, `${what}: ${error.message}`);
  if (rule !== undefined) assert.equal(error.rule, rule, `${what}: ${error.message}`);
  assert.equal(typeof error.message, 'string');
  return error;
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
