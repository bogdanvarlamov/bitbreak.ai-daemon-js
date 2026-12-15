// Three daemons from founding to work, through the CLI and the control API (9.1). The daemons run in
// this process on loopback with free ports, and every CLI command is the built CLI in a process of
// its own. A founder founds a private colony with a password through the CLI and invites a
// co-founder, who opens it from the details file and joins. The two sign a charter into force that
// makes the co-founder the reviewer. A third member makes its key before it runs a daemon, is invited
// by the co-founder, reads the charter and joins by accepting it. The members then run a plan: a
// claim and a delivery made by separate CLI commands, a delivery the checks keep from being accepted
// and that is sent back, a rejection and a replacement, a claim made through the API and delivered
// through the CLI, and a binary result. Every daemon must then report the same state.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseColonyDetails } from '@bitbreak/sdk';
import { startDaemon, type RunningDaemon } from '../src/index.js';
import { assertPrivate, call, cli, cliError, cliJson, ok, testConfig, tmpDir, until } from './helpers.js';

const T = { timeout: 180000 };

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });
const post = (d: RunningDaemon, route: string, json: unknown = {}) => call(d, 'POST', route, { json });

/** A charter whose rules make `reviewer` the colony's reviewer. */
const charterText = (reviewer: string) =>
  `# Essays\n\nWe write essays together.\n\n\`\`\`json bitbreak-rules\n${JSON.stringify({ roles: { reviewer: [reviewer] } }, null, 2)}\n\`\`\`\n`;

/** Assert that a CLI command exited with this code, and return what it printed. */
async function exits(code: number, run: ReturnType<typeof cli>) {
  const r = await run;
  assert.equal(r.code, code, `exit code ${r.code}: ${r.stdout}${r.stderr}`);
  return r;
}

