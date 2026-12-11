// The long-running node: a BitbreakNode, optional inbox and join folders, and the control API.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createNode, isTextType, type AcceptedResult, type BitbreakNode, type TaskState } from '@bitbreak/sdk';
import type { DaemonConfig } from './config.js';

export const API_VERSION = 'v1';
const MAX_BODY = 64 * 1024 * 1024;
const MAX_WAIT_S = 120;

export interface ControlInfo {
  port: number;
  pid: number;
  version: string;
  started_at: number;
}

export interface RunningDaemon {
  node: BitbreakNode;
  port: number;
  token: string;
  dataDir: string;
  stop(): Promise<void>;
}

/** Write a file readable only by the current user: mode 600 on POSIX, an ACL without inherited access on Windows. */
export function writePrivateFile(file: string, content: string) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  if (process.platform === 'win32') {
    const user = process.env.USERDOMAIN
      ? `${process.env.USERDOMAIN}\\${os.userInfo().username}`
      : os.userInfo().username;
    const r = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
      windowsHide: true,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`could not restrict access to ${file}: ${(r.stderr || r.stdout || '').trim()}`);
  }
}

export function encodeResult(r: AcceptedResult) {
  const text = r.text !== null && isTextType(r.contentType);
  return {
    task_id: r.task_id,
    result_cid: r.result_cid,
    contentType: r.contentType,
    bytes: r.bytes.length,
    ...(text ? { text: r.text } : { base64: Buffer.from(r.bytes).toString('base64') }),
    model: r.record.model ?? null,
    finish_reason: r.record.finish_reason ?? null,
    meta: r.record.meta ?? null,
  };
}

