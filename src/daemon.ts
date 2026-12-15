// The daemon process: takes the data dir's lock, starts one SDK node on the data dir with the
// handlers and acceptance functions of its config, holds the claims callers make through the
// control API, and serves that API on 127.0.0.1. Its port goes into control.json and a new access
// token into control.token, readable only by the operator's account.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { consoleLogger, createNode, type BitbreakNode, type Logger } from '@bitbreak/sdk';
import { controlApi } from './api.js';
import { DEFAULT_CONTROL_PORT, DEFAULT_DATA_DIR, type DaemonConfig } from './config.js';
import { writePrivateFile } from './files.js';
import { Holds } from './holds.js';
import { lockDataDir } from './lock.js';
import { API_PREFIX, DAEMON_VERSION } from './version.js';

export const CONTROL_FILE = 'control.json';
export const TOKEN_FILE = 'control.token';
/** How often the daemon looks at the claims it holds, to renew them or let them go. */
const HOLD_TICK_MS = 1000;

/** What control.json holds: how to reach the daemon. */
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
  /** Stop the control API and the node, and release the data dir. */
  stop(): Promise<void>;
}

/**
 * Start the daemon on the config's data dir, which may hold a colony or not yet. Refuses with
 * `daemon_running` when another daemon runs on the data dir.
 */
export async function startDaemon(config: DaemonConfig = {}): Promise<RunningDaemon> {
  const dataDir = path.resolve(config.node?.dataDir ?? DEFAULT_DATA_DIR);
  const logger: Logger =
    config.node?.logger ?? (config.verbose ? { ...consoleLogger, debug: (m) => console.log(m) } : consoleLogger);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const unlock = lockDataDir(dataDir);
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(dataDir, TOKEN_FILE);
  const infoFile = path.join(dataDir, CONTROL_FILE);
  let node: BitbreakNode | undefined;
  let holds: Holds | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let server: http.Server | undefined;
  const ending = new AbortController();

  const shutDown = async () => {
    try {
      // Stop renewing held claims first: their leases lapse, and other members can claim the tasks.
      clearInterval(ticker);
      holds?.stop();
      ending.abort();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((r) => server!.close(() => r()));
      }
      fs.rmSync(infoFile, { force: true });
      fs.rmSync(tokenFile, { force: true });
      await node?.stop();
    } finally {
      unlock();
    }
  };

  try {
    node = await createNode({ ...config.node, dataDir, logger });
    for (const w of config.workers ?? []) node.work(w);
    for (const j of config.judges ?? []) node.judgeWith(j);
    const h = (holds = new Holds(node, { ...config.claims, logger }));
    ticker = setInterval(() => {
      h.tick().catch((err) => logger.warn(`⚠️  renewing held claims failed: ${err.message}`));
    }, HOLD_TICK_MS);
    ticker.unref();
    // createNode checked the trust setting; the claimable route applies the same one.
    const trust = config.node?.trust ?? 'members';
    server = http.createServer(controlApi({ node, trust, holds, logger, token, stopping: ending.signal }));
    const port = await new Promise<number>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(config.control?.port ?? DEFAULT_CONTROL_PORT, '127.0.0.1', () =>
        resolve((server!.address() as any).port),
      );
    });
    writePrivateFile(tokenFile, token);
    const info: ControlInfo = { port, pid: process.pid, startedAt: Date.now() };
    fs.writeFileSync(infoFile, JSON.stringify(info, null, 2) + '\n');
    logger.info(`🟢 bitbreak daemon ${DAEMON_VERSION} on ${dataDir}, member key ${node.key}`);
    logger.info(`   control API: http://127.0.0.1:${port}/${API_PREFIX}/ (token in ${tokenFile})`);

    let stopping: Promise<void> | null = null;
    return {
      node,
      port,
      token,
      dataDir,
      stop: () => (stopping ??= shutDown()),
    };
  } catch (err) {
    await shutDown().catch(() => {});
    throw err;
  }
}
