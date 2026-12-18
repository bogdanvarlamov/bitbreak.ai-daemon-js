// The control API: checks the Host header and the access token, calls the node, and answers with
// JSON, or with raw bytes for blocks and binary results. Every Node API operation has a route under
// /<API_PREFIX>/ (version.ts), and every failure becomes an error answer with the SDK's code and rule
// (errors.ts). Tickets hold a secret: the API reads them from the request or a file, and writes them
// only to the caller or to a file readable by the operator's account, never to a log.
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  PROTOCOL,
  SDK_VERSION,
  type BitbreakNode,
  type EntryFilter,
  type FollowItem,
  type HandlerResult,
  type Hash,
  type Key,
  type Logger,
  type NamedFilter,
  type NeedsView,
  type Result,
  type ResultRecord,
  type TaskQuery,
  type TaskView,
  type Trust,
} from '@bitbreak/sdk';
import { DaemonError, errorAnswer } from './errors.js';
import { writePrivateFile } from './files.js';
import type { Holds } from './holds.js';
import { API_PREFIX, DAEMON_VERSION } from './version.js';

/** The largest request body the API reads: a block or a delivered file. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** The longest a long poll waits. */
export const MAX_WAIT_MS = 120_000;
/** How long a task wait waits when the caller names no time. */
const DEFAULT_TASK_WAIT_MS = 30_000;
/** How often a long poll looks at the node again. */
const POLL_MS = 250;
const DEFAULT_ENTRIES = 100;
const MAX_ENTRIES = 1000;
const TASK_STATES = ['queued', 'claimed', 'delivered', 'failed', 'accepted', 'rejected', 'withdrawn'];

export interface ApiContext {
  node: BitbreakNode;
  /**
   * The node's trust setting: the members whose tasks its handlers take. GET /claimable lists only
   * their tasks too, so that every caller takes the tasks the handlers would.
   */
  trust: Trust;
  /** The claims the daemon holds for callers, and their sessions. */
  holds: Holds;
  logger: Logger;
  /** The access token every request but the health check carries. */
  token: string;
  /** Aborts when the daemon stops, which ends long polls. */
  stopping: AbortSignal;
}

export interface Health {
  daemon: string;
  sdk: string;
  protocol: string;
}

export const health = (): Health => ({ daemon: DAEMON_VERSION, sdk: SDK_VERSION, protocol: PROTOCOL });

/** A request, as routes see it. */
interface Call {
  params: Record<string, string>;
  query: URLSearchParams;
  /** The body as raw bytes. */
  bytes(): Promise<Buffer>;
  /** The body as a JSON object; {} when it is empty. */
  json(): Promise<Record<string, any>>;
  /** The request's content type, without parameters, in lower case. */
  contentType: string;
}

type Answer = { json: unknown } | { bytes: Uint8Array; contentType: string; headers?: Record<string, string> };

interface Route {
  method: string;
  /** Path segments after /v0.3/; `:name` matches any one segment. */
  path: string[];
  handle: (c: Call) => Promise<Answer>;
}

// ---- request parsing ------------------------------------------------------------------------------

