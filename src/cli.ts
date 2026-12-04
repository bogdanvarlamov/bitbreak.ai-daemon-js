#!/usr/bin/env node
// The bitbreak CLI. `bitbreak daemon` runs a node; the other commands talk to a running daemon
// through its control API.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createNode, silentLogger } from '@bitbreak/sdk';
import { DaemonClient } from './client.js';
import { configFromEnv, loadConfigFile, mergeConfig } from './config.js';
import { startDaemon } from './daemon.js';

const HELP = `bitbreak <command> [options]

Commands
  daemon            Run a node. --config <file> loads a config module; BITBREAK_* (or POC_*) env vars override it.
  post <file|->     Post a task (JSON file, or - for stdin).
  plan <file|->     Post a plan.
  status [task_id]  Show all tasks and plans, or one task (as JSON). --json prints the full list as JSON.
  wait <task_id>    Wait until a task is accepted, rejected, or out of attempts. --timeout <seconds> (default 600).
                    Prints the task as JSON.
  results <task_id> Print an accepted result. --out <file> writes it to a file. --any also shows unaccepted results.
  receive <task_id> Accept (--accept) or reject (--reject [--reason text] [--no-retry]) a delivered result by hand.
  grant <id...>     Grant write access to write identities (admins only).
  identity          Print this node's peer id, write identity and addresses.
  gen-swarm-key     Print a new random swarm key (64 hex characters).
  mcp               Run the MCP server (needs @bitbreak/mcp installed).

Common options
  --data-dir <dir>  The daemon's data dir (default: BITBREAK_DATA_DIR or ./bitbreak-data).
  --group <id>      A working group id, instead of the root group.
  --help            Show this help.

Exit codes
  0  Done. For wait and results: the result was accepted.
  1  Error: bad arguments, no daemon running, unknown task.
  2  Not done yet. wait timed out, or results has no accepted result yet.
  3  Will not be done. The result was rejected, or the task failed and has no attempts left.
`;

/** Exit codes, as listed in HELP. */
export const EXIT = { ok: 0, error: 1, pending: 2, gaveUp: 3 } as const;

/** Whether a task (as the control API summarizes it) is accepted, finished without a result, or still going. */
export function outcome(t: { status: string; attempts?: number; max_attempts?: number | null }) {
  if (t.status === 'acknowledged') return 'accepted';
  if (t.status === 'rejected') return 'gave-up';
  if (t.status === 'failed' && t.max_attempts && (t.attempts ?? 0) >= t.max_attempts) return 'gave-up';
  return 'pending';
}

function exitFor(t: Parameters<typeof outcome>[0]) {
  const o = outcome(t);
  return o === 'accepted' ? EXIT.ok : o === 'gave-up' ? EXIT.gaveUp : EXIT.pending;
}

function readJsonArg(arg: string | undefined) {
  if (!arg) throw new Error('give a JSON file path, or - for stdin');
  const raw = arg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(arg), 'utf8');
  return JSON.parse(raw);
}

