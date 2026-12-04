// Runs every test file with node:test through tsx.
//   --live    also run tests that call a real model endpoint (needs OPENAI_* env vars)
//   --public  also run the public-network scenario (needs internet, slow)
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const env = { ...process.env };
if (args.includes('--live')) env.BITBREAK_LIVE_TEST = '1';
if (args.includes('--public')) env.BITBREAK_PUBLIC_TEST = '1';
const filter = args.find((a) => !a.startsWith('--'));

function walk(dir) {
  let out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(p).isDirectory()) out = out.concat(walk(p));
    else if (name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

const files = ['test', 'examples']
  .flatMap((d) => {
    try {
      return walk(d);
    } catch {
      return [];
    }
  })
  .filter((f) => !filter || f.replace(/\\/g, '/').includes(filter.replace(/\\/g, '/')))
  .sort();
if (!files.length) {
  console.error(`no test files match "${filter}"`);
  process.exit(1);
}

// On GitHub Actions, also report each failure as an annotation (scripts/gh-reporter.mjs), so it
// shows on the run's summary page.
const reporters = process.env.GITHUB_ACTIONS
  ? [
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${new URL('./gh-reporter.mjs', import.meta.url).href}`,
      '--test-reporter-destination=stdout',
    ]
  : [];

const r = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-force-exit', '--test-concurrency=2', ...reporters, ...files],
  {
    stdio: 'inherit',
    env,
  },
);
process.exit(r.status ?? 1);
