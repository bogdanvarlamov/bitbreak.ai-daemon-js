// Versions. The SDK, the daemon and the MCP server share one version line: every 0.2.x release of
// one works with every 0.2.x release of the others. The control API's routes sit under the line's
// prefix, /v0.2/, so a caller written for another line fails clearly.
import fs from 'node:fs';
import { versionLine } from '@bitbreak/sdk';

/** This package's version, from its package.json. */
export const DAEMON_VERSION: string = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

/** The first path segment of every control API route but the health check: `v0.2`. */
export const API_PREFIX = `v${versionLine(DAEMON_VERSION)}`;
