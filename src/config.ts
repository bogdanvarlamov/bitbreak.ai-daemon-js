// Daemon configuration: an optional config module and BITBREAK_* environment variables. Where both
// set something, the environment variable wins. No secret comes from here: the node makes its keys
// in the data dir, and tickets travel as files or on stdin.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JudgeWithOptions, NetworkOptions, NodeOptions, Trust, WorkOptions } from '@bitbreak/sdk';

/** The data dir when neither the config, the environment nor --data-dir names one. */
export const DEFAULT_DATA_DIR = './bitbreak-data';
/** The control API's port when nothing names one. */
export const DEFAULT_CONTROL_PORT = 4011;

export interface ClaimsConfig {
  /** How long the daemon renews a claim made through the control API. Defaults to 3600000 (60 minutes). */
  holdMs?: number;
  /** holdMs for the tasks of these worker types. */
  holdMsByType?: Record<string, number>;
  /** How long a session lasts after its last ping. Defaults to 30000. */
  sessionTtlMs?: number;
}

export interface DaemonConfig {
  /** The node's options, as createNode() takes them. The data dir defaults to ./bitbreak-data. */
  node?: Partial<NodeOptions>;
  /** Worker types the node serves with handlers, each as node.work() takes it. */
  workers?: WorkOptions[];
  /** Acceptance functions the node judges deliveries with, each as node.judgeWith() takes it. */
  judges?: JudgeWithOptions[];
  control?: {
    /** The control API's port on 127.0.0.1. 0 picks a free port. Defaults to 4011. */
    port?: number;
  };
  claims?: ClaimsConfig;
  /** Log debug lines too, when the node has no logger of its own. */
  verbose?: boolean;
}

/** Identity helper for typed config modules. */
export function defineConfig(config: DaemonConfig | (() => DaemonConfig | Promise<DaemonConfig>)) {
  return config;
}

/** The config the BITBREAK_* environment variables set. The package README lists them. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const get = (name: string) => {
    const v = env[`BITBREAK_${name}`]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };
  const int = (name: string) => {
    const v = get(name);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new Error(`BITBREAK_${name} must be a whole number, got "${v}"`);
    return Number(v);
  };
  const flag = (name: string) => {
    const v = get(name)?.toLowerCase();
    if (v === undefined) return undefined;
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    throw new Error(`BITBREAK_${name} must be 1 or 0, got "${v}"`);
  };
  const list = (name: string) =>
    get(name)
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const out: DaemonConfig = {};
  const node: Partial<NodeOptions> = {};
  const dataDir = get('DATA_DIR');
  if (dataDir !== undefined) node.dataDir = dataDir;
  const network: NetworkOptions = {};
  const tcpPort = int('TCP_PORT');
  if (tcpPort !== undefined) network.tcpPort = tcpPort;
  const wsPort = int('WS_PORT');
  if (wsPort !== undefined) network.wsPort = wsPort;
  const admitTcpPort = int('ADMIT_TCP_PORT');
  if (admitTcpPort !== undefined) network.admitTcpPort = admitTcpPort;
  const admitWsPort = int('ADMIT_WS_PORT');
  if (admitWsPort !== undefined) network.admitWsPort = admitWsPort;
  const mdns = flag('MDNS');
  if (mdns !== undefined) network.mdns = mdns;
  const bootstrap = list('BOOTSTRAP');
  if (bootstrap !== undefined) network.bootstrap = bootstrap;
  if (Object.keys(network).length) node.network = network;
  const trust = get('TRUST');
  if (trust !== undefined) node.trust = (trust === 'members' ? 'members' : { members: list('TRUST')! }) as Trust;
  if (Object.keys(node).length) out.node = node;

  const port = int('CONTROL_PORT');
  if (port !== undefined) out.control = { port };
  const claims: ClaimsConfig = {};
  const holdMs = int('HOLD_MS');
  if (holdMs !== undefined) claims.holdMs = holdMs;
  const sessionTtlMs = int('SESSION_TTL_MS');
  if (sessionTtlMs !== undefined) claims.sessionTtlMs = sessionTtlMs;
  if (Object.keys(claims).length) out.claims = claims;
  const verbose = flag('VERBOSE');
  if (verbose !== undefined) out.verbose = verbose;
  return out;
}

/** Load a config module. Its default export is a config, or a function, sync or async, that returns one. */
export async function loadConfigFile(file: string): Promise<DaemonConfig> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`config file not found: ${abs}`);
  const mod = await import(pathToFileURL(abs).href);
  const exported = mod.default ?? mod.config;
  if (exported === undefined) throw new Error(`${abs} has no default export`);
  const config = typeof exported === 'function' ? await exported() : exported;
  if (typeof config !== 'object' || config === null || Array.isArray(config))
    throw new Error(`${abs} must export a config object, or a function that returns one`);
  return config;
}

/** Merge a config module's config with the environment's, which wins, and fill in the data dir. */
export function mergeConfig(file: DaemonConfig = {}, env: DaemonConfig = {}): DaemonConfig {
  const node: Partial<NodeOptions> = { ...file.node, ...env.node };
  const network = { ...file.node?.network, ...env.node?.network };
  if (Object.keys(network).length) node.network = network;
  node.dataDir ??= DEFAULT_DATA_DIR;
  const claims: ClaimsConfig = { ...file.claims, ...env.claims };
  if (file.claims?.holdMsByType || env.claims?.holdMsByType)
    claims.holdMsByType = { ...file.claims?.holdMsByType, ...env.claims?.holdMsByType };
  return {
    ...file,
    node,
    control: { ...file.control, ...env.control },
    claims,
    verbose: env.verbose ?? file.verbose,
  };
}