/** The parts of a task state worth returning over the API. */
export function summarizeTask(t: TaskState) {
  return {
    task_id: t.task_id,
    status: t.status,
    worker_type: t.worker_type,
    requester_id: t.requester_id ?? null,
    plan_id: t.plan_id ?? null,
    wave: t.wave ?? null,
    needs: t.needs ?? [],
    attempts: t.claims.length,
    max_attempts: t.max_attempts ?? null,
    worker_id: t.worker_id ?? null,
    claimed_by: t.claims?.length ? t.claims[t.claims.length - 1].worker_id : null,
    confirm_by: t.delivery_spec?.confirm_by ?? null,
    result_cid: t.result_cid,
    delivery: t.delivery
      ? { method: t.delivery.method, content_type: t.delivery.content_type ?? null, bytes: t.delivery.bytes ?? null }
      : null,
    error: t.error,
    receipt: t.receipt
      ? { role: t.receipt.role, by: t.receipt.by, reason: t.receipt.reason, checks: t.receipt.checks }
      : null,
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Session {
  id: string;
  lastSeen: number;
  label: string;
}

interface HeldClaim {
  taskId: string;
  group?: string;
  session: string;
  claimedAt: number;
  maxHoldMs: number;
}

export async function startDaemon(config: DaemonConfig): Promise<RunningDaemon> {
  const node = await createNode(config.node);
  const log = node.opts.logger;
  const dataDir = node.opts.dataDir;
  for (const w of config.workers || []) node.work(w);
  for (const r of config.reviewers || []) node.review(r);

  const claimsCfg = config.claims || {};
  const maxHoldDefault = claimsCfg.maxHoldMs ?? 3600000;
  const sessionTtl = claimsCfg.sessionTtlMs ?? 30000;
  const sessions = new Map<string, Session>();
  const held = new Map<string, HeldClaim>();
  const timers: NodeJS.Timeout[] = [];

  // Renew external claims while their session is alive, up to maxHoldMs. Claims that stop being
  // renewed are left to expire, and the normal reclaim path takes over.
  const renewEvery = Math.max(250, Math.min(node.opts.heartbeatMs, Math.floor(node.opts.leaseMs / 3)));
  timers.push(
    setInterval(async () => {
      const now = Date.now();
      for (const [id, s] of sessions) if (now - s.lastSeen > sessionTtl) sessions.delete(id);
      for (const [key, c] of held) {
        const status = node.task(c.taskId, c.group)?.status;
        if (status && status !== 'claimed' && status !== 'queued' && status !== 'failed') {
          // Someone else delivered or the task was settled: nothing left to hold.
          held.delete(key);
          node.dropExternal(c.taskId, c.group);
          log.info(`ℹ️  task ${c.taskId} is ${status}; dropped this daemon's claim on it`);
          continue;
        }
        const alive = sessions.has(c.session);
        if (!alive || now - c.claimedAt > c.maxHoldMs) {
          held.delete(key);
          log.warn(
            `⌛ stopped renewing task ${c.taskId}: ${alive ? `held longer than ${c.maxHoldMs}ms` : 'its session disconnected'}; it will be reclaimable when the lease expires`,
          );
          continue;
        }
        try {
          await node.heartbeatExternal(c.taskId, c.group);
        } catch (e: any) {
          log.warn(`could not renew task ${c.taskId}: ${e.message}`);
        }
      }
    }, renewEvery),
  );

  // ---- inbox and join folders ----------------------------------------------------------
  async function drainDir(dir: string, handler: (def: any) => Promise<string | null>, okSuffix: string) {
    let files: string[];
    try {
      fs.mkdirSync(dir, { recursive: true });
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch (e: any) {
      log.warn(`${dir} unreadable: ${e.message}`);
      return;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      try {
        const line = await handler(JSON.parse(fs.readFileSync(file, 'utf8')));
        fs.renameSync(file, `${file}.${okSuffix}`);
        if (line) log.info(line);
      } catch (e: any) {
        try {
          fs.renameSync(file, `${file}.rejected`);
          fs.writeFileSync(`${file}.rejected.txt`, e.message);
        } catch {}
        log.error(`❌ ${f} rejected: ${e.message}`);
      }
    }
  }
  let draining = false;
  if (config.inboxDir || config.joinDir) {
    const tick = async () => {
      if (draining) return;
      draining = true;
      try {
        // Leave inbox files in place until this node may write; they are picked up once granted.
        if (config.inboxDir && node.identity().canWrite)
          await drainDir(config.inboxDir, (d) => node.handle(d), 'queued');
        if (config.joinDir)
          await drainDir(config.joinDir, (inv) => node.joinWorkingGroup(inv, 'invite file'), 'joined');
      } finally {
        draining = false;
      }
    };
    timers.push(
      setInterval(() => tick().catch((e) => log.error(`inbox error: ${e.message}`)), Math.max(500, node.opts.scanMs)),
    );
    await tick();
    if (config.inboxDir) log.info(`   inbox: ${path.resolve(config.inboxDir)}`);
    if (config.joinDir) log.info(`   join dir: ${path.resolve(config.joinDir)}`);
  }

  // ---- control API ---------------------------------------------------------------------
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(dataDir, 'control.token');
  const infoFile = path.join(dataDir, 'control.json');

  const readBody = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (d: Buffer) => {
        size += d.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, 'request body too large'));
          req.destroy();
        } else chunks.push(d);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HttpError(400, 'body is not valid JSON'));
        }
      });
      req.on('error', reject);
    });

  const requireSession = (id: unknown) => {
    const s = sessions.get(String(id || ''));
    if (!s) throw new HttpError(409, 'unknown or expired session; create one with POST /v1/sessions');
    s.lastSeen = Date.now();
    return s;
  };
  const heldKey = (taskId: string, group?: string) => `${group || ''}:${taskId}`;
  const mustTask = (id: string, group?: string) => {
    const t = node.task(id, group);
    if (!t) throw new HttpError(404, `no task "${id}"`);
    return t;
  };
  const typesOf = (v: unknown): string[] => {
    const types = Array.isArray(v)
      ? v.map(String)
      : String(v || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    if (!types.length) throw new HttpError(400, '"types" is required');
    return types;
  };

  async function route(method: string, parts: string[], q: URLSearchParams, body: () => Promise<any>): Promise<any> {
    const group = q.get('group') || undefined;
    const [a, b, c] = parts;
    // identity and status
    if (method === 'GET' && a === 'identity') return node.identity();
    if (method === 'GET' && a === 'health') return { ok: true, version: API_VERSION };
    // tasks
    if (a === 'tasks' && !b && method === 'GET') {
      const withContent = q.get('content') === 'true';
      return {
        tasks: node
          .tasks(group)
          .map((t) => (withContent ? { ...summarizeTask(t), ...pickContent(t) } : summarizeTask(t))),
      };
    }
    if (a === 'tasks' && !b && method === 'POST') {
      const { task, group: g } = await body();
      return node.post(task, { group: g || group });
    }
    if (a === 'tasks' && b && !c && method === 'GET') {
      const t = mustTask(b, group);
      return { ...summarizeTask(t), ...pickContent(t) };
    }
    // content-addressed blocks
    if (a === 'blocks' && !b && method === 'POST') {
      const v = await body();
      let bytes: Uint8Array;
      if (typeof v?.text === 'string') bytes = new TextEncoder().encode(v.text);
      else if (typeof v?.base64 === 'string') bytes = new Uint8Array(Buffer.from(v.base64, 'base64'));
      else throw new HttpError(400, 'a block needs "text" or "base64"');
      return { cid: await node.putBlock(bytes, { group: v.group || group }), bytes: bytes.length };
    }
    if (a === 'blocks' && b && !c && method === 'GET') {
      const timeoutMs = Number(q.get('timeout_ms') || 15000);
      try {
        const bytes = await node.getBlock(b, { group, timeoutMs });
        return { cid: b, bytes: bytes.length, base64: Buffer.from(bytes).toString('base64') };
      } catch (e: any) {
        throw new HttpError(409, e?.message ?? String(e));
      }
    }
    if (a === 'tasks' && b && c === 'wait' && method === 'GET') {
      const timeout = Math.min(MAX_WAIT_S, Math.max(0, Number(q.get('timeout_seconds') || 30))) * 1000;
      const from = q.get('from_status');
      const settled = new Set(['acknowledged', 'rejected']);
      const done = (t?: TaskState) => t && ((from ? t.status !== from : false) || settled.has(t.status));
      if (!done(node.task(b, group))) {
        await node.waitFor(() => (done(node.task(b, group)) ? true : undefined), timeout).catch(() => {});
      }
      const t = node.task(b, group);
      return t ? summarizeTask(t) : { task_id: b, status: 'unknown' };
    }
    if (a === 'tasks' && b && c === 'result' && method === 'GET') {
      mustTask(b, group);
      try {
        return encodeResult(await node.getResult(b, { group, requireAccepted: q.get('accepted') !== 'false' }));
      } catch (e: any) {
        throw new HttpError(409, e.message);
      }
    }
    if (a === 'tasks' && b && c === 'receipt' && method === 'POST') {
      const v = await body();
      if (typeof v.accept !== 'boolean') throw new HttpError(400, '"accept" must be true or false');
      await node.receive(b, { accept: v.accept, reason: v.reason, retry: v.retry !== false }, group);
      return summarizeTask(mustTask(b, group));
    }
    // plans
    if (a === 'plans' && !b && method === 'GET') return { plans: node.plans(group) };
    if (a === 'plans' && !b && method === 'POST') {
      const { plan, group: g } = await body();
      // Forward the complete definition so an open plan's lifecycle flag reaches the node.
      return node.postPlan(plan, { group: g || group });
    }
    if (a === 'plans' && b && c === 'tasks' && method === 'POST') {
      const { task, group: g } = await body();
      try {
        return await node.addPlanTask(b, task, { group: g || group });
      } catch (e: any) {
        throw new HttpError(409, e?.message ?? String(e));
      }
    }
    if (a === 'plans' && b && c === 'close' && method === 'POST') {
      const { group: g } = await body();
      try {
        return await node.closePlan(b, { group: g || group });
      } catch (e: any) {
        throw new HttpError(409, e?.message ?? String(e));
      }
    }
    if (a === 'plans' && b && method === 'GET') {
      const p = node.plans(group).find((x) => x.plan_id === b);
      if (!p) throw new HttpError(404, `no plan "${b}"`);
      return p;
    }
    // admin and inbox-style items
    if (a === 'grants' && method === 'POST') {
      const { ids } = await body();
      if (!Array.isArray(ids) || !ids.length)
        throw new HttpError(400, '"ids" must be a non-empty array of write identities');
      await node.grant(ids, group);
      return { granted: ids };
    }
    if (a === 'items' && method === 'POST') return { result: await node.handle((await body()).item) };
    if (a === 'groups' && method === 'GET') return { groups: node.workingGroups() };
    // sessions for external workers
    if (a === 'sessions' && !b && method === 'POST') {
      const { label } = await body();
      const s = { id: crypto.randomUUID(), lastSeen: Date.now(), label: String(label || '') };
      sessions.set(s.id, s);
      return { session_id: s.id, ttl_ms: sessionTtl };
    }
    if (a === 'sessions' && b && c === 'ping' && method === 'POST') {
      requireSession(b);
      return { ok: true };
    }
    if (a === 'sessions' && b && !c && method === 'DELETE') {
      sessions.delete(b);
      return { ok: true };
    }
    // external work
    if (a === 'claimable' && method === 'GET') {
      return {
        tasks: node
          .claimable(typesOf(q.get('types')), group)
          .map(summarizeTask)
          .map((t) => ({ ...t, ...pickContent(mustTask(t.task_id, group)) })),
      };
    }
    if (a === 'claims' && !b && method === 'POST') {
      const v = await body();
      const s = requireSession(v.session_id);
      const g = v.group || group;
      const claim = await node.claimExternal(String(v.task_id), typesOf(v.types), g).catch((e) => {
        throw new HttpError(409, e.message);
      });
      const wt = claim.task.worker_type || 'generic';
      const maxHoldMs = claimsCfg.maxHoldMsByType?.[wt] ?? maxHoldDefault;
      held.set(heldKey(claim.task.task_id, g), {
        taskId: claim.task.task_id,
        group: g,
        session: s.id,
        claimedAt: Date.now(),
        maxHoldMs,
      });
      return {
        task: { ...summarizeTask(claim.task), ...pickContent(claim.task) },
        inputs: Object.fromEntries(Object.entries(claim.inputs).map(([k, r]) => [k, encodeResult(r)])),
        lease_expires: claim.lease_expires,
        max_hold_ms: maxHoldMs,
      };
    }
    if (a === 'claims' && b && ['submit', 'fail', 'release'].includes(c) && method === 'POST') {
      const v = await body();
      requireSession(v.session_id);
      const g = v.group || group;
      const key = heldKey(b, g);
      const h = held.get(key);
      if (!h) throw new HttpError(409, `no claim on task "${b}" held through this daemon (it may have expired)`);
      if (h.session !== v.session_id) throw new HttpError(403, 'this claim belongs to another session');
      held.delete(key);
      try {
        if (c === 'submit') {
          let output: string | Uint8Array;
          if (typeof v.output === 'string') output = v.output;
          else if (typeof v.output_base64 === 'string') output = new Uint8Array(Buffer.from(v.output_base64, 'base64'));
          else if (typeof v.output_file === 'string') output = new Uint8Array(fs.readFileSync(v.output_file));
          else throw new HttpError(400, 'submit needs "output", "output_base64" or "output_file"');
          const r = await node.submitExternal(b, { output, contentType: v.contentType, meta: v.meta }, g);
          return { ok: true, ...r };
        }
        if (c === 'fail') {
          await node.failExternal(b, String(v.error || 'failed without a reason'), g);
          return { ok: true };
        }
        await node.releaseExternal(b, g);
        return { ok: true };
      } catch (e: any) {
        if (e instanceof HttpError) {
          held.set(key, h);
          throw e;
        }
        throw new HttpError(409, e.message);
      }
    }
    throw new HttpError(404, `no route ${method} /${API_VERSION}/${parts.join('/')}`);
  }

  const pickContent = (t: TaskState) => ({ payload: t.payload, instructions: t.instructions || '' });

  const server = http.createServer(async (req, res) => {
    const send = (status: number, obj: unknown) => {
      const s = JSON.stringify(obj);
      // No keep-alive. The API is local and low-traffic, and idle kept-alive sockets made Node 26's
      // fetch throw an uncaught "socket idle timeout" in clients when it closed them.
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(s),
        connection: 'close',
      });
      res.end(s);
    };
    try {
      const auth = req.headers.authorization || '';
      const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
      const want = Buffer.from(token);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want))
        throw new HttpError(401, 'missing or wrong control token');
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== API_VERSION) throw new HttpError(404, `unknown API version; use /${API_VERSION}/...`);
      let parsed: any;
      const body = async () => (parsed ??= await readBody(req));
      send(200, await route(req.method || 'GET', parts.slice(1), url.searchParams, body));
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 400;
      send(status, { error: e.message });
    }
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.control?.port ?? 4011, '127.0.0.1', () => resolve((server.address() as any).port));
  });
  writePrivateFile(tokenFile, token);
  const info: ControlInfo = { port, pid: process.pid, version: API_VERSION, started_at: Date.now() };
  fs.writeFileSync(infoFile, JSON.stringify(info, null, 2));
  log.info(`   control API: http://127.0.0.1:${port}/${API_VERSION} (token in ${tokenFile})`);

  let stopped = false;
  return {
    node,
    port,
    token,
    dataDir,
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const t of timers) clearInterval(t);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      try {
        fs.unlinkSync(infoFile);
      } catch {}
      await node.stop();
    },
  };
}