const bad = (message: string, rule: string) => new DaemonError('bad_request', message, { rule });

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_BODY_BYTES) {
        reject(bad(`the request body is larger than ${MAX_BODY_BYTES} bytes`, 'body-too-large'));
        req.resume();
      } else chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(body: Buffer): Record<string, any> {
  if (body.length === 0) return {};
  let v: unknown;
  try {
    v = JSON.parse(body.toString('utf8'));
  } catch {
    throw bad('the request body is not valid JSON', 'invalid-json');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw bad('the request body is a JSON object', 'invalid-json');
  return v as Record<string, any>;
}

/** A whole number from the query, at most `max`, or `fallback`. */
function numberParam(q: URLSearchParams, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const v = q.get(name);
  if (v === null || v === '') return fallback;
  if (!/^\d+$/.test(v)) throw bad(`${name} is a whole number`, 'invalid-query');
  return Math.min(Number(v), max);
}

/** A whole number of milliseconds from a body field, or undefined. */
function msField(body: Record<string, any>, name: string): number | undefined {
  const v = body[name];
  if (v === undefined || v === null) return undefined;
  if (!Number.isSafeInteger(v) || v < 0) throw bad(`${name} is a whole number of milliseconds`, 'invalid-body');
  return v;
}

/** A query parameter's values, repeated or comma-separated. */
function listParam(q: URLSearchParams, name: string): string[] {
  return q
    .getAll(name)
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** One value, a list of values, or undefined, as the SDK's filters take them. */
function oneOrMany(q: URLSearchParams, name: string): string | string[] | undefined {
  const values = listParam(q, name);
  return values.length === 0 ? undefined : values.length === 1 ? values[0] : values;
}

function optionalString(body: Record<string, any>, name: string): string | undefined {
  const v = body[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw bad(`${name} is text`, 'invalid-body');
  return v;
}

function optionalInt(body: Record<string, any>, name: string): number | undefined {
  const v = body[name];
  if (v === undefined || v === null) return undefined;
  if (!Number.isSafeInteger(v)) throw bad(`${name} is a whole number`, 'invalid-body');
  return v;
}

function optionalStrings(body: Record<string, any>, name: string): string[] | undefined {
  const v = body[name];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string'))
    throw bad(`${name} is a list of text`, 'invalid-body');
  return v;
}

/** A ticket file's path: absolute, so it doesn't depend on the daemon's working directory. */
function ticketPath(v: unknown): string {
  if (typeof v !== 'string' || !path.isAbsolute(v)) throw bad('ticketFile is an absolute path', 'invalid-ticket-file');
  return v;
}

/** Refuse a ticket file the daemon can't write, before the invitation is written. */
function checkTicketDir(file: string) {
  let dir: fs.Stats;
  try {
    dir = fs.statSync(path.dirname(file));
  } catch {
    throw bad(`the directory of ${file} doesn't exist`, 'invalid-ticket-file');
  }
  if (!dir.isDirectory()) throw bad(`${path.dirname(file)} isn't a directory`, 'invalid-ticket-file');
}

/** Whether a node with this trust setting takes the tasks `poster` posts, as the SDK's worker runtime decides. */
const trusts = (trust: Trust, poster: Key) => trust === 'members' || trust.members.includes(poster);

/** A media type that is safe to send as a Content-Type header. */
function safeContentType(ct: string): string {
  return /^[\w.+-]+\/[\w.+-]+(\s*;[ -~]*)?$/.test(ct) ? ct : 'application/octet-stream';
}

// ---- views the routes add ------------------------------------------------------------------------

/** A result as JSON: the result route's answer for text output, and each input in a claim's answer. */
export interface ResultJson {
  task: Hash;
  label: string;
  delivery: Hash;
  /** The result record's CID. */
  result: string;
  contentType: string;
  /** The output's size. */
  bytes: number;
  /** The output as text, or null for binary output, whose bytes the result route sends raw. */
  text: string | null;
  record: ResultRecord;
}

/** A result as JSON: its text, or null for binary output, which the result route sends as raw bytes. */
export function resultJson(r: Result): ResultJson {
  return {
    task: r.task,
    label: r.label,
    delivery: r.delivery,
    result: r.result,
    contentType: r.contentType,
    bytes: r.bytes.length,
    text: r.text,
    record: r.record,
  };
}

/**
 * The keys of the items in a Needs You view. A task's key counts its claims that ended, so a task
 * that comes back after a failure, a release or a send-back counts as new, as in the follow feed.
 */
function needsKeys(v: NeedsView): string[] {
  return [
    ...v.tasks.map((t) => `${t.id}#${t.claims.filter((c) => c.ended !== null).length}`),
    ...v.verdicts.map((x) => x.delivery.id),
    ...v.signatures.map((s) => s.id),
    ...(v.admission ? [v.admission.hash] : []),
    ...v.admissions.map((a) => `request:${a.id}`),
  ].sort();
}

const encodeNeedsCursor = (keys: string[]) => Buffer.from(JSON.stringify(keys), 'utf8').toString('base64url');

function decodeNeedsCursor(cursor: string): Set<string> {
  try {
    const keys = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(keys) && keys.every((k) => typeof k === 'string')) return new Set(keys);
  } catch {
    // Reported below.
  }
  throw bad("the cursor isn't one GET /needs gave", 'invalid-cursor');
}

// ---- routes ---------------------------------------------------------------------------------------

function routes(ctx: ApiContext): Route[] {
  const { node, trust, holds, stopping } = ctx;
  const json = (v: unknown): Answer => ({ json: v });
  const entry = async (p: Promise<string>): Promise<Answer> => json({ entry: await p });

  /** Wait `ms`, or less when the daemon stops. */
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopping.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        stopping.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stopping.addEventListener('abort', done, { once: true });
    });

  const mustTask = async (ref: string): Promise<TaskView> => {
    const t = await node.task(ref);
    if (!t)
      throw new DaemonError('not_found', `${JSON.stringify(ref)} is not a task in this colony`, {
        rule: 'unknown-task',
      });
    return t;
  };

  /**
   * The accepted results of a task's inputs, as JSON, by the id of the accepted task each input's
   * replacements end in, as handlers get them.
   */
  const inputsOf = async (t: TaskView) => {
    const out: Record<string, ResultJson> = {};
    for (const input of t.inputs) {
      let id = input;
      for (let v = await node.task(id); v?.replacedBy; v = await node.task(id)) id = v.replacedBy;
      out[id] = resultJson(await node.result(id));
    }
    return out;
  };

  /** Follow from a cursor without waiting, up to `limit` items. */
  const drain = async (cursor: string | undefined, filter: EntryFilter | undefined, limit: number) => {
    const items: FollowItem[] = [];
    if (limit <= 0) return items;
    for await (const item of node.follow({ cursor, filter, wait: false })) {
      items.push(item);
      if (items.length >= limit) break;
    }
    return items;
  };

  /** The first item the cursor doesn't hold, waiting up to `ms` for it. */
  const firstNew = async (cursor: string | undefined, filter: EntryFilter | undefined, ms: number) => {
    const ac = new AbortController();
    const stop = () => ac.abort();
    const timer = setTimeout(stop, ms);
    stopping.addEventListener('abort', stop, { once: true });
    try {
      for await (const item of node.follow({ cursor, filter, wait: true, signal: ac.signal })) return item;
      return null;
    } finally {
      clearTimeout(timer);
      stopping.removeEventListener('abort', stop);
    }
  };

  const entryFilter = (q: URLSearchParams): EntryFilter | undefined => {
    const f: EntryFilter = {};
    const named = q.get('named');
    if (named) f.named = named as NamedFilter;
    for (const k of ['kind', 'signer', 'to', 'workerType', 'ref'] as const) {
      const v = oneOrMany(q, k);
      if (v !== undefined) f[k] = v;
    }
    return Object.keys(f).length ? f : undefined;
  };

  return [
    // ---- the member and the colony ----
    { method: 'GET', path: ['key'], handle: async () => json({ key: node.key }) },
    { method: 'GET', path: ['status'], handle: async () => json(await node.status()) },
    { method: 'GET', path: ['ontology'], handle: async () => json(node.ontology()) },
    {
      method: 'POST',
      path: ['colony', 'found'],
      handle: async (c) => {
        const b = await c.json();
        return json({ colony: await node.found({ name: b.name, private: b.private }) });
      },
    },
    {
      method: 'POST',
      path: ['colony', 'open'],
      handle: async (c) => {
        const b = await c.json();
        if ((b.ticket === undefined) === (b.ticketFile === undefined))
          throw bad('give the ticket, or the path of a ticket file', 'ticket-required');
        let ticket = optionalString(b, 'ticket');
        if (b.ticketFile !== undefined) {
          const file = ticketPath(b.ticketFile);
          try {
            ticket = fs.readFileSync(file, 'utf8');
          } catch (err: any) {
            throw bad(`can't read the ticket file ${file}: ${err.code ?? err.message}`, 'invalid-ticket-file');
          }
        }
        // A request waits at most MAX_WAIT_MS for the approval, so that it ends before an HTTP
        // client gives up on it; the caller asks again while the request is pending.
        const approvalTimeoutMs = Math.min(msField(b, 'approvalTimeoutMs') ?? MAX_WAIT_MS, MAX_WAIT_MS);
        const colony = await node.open(ticket!, {
          name: optionalString(b, 'name'),
          approvalTimeoutMs,
          timeoutMs: msField(b, 'timeoutMs'),
        });
        return json({ colony });
      },
    },
    { method: 'GET', path: ['colony'], handle: async () => json(await node.colony()) },

    // ---- membership ----
    {
      method: 'POST',
      path: ['invitations'],
      handle: async (c) => {
        const b = await c.json();
        const file = b.ticketFile === undefined ? undefined : ticketPath(b.ticketFile);
        if (file) checkTicketDir(file);
        const { invitation, ticket } = await node.invite({
          role: optionalString(b, 'role'),
          uses: optionalInt(b, 'uses'),
          expiresInMs: msField(b, 'expiresInMs'),
          untilInMs: msField(b, 'untilInMs'),
          approval: optionalString(b, 'approval') as 'auto' | 'manual' | undefined,
          publicAddrs: optionalStrings(b, 'publicAddrs'),
          publicAdmitAddrs: optionalStrings(b, 'publicAdmitAddrs'),
        });
        if (!file) return json({ invitation, ticket });
        writePrivateFile(file, `${ticket}\n`);
        return json({ invitation, ticketFile: file });
      },
    },
    {
      method: 'POST',
      path: ['invitations', ':invitation', 'revoke'],
      handle: async (c) => entry(node.uninvite(c.params.invitation)),
    },
    { method: 'GET', path: ['admissions'], handle: async () => json({ admissions: node.admissions() }) },
    {
      method: 'POST',
      path: ['admissions', ':request', 'admit'],
      handle: async (c) => entry(node.admit(c.params.request)),
    },
    {
      method: 'POST',
      path: ['admissions', ':request', 'refuse'],
      handle: async (c) => {
        node.refuse(c.params.request);
        return json({ request: c.params.request });
      },
    },
    {
      method: 'POST',
      path: ['members', ':key', 'remove'],
      handle: async (c) => entry(node.remove(c.params.key, { reason: optionalString(await c.json(), 'reason') })),
    },
    {
      method: 'POST',
      path: ['join'],
      handle: async (c) => entry(node.join({ name: optionalString(await c.json(), 'name') })),
    },
    { method: 'POST', path: ['leave'], handle: async () => entry(node.leave()) },

    // ---- documents ----
    {
      method: 'GET',
      path: ['documents'],
      handle: async (c) => {
        const kind = c.query.get('kind');
        const { documents } = await node.colony();
        return json({ documents: kind ? documents.filter((d) => d.kind === kind) : documents });
      },
    },
    {
      method: 'GET',
      path: ['documents', ':version'],
      handle: async (c) => {
        const { documents } = await node.colony();
        const v = documents.flatMap((d) => d.versions).find((x) => x.id === c.params.version);
        if (!v)
          throw new DaemonError('not_found', `${c.params.version} is not a document version in this colony`, {
            rule: 'unknown-version',
          });
        return json(v);
      },
    },
    {
      method: 'POST',
      path: ['documents'],
      handle: async (c) => {
        const b = await c.json();
        return json({
          version: await node.propose({ kind: b.kind, text: b.text, replaces: b.replaces, reason: b.reason }),
        });
      },
    },
    {
      method: 'POST',
      path: ['documents', ':version', 'sign'],
      handle: async (c) => entry(node.sign(c.params.version)),
    },
    {
      method: 'POST',
      path: ['documents', ':version', 'decline'],
      handle: async (c) => entry(node.decline(c.params.version, (await c.json()).reason)),
    },

    // ---- tasks ----
    { method: 'POST', path: ['tasks'], handle: async (c) => json({ task: await node.post((await c.json()) as any) }) },
    {
      method: 'GET',
      path: ['tasks'],
      handle: async (c) => {
        const q: TaskQuery = {};
        const states = listParam(c.query, 'state');
        if (states.length) q.state = states as TaskQuery['state'];
        for (const k of ['poster', 'workerType', 'to', 'plan'] as const) {
          const v = c.query.get(k);
          if (v) q[k] = v;
        }
        return json({ tasks: await node.tasks(q) });
      },
    },
    { method: 'GET', path: ['tasks', ':task'], handle: async (c) => json(await mustTask(c.params.task)) },
    {
      method: 'GET',
      path: ['tasks', ':task', 'wait'],
      handle: async (c) => {
        const from = c.query.get('from') || undefined;
        if (from !== undefined && !TASK_STATES.includes(from))
          throw bad(`from is a task state: ${TASK_STATES.join(', ')}`, 'invalid-query');
        const deadline = Date.now() + numberParam(c.query, 'timeoutMs', DEFAULT_TASK_WAIT_MS, MAX_WAIT_MS);
        for (;;) {
          const t = await mustTask(c.params.task);
          const moved = t.settled || t.stuck || (from !== undefined && t.state !== from);
          if (moved || Date.now() >= deadline || stopping.aborted) return json(t);
          await sleep(Math.min(POLL_MS, deadline - Date.now()));
        }
      },
    },
    {
      method: 'GET',
      path: ['tasks', ':task', 'result'],
      handle: async (c) => {
        const r = await node.result(c.params.task, {
          delivery: c.query.get('delivery') || undefined,
          timeoutMs: numberParam(c.query, 'timeoutMs', 15_000),
        });
        if (r.text !== null) return json(resultJson(r));
        return {
          bytes: r.bytes,
          contentType: safeContentType(r.contentType),
          headers: { 'x-bitbreak-task': r.task, 'x-bitbreak-delivery': r.delivery, 'x-bitbreak-result': r.result },
        };
      },
    },
    {
      method: 'POST',
      path: ['tasks', ':task', 'withdraw'],
      handle: async (c) => entry(node.withdraw(c.params.task, optionalString(await c.json(), 'reason'))),
    },
    {
      method: 'GET',
      path: ['claimable'],
      handle: async (c) => {
        const types = listParam(c.query, 'types');
        const tasks = await node.claimable(types.length ? types : undefined);
        // Only the tasks the node's handlers would take, by its trust setting: one setting for every caller.
        return json({ tasks: tasks.filter((t) => trusts(trust, t.poster)) });
      },
    },

    // ---- sessions, claims and verdicts ----
    { method: 'POST', path: ['sessions'], handle: async () => json(holds.openSession()) },
    { method: 'POST', path: ['sessions', ':id', 'ping'], handle: async (c) => json(holds.ping(c.params.id)) },
    { method: 'DELETE', path: ['sessions', ':id'], handle: async (c) => json(holds.endSession(c.params.id)) },
    { method: 'GET', path: ['claims'], handle: async () => json({ claims: holds.list() }) },
    {
      method: 'POST',
      path: ['claims'],
      handle: async (c) => {
        const b = await c.json();
        const session = optionalString(b, 'session') ?? null;
        if (session !== null) holds.ping(session);
        const leaseMs = msField(b, 'leaseMs');
        const claim = await node.claim(b.task, { leaseMs });
        const task = await mustTask(b.task);
        const held = holds.hold({ claim, task: task.id, workerType: task.workerType, leaseMs, session });
        let inputs: Awaited<ReturnType<typeof inputsOf>>;
        try {
          inputs = await inputsOf(task);
        } catch (err) {
          // Without its inputs the caller can't do the task: give it back without using the attempt.
          holds.drop(claim);
          await node.release(claim).catch(() => {});
          throw err;
        }
        return json({ claim, task, inputs, held: holds.get(claim) ?? held });
      },
    },
    {
      method: 'POST',
      path: ['claims', ':claim', 'renew'],
      handle: async (c) => {
        const leaseMs = msField(await c.json(), 'leaseMs');
        const renewal = await node.renew(c.params.claim, { leaseMs });
        holds.renewed(c.params.claim, leaseMs);
        return json({ entry: renewal });
      },
    },
    {
      method: 'POST',
      path: ['claims', ':claim', 'deliver'],
      handle: async (c) => {
        let output: HandlerResult;
        if (c.contentType === 'application/json') {
          const b = await c.json();
          output = {
            output: b.text,
            contentType: b.contentType,
            model: b.model,
            meta: b.meta,
            finishReason: b.finishReason,
            usage: b.usage,
          };
        } else {
          output = {
            output: new Uint8Array(await c.bytes()),
            contentType: c.contentType || 'application/octet-stream',
          };
        }
        const delivery = await node.deliver(c.params.claim, output);
        holds.drop(c.params.claim);
        return json({ delivery });
      },
    },
    {
      method: 'POST',
      path: ['claims', ':claim', 'fail'],
      handle: async (c) => {
        const failure = await node.fail(c.params.claim, (await c.json()).reason);
        holds.drop(c.params.claim);
        return json({ entry: failure });
      },
    },
    {
      method: 'POST',
      path: ['claims', ':claim', 'release'],
      handle: async (c) => {
        const release = await node.release(c.params.claim);
        holds.drop(c.params.claim);
        return json({ entry: release });
      },
    },
    {
      method: 'POST',
      path: ['deliveries', ':delivery', 'judge'],
      handle: async (c) => {
        const b = await c.json();
        return entry(
          node.judge(c.params.delivery, { verdict: b.verdict, note: b.note, timeoutMs: msField(b, 'timeoutMs') }),
        );
      },
    },

    // ---- plans, records and blocks ----
    { method: 'GET', path: ['plans'], handle: async () => json({ plans: await node.plans() }) },
    {
      method: 'POST',
      path: ['plans'],
      handle: async (c) => {
        const b = await c.json();
        return json(await node.postPlan({ name: b.name, tasks: b.tasks }));
      },
    },
    {
      method: 'POST',
      path: ['plans', ':name', 'tasks'],
      handle: async (c) => json({ task: await node.addToPlan(c.params.name, (await c.json()) as any) }),
    },
    { method: 'POST', path: ['plans', ':name', 'close'], handle: async (c) => entry(node.closePlan(c.params.name)) },
    {
      method: 'POST',
      path: ['records'],
      handle: async (c) => {
        const b = await c.json();
        return entry(node.record(b.kind, b.content ?? {}, { to: b.to, refs: b.refs }));
      },
    },
    {
      method: 'POST',
      path: ['blocks'],
      handle: async (c) => {
        const bytes = new Uint8Array(await c.bytes());
        return json({ cid: await node.putBlock(bytes), bytes: bytes.length });
      },
    },
    {
      method: 'GET',
      path: ['blocks', ':cid'],
      handle: async (c) => ({
        bytes: await node.getBlock(c.params.cid, { timeoutMs: numberParam(c.query, 'timeoutMs', 15_000) }),
        contentType: 'application/octet-stream',
      }),
    },

    // ---- what needs a member, following and invalid entries ----
    {
      method: 'GET',
      path: ['needs'],
      handle: async (c) => {
        const key = c.query.get('key') || undefined;
        const cursor = c.query.get('cursor');
        const wait = numberParam(c.query, 'wait', 0, MAX_WAIT_MS);
        let view = await node.needs(key);
        if (wait > 0) {
          const seen = cursor ? decodeNeedsCursor(cursor) : new Set(needsKeys(view));
          const deadline = Date.now() + wait;
          while (!needsKeys(view).some((k) => !seen.has(k)) && Date.now() < deadline && !stopping.aborted) {
            await sleep(Math.min(POLL_MS, deadline - Date.now()));
            view = await node.needs(key);
          }
        }
        return json({ ...view, cursor: encodeNeedsCursor(needsKeys(view)) });
      },
    },
    {
      method: 'GET',
      path: ['entries'],
      handle: async (c) => {
        const filter = entryFilter(c.query);
        const cursor = c.query.get('cursor') || undefined;
        const wait = numberParam(c.query, 'wait', 0, MAX_WAIT_MS);
        const limit = numberParam(c.query, 'limit', DEFAULT_ENTRIES, MAX_ENTRIES);
        if (limit < 1) throw bad('limit is 1 or more', 'invalid-query');
        let items = await drain(cursor, filter, limit);
        if (items.length === 0 && wait > 0) {
          const first = await firstNew(cursor, filter, wait);
          if (first) items = [first, ...(await drain(first.cursor, filter, limit - 1))];
        }
        return json({ entries: items.map((i) => i.entry), cursor: items.at(-1)?.cursor ?? cursor ?? '' });
      },
    },
    { method: 'GET', path: ['invalid'], handle: async () => json({ invalid: await node.invalid() }) },
  ];
}