function print(obj: unknown) {
  console.log(typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  if (cmd === 'mcp') {
    const spec = '@bitbreak/mcp';
    let mod: any;
    try {
      mod = await import(spec);
    } catch {
      throw new Error('the MCP server is in a separate package: npm install @bitbreak/mcp');
    }
    await mod.main(rest);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      config: { type: 'string' },
      group: { type: 'string' },
      out: { type: 'string' },
      any: { type: 'boolean' },
      accept: { type: 'boolean' },
      reject: { type: 'boolean' },
      reason: { type: 'string' },
      'no-retry': { type: 'boolean' },
      timeout: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const dataDir = values['data-dir'] || process.env.BITBREAK_DATA_DIR || process.env.POC_DATA_DIR;
  const group = values.group;

  if (cmd === 'gen-swarm-key') {
    print(crypto.randomBytes(32).toString('hex'));
    return 0;
  }

  if (cmd === 'daemon') {
    const file = values.config ? await loadConfigFile(values.config) : undefined;
    const env = configFromEnv();
    if (dataDir) env.node.dataDir = dataDir;
    const d = await startDaemon(mergeConfig(file, env));
    const shutdown = (sig: string) => {
      console.log(`\n🛑 ${sig} received, stopping...`);
      d.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    return null; // keep running
  }

  if (cmd === 'identity') {
    let client: DaemonClient | null = null;
    try {
      client = new DaemonClient({ dataDir });
    } catch {}
    if (client) {
      print(await client.identity());
      return 0;
    }
    // No daemon: open the node briefly so the identity exists and can be shared before first start.
    const env = configFromEnv();
    const node = await createNode({
      ...mergeConfig(undefined, { ...env, node: { ...env.node, ...(dataDir ? { dataDir } : {}) } }).node,
      network: { mode: 'private', mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1' },
      logger: silentLogger,
    });
    const id = node.identity();
    await node.stop();
    print({ peerId: id.peerId, writeIdentity: id.writeIdentity, dataDir: node.opts.dataDir });
    return 0;
  }

  const client = new DaemonClient({ dataDir });
  switch (cmd) {
    case 'post':
      print(await client.postTask(readJsonArg(positionals[0]), group));
      return 0;
    case 'plan':
      print(await client.postPlan(readJsonArg(positionals[0]), group));
      return 0;
    case 'status':
      if (positionals[0]) print(await client.task(positionals[0], group));
      else {
        const [{ tasks }, { plans }] = await Promise.all([client.tasks(group), client.plans(group)]);
        if (values.json) {
          print({ tasks, plans });
          return EXIT.ok;
        }
        for (const p of plans) {
          const waves = p.waves.map((w: any) => `${w.acknowledged}/${w.total}`).join(' → ');
          print(
            `plan ${p.plan_id} | ${p.completed ? '🏁 complete' : p.blocked ? '⛔ blocked' : '🌊 running'} | waves ${waves}`,
          );
        }
        for (const t of tasks)
          print(
            `task ${t.task_id} | ${t.status} | ${t.worker_type} | attempts ${t.attempts}${t.error ? ` | ${t.error}` : ''}`,
          );
        if (!tasks.length && !plans.length) print('no tasks');
      }
      return 0;
    case 'wait': {
      const id = positionals[0];
      if (!id) throw new Error('give a task id');
      const seconds = values.timeout === undefined ? 600 : Number(values.timeout);
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error('--timeout must be a number of seconds');
      const deadline = Date.now() + seconds * 1000;
      let t = await client.task(id, group);
      // The API waits at most 120 s per call, and wakes on any status change; loop until done.
      while (outcome(t) === 'pending' && Date.now() < deadline) {
        const left = Math.ceil((deadline - Date.now()) / 1000);
        t = await client.wait(id, { timeoutSeconds: Math.min(120, left), fromStatus: t.status, group });
      }
      print(t);
      return exitFor(t);
    }
    case 'results': {
      if (!positionals[0]) throw new Error('give a task id');
      let r: any;
      try {
        r = await client.result(positionals[0], { accepted: !values.any, group });
      } catch (e: any) {
        // Tell "not yet" apart from "never", so a script knows whether to try again.
        const t = await client.task(positionals[0], group).catch(() => null);
        if (!t || outcome(t) === 'accepted') throw e;
        console.error(`error: ${e.message} (task status: ${t.status})`);
        return exitFor(t);
      }
      if (values.out) {
        fs.writeFileSync(values.out, r.text !== undefined ? r.text : Buffer.from(r.base64, 'base64'));
        print(`wrote ${r.bytes} bytes of ${r.contentType} to ${values.out}`);
      } else if (r.text !== undefined) print(r.text);
      else print(`${r.bytes} bytes of ${r.contentType}; use --out <file> to save it`);
      return 0;
    }
    case 'receive': {
      if (!positionals[0]) throw new Error('give a task id');
      if (!values.accept === !values.reject) throw new Error('give exactly one of --accept or --reject');
      print(
        await client.receive(
          positionals[0],
          { accept: Boolean(values.accept), reason: values.reason, retry: !values['no-retry'] },
          group,
        ),
      );
      return 0;
    }
    case 'grant':
      if (!positionals.length) throw new Error('give one or more write identities');
      print(await client.grant(positionals, group));
      return 0;
    default:
      throw new Error(`unknown command "${cmd}". Run bitbreak --help`);
  }
}

/** True when this file is the program being run (directly, or through an npm bin link). */
export function isMainModule(metaUrl: string) {
  try {
    return fs.realpathSync(process.argv[1] || '') === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      if (code !== null) process.exit(code);
    },
    (e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    },
  );
}
