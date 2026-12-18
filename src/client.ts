// The Daemon Client: a typed client of the control API, with one method per route, for the CLI, the
// MCP server and any JavaScript program on the operator's machine. It finds the daemon from its data
// dir, through the port in control.json and the token in control.token. Before its first request it
// checks that the daemon is of its own version line (7.2), and a request the daemon refuses raises a
// DaemonClientError with the control API's code and rule (7.3). Methods answer with the route's
// answer, as openapi.yaml describes it.
import fs from 'node:fs';
import path from 'node:path';
import {
  versionLine,
  type AdmissionRequestView,
  type BitbreakErrorCode,
  type ColonyView,
  type DocumentView,
  type EntryFilter,
  type EntryView,
  type Hash,
  type InvalidEntry,
  type JudgeOptions,
  type Key,
  type NamedFilter,
  type NeedsView,
  type NodeStatus,
  type OntologyView,
  type PlanView,
  type PostedPlan,
  type ProposeOptions,
  type RecordOptions,
  type TaskQuery,
  type TaskSpec,
  type TaskStateName,
  type TaskView,
  type VersionView,
} from '@bitbreak/sdk';
import type { Health, ResultJson } from './api.js';
import { DEFAULT_DATA_DIR } from './config.js';
import { CONTROL_FILE, TOKEN_FILE } from './daemon.js';
import type { DaemonErrorCode, INTERNAL } from './errors.js';
import type { HeldClaim, Session } from './holds.js';
import { API_PREFIX, DAEMON_VERSION } from './version.js';

/** This client's version line, which the daemon's must equal. */
const LINE = versionLine(DAEMON_VERSION);

/** The codes a DaemonClientError carries: the control API's, and the client's own two. */
export type ClientErrorCode =
  | BitbreakErrorCode
  | DaemonErrorCode
  | typeof INTERNAL
  /** No daemon runs on the data dir, or it can't be reached. */
  | 'no_daemon'
  /** The daemon is of another version line. */
  | 'version_mismatch';

export class DaemonClientError extends Error {
  readonly code: ClientErrorCode;
  /** The rule that refused the request, when there is one. */
  readonly rule: string | null;
  /** The HTTP status of the daemon's error answer; null when the client failed before it had one. */
  readonly status: number | null;

