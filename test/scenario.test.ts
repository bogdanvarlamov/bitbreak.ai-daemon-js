// Two data dirs from founding to removal, through the built CLI (9.1). The two daemons run in this
// process on loopback with free ports, and every command is the built CLI in a process of its own;
// the control API is only read, to wait for the other daemon. A founder founds a private colony and
// invites with a ticket file that names a public address, such as a tunnel's, and needs its manual
// approval. A co-founder redeems the ticket from the other data dir, and waits while the founder finds
// the request in bitbreak needs and admits it. The co-founder joins, the two sign a charter into
// force, and the co-founder claims and delivers a task the founder posted, which the founder accepts.
// Both daemons then report the same state. Last, the founder removes the co-founder: the founder's
// node hangs up on the removed node and refuses it after that, so nothing it writes later counts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import { parseTicket } from '@bitbreak/sdk';
import { startDaemon, type RunningDaemon } from '../src/index.js';
import { assertPrivate, call, cli, cliJson, holdsContentKey, ok, testConfig, tmpDir, until } from './helpers.js';

const T = { timeout: 180000 };
const PUBLIC_ADDR = '/dns4/example.invalid/tcp/443/wss';

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });

/** Assert that a CLI command exited with this code, and return what it printed. */
async function exits(code: number, run: ReturnType<typeof cli>) {
  const r = await run;
  assert.equal(r.code, code, `exit code ${r.code}: ${r.stdout}${r.stderr}`);
  return r;
}