// ---- access and answers ---------------------------------------------------------------------------

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  // No keep-alive. The API is local and low-traffic, and idle kept-alive sockets made Node 26's
  // fetch throw an uncaught "socket idle timeout" in clients when it closed them.
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    connection: 'close',
  });
  res.end(s);
}

function sendBytes(res: http.ServerResponse, bytes: Uint8Array, contentType: string, headers: Record<string, string>) {
  res.writeHead(200, { ...headers, 'content-type': contentType, 'content-length': bytes.length, connection: 'close' });
  res.end(bytes);
}

/**
 * Refuse a request whose Host header isn't 127.0.0.1 or localhost with the API's port. A browser
 * page whose name an attacker points at 127.0.0.1 sends its own name, so this blocks DNS rebinding.
 */
function checkHost(req: http.IncomingMessage) {
  const host = (req.headers.host ?? '').toLowerCase();
  const port = req.socket.localPort;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
    throw new DaemonError('not_allowed', `the control API answers only requests for 127.0.0.1:${port}`, {
      rule: 'foreign-host',
    });
}

function checkToken(req: http.IncomingMessage, token: string) {
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer '))
    throw new DaemonError('unauthorized', 'the request needs Authorization: Bearer <token>, from control.token', {
      rule: 'missing-token',
    });
  const given = Buffer.from(auth.slice(7));
  const want = Buffer.from(token);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want))
    throw new DaemonError('unauthorized', "the token isn't this daemon's: read it again from control.token", {
      rule: 'wrong-token',
    });
}

