// Test helpers: temporary directories.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(os.tmpdir(), 'bitbreak-daemon-tests');

/** A new empty directory under the system's temp dir. */
export function tmpDir(name: string): string {
  const dir = path.join(ROOT, `${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