  constructor(
    code: ClientErrorCode,
    message: string,
    opts: { rule?: string | null; status?: number | null; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'DaemonClientError';
    this.code = code;
    this.rule = opts.rule ?? null;
    this.status = opts.status ?? null;
  }
}

export interface DaemonClientOptions {
  /** The daemon's data dir. Defaults to BITBREAK_DATA_DIR, then ./bitbreak-data. */
  dataDir?: string;
}

/** The answer of a route that appends one entry: its hash. */
export interface EntryAnswer {
  entry: Hash;
}

export interface FoundRequest {
  name: string;
  /**
   * Members only may connect to the colony's nodes, and the bodies of its entries and its blocks are
   * sealed with content keys. Defaults to false: a public colony, which anyone can connect to and read.
   */
  private?: boolean;
}

export interface FoundAnswer {
  colony: ColonyView;
}

export interface OpenRequest {
  /** The ticket, or */
  ticket?: string;
  /** the file that holds it. A relative path is resolved against this process's directory. */
  ticketFile?: string;
  /** How this member shows to the inviter while it waits for approval. */
  name?: string;
  /**
   * How long to wait for the inviter to approve the admission, at most MAX_WAIT_MS (120000), which is
   * the default. Still pending then: `wrong_state` (`admission-pending`); calling open() again goes on
   * waiting.
   */
  approvalTimeoutMs?: number;
  /** How long to wait for the colony's nodes once admitted. Defaults to 30000. */
  timeoutMs?: number;
}

export interface InviteRequest {
  /** A role the charter defines, which the members admitted with the ticket hold. */
  role?: string;
  /** How many keys the ticket admits. Defaults to 1. */
  uses?: number;
  /** How long the ticket can be redeemed, by the inviter's clock. Defaults to 24 h. */
  expiresInMs?: number;
  /** How long the membership lasts; the inviter's node removes the member after it. Defaults to no end. */
  untilInMs?: number;
  /** `auto` admits every valid request at once; `manual` waits for admit(). Defaults to `manual`. */
  approval?: 'auto' | 'manual';
  /** Addresses where other nodes reach this node, such as a tunnel's. */
  publicAddrs?: string[];
  /** Addresses where ticket holders reach this node's admission endpoint. */
  publicAdmitAddrs?: string[];
  /**
   * Have the daemon write the ticket to this file, readable only by the operator's account, and
   * answer with its path instead. A relative path is resolved against this process's directory.
   */
  ticketFile?: string;
}

export interface InviteAnswer {
  invitation: Hash;
  /** The ticket to pass to the person invited, when no ticket file was named. It holds a secret. */
  ticket?: string;
  /** The ticket file's absolute path. */
  ticketFile?: string;
}

/** A claim's answer: the claim, its task, the accepted results of the task's inputs, and the held claim. */
export interface Claimed {
  claim: Hash;
  task: TaskView;
  /** By the id of the accepted task each input's replacements end in. A binary result's bytes come from result(). */
  inputs: Record<Hash, ResultJson>;
  held: HeldClaim;
}

/** A binary result: its raw bytes, and the ids the result route sends as headers. */
export interface RawResult {
  task: Hash;
  delivery: Hash;
  /** The result record's CID. */
  result: string;
  contentType: string;
  /** Null: the output isn't text. */
  text: null;
  data: Uint8Array;
}

/** Text to deliver, and what the result record notes about it. */
export interface TextOutput {
  text: string;
  /** Defaults to text/plain. */
  contentType?: string;
  model?: string;
  /** `length` makes the checks fail the result as cut off. */
  finishReason?: string | null;
  usage?: unknown;
  meta?: Record<string, unknown>;
}

/** A file to deliver: its bytes, and its content type, which becomes the result's. */
export interface FileOutput {
  data: Uint8Array;
  /** Defaults to application/octet-stream. */
  contentType?: string;
}

export interface NeedsPage extends NeedsView {
  /** Holds these items: pass it to needs() with `wait` to wait for something new. */
  cursor: string;
}

export interface FollowPage {
  /** In log order. */
  entries: EntryView[];
  /** The cursor to pass next. */
  cursor: string;
}

export interface StoredBlock {
  cid: string;
  bytes: number;
}

/** The data dir a client uses: the one given, else BITBREAK_DATA_DIR, else ./bitbreak-data, as an absolute path. */
export function resolveDataDir(dataDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(dataDir || env.BITBREAK_DATA_DIR?.trim() || DEFAULT_DATA_DIR);
}

type Query = Record<string, string | number | string[] | undefined>;

interface Send {
  query?: Query;
  json?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
}

interface Connection {
  port: number;
  token: string;
  health: Health;
}

const segment = (s: string) => encodeURIComponent(s);
const many = (v: string | string[] | undefined) => (v === undefined ? undefined : typeof v === 'string' ? [v] : v);
const mediaType = (ct: string) => ct.split(';')[0].trim().toLowerCase();
/** A path as the operator would type it in a command. */
const quoted = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

export class DaemonClient {
  /** The daemon's data dir, as an absolute path. */
  readonly dataDir: string;
  private connection: Promise<Connection> | null = null;

  constructor(opts: DaemonClientOptions = {}) {
    this.dataDir = resolveDataDir(opts.dataDir);
  }

  /**
   * Find the daemon and check that its version line equals this client's. Every other method but
   * health() does this before its first request; a failure is tried again on the next call. Fails
   * with `no_daemon` or `version_mismatch`. Resolves with the daemon's versions.
   */
  async connect(): Promise<Health> {
    return (await this.connected()).health;
  }

  // ---- the member and the colony ----------------------------------------------------------------

  /** GET /health: the daemon, SDK and protocol versions, without the token or the version check. */
  health(): Promise<Health> {
    return this.fetchHealth(this.port());
  }

  /** GET /v0.4/key: the member key. */
  key(): Promise<{ key: Key }> {
    return this.json('GET', 'key');
  }

  /** GET /v0.4/status */
  status(): Promise<NodeStatus> {
    return this.json('GET', 'status');
  }

  /** GET /v0.4/ontology */
  ontology(): Promise<OntologyView> {
    return this.json('GET', 'ontology');
  }

