// Stages every package version that is not on npm yet, for a maintainer to approve with 2FA. Once a
// version is live, it tags the commit npm published and creates the tag's GitHub Release.
// Versions are set by hand and committed; this script publishes the committed version as it is, and
// never changes it. The release workflow runs it on every push to main. It stages instead of
// publishing because the NPM_TOKEN is stage-only: it can run `npm stage publish` but not `npm publish`.
//   node scripts/stage-publish.mjs            stage; tag and release the versions that have been approved
//   node scripts/stage-publish.mjs --dry-run  show what it would do; no staging, tags or releases
//   node scripts/stage-publish.mjs --tag-only only tag and release the versions that are live; never stage
//
// For each package, in dependency order:
//   live on npm      -> approved. Create whichever is missing: the git tag <name>@<version> on the
//                       commit npm published (the version's gitHead, which needn't be the tip of main),
//                       and the tag's GitHub Release, with the version's CHANGELOG.md entry as its
//                       notes. A tag that is already on another commit is an error, left to a maintainer.
//   already staged   -> waiting for approval. Nothing to do.
//   neither          -> npm stage publish --provenance
// Approve staged versions at https://www.npmjs.com (Staged Packages tab) or `npm stage approve <id>`.
// Tags and releases need push access to origin and an authenticated gh (GH_TOKEN in the workflow).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PACKAGES = ['.'];
const MIN_NPM = [11, 15, 0];
const dryRun = process.argv.includes('--dry-run');
const tagOnly = process.argv.includes('--tag-only');
const isWindows = process.platform === 'win32';

// npm is a .cmd script on Windows and needs a shell there. git and gh don't, so they get their
// arguments exactly as given.
function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWindows && cmd === 'npm',
    ...opts,
  });
}

function tryRun(cmd, args, opts) {
  try {
    return { ok: true, out: run(cmd, args, opts) };
  } catch (err) {
    return { ok: false, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

// The commit a tag on origin points at. It asks origin, because a CI checkout has no tags.
let originTags;
function originTag(name) {
  if (!originTags) {
    originTags = new Map();
    for (const line of run('git', ['ls-remote', '--tags', 'origin']).split('\n')) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (!ref?.startsWith('refs/tags/')) continue;
      const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '');
      // An annotated tag has a second line, <tag>^{}, that names its commit.
      if (ref.endsWith('^{}') || !originTags.has(tag)) originTags.set(tag, sha);
    }
  }
  return originTags.get(name);
}

// Fetches the commit from origin if this checkout lacks it: a CI checkout has only the one it runs on.
function fetchCommit(sha) {
  if (tryRun('git', ['cat-file', '-e', `${sha}^{commit}`]).ok) return;
  const shallow = run('git', ['rev-parse', '--is-shallow-repository']).trim() === 'true';
  run('git', ['fetch', '--quiet', '--no-tags', ...(shallow ? ['--depth=1'] : []), 'origin', sha]);
}

function fileAt(sha, file) {
  const shown = tryRun('git', ['show', `${sha}:${file}`]);
  return shown.ok ? shown.out : null;
}

// The version's entry in a changelog: the lines under its "## <version>" heading, up to the next one.
function changelogEntry(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const heading = (line) => /^##\s+\[?([^\]\s]+)/.exec(line)?.[1];
  const start = lines.findIndex((line) => heading(line) === version);
  if (start < 0) return null;
  const next = lines.findIndex((line, i) => i > start && heading(line) !== undefined);
  return (
    lines
      .slice(start + 1, next < 0 ? undefined : next)
      .join('\n')
      .trim() || null
  );
}

function releaseExists(id) {
  const view = tryRun('gh', ['release', 'view', id, '--json', 'tagName']);
  if (view.ok) return true;
  if (/release not found/i.test(view.out)) return false;
  throw new Error(`gh release view failed\n${view.out.trim()}`);
}

// A version that is live on npm: tag the commit npm published, then create the tag's GitHub Release.
function tagAndRelease(dir, pkg, id) {
  const sha = tryRun('npm', ['view', id, 'gitHead']).out.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) {
    throw new Error('npm has no gitHead for it, so the commit it was published from is unknown. Tag it by hand.');
  }
  const short = sha.slice(0, 7);
  const tagged = originTag(id);
  if (tagged && tagged !== sha) {
    throw new Error(
      `the tag is on ${tagged.slice(0, 7)}, but npm published ${short}. Check it, and move the tag by hand if it is wrong.`,
    );
  }
  if (tagged) {
    console.log(`${id}: published from ${short}, tagged`);
  } else if (dryRun) {
    console.log(`${id}: published from ${short}, would tag it`);
  } else {
    fetchCommit(sha);
    const published = JSON.parse(fileAt(sha, path.posix.join(dir, 'package.json')) ?? '{}');
    if (published.name !== pkg.name || published.version !== pkg.version) {
      throw new Error(`npm published ${short}, but package.json there isn't ${id}. Tag it by hand.`);
    }
    run('git', ['push', '--quiet', 'origin', `${sha}:refs/tags/${id}`]);
    console.log(`${id}: published from ${short}, tagged ${id}`);
  }

  if (releaseExists(id)) {
    console.log(`${id}: has its GitHub Release`);
    return;
  }
  if (dryRun) {
    console.log(`${id}: would create its GitHub Release`);
    return;
  }
  fetchCommit(sha);
  const changelog = path.posix.join(dir, 'CHANGELOG.md');
  const entry = changelogEntry(fileAt(sha, changelog) ?? '', pkg.version);
  if (!entry) {
    console.warn(`${id}: ${changelog} has no entry for ${pkg.version}, so the release notes only link to npm`);
  }
  const npmLink = `On npm: [${id}](https://www.npmjs.com/package/${pkg.name}/v/${pkg.version})`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  try {
    const notes = path.join(tmp, 'notes.md');
    fs.writeFileSync(notes, entry ? `${entry}\n\n${npmLink}\n` : `${npmLink}\n`);
    const prerelease = pkg.version.includes('-') ? ['--prerelease'] : [];
    const title = `${pkg.name} ${pkg.version}`;
    run('gh', ['release', 'create', id, '--verify-tag', '--title', title, '--notes-file', notes, ...prerelease]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`${id}: GitHub Release created`);
}

const npmVersion = run('npm', ['--version']).trim();
const parts = npmVersion.split('.').map(Number);
const tooOld =
  parts[0] < MIN_NPM[0] ||
  (parts[0] === MIN_NPM[0] && (parts[1] < MIN_NPM[1] || (parts[1] === MIN_NPM[1] && parts[2] < MIN_NPM[2])));
if (tooOld && !tagOnly) {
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
    try {
      tagAndRelease(dir, pkg, id);
    } catch (err) {
      failed = true;
      console.error(`${id}: ${err.message}`);
    }
    continue;
  }
  if (tagOnly) {
    console.log(`${id}: not live on npm yet, nothing to tag`);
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