/** A path segment, decoded. A task named `<poster key>/<label>` arrives with its slash as %2F. */
function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw bad(`the path segment "${s}" isn't valid percent-encoding`, 'invalid-path');
  }
}

function match(route: Route, method: string, parts: string[]): Record<string, string> | null {
  if (route.method !== method || route.path.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = route.path[i];
    if (p.startsWith(':')) params[p.slice(1)] = parts[i];
    else if (p !== parts[i]) return null;
  }
  return params;
}

/** The request handler of the control API. */
export function controlApi(ctx: ApiContext) {
  const table = routes(ctx);
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      checkHost(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, health());
      checkToken(req, ctx.token);
      const [prefix, ...parts] = url.pathname.split('/').filter(Boolean).map(decodeSegment);
      if (prefix !== API_PREFIX)
        throw new DaemonError('not_found', `this daemon's routes are under /${API_PREFIX}/`, {
          rule: 'unknown-route',
        });
      const method = req.method ?? 'GET';
      let found: { route: Route; params: Record<string, string> } | null = null;
      for (const route of table) {
        const params = match(route, method, parts);
        if (params) {
          found = { route, params };
          break;
        }
      }
      if (!found) throw new DaemonError('not_found', `no route ${method} ${url.pathname}`, { rule: 'unknown-route' });
      let body: Promise<Buffer> | null = null;
      const bytes = () => (body ??= readBody(req));
      const answer = await found.route.handle({
        params: found.params,
        query: url.searchParams,
        bytes,
        json: async () => parseJson(await bytes()),
        contentType: (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase(),
      });
      if ('json' in answer) sendJson(res, 200, answer.json);
      else sendBytes(res, answer.bytes, answer.contentType, answer.headers ?? {});
    } catch (err) {
      const { status, body } = errorAnswer(err);
      if (status === 500) ctx.logger.error(`control API: ${(err as any)?.stack ?? String(err)}`);
      if (!res.headersSent) sendJson(res, status, body);
      else res.destroy();
    }
  };
}