  /** POST /v0.4/colony/found */
  found(o: FoundRequest): Promise<FoundAnswer> {
    return this.json('POST', 'colony/found', { json: o });
  }

  /** POST /v0.4/colony/open: redeem a ticket, or a ticket file, and open its colony. */
  open(o: OpenRequest): Promise<{ colony: ColonyView }> {
    return this.json('POST', 'colony/open', { json: { ...o, ticketFile: absolute(o.ticketFile) } });
  }

  /** GET /v0.4/colony */
  colony(): Promise<ColonyView> {
    return this.json('GET', 'colony');
  }

  // ---- membership -------------------------------------------------------------------------------

  /** POST /v0.4/invitations: write an invitation, and answer with its ticket or the ticket file's path. */
  invite(o: InviteRequest = {}): Promise<InviteAnswer> {
    return this.json('POST', 'invitations', { json: { ...o, ticketFile: absolute(o.ticketFile) } });
  }

  /** POST /v0.4/invitations/{invitation}/revoke: revoke one of this member's invitations. */
  uninvite(invitation: Hash): Promise<EntryAnswer> {
    return this.json('POST', `invitations/${segment(invitation)}/revoke`);
  }

  /** GET /v0.4/admissions: the admission requests waiting for this member's approval. */
  admissions(): Promise<{ admissions: AdmissionRequestView[] }> {
    return this.json('GET', 'admissions');
  }

  /** POST /v0.4/admissions/{request}/admit */
  admit(request: string): Promise<EntryAnswer> {
    return this.json('POST', `admissions/${segment(request)}/admit`);
  }

  /** POST /v0.4/admissions/{request}/refuse */
  refuse(request: string): Promise<{ request: string }> {
    return this.json('POST', `admissions/${segment(request)}/refuse`);
  }

  /** POST /v0.4/members/{key}/remove: remove a member, or a key admitted that hasn't joined. */
  remove(key: Key, o: { reason?: string } = {}): Promise<EntryAnswer> {
    return this.json('POST', `members/${segment(key)}/remove`, { json: o });
  }

  /** POST /v0.4/join */
  join(o: { name?: string } = {}): Promise<EntryAnswer> {
    return this.json('POST', 'join', { json: o });
  }

  /** POST /v0.4/leave */
  leave(): Promise<EntryAnswer> {
    return this.json('POST', 'leave');
  }

  // ---- documents --------------------------------------------------------------------------------

  /** GET /v0.4/documents, of one kind or of every kind. */
  documents(kind?: string): Promise<{ documents: DocumentView[] }> {
    return this.json('GET', 'documents', { query: { kind } });
  }

  /** GET /v0.4/documents/{version} */
  document(version: Hash): Promise<VersionView> {
    return this.json('GET', `documents/${segment(version)}`);
  }

  /** POST /v0.4/documents */
  propose(o: ProposeOptions): Promise<{ version: Hash }> {
    return this.json('POST', 'documents', { json: o });
  }

  /** POST /v0.4/documents/{version}/sign */
  sign(version: Hash): Promise<EntryAnswer> {
    return this.json('POST', `documents/${segment(version)}/sign`);
  }

  /** POST /v0.4/documents/{version}/decline */
  decline(version: Hash, reason: string): Promise<EntryAnswer> {
    return this.json('POST', `documents/${segment(version)}/decline`, { json: { reason } });
  }

  // ---- tasks ------------------------------------------------------------------------------------
  // A task is its id or `<poster key>/<label>`.

  /** POST /v0.4/tasks */
  post(task: TaskSpec): Promise<{ task: Hash }> {
    return this.json('POST', 'tasks', { json: task });
  }

  /** GET /v0.4/tasks */
  tasks(q: TaskQuery = {}): Promise<{ tasks: TaskView[] }> {
    return this.json('GET', 'tasks', {
      query: { state: many(q.state), poster: q.poster, workerType: q.workerType, to: q.to, plan: q.plan },
    });
  }

  /** GET /v0.4/tasks/{task} */
  task(task: string): Promise<TaskView> {
    return this.json('GET', `tasks/${segment(task)}`);
  }