describe('two data dirs from founding to removal, through the CLI', { concurrency: false }, () => {
  let dir: string;
  let f: RunningDaemon; // the founder
  let m: RunningDaemon; // the co-founder, who joins with a ticket and is removed at the end
  let ticketFile: string;
  /** The ticket and the secret in it, which no command may print. */
  let secrets: string[];

  before(async () => {
    dir = tmpDir('scenario');
    [f, m] = await Promise.all([
      startDaemon(testConfig(path.join(dir, 'f'), {}, 'f')),
      startDaemon(testConfig(path.join(dir, 'm'), {}, 'm')),
    ]);
  });
  after(async () => {
    await Promise.all([f?.stop(), m?.stop()]);
  });

  const noSecrets = (r: { stdout: string; stderr: string }) => {
    for (const s of secrets) assert.ok(!(r.stdout + r.stderr).includes(s), 'the output holds the ticket or its secret');
  };

  test('the founder founds a private colony and invites with a ticket that names a public address', T, async () => {
    const founded = await exits(0, cli(f.dataDir, ['found', 'essays', '--private']));
    assert.match(founded.stdout, /^founded private colony "essays" \(founding\) at \/orbitdb\/\w+/);

    ticketFile = path.join(dir, 'ada.ticket');
    const invited = await exits(
      0,
      cli(f.dataDir, ['invite', '--ticket', ticketFile, '--public-addr', PUBLIC_ADDR, '--approval', 'manual']),
    );
    assert.ok(invited.stdout.includes(`the ticket is in ${ticketFile}, readable only by you`), invited.stdout);
    assertPrivate(ticketFile);
    const text = fs.readFileSync(ticketFile, 'utf8').trim();
    const ticket = parseTicket(text);
    secrets = [text, ticket.secret];
    noSecrets(invited);

    const { invitations } = await cliJson(f.dataDir, ['colony']);
    assert.deepEqual(
      invitations.map((i: any) => [i.hash, i.approval, i.uses]),
      [[ticket.invitation, 'manual', 1]],
    );
    assert.deepEqual([ticket.name, ticket.private, ticket.founder], ['essays', true, f.node.key]);
    const mainPeer = ticket.bootstrap.find((a) => a.startsWith('/ip4/127.0.0.1/'))!.split('/p2p/')[1];
    assert.ok(
      ticket.bootstrap.includes(`${PUBLIC_ADDR}/p2p/${mainPeer}`),
      `the public address, with the main host's peer id, is a bootstrap address: ${ticket.bootstrap.join(' ')}`,
    );
    const { admission } = await ok(get(f, 'status'));
    assert.deepEqual(
      ticket.admitters.map((a) => a.peer),
      [admission.peer],
      "the admitter is the founder's admission endpoint",
    );
    assert.notEqual(admission.peer, mainPeer, 'a host of its own');
  });

  test('the co-founder redeems the ticket from the other data dir, and the founder admits the request', T, async () => {
    const opening = cli(m.dataDir, ['open', ticketFile, '--name', 'Ada', '--timeout', '120']);
    const request = await until(
      async () => (await ok(get(f, 'needs'))).admissions[0],
      30000,
      'the request to reach the founder',
    );
    assert.deepEqual([request.key, request.name, request.as], [m.node.key, 'Ada', 'founding']);
    const needs = await exits(0, cli(f.dataDir, ['needs']));
    assert.ok(needs.stdout.includes(`  ${request.id}  "Ada", key ${m.node.key}`), needs.stdout);
    assert.match(
      (await exits(0, cli(f.dataDir, ['admit', request.id]))).stdout,
      new RegExp(`^admitted request ${request.id}: entry \\w+`),
    );

    const opened = await exits(0, opening);
    assert.match(opened.stdout, /^opened private colony "essays" \(founding\), with 1 member/);
    assert.ok(
      opened.stderr.includes(`admission request ${request.id}, for your member key ${m.node.key}`),
      'open showed the request id and the member key while it waited',
    );
    noSecrets(opened);

    await until(async () => (await ok(get(m, 'needs'))).admission, 30000, 'M to see its admission');
    assert.equal((await cliJson(m.dataDir, ['needs'])).admission.as, 'founding');
    assert.match((await exits(0, cli(m.dataDir, ['join', '--name', 'Ada']))).stdout, /^joined: entry \w+/);
    await until(
      async () => (await ok(get(f, 'colony'))).foundingMembers.includes(m.node.key),
      30000,
      'F to see M join',
    );
    await until(() => holdsContentKey(m), 30000, 'M to hold a content key');
    const colony = await exits(0, cli(f.dataDir, ['colony']));
    assert.ok(colony.stdout.includes(`  ${m.node.key} Ada (founding member)`), colony.stdout);
    assert.ok(!colony.stdout.includes('invitations with uses left'), 'the ticket is used');
  });

  test('the founding members sign a charter into force', T, async () => {
    const file = path.join(dir, 'charter.md');
    fs.writeFileSync(file, '# Essays\n\nWe write essays together.\n');
    const { version } = await cliJson(f.dataDir, ['propose', 'charter', file]);
    await exits(0, cli(f.dataDir, ['sign', version]));
    await until(
      async () => (await ok(get(m, 'needs'))).signatures.some((v: any) => v.id === version),
      30000,
      'M to be asked to sign',
    );
    await exits(0, cli(m.dataDir, ['sign', version]));
    for (const d of [f, m])
      await until(async () => (await ok(get(d, 'colony'))).state === 'active', 30000, 'the charter to come into force');
  });

  test('the new member claims and delivers a task the founder posted, and the founder accepts it', T, async () => {
    const file = path.join(dir, 'task.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        label: 'bees',
        worker_type: 'writer',
        instructions: 'Write about bees.',
        checks: { min_chars: 20 },
      }),
    );
    const { task } = await cliJson(f.dataDir, ['post', file]);
    await until(
      async () => (await ok(get(m, 'claimable', { types: 'writer' }))).tasks.some((t: any) => t.id === task),
      30000,
      'M to see the task',
    );
    const claimed = await exits(0, cli(m.dataDir, ['claim', `${f.node.key}/bees`]));
    assert.match(claimed.stdout, /^claimed task "bees" \w+: claim \w+, attempt 1 of 3/);
    const essay = 'Bees live in hives and make honey.';
    const { delivery } = await cliJson(m.dataDir, ['deliver', `${f.node.key}/bees`, '--text', essay]);
    await until(async () => (await ok(get(f, `tasks/${task}`))).current === delivery, 30000, 'F to see the delivery');
    assert.equal((await exits(0, cli(f.dataDir, ['results', task, '--delivery', delivery]))).stdout, `${essay}\n`);
    await exits(0, cli(f.dataDir, ['judge', task, '--accept']));
    assert.match((await exits(0, cli(f.dataDir, ['wait', task, '--timeout', '60']))).stdout, /: accepted/);
    assert.equal((await exits(0, cli(f.dataDir, ['results', task]))).stdout, `${essay}\n`);
    await until(async () => (await ok(get(m, `tasks/${task}`))).state === 'accepted', 30000, 'M to see the verdict');
  });

  test('both daemons report the same state', T, async () => {
    const report = async (d: RunningDaemon) => ({
      colony: await cliJson(d.dataDir, ['colony']),
      tasks: await cliJson(d.dataDir, ['tasks']),
      entries: (await ok(get(d, 'entries', { limit: 1000 }))).entries,
      invalid: (await ok(get(d, 'invalid'))).invalid,
    });
    await until(
      async () => {
        const [atF, atM] = await Promise.all([f, m].map(report));
        return atF.entries.length === atM.entries.length;
      },
      30000,
      'both daemons to hold the same entries',
    );
    const [atF, atM] = await Promise.all([f, m].map(report));
    assert.deepEqual(atM, atF, 'the co-founder reports what the founder does');
    assert.deepEqual(atF.invalid, [], 'no daemon wrote an entry its member was not allowed to');
  });

  test(
    'the founder removes the co-founder, whose node is cut off, and what it writes later never counts',
    T,
    async () => {
      const removed = await exits(0, cli(f.dataDir, ['remove', m.node.key, '--reason', 'the essay is done']));
      assert.match(removed.stdout, new RegExp(`^removed ${m.node.key}: entry \\w+`));
      const colony = await cliJson(f.dataDir, ['colony']);
      assert.deepEqual(
        colony.formerMembers.map((x: any) => [x.key, x.state, x.removedBy]),
        [[m.node.key, 'removed', f.node.key]],
      );
      assert.ok(!colony.members.some((x: any) => x.key === m.node.key));
      await until(async () => (await ok(get(m, 'status'))).peers === 0, 30000, "the founder's node to hang up on M");

      // The removed node may have received the removal before the hang-up, and then refuses to write;
      // if not, it writes to its own copy of the log, which the founder's node no longer takes.
      const late = await cli(m.dataDir, ['record', 'rec:test/note', '-', '--json'], { input: '{"text":"after"}' });
      const entry = late.code === 0 ? JSON.parse(late.stdout).entry : null;
      if (late.code !== 0) assert.match(late.stderr, /"code":"(not_allowed|no_content_key)"/, late.stderr);
      await sleep(3000);
      const status = await ok(get(m, 'status'));
      assert.equal(status.peers, 0, 'the founder refuses the removed node');
      const atF = (await ok(get(f, 'entries', { limit: 1000 }))).entries.map((e: any) => e.hash);
      if (entry) assert.ok(!atF.includes(entry), "the removed node's later entry never reached the founder");
      assert.equal((await ok(get(f, 'status'))).peers, 0);
    },
  );
});
