// The data dir lock: one daemon per data dir. daemon.lock holds the process id of the daemon that
// runs on the data dir. A lock whose process is gone is taken over.
import fs from 'node:fs';
import path from 'node:path';
import { DaemonError } from './errors.js';

export const LOCK_FILE = 'daemon.lock';

/** The process id a lock file holds, or null when it holds none. */
function holder(file: string): number | null {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Whether a process with this id runs. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM: it runs, as another user.
    return err.code === 'EPERM';
  }
}

/**
 * Take the data dir's lock for this process. Refuses with `daemon_running`, naming the process,
 * when a running process holds it. Returns a function that releases it.
 */
export function lockDataDir(dataDir: string): () => void {
  const file = path.join(dataDir, LOCK_FILE);
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return () => {
        if (holder(file) === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
    }
    const pid = holder(file);
    if (pid !== null && running(pid))
      throw new DaemonError('daemon_running', `another daemon, process ${pid}, runs on the data dir ${dataDir}`, {
        rule: 'data-dir-locked',
      });
    // The daemon that held the lock is gone: take it over.
    if (holder(file) === pid) fs.rmSync(file, { force: true });
  }
  throw new DaemonError('daemon_running', `could not take the lock ${file}: other daemons are starting on it`, {
    rule: 'data-dir-locked',
  });
}
