// Stages every package version that is not on npm yet, for a maintainer to approve with 2FA.
// Versions are set by hand and committed; this script publishes the committed version as it is, and
// never changes it. The release workflow runs it on every push to main. It stages instead of
// publishing because the NPM_TOKEN is stage-only: it can run `npm stage publish` but not `npm publish`.
//   node scripts/stage-publish.mjs            stage, and tag versions that have been approved
//   node scripts/stage-publish.mjs --dry-run  show what it would do; no staging, no tags
//
// For each package, in dependency order:
//   live on npm      -> approved. Create and push the git tag <name>@<version> if it is missing.
//   already staged   -> waiting for approval. Nothing to do.
//   neither          -> npm stage publish --provenance
// Approve staged versions at https://www.npmjs.com (Staged Packages tab) or `npm stage approve <id>`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PACKAGES = ['.'];
const MIN_NPM = [11, 15, 0];
const dryRun = process.argv.includes('--dry-run');
const isWindows = process.platform === 'win32';

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: isWindows, ...opts });
}

function tryRun(cmd, args, opts) {
  try {
    return { ok: true, out: run(cmd, args, opts) };
  } catch (err) {
    return { ok: false, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

const npmVersion = run('npm', ['--version']).trim();
const parts = npmVersion.split('.').map(Number);
const tooOld =
  parts[0] < MIN_NPM[0] ||
  (parts[0] === MIN_NPM[0] && (parts[1] < MIN_NPM[1] || (parts[1] === MIN_NPM[1] && parts[2] < MIN_NPM[2])));
if (tooOld) {
  console.error(`npm ${npmVersion} has no "npm stage". Staged publishing needs npm ${MIN_NPM.join('.')} or later.`);
  process.exit(1);
}

let failed = false;
for (const dir of PACKAGES) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const id = `${pkg.name}@${pkg.version}`;
  if (pkg.private) {
    console.log(`${id}: private, skipped`);
    continue;
  }

  const live = tryRun('npm', ['view', id, 'version']);
  if (live.ok && live.out.trim() === pkg.version) {
    const tagged = tryRun('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${id}`]).ok;
    if (tagged) {
      console.log(`${id}: published and tagged`);
    } else if (dryRun) {
      console.log(`${id}: published, would create tag ${id}`);
    } else {
      run('git', ['tag', id]);
      run('git', ['push', 'origin', `refs/tags/${id}`]);
      console.log(`${id}: published, tagged ${id}`);
    }
    continue;
  }

  const staged = tryRun('npm', ['stage', 'list', pkg.name, '--json']);
  if (staged.ok && staged.out.includes(`"${pkg.version}"`)) {
    console.log(`${id}: staged, waiting for approval on npmjs.com`);
    continue;
  }

  const args = ['stage', 'publish', '--provenance', '--access', 'public', ...(dryRun ? ['--dry-run'] : [])];
  const result = tryRun('npm', args, { cwd: dir });
  if (result.ok) {
    console.log(`${id}: ${dryRun ? 'would be staged' : 'staged, approve it on npmjs.com'}`);
  } else if (/EPUBLISHCONFLICT|E409|already (been )?(staged|published|exists)|cannot publish over/i.test(result.out)) {
    // `npm stage list` output did not show it, but the registry says this version is taken.
    console.log(`${id}: already staged or published, nothing to do\n${result.out.trim()}`);
  } else {
    failed = true;
    console.error(`${id}: npm stage publish failed\n${result.out}`);
  }
}
process.exit(failed ? 1 : 0);
