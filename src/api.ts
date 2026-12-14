// The control API: checks the Host header and the access token, routes requests to the node, and
// answers with JSON, or raw bytes for blocks and binary results.
import crypto from 'node:crypto';
import type http from 'node:http';
import { PROTOCOL, SDK_VERSION, type BitbreakNode, type Logger } from '@bitbreak/sdk';
import { DaemonError } from './errors.js';
import { API_PREFIX, DAEMON_VERSION } from './version.js';

export interface ApiContext {
  node: BitbreakNode;
  logger: Logger;
  /** The access token every request but the health check carries. */
  token: string;
}

export interface Health {
  daemon: string;
  sdk: string;
  protocol: string;
}

export const health = (): Health => ({ daemon: DAEMON_VERSION, sdk: SDK_VERSION, protocol: PROTOCOL });

const STATUS: Record<string, number> = {
  bad_request: 400,
  unauthorized: 401,
  not_allowed: 403,
  not_found: 404,
};

/** The HTTP status of an error code. */
export function errorStatus(code: unknown): number {
  return (typeof code === 'string' && STATUS[code]) || 500;
}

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

function sendError(res: http.ServerResponse, err: any, logger: Logger) {
  const status = errorStatus(err?.code);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 500) logger.error(`control API: ${err?.stack ?? message}`);
  const code = status === 500 ? 'internal' : err.code;
  sendJson(res, status, { error: { code, rule: status === 500 ? null : (err.rule ?? null), message } });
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
    throw new DaemonError('bad_request', `the path segment "${s}" isn't valid percent-encoding`, {
      rule: 'invalid-path',
    });
  }
}

/** The request handler of the control API. */
export function controlApi(ctx: ApiContext) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      checkHost(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, health());
      checkToken(req, ctx.token);
      const parts = url.pathname.split('/').filter(Boolean).map(decodeSegment);
      if (parts[0] !== API_PREFIX)
        throw new DaemonError('not_found', `this daemon's routes are under /${API_PREFIX}/`, {
          rule: 'unknown-route',
        });
      throw new DaemonError('not_found', `no route ${req.method} ${url.pathname}`, { rule: 'unknown-route' });
    } catch (err) {
      sendError(res, err, ctx.logger);
    }
  };
}
