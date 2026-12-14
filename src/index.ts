export { startDaemon } from './daemon.js';
export type { RunningDaemon, ControlInfo } from './daemon.js';
export { writePrivateFile } from './files.js';
export {
  DEFAULT_CONTROL_PORT,
  DEFAULT_DATA_DIR,
  configFromEnv,
  defineConfig,
  loadConfigFile,
  mergeConfig,
} from './config.js';
export type { ClaimsConfig, DaemonConfig } from './config.js';
export { main as cli, isMainModule } from './cli.js';