  /**
   * GET /v0.4/tasks/{task}/wait: the task once it settles or is stuck, once its state is no longer
   * `from`, or after `timeoutMs` (30000 by default, 120000 at most).
   */
  wait(task: string, o: { from?: TaskStateName; timeoutMs?: number } = {}): Promise<TaskView> {
    return this.json('GET', `tasks/${segment(task)}/wait`, { query: { from: o.from, timeoutMs: o.timeoutMs } });
  }

  /**
   * GET /v0.4/tasks/{task}/result: the accepted result, or with `delivery` that delivery's result.
   * Text comes as JSON, and any other output as its raw bytes.
   */
  async result(task: string, o: { delivery?: Hash; timeoutMs?: number } = {}): Promise<ResultJson | RawResult> {
    const res = await this.send('GET', `tasks/${segment(task)}/result`, {
      query: { delivery: o.delivery, timeoutMs: o.timeoutMs },
    });
    const delivery = res.headers.get('x-bitbreak-delivery');
    if (delivery === null) return readJson(res);
    return {
      task: res.headers.get('x-bitbreak-task') ?? '',
      delivery,
      result: res.headers.get('x-bitbreak-result') ?? '',
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      text: null,
      data: new Uint8Array(await res.arrayBuffer()),
    };
  }

  /** POST /v0.4/tasks/{task}/withdraw */
  withdraw(task: string, reason?: string): Promise<EntryAnswer> {
    return this.json('POST', `tasks/${segment(task)}/withdraw`, { json: { reason } });
  }

  /** GET /v0.4/claimable: of these worker types, or of any type. */
  claimable(types?: string[]): Promise<{ tasks: TaskView[] }> {
    return this.json('GET', 'claimable', { query: { types } });
  }

  // ---- sessions, claims and verdicts ------------------------------------------------------------

  /** POST /v0.4/sessions */
  openSession(): Promise<Session> {
    return this.json('POST', 'sessions');
  }

  /** POST /v0.4/sessions/{id}/ping */
  ping(session: string): Promise<Session> {
    return this.json('POST', `sessions/${segment(session)}/ping`);
  }

  /** DELETE /v0.4/sessions/{id} */
  endSession(session: string): Promise<Session> {
    return this.json('DELETE', `sessions/${segment(session)}`);
  }

  /** GET /v0.4/claims: the claims the daemon holds for callers. */
  claims(): Promise<{ claims: HeldClaim[] }> {
    return this.json('GET', 'claims');
  }

  /** POST /v0.4/claims: claim a task, and have the daemon hold the claim, in a session or not. */
  claim(task: string, o: { leaseMs?: number; session?: string } = {}): Promise<Claimed> {
    return this.json('POST', 'claims', { json: { task, ...o } });
  }

  /** POST /v0.4/claims/{claim}/renew */
  renew(claim: Hash, o: { leaseMs?: number } = {}): Promise<EntryAnswer> {
    return this.json('POST', `claims/${segment(claim)}/renew`, { json: o });
  }

  /** POST /v0.4/claims/{claim}/deliver: text as JSON, a file as raw bytes. */
  deliver(claim: Hash, output: TextOutput | FileOutput): Promise<{ delivery: Hash }> {
    const route = `claims/${segment(claim)}/deliver`;
    if (!('data' in output)) return this.json('POST', route, { json: output });
    const contentType = output.contentType ?? 'application/octet-stream';
    // The route reads a JSON body as text to deliver, so a JSON file goes as text with its content type.
    if (mediaType(contentType) === 'application/json')
      return this.json('POST', route, { json: { text: new TextDecoder().decode(output.data), contentType } });
    return this.json('POST', route, { bytes: output.data, contentType });
  }

  /** POST /v0.4/claims/{claim}/fail */
  fail(claim: Hash, reason: string): Promise<EntryAnswer> {
    return this.json('POST', `claims/${segment(claim)}/fail`, { json: { reason } });
  }

  /** POST /v0.4/claims/{claim}/release */
  release(claim: Hash): Promise<EntryAnswer> {
    return this.json('POST', `claims/${segment(claim)}/release`);
  }

  /** POST /v0.4/deliveries/{delivery}/judge */
  judge(delivery: Hash, o: JudgeOptions): Promise<EntryAnswer> {
    return this.json('POST', `deliveries/${segment(delivery)}/judge`, { json: o });
  }

  // ---- plans, records and blocks ----------------------------------------------------------------

