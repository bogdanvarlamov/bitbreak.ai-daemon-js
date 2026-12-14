#!/usr/bin/env node
// The bitbreak CLI. `bitbreak daemon` runs the daemon, and `bitbreak mcp` the MCP server.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { configFromEnv, loadConfigFile, mergeConfig } from './config.js';
import { startDaemon } from './daemon.js';

const HELP = `bitbreak <command> [options]

Commands
  daemon            Run the daemon. --config <file> loads a config module; BITBREAK_* env vars override it.
  mcp               Run the MCP server (needs @bitbreak/mcp installed).

Common options
  --data-dir <dir>  The daemon's data dir (default: BITBREAK_DATA_DIR or ./bitbreak-data).
  --help            Show this help.
`;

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
  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      config: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (cmd === 'daemon') {
    const file = values.config ? await loadConfigFile(values.config) : undefined;
    const env = configFromEnv();
    if (values['data-dir']) env.node = { ...env.node, dataDir: values['data-dir'] };
    const d = await startDaemon(mergeConfig(file, env));
    const shutdown = (sig: string) => {
      console.log(`\n🛑 ${sig} received, stopping...`);
      d.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    return null; // keep running
  }
  throw new Error(`unknown command "${cmd}". Run bitbreak --help`);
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