describe('three daemons from founding to work, through the CLI and the control API', { concurrency: false }, () => {
  let dir: string;
  let f: RunningDaemon; // the founder
  let c: RunningDaemon; // the co-founder, whom the charter makes the reviewer
  let m: RunningDaemon; // the member who joins once the charter is in force; its daemon starts later

  before(async () => {
    dir = tmpDir('scenario');
    [f, c] = await Promise.all([
      startDaemon(testConfig(path.join(dir, 'f'), {}, 'f')),
      startDaemon(testConfig(path.join(dir, 'c'), {}, 'c')),
    ]);
  });
  after(async () => {
    await Promise.all([f?.stop(), c?.stop(), m?.stop()]);
  });

  /** Wait until a daemon's member can claim the task. */
  const claimable = (d: RunningDaemon, task: string, type: string) =>
    until(
      async () => (await ok(get(d, 'claimable', { types: type }))).tasks.some((t: any) => t.id === task),
      30000,
      `${task} to be claimable`,
    );
  /** Wait until a daemon sees the delivery as its task's current one. */
  const current = (d: RunningDaemon, task: string, delivery: string) =>
    until(async () => (await ok(get(d, `tasks/${task}`))).current === delivery, 30000, `${delivery} to be current`);
  const stateIs = (d: RunningDaemon, task: string, state: string) =>
    until(async () => (await ok(get(d, `tasks/${task}`))).state === state, 30000, `${task} to be ${state}`);

  test(
    'the founder founds a private colony with the CLI, and the co-founder joins from a details file',
    T,
    async () => {
      assert.equal((await exits(0, cli(c.dataDir, ['key']))).stdout.trim(), c.node.key, 'bitbreak key asks the daemon');

      const foundFile = path.join(dir, 'essays.details');
      const founded = await exits(
        0,
        cli(f.dataDir, ['found', 'essays', '--details', foundFile, '--private', '--password'], {
          input: 'words we share\n',
        }),
      );
      assert.match(founded.stdout, /^founded colony "essays" \(founding\) at \/orbitdb\/\w+/);
      assert.ok(founded.stdout.includes(`its details are in ${foundFile}, readable only by you`), founded.stdout);
      assertPrivate(foundFile);
      const details = parseColonyDetails(fs.readFileSync(foundFile, 'utf8'));
      assert.equal(details.password, 'words we share');
      assert.match(details.networkKey ?? '', /^[0-9a-f]{64}$/);
      for (const secret of [details.networkKey!, details.password!])
        assert.ok(!(founded.stdout + founded.stderr).includes(secret), 'the output holds none of the secrets');

      const inviteFile = path.join(dir, 'co-founder.details');
      const invited = await cliJson(f.dataDir, ['invite', c.node.key, '--details', inviteFile]);
      assert.deepEqual(Object.keys(invited).sort(), ['detailsFile', 'invitation'], 'the details go only to the file');
      assert.equal(invited.detailsFile, inviteFile);
      assertPrivate(inviteFile);

      const opened = await exits(0, cli(c.dataDir, ['open', inviteFile]));
      assert.match(opened.stdout, /^opened colony "essays" \(founding\)/);
      await until(
        async () => (await ok(get(c, 'needs'))).invitation?.hash === invited.invitation,
        30000,
        'C to see its invitation',
      );
      assert.equal((await cliJson(c.dataDir, ['needs'])).invitation.as, 'founding');
      assert.match((await exits(0, cli(c.dataDir, ['join', '--name', 'Co-founder']))).stdout, /^joined: entry \w+/);
      await until(
        async () => (await ok(get(f, 'colony'))).foundingMembers.includes(c.node.key),
        30000,
        'F to see C join',
      );
      const colony = await cliJson(f.dataDir, ['colony']);
      assert.equal(colony.state, 'founding');
      assert.deepEqual(colony.foundingMembers, [f.node.key, c.node.key]);
      assert.equal(colony.members.find((x: any) => x.key === c.node.key)?.name, 'Co-founder');
      assert.deepEqual([colony.private, colony.encrypted], [true, true]);
    },
  );

  test('the founding members sign a charter into force with the CLI', T, async () => {
    const file = path.join(dir, 'charter.md');
    fs.writeFileSync(file, charterText(c.node.key));
    const { version } = await cliJson(f.dataDir, ['propose', 'charter', file]);
    assert.match((await exits(0, cli(f.dataDir, ['sign', version]))).stdout, new RegExp(`^signed ${version}: entry`));
    await until(
      async () => (await ok(get(c, 'needs'))).signatures.some((v: any) => v.id === version),
      30000,
      'C to be asked to sign',
    );
    await exits(0, cli(c.dataDir, ['sign', version]));
    for (const d of [f, c])
      await until(async () => (await ok(get(d, 'colony'))).state === 'active', 30000, 'the charter to come into force');
    const colony = await cliJson(c.dataDir, ['colony']);
    assert.equal(colony.charter.id, version);
    assert.deepEqual(colony.roles, { reviewer: [c.node.key] });
    assert.match(
      (await exits(0, cli(f.dataDir, ['docs', 'charter']))).stdout,
      new RegExp(`^charter: ${version} in force`),
    );
  });

  test('a third member makes its key without a daemon, and joins by accepting the charter', T, async () => {
    const mDir = path.join(dir, 'm');
    const key = (await exits(0, cli(mDir, ['key']))).stdout.trim();
    assert.match(key, /^0[23][0-9a-f]{64}$/, 'bitbreak key made a key without a daemon');
    assert.equal((await exits(0, cli(mDir, ['key']))).stdout.trim(), key, 'and keeps it');

    const file = path.join(dir, 'member.details');
    const invited = await cliJson(c.dataDir, ['invite', key, '--details', file]);
    assertPrivate(file);
    m = await startDaemon(testConfig(mDir, {}, 'm'));
    assert.equal(m.node.key, key, 'the daemon runs the key the CLI made');
    assert.match((await exits(0, cli(m.dataDir, ['open', file]))).stdout, /^opened colony "essays"/);
    await until(
      async () => {
        const [needs, colony] = await Promise.all([ok(get(m, 'needs')), ok(get(m, 'colony'))]);
        return needs.invitation?.hash === invited.invitation && colony.state === 'active';
      },
      30000,
      'M to see its invitation and the charter in force',
    );
    assert.equal((await cliJson(m.dataDir, ['needs'])).invitation.as, 'member', 'founding membership closed');
    const { charter } = await ok(get(m, 'colony'));
    const doc = await exits(0, cli(m.dataDir, ['doc', charter.id]));
    assert.match(doc.stdout, new RegExp(`^charter version ${charter.id}: in-force`));
    assert.ok(doc.stdout.includes('We write essays together.'), doc.stdout);
    await exits(0, cli(m.dataDir, ['join', '--name', 'Member']));
    for (const d of [f, c, m])
      await until(
        async () => (await ok(get(d, 'colony'))).members.some((x: any) => x.key === key),
        30000,
        'every daemon to see M join',
      );
    for (const d of [f, c, m]) {
      const colony = await ok(get(d, 'colony'));
      assert.deepEqual(colony.foundingMembers, [f.node.key, c.node.key]);
      const member = colony.members.find((x: any) => x.key === key);
      assert.deepEqual([member.name, member.founding], ['Member', false]);
    }
  });

  test('the members run a plan through the CLI and the control API', T, async () => {
    const fk = f.node.key;
    const writing = (label: string, instructions: string, more: object = {}) => ({
      label,
      worker_type: 'writer',
      instructions,
      judge: 'role:reviewer',
      ...more,
    });
    const planFile = path.join(dir, 'plan.json');
    fs.writeFileSync(
      planFile,
      JSON.stringify({
        name: 'essay',
        tasks: [
          writing('outline', 'Outline an essay on bees', { checks: { min_chars: 20 } }),
          writing('draft', 'Draft the essay from the outline', { inputs: ['outline'] }),
          { label: 'cover', worker_type: 'illustrator', instructions: 'Draw a cover', inputs: ['draft'] },
        ],
      }),
    );
    const posted = await cliJson(f.dataDir, ['plan', planFile]);
    assert.equal(posted.plan, 'essay');
    const ids: Record<string, string> = posted.tasks;

    // The outline, through the CLI, with a claim and a delivery made by separate commands. The task's
    // checks keep the reviewer from accepting the first delivery, which it sends back.
    await claimable(m, ids.outline, 'writer');
    const claimed = await exits(0, cli(m.dataDir, ['claim', `${fk}/outline`]));
    assert.match(claimed.stdout, /^claimed task "outline" \w+: claim \w+, attempt 1 of 3/);
    assert.match(claimed.stdout, /the daemon holds the claim until /);
    const held = (await ok(get(m, 'claims'))).claims;
    assert.deepEqual(
      held.map((h: any) => [h.task, h.session]),
      [[ids.outline, null]],
      'the daemon holds the claim between the commands',
    );
    const short = await cliJson(m.dataDir, ['deliver', `${fk}/outline`, '--text', 'Bees.']);
    assert.equal(short.claim, held[0].claim, 'the delivery is on the claim the earlier command made');
    assert.deepEqual((await ok(get(m, 'claims'))).claims, [], 'a delivered claim is no longer held');
    await exits(2, cli(f.dataDir, ['wait', ids.outline, '--timeout', '0']));
    assert.match((await exits(2, cli(f.dataDir, ['results', ids.outline]))).stderr, /no accepted result yet/);
    await current(c, ids.outline, short.delivery);
    const read = await exits(0, cli(c.dataDir, ['results', ids.outline, '--delivery', short.delivery]));
    assert.equal(read.stdout, 'Bees.\n', 'the reviewer reads the delivery before judging it');
    await cliError(c.dataDir, ['judge', ids.outline, '--accept'], 'checks_failed', 'checks-failed');
    const sentBack = await exits(0, cli(c.dataDir, ['judge', ids.outline, '--send-back', '--note', 'Name the parts']));
    assert.match(sentBack.stdout, new RegExp(`^sent back delivery ${short.delivery}`));
    await claimable(m, ids.outline, 'writer');
    const again = await exits(0, cli(m.dataDir, ['claim', ids.outline]));
    assert.match(again.stdout, /attempt 2 of 3/);
    assert.match(again.stdout, /last reason: Name the parts/);
    const outline = await cliJson(m.dataDir, ['deliver', ids.outline, '--text', 'Outline: bees, hives and honey']);
    await current(c, ids.outline, outline.delivery);
    await exits(0, cli(c.dataDir, ['judge', ids.outline, '--accept', '--note', 'Good']));
    assert.match(
      (await exits(0, cli(f.dataDir, ['wait', ids.outline, '--timeout', '60']))).stdout,
      /^task "outline" \w+: accepted/,
    );
    assert.equal((await exits(0, cli(f.dataDir, ['results', ids.outline]))).stdout, 'Outline: bees, hives and honey\n');

    // The draft, through the API. The reviewer rejects it, and the founder replaces it with the CLI.
    await claimable(m, ids.draft, 'writer');
    const draftClaim = await ok(post(m, 'claims', { task: ids.draft }));
    assert.equal(draftClaim.inputs[ids.outline].text, 'Outline: bees, hives and honey', 'the claim brings its inputs');
    const wasps = await ok(
      post(m, `claims/${draftClaim.claim}/deliver`, { text: 'A draft about wasps', model: 'pen' }),
    );
    await current(c, ids.draft, wasps.delivery);
    await ok(post(c, `deliveries/${wasps.delivery}/judge`, { verdict: 'reject', note: 'Off topic' }));
    assert.match(
      (await exits(3, cli(f.dataDir, ['wait', ids.draft, '--timeout', '60']))).stdout,
      /^task "draft" \w+: rejected, stuck/,
    );
    const stuck = (await ok(get(f, 'plans'))).plans.find((p: any) => p.name === 'essay');
    assert.deepEqual([stuck.stuck, stuck.blocked], [[ids.draft], [ids.cover]]);
    const redo = await cliJson(f.dataDir, ['plan', 'add', 'essay', '-'], {
      input: JSON.stringify(
        writing('draft-2', 'Draft the essay from the outline, on bees', { inputs: ['outline'], replaces: ids.draft }),
      ),
    });

    // The replacement, claimed through the API and delivered from a file through the CLI.
    await claimable(m, redo.task, 'writer');
    const redoClaim = await ok(post(m, 'claims', { task: redo.task }));
    const draftFile = path.join(dir, 'draft.md');
    fs.writeFileSync(draftFile, '# Bees\n\nBees live in hives and make honey.\n');
    const delivered = await cliJson(m.dataDir, ['deliver', redo.task, '--file', draftFile]);
    assert.equal(delivered.claim, redoClaim.claim, 'the CLI delivers on the claim made through the API');
    await current(c, redo.task, delivered.delivery);
    await ok(post(c, `deliveries/${delivered.delivery}/judge`, { verdict: 'accept' }));
    await stateIs(f, redo.task, 'accepted');
    const markdown = await cliJson(f.dataDir, ['results', `${fk}/draft-2`]);
    assert.deepEqual(
      [markdown.label, markdown.contentType, markdown.text],
      ['draft-2', 'text/markdown', '# Bees\n\nBees live in hives and make honey.\n'],
    );

    // The cover, through the CLI: a binary file, judged by the founder, who posted it.
    await claimable(m, ids.cover, 'illustrator');
    const cover = await exits(0, cli(m.dataDir, ['claim', ids.cover]));
    assert.match(cover.stdout, new RegExp(`input "draft-2" ${redo.task}: \\d+ bytes of text/markdown`));
    const png = crypto.randomBytes(30000);
    const pngFile = path.join(dir, 'cover.png');
    fs.writeFileSync(pngFile, png);
    const drawn = await cliJson(m.dataDir, ['deliver', ids.cover, '--file', pngFile]);
    await current(f, ids.cover, drawn.delivery);
    await exits(0, cli(f.dataDir, ['judge', ids.cover, '--accept']));
    const out = path.join(dir, 'cover-result.png');
    const saved = await cliJson(f.dataDir, ['results', ids.cover, '--out', out]);
    assert.deepEqual([saved.contentType, saved.bytes, saved.out], ['image/png', png.length, out]);
    assert.deepEqual(fs.readFileSync(out), png);

    await exits(0, cli(f.dataDir, ['plan', 'close', 'essay']));
    const essay = (await ok(get(f, 'plans'))).plans.find((p: any) => p.name === 'essay');
    assert.deepEqual(essay.tasks, [ids.outline, ids.draft, ids.cover, redo.task]);
    assert.equal(essay.complete, true);
    await stateIs(m, ids.cover, 'accepted');
    const listed = await cliJson(m.dataDir, ['tasks', '--plan', 'essay']);
    assert.deepEqual(
      listed.tasks.map((t: any) => [t.label, t.state]),
      [
        ['outline', 'accepted'],
        ['draft', 'rejected'],
        ['cover', 'accepted'],
        ['draft-2', 'accepted'],
      ],
    );
  });

  test('every daemon reports the same state', T, async () => {
    const hashes = async (d: RunningDaemon) =>
      (await ok(get(d, 'entries', { limit: 1000 }))).entries.map((e: any) => e.hash).join(' ');
    await until(
      async () => {
        const [atF, atC, atM] = await Promise.all([f, c, m].map(hashes));
        return atC === atF && atM === atF;
      },
      30000,
      'every daemon to hold the same entries',
    );
    const report = async (d: RunningDaemon) => ({
      colony: await ok(get(d, 'colony')),
      tasks: await ok(get(d, 'tasks')),
      plans: await ok(get(d, 'plans')),
      entries: await ok(get(d, 'entries', { limit: 1000 })),
      invalid: await ok(get(d, 'invalid')),
    });
    const [atF, atC, atM] = await Promise.all([f, c, m].map(report));
    assert.deepEqual(atC, atF, 'the co-founder reports what the founder does');
    assert.deepEqual(atM, atF, 'the member reports what the founder does');
    assert.deepEqual(atF.invalid.invalid, [], 'no daemon wrote an entry its member was not allowed to');
  });
});