  /** GET /v0.4/plans */
  plans(): Promise<{ plans: PlanView[] }> {
    return this.json('GET', 'plans');
  }

  /** POST /v0.4/plans */
  postPlan(o: { name: string; tasks: TaskSpec[] }): Promise<PostedPlan> {
    return this.json('POST', 'plans', { json: o });
  }

  /** POST /v0.4/plans/{name}/tasks */
  addToPlan(name: string, task: TaskSpec): Promise<{ task: Hash }> {
    return this.json('POST', `plans/${segment(name)}/tasks`, { json: task });
  }

  /** POST /v0.4/plans/{name}/close */
  closePlan(name: string): Promise<EntryAnswer> {
    return this.json('POST', `plans/${segment(name)}/close`);
  }

  /** POST /v0.4/records: a record of a colony kind, `rec:<namespace>/<name>`. */
  record(kind: string, content: Record<string, unknown> = {}, o: RecordOptions = {}): Promise<EntryAnswer> {
    return this.json('POST', 'records', { json: { kind, content, to: o.to, refs: o.refs } });
  }

  /** POST /v0.4/blocks: store bytes, or a string as UTF-8. */
  putBlock(data: Uint8Array | string): Promise<StoredBlock> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    return this.json('POST', 'blocks', { bytes, contentType: 'application/octet-stream' });
  }

  /** GET /v0.4/blocks/{cid} */
  async getBlock(cid: string, o: { timeoutMs?: number } = {}): Promise<Uint8Array> {
    const res = await this.send('GET', `blocks/${segment(cid)}`, { query: { timeoutMs: o.timeoutMs } });
    return new Uint8Array(await res.arrayBuffer());
  }

  // ---- what needs a member, following and invalid entries ---------------------------------------

  /**
   * GET /v0.4/needs: what needs a member, this node's by default. With `wait`, in milliseconds, it
   * answers once something is in it that `cursor` doesn't hold, or when `wait` passes.
   */
  needs(o: { key?: Key; wait?: number; cursor?: string } = {}): Promise<NeedsPage> {
    return this.json('GET', 'needs', { query: { key: o.key, wait: o.wait, cursor: o.cursor } });
  }

  /**
   * GET /v0.4/entries: follow the colony's valid entries from a cursor, with a filter. With `wait`,
   * in milliseconds, and nothing new yet, it answers once an entry arrives, or when `wait` passes.
   */
  entries(
    o: { cursor?: string; filter?: EntryFilter | NamedFilter; wait?: number; limit?: number } = {},
  ): Promise<FollowPage> {
    const f: EntryFilter = typeof o.filter === 'string' ? { named: o.filter } : (o.filter ?? {});
    return this.json('GET', 'entries', {
      query: {
        cursor: o.cursor,
        wait: o.wait,
        limit: o.limit,
        named: f.named,
        kind: many(f.kind),
        signer: many(f.signer),
        to: many(f.to),
        workerType: many(f.workerType),
        ref: many(f.ref),
      },
    });
  }

  /** GET /v0.4/invalid */
  invalid(): Promise<{ invalid: InvalidEntry[] }> {
    return this.json('GET', 'invalid');
  }

  // ---- internals --------------------------------------------------------------------------------

  private connected(): Promise<Connection> {
    this.connection ??= this.find().catch((err) => {
      this.connection = null;
      throw err;
    });
    return this.connection;
  }

  /** Find the daemon from the data dir, and check its version line before anything else. */
  private async find(): Promise<Connection> {
    const port = this.port();
    const health = await this.fetchHealth(port);
    const line = versionLine(health.daemon);
    if (line !== LINE)
      throw new DaemonClientError(
        'version_mismatch',
        `the daemon on ${this.dataDir} is version ${health.daemon}, of the ${line} line, and this client is ${DAEMON_VERSION}, of the ${LINE} line: install the daemon and its clients from one version line`,
        { rule: 'version-line' },
      );
    return { port, token: this.token(), health };
  }

