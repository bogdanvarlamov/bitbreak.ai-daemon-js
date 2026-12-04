// Fails when a production dependency is AGPL, GPL-only, SSPL, or has no license.
// An expression with a permissive alternative ("BSD-3-Clause OR GPL-2.0") passes, because we
// use the permissive one. LGPL and MPL are allowed: they only cover changes to those packages.
//   node scripts/check-licenses.mjs            check the installed production tree
//   node scripts/check-licenses.mjs --fixture  check scripts/license-fixture.json (used to test this script)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const DENY = /^(AGPL|GPL|SSPL|UNKNOWN|UNLICENSED|CUSTOM)/i;

export function allowed(expr) {
  if (!expr || typeof expr !== 'string') return false;
  const alternatives = expr
    .replace(/[()]/g, '')
    .split(/\s+OR\s+|\//i)
    .map((s) => s.trim().replace(/\*$/, ''))
    .filter(Boolean);
  // Every AND part of at least one alternative must be acceptable.
  return alternatives.some((alt) =>
    alt.split(/\s+AND\s+/i).every((part) => !DENY.test(part.replace(/-or-later|-only|\+/gi, ''))),
  );
}

// Every package npm would install for the published packages: production dependencies only.
function installedLicenses() {
  const args = ['ls', '--all', '--omit=dev', '--parseable'];
  // npm is a .cmd script on Windows, which only cmd.exe can run. The arguments are constants.
  const [cmd, argv] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', 'npm', ...args]] : ['npm', args];
  const out = execFileSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const pkgs = {};
  for (const dir of out.split(/\r?\n/).filter(Boolean)) {
    let pj;
    try {
      pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    if (pj.private) continue;
    const lic =
      typeof pj.license === 'string'
        ? pj.license
        : pj.license?.type ||
          (Array.isArray(pj.licenses) ? pj.licenses.map((l) => l.type || l).join(' OR ') : undefined);
    pkgs[`${pj.name}@${pj.version}`] = { licenses: lic };
  }
  return pkgs;
}

const fixture = process.argv.includes('--fixture');
const pkgs = fixture
  ? JSON.parse(fs.readFileSync(new URL('./license-fixture.json', import.meta.url), 'utf8'))
  : installedLicenses();
const bad = Object.entries(pkgs)
  .filter(([name]) => !name.startsWith('@bitbreak/'))
  .map(([name, info]) => [name, Array.isArray(info.licenses) ? info.licenses.join(' OR ') : info.licenses])
  .filter(([, lic]) => !allowed(lic));

const total = Object.keys(pkgs).length;
if (bad.length) {
  console.error(`License check failed: ${bad.length} of ${total} packages are not allowed:`);
  for (const [name, lic] of bad) console.error(`  ${name}: ${lic || '(none)'}`);
  process.exit(1);
}
console.log(`License check passed: ${total} production packages.`);
