// Files only the operator's account may read: the control token, and ticket files, which hold a
// ticket's secret.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/**
 * Write a file readable only by the current user: mode 600 on Linux and macOS, and on Windows an
 * ACL that grants this user full control and drops every inherited entry. The content goes to a
 * new file that is restricted before it replaces `file`, so it is never readable by others, also
 * when `file` existed with wider permissions.
 */
export function writePrivateFile(file: string, content: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    if (process.platform === 'win32') {
      const name = os.userInfo().username;
      const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${name}` : name;
      const r = spawnSync('icacls', [tmp, '/inheritance:r', '/grant:r', `${user}:F`], {
        windowsHide: true,
        encoding: 'utf8',
      });
      if (r.status !== 0)
        throw new Error(
          `could not restrict access to ${file}: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`,
        );
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
