// A client for a running daemon's control API. Used by the CLI and the MCP server, and usable
// from any program on the same machine.
import fs from 'node:fs';
import path from 'node:path';

export interface ClientOptions {
  /** The daemon's data dir. Its control.json and control.token are read from here. */
  dataDir?: string;
  /** Overrides the port in control.json. */
  port?: number;
  /** Overrides the token file. */
  token?: string;
}

export class DaemonError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class DaemonClient {
  readonly base: string;
  private readonly token: string;

  constructor(opts: ClientOptions = {}) {
    const dataDir = path.resolve(opts.dataDir || process.env.BITBREAK_DATA_DIR || './bitbreak-data');
    let port = opts.port;
    let token = opts.token;
    if (port === undefined) {
      try {
        port = JSON.parse(fs.readFileSync(path.join(dataDir, 'control.json'), 'utf8')).port;
      } catch {
        throw new Error(
          `no daemon is running for ${dataDir} (no control.json). Start one with: bitbreak daemon --data-dir ${dataDir}`,
        );
      }
    }
    if (token === undefined) {
      try {
        token = fs.readFileSync(path.join(dataDir, 'control.token'), 'utf8').trim();
      } catch {
        throw new Error(
          `cannot read the control token in ${dataDir}. Is this the daemon's data dir, and does this user own it?`,
        );
      }
    }
    this.base = `http://127.0.0.1:${port}/v1`;
    this.token = token!;
  }

  async request<T = any>(
    method: string,
    route: string,
    body?: unknown,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<T> {
    const url = new URL(`${this.base}/${route.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries(query || {}))
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e: any) {
      throw new Error(`cannot reach the daemon at ${this.base} (${e?.cause?.code || e.message}). Is it running?`, {
        cause: e,
      });
    }
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new DaemonError(res.status, `daemon returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok) throw new DaemonError(res.status, json.error || `HTTP ${res.status}`);
    return json;
  }

  identity() {
    return this.request('GET', 'identity');
  }
  postTask(task: unknown, group?: string) {
    return this.request('POST', 'tasks', { task, group });
  }
  postPlan(plan: unknown, group?: string) {
    return this.request('POST', 'plans', { plan, group });
  }
  addPlanTask(
    planId: string,
    task: unknown,
    options: { group?: string } | string = {},
  ): Promise<{ plan_id: string; task_id: string }> {
    const group = typeof options === 'string' ? options : options.group;
    return this.request('POST', `plans/${encodeURIComponent(planId)}/tasks`, { task, group });
  }
  closePlan(planId: string, options: { group?: string } | string = {}): Promise<{ plan_id: string; closed: true }> {
    const group = typeof options === 'string' ? options : options.group;
    return this.request('POST', `plans/${encodeURIComponent(planId)}/close`, { group });
  }
  /** Task summaries; `content: true` adds each task's payload and instructions. */
  tasks(group?: string, opts: { content?: boolean } = {}) {
    return this.request('GET', 'tasks', undefined, { group, content: opts.content ? 'true' : undefined });
  }
  task(id: string, group?: string) {
    return this.request('GET', `tasks/${encodeURIComponent(id)}`, undefined, { group });
  }
  wait(id: string, opts: { timeoutSeconds?: number; fromStatus?: string; group?: string } = {}) {
    return this.request('GET', `tasks/${encodeURIComponent(id)}/wait`, undefined, {
      timeout_seconds: opts.timeoutSeconds,
      from_status: opts.fromStatus,
      group: opts.group,
    });
  }
  result(id: string, opts: { accepted?: boolean; group?: string } = {}) {
    return this.request('GET', `tasks/${encodeURIComponent(id)}/result`, undefined, {
      accepted: opts.accepted === false ? 'false' : undefined,
      group: opts.group,
    });
  }
  receive(id: string, verdict: { accept: boolean; reason?: string; retry?: boolean }, group?: string) {
    return this.request('POST', `tasks/${encodeURIComponent(id)}/receipt`, verdict, { group });
  }
  plans(group?: string) {
    return this.request('GET', 'plans', undefined, { group });
  }
  plan(id: string, group?: string) {
    return this.request('GET', `plans/${encodeURIComponent(id)}`, undefined, { group });
  }
  grant(ids: string[], group?: string) {
    return this.request('POST', 'grants', { ids }, { group });
  }
  /** Store a string (as UTF-8) or bytes as a pinned block. Returns its CID and size. */
  putBlock(data: string | Uint8Array, opts: { group?: string } = {}): Promise<{ cid: string; bytes: number }> {
    const body = typeof data === 'string' ? { text: data } : { base64: Buffer.from(data).toString('base64') };
    return this.request('POST', 'blocks', body, { group: opts.group });
  }
  /** Read a block by CID, locally or from peers. `base64` holds the bytes. */
  getBlock(cid: string, opts: { group?: string } = {}): Promise<{ cid: string; bytes: number; base64: string }> {
    return this.request('GET', `blocks/${encodeURIComponent(cid)}`, undefined, { group: opts.group });
  }
  handle(item: unknown) {
    return this.request('POST', 'items', { item });
  }
  groups() {
    return this.request('GET', 'groups');
  }
  openSession(label?: string) {
    return this.request<{ session_id: string; ttl_ms: number }>('POST', 'sessions', { label });
  }
  ping(sessionId: string) {
    return this.request('POST', `sessions/${sessionId}/ping`, {});
  }
  closeSession(sessionId: string) {
    return this.request('DELETE', `sessions/${sessionId}`);
  }
  claimable(types: string[], group?: string) {
    return this.request('GET', 'claimable', undefined, { types: types.join(','), group });
  }
  claim(sessionId: string, taskId: string, types: string[], group?: string) {
    return this.request('POST', 'claims', { session_id: sessionId, task_id: taskId, types, group });
  }
  submit(
    sessionId: string,
    taskId: string,
    result: { output?: string; output_base64?: string; output_file?: string; contentType?: string; meta?: unknown },
    group?: string,
  ) {
    return this.request('POST', `claims/${encodeURIComponent(taskId)}/submit`, {
      session_id: sessionId,
      group,
      ...result,
    });
  }
  fail(sessionId: string, taskId: string, error: string, group?: string) {
    return this.request('POST', `claims/${encodeURIComponent(taskId)}/fail`, { session_id: sessionId, group, error });
  }
  release(sessionId: string, taskId: string, group?: string) {
    return this.request('POST', `claims/${encodeURIComponent(taskId)}/release`, { session_id: sessionId, group });
  }
}
