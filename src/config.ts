// Daemon configuration: a config module, environment variables, or both.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AcceptFn, NodeOptions, WorkOptions } from '@bitbreak/sdk';

export interface DaemonConfig {
  node: NodeOptions;
  /** Handlers this daemon runs, as with node.work(). */
  workers?: WorkOptions[];
  /** Review delegated results (delivery.confirm_by) of these types, as with node.review(). */
  reviewers?: Array<{ type: string; accept: AcceptFn }>;
  /** Process every *.json dropped here: a task, a plan, a grant, or a working-group command. */
  inboxDir?: string;
  /** Join a working group from every invite file dropped here. */
  joinDir?: string;
  control?: {
    /** Control API port on 127.0.0.1. 0 picks a free port. Defaults to 4011. */
    port?: number;
  };
  /** Claims made through the control API (MCP agents). */
  claims?: {
    /** Stop renewing a claim after this long. Defaults to 3600000 (60 minutes). */
    maxHoldMs?: number;
    /** Per worker type overrides of maxHoldMs. */
    maxHoldMsByType?: Record<string, number>;
    /** A session that has not pinged for this long stops renewing its claims. Defaults to 30000. */
    sessionTtlMs?: number;
  };
}

/** Identity helper for typed config files. */
export function defineConfig(config: DaemonConfig | (() => DaemonConfig | Promise<DaemonConfig>)) {
  return config;
}

const list = (v: string | undefined) =>
  (v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const int = (v: string | undefined) => {
  if (v === undefined || v === '') return undefined;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`"${v}" is not a number`);
  return n;
};

/**
 * Map environment variables onto daemon config. Each BITBREAK_* variable also accepts the PoC's
 * POC_* name, so an existing PoC .env keeps working. The table in the package README lists them.
 */
export type EnvConfig = Omit<Partial<DaemonConfig>, 'node'> & { node: Partial<NodeOptions> };

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const get = (name: string, poc?: string) =>
    env[`BITBREAK_${name}`] ?? (poc !== undefined ? env[`POC_${poc || name}`] : undefined);
  const node: Partial<NodeOptions> = {};
  const set = <K extends keyof NodeOptions>(k: K, v: NodeOptions[K] | undefined) => {
    if (v !== undefined && v !== '') node[k] = v;
  };
  set('group', get('GROUP', ''));
  set('dataDir', get('DATA_DIR', ''));
  set('dbAddress', get('DB_ADDRESS', ''));
  set('requesterId', get('REQUESTER_ID', ''));
  set('leaseMs', int(get('LEASE_MS', '')));
  set('heartbeatMs', int(get('HEARTBEAT_MS', '')));
  set('scanMs', int(get('SCAN_MS', '')));
  set('maxAttempts', int(get('MAX_ATTEMPTS', '')));
  set('inlineMaxBytes', int(get('INLINE_MAX_BYTES', '')));
  set('maxOutputBytes', int(get('MAX_OUTPUT_BYTES')));
  set('outputDir', get('OUTPUT_DIR', ''));
  set('syncWaitMs', int(get('SYNC_WAIT_MS', '')));
  if (get('VERBOSE', '') === '1') node.verbose = true;

  const network: NonNullable<NodeOptions['network']> = {};
  const priv = get('PRIVATE', '');
  if (priv !== undefined) network.mode = priv === '1' ? 'private' : 'public';
  if (get('NETWORK')) network.mode = get('NETWORK') as 'public' | 'private';
  if (get('SWARM_KEY', '')) network.swarmKey = get('SWARM_KEY', '');
  if (get('BOOTSTRAP', '')) network.bootstrap = list(get('BOOTSTRAP', ''));
  if (get('MDNS', '') !== undefined) network.mdns = get('MDNS', '') !== '0';
  const tcp = int(get('TCP_PORT') ?? env.POC_DB_PORT);
  if (tcp !== undefined) network.tcpPort = tcp;
  const ws = int(get('WS_PORT', ''));
  if (ws !== undefined) network.wsPort = ws;
  const rdv = int(get('RENDEZVOUS_MS', ''));
  if (rdv !== undefined) network.rendezvousMs = rdv;
  if (Object.keys(network).length) node.network = network;

  const pw = get('ENCRYPTION_PASSWORD', '');
  if (pw) node.encryption = { password: pw };
  const wa = get('WRITE_ACCESS', '');
  const admins = get('ADMINS', '');
  if (wa || admins)
    node.writeAccess = {
      ...(wa ? { mode: wa.trim().toLowerCase() as 'admin' | 'open' } : {}),
      ...(admins ? { admins: list(admins) } : {}),
    };
  const trust = get('TRUST_REQUESTERS');
  if (trust) node.trust = { requesters: trust === 'any' || trust === 'admins' ? trust : list(trust) };
  const channel = get('CHANNEL', '');
  if (channel) {
    node.channel = {
      name: channel,
      writeAccess: (get('CHANNEL_WRITE', '') as any) || undefined,
      admins: list(get('CHANNEL_ADMINS', '')),
      autoApply: get('AUTO_APPLY', '') !== '0',
    };
  }

  const out: EnvConfig = { node };
  if (get('INBOX_DIR', '')) out.inboxDir = get('INBOX_DIR', '');
  if (get('JOIN_DIR', '')) out.joinDir = get('JOIN_DIR', '');
  const port = int(get('CONTROL_PORT'));
  if (port !== undefined) out.control = { port };
  const hold = int(get('MAX_HOLD_MS'));
  if (hold !== undefined) out.claims = { maxHoldMs: hold };
  return out;
}

/** Load a config module. Its default export is a DaemonConfig or a function returning one. */
export async function loadConfigFile(file: string): Promise<DaemonConfig> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`config file not found: ${abs}`);
  const mod = await import(pathToFileURL(abs).href);
  const exported = mod.default ?? mod.config;
  if (!exported) throw new Error(`${abs} has no default export`);
  const cfg = typeof exported === 'function' ? await exported() : exported;
  if (!cfg || typeof cfg !== 'object' || !cfg.node) throw new Error(`${abs} must export an object with a "node" field`);
  return cfg;
}

/** Merge a config file with environment overrides. Environment variables win. */
export function mergeConfig(file: Partial<DaemonConfig> | undefined, env: EnvConfig): DaemonConfig {
  const node: NodeOptions = {
    ...(file?.node || {}),
    ...env.node,
    network: { ...(file?.node?.network || {}), ...(env.node.network || {}) },
    writeAccess: { ...(file?.node?.writeAccess || {}), ...(env.node.writeAccess || {}) },
  } as NodeOptions;
  if (!node.dataDir) node.dataDir = './bitbreak-data';
  return {
    ...file,
    ...Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'node')),
    node,
    control: { ...(file?.control || {}), ...(env.control || {}) },
    claims: { ...(file?.claims || {}), ...(env.claims || {}) },
  } as DaemonConfig;
}
