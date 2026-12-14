// The daemon: one SDK node on one data dir, with the handlers and acceptance functions of its
// config, and the control API on 127.0.0.1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { consoleLogger, createNode, type BitbreakNode, type Logger } from '@bitbreak/sdk';
import { DEFAULT_CONTROL_PORT, DEFAULT_DATA_DIR, type DaemonConfig } from './config.js';
import { writePrivateFile } from './files.js';

export interface ControlInfo {
  port: number;
  pid: number;
  startedAt: number;
}

export interface RunningDaemon {
  node: BitbreakNode;
  /** The control API's port on 127.0.0.1. */
  port: number;
  /** The access token every control API request carries. */
  token: string;
  dataDir: string;
  stop(): Promise<void>;
}

export async function startDaemon(config: DaemonConfig = {}): Promise<RunningDaemon> {
  const dataDir = path.resolve(config.node?.dataDir ?? DEFAULT_DATA_DIR);
  const logger: Logger =
    config.node?.logger ?? (config.verbose ? { ...consoleLogger, debug: (m) => console.log(m) } : consoleLogger);
  const node = await createNode({ ...config.node, dataDir, logger });
  for (const w of config.workers ?? []) node.work(w);
  for (const j of config.judges ?? []) node.judgeWith(j);

  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(dataDir, 'control.token');
  const infoFile = path.join(dataDir, 'control.json');
  const server = http.createServer((req, res) => {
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
    const auth = req.headers.authorization || '';
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    const want = Buffer.from(token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want))
      return send(401, { error: 'missing or wrong control token' });
    send(404, { error: `no route ${req.method} ${req.url}` });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.control?.port ?? DEFAULT_CONTROL_PORT, '127.0.0.1', () =>
      resolve((server.address() as any).port),
    );
  });
  writePrivateFile(tokenFile, token);
  const info: ControlInfo = { port, pid: process.pid, startedAt: Date.now() };
  fs.writeFileSync(infoFile, JSON.stringify(info, null, 2));
  logger.info(`   control API: http://127.0.0.1:${port}/ (token in ${tokenFile})`);

  let stopped = false;
  return {
    node,
    port,
    token,
    dataDir,
    async stop() {
      if (stopped) return;
      stopped = true;
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(infoFile, { force: true });
      await node.stop();
    },
  };
}