  /** The control API's port, from control.json. */
  private port(): number {
    const file = path.join(this.dataDir, CONTROL_FILE);
    let info: any;
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err: any) {
      if (err?.code === 'ENOENT')
        throw new DaemonClientError(
          'no_daemon',
          `no daemon runs on ${this.dataDir}: it has no ${CONTROL_FILE}. Start one with: bitbreak daemon --data-dir ${quoted(this.dataDir)}`,
          { rule: 'no-control-file' },
        );
      throw new DaemonClientError('no_daemon', `can't read ${file}: ${err?.message}`, { rule: 'no-control-file' });
    }
    const port = info?.port;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
      throw new DaemonClientError('no_daemon', `${file} names no port`, { rule: 'no-control-file' });
    return port;
  }

  /** The access token, from control.token. */
  private token(): string {
    const file = path.join(this.dataDir, TOKEN_FILE);
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (err: any) {
      if (err?.code === 'ENOENT')
        throw new DaemonClientError(
          'no_daemon',
          `the daemon of ${this.dataDir} has no ${TOKEN_FILE}: it is starting or has stopped`,
          { rule: 'no-token-file' },
        );
      throw new DaemonClientError(
        'unauthorized',
        `can't read the access token ${file} (${err?.code ?? err?.message}): only the account that runs the daemon can`,
        { rule: 'token-unreadable' },
      );
    }
  }

  private async fetchHealth(port: number): Promise<Health> {
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${port}/health`);
    } catch (err) {
      throw this.unreachable(port, err);
    }
    const body: any = await res.json().catch(() => null);
    if (!res.ok || typeof body?.daemon !== 'string')
      throw new DaemonClientError(
        'version_mismatch',
        `the server at 127.0.0.1:${port}, from ${path.join(this.dataDir, CONTROL_FILE)}, doesn't report a daemon version at GET /health: it is a daemon older than 0.2, or another program. This client is ${DAEMON_VERSION}: run a daemon of the ${LINE} line`,
        { rule: 'version-line', status: res.status },
      );
    return body as Health;
  }

  private unreachable(port: number, err: unknown) {
    const why = (err as any)?.cause?.code ?? (err as any)?.message ?? String(err);
    return new DaemonClientError(
      'no_daemon',
      `can't reach the daemon of ${this.dataDir} at 127.0.0.1:${port} (${why}): is it running? Start it with: bitbreak daemon --data-dir ${quoted(this.dataDir)}`,
      { rule: 'unreachable', cause: err },
    );
  }

  /** One request, after the version check. Answers the response when it is a success. */
  private async send(method: string, route: string, s: Send = {}): Promise<Response> {
    const c = await this.connected();
    const url = new URL(`http://127.0.0.1:${c.port}/${API_PREFIX}/${route}`);
    for (const [k, v] of Object.entries(s.query ?? {})) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, x);
      else url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { authorization: `Bearer ${c.token}` };
    let body: string | Uint8Array | undefined;
    if (s.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(s.json);
    } else if (s.bytes !== undefined) {
      headers['content-type'] = s.contentType ?? 'application/octet-stream';
      body = s.bytes;
    }
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body });
    } catch (err) {
      // The daemon stopped: find it again on the next call, which may reach its restart.
      this.connection = null;
      throw this.unreachable(c.port, err);
    }
    if (res.ok) return res;
    // A restarted daemon has a new token.
    if (res.status === 401) this.connection = null;
    throw await answerError(res);
  }

  private async json<T>(method: string, route: string, s?: Send): Promise<T> {
    return readJson(await this.send(method, route, s));
  }
}

const absolute = (file: string | undefined) => (file === undefined ? undefined : path.resolve(file));

async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new DaemonClientError('internal', `the daemon's answer isn't JSON: ${text.slice(0, 200)}`, {
      status: res.status,
    });
  }
}

/** The DaemonClientError for an error answer. */
async function answerError(res: Response): Promise<DaemonClientError> {
  const text = await res.text().catch(() => '');
  let e: any = null;
  try {
    e = JSON.parse(text)?.error;
  } catch {
    // Reported below.
  }
  if (typeof e?.code === 'string' && typeof e?.message === 'string')
    return new DaemonClientError(e.code, e.message, {
      rule: typeof e.rule === 'string' ? e.rule : null,
      status: res.status,
    });
  return new DaemonClientError(
    'internal',
    `the daemon answered ${res.status} without an error answer${text ? `: ${text.slice(0, 200)}` : ''}`,
    { status: res.status },
  );
}
