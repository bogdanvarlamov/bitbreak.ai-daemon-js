// The control API's routes, through HTTP, on two daemons in one private colony: founding,
// invitations with tickets and ticket files, opening and joining, documents, tasks with text and
// binary results, plans, records, blocks, what needs a member, following with long polls, error
// answers, and, with a third daemon, manual approval, refusal, revocation and removal. Then, on two
// more daemons in a public colony, the claimable route under a narrowed trust setting.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startDaemon, type RunningDaemon } from '../src/index.js';
import { parseTicket } from '@bitbreak/sdk';
import { assertPrivate, bringIn, call, holdsContentKey, ok, refused, testConfig, tmpDir, until } from './helpers.js';

const T = { timeout: 120000 };

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });
const post = (d: RunningDaemon, route: string, json: unknown = {}) => call(d, 'POST', route, { json });

/** A valid CIDv1 (raw, sha2-256) of bytes nobody stored: 'b' and the base32 of 0x01 0x55 0x12 0x20 <digest>. */
function unknownCid(): string {
  const bytes = Buffer.concat([
    Buffer.from([0x01, 0x55, 0x12, 0x20]),
    crypto.createHash('sha256').update('nobody').digest(),
  ]);
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let cid = 'b';
  for (let i = 0; i < bits.length; i += 5) cid += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return cid;
}

describe('control API routes', { concurrency: false }, () => {
  let a: RunningDaemon;
  let b: RunningDaemon;
  let dir: string;

  before(async () => {
    dir = tmpDir('routes');
    a = await startDaemon(testConfig(path.join(dir, 'a'), {}, 'a'));
    b = await startDaemon(testConfig(path.join(dir, 'b'), {}, 'b'));
  });
  after(async () => {
    await Promise.all([a?.stop(), b?.stop()]);
  });

  /** Wait until B can claim the task. */
  const claimableOnB = (task: string, type: string) =>
    until(
      async () => (await ok(get(b, 'claimable', { types: type }))).tasks.some((t: any) => t.id === task),
      30000,
      `B to see task ${task}`,
    );
  /** Wait until A sees the delivery as its task's current one. */
  const currentOnA = (task: string, delivery: string) =>
    until(async () => (await ok(get(a, `tasks/${task}`))).current === delivery, 30000, `A to see ${delivery}`);

  test('the key, status and ontology; founding; invitations with tickets; opening and joining', T, async () => {
    assert.deepEqual(await ok(get(a, 'key')), { key: a.node.key });
    assert.equal((await ok(get(a, 'status'))).colony, null);
    const ontology = await ok(get(a, 'ontology'));
    assert.ok(ontology.text.length > 1000);
    assert.match(ontology.sha256, /^[0-9a-f]{64}$/);
    assert.equal(ontology.colony, null);
    await refused(get(a, 'colony'), 409, 'no_colony');

    const founded = await ok(post(a, 'colony/found', { name: 'routes', private: true }));
    assert.deepEqual(Object.keys(founded), ['colony']);
    assert.deepEqual([founded.colony.name, founded.colony.state, founded.colony.private], ['routes', 'founding', true]);
    await refused(post(a, 'colony/found', { name: 'again' }), 409, 'colony_mismatch');
    const status = await ok(get(a, 'status'));
    assert.equal(status.colony.private, true);
    assert.match(status.admission.peer, /^12D3/, 'the admission endpoint runs while the node holds a colony');

    await refused(post(a, 'invitations', { ticketFile: 'x.ticket' }), 400, 'bad_request', 'invalid-ticket-file');
    await refused(
      post(a, 'invitations', { ticketFile: path.join(dir, 'nowhere', 'x.ticket') }),
      400,
      'bad_request',
      'invalid-ticket-file',
    );
    await refused(post(a, 'invitations', { uses: 'two' }), 400, 'bad_request', 'invalid-body');
    assert.deepEqual((await ok(get(a, 'colony'))).invitations, [], 'a refused invitation writes nothing');

    const other = await ok(post(a, 'invitations', { uses: 2, expiresInMs: 600000, untilInMs: 3600000 }));
    assert.match(other.ticket, /^bitbreak-invite:\S+$/);
    const inv = (await ok(get(a, 'colony'))).invitations.find((i: any) => i.hash === other.invitation);
    assert.deepEqual([inv.as, inv.uses, inv.approval, inv.admissions], ['founding', 2, 'manual', []]);
    assert.ok(inv.expires - inv.ts >= 590000 && inv.expires - inv.ts <= 610000, 'expires in 10 minutes');
    assert.ok(inv.until > inv.expires, 'the membership ends in an hour');

    const ticketFile = path.join(dir, 'b.ticket');
    const invited = await ok(
      post(a, 'invitations', { approval: 'auto', publicAddrs: ['/dns4/example.invalid/tcp/443/wss'], ticketFile }),
    );
    assert.deepEqual(Object.keys(invited).sort(), ['invitation', 'ticketFile'], 'the ticket goes only to the file');
    assert.equal(invited.ticketFile, ticketFile);
    assertPrivate(ticketFile);
    const ticket = parseTicket(fs.readFileSync(ticketFile, 'utf8'));
    assert.equal(ticket.invitation, invited.invitation);
    assert.ok(
      ticket.bootstrap.some((m) => m.startsWith('/dns4/example.invalid/tcp/443/wss/p2p/')),
      'the public address is in the ticket, with the peer id',
    );
    assert.deepEqual(
      ticket.admitters.map((x) => x.peer),
      [status.admission.peer],
    );

    await refused(post(b, 'colony/open', {}), 400, 'bad_request', 'ticket-required');
    await refused(post(b, 'colony/open', { ticket: 'not a ticket' }), 400, 'bad_request', 'invalid-ticket');
    await refused(
      post(b, 'colony/open', { ticketFile: path.join(dir, 'missing.ticket') }),
      400,
      'bad_request',
      'invalid-ticket-file',
    );
    const opened = await ok(post(b, 'colony/open', { ticketFile }));
    assert.deepEqual([opened.colony.name, opened.colony.private], ['routes', true]);
    await until(async () => (await ok(get(b, 'needs'))).admission, 30000, 'B to see its admission');
    assert.equal((await ok(get(b, 'needs'))).admission.as, 'founding');
    assert.ok((await ok(post(b, 'join', { name: 'bee' }))).entry);
    await until(
      async () => (await ok(get(a, 'colony'))).foundingMembers.includes(b.node.key),
      30000,
      'A to see B join',
    );
    await until(() => holdsContentKey(b), 30000, 'B to hold a content key');
    assert.equal((await ok(get(b, 'status'))).colony.name, 'routes');
  });
  test('documents: propose, sign, decline and read', T, async () => {
    const { version } = await ok(post(a, 'documents', { kind: 'charter', text: '# Charter\n\nWe write.\n' }));
    await ok(post(a, `documents/${version}/sign`));
    await until(async () => (await get(b, `documents/${version}`)).status === 200, 30000, 'B to see the charter');
    await ok(post(b, `documents/${version}/sign`));
    await until(
      async () => (await ok(get(a, 'colony'))).state === 'active' && (await ok(get(b, 'colony'))).state === 'active',
      30000,
      'the charter to come into force',
    );
    const { documents } = await ok(get(a, 'documents', { kind: 'charter' }));
    assert.equal(documents.length, 1);
    assert.equal(documents[0].inForce, version);
    assert.equal((await ok(get(b, `documents/${version}`))).state, 'in-force');

    const playbook = (await ok(post(a, 'documents', { kind: 'playbook', text: 'Be brief.' }))).version;
    await until(async () => (await get(b, `documents/${playbook}`)).status === 200, 30000, 'B to see the playbook');
    await ok(post(b, `documents/${playbook}/decline`, { reason: 'too short' }));
    await until(async () => (await ok(get(a, `documents/${playbook}`))).state === 'declined', 30000, 'the decline');
    await refused(get(a, 'documents/nothere1'), 404, 'not_found', 'unknown-version');
  });

  test('tasks: post, wait, claim with inputs, renew, deliver text, judge and read the result', T, async () => {
    const { task } = await ok(
      post(a, 'tasks', { label: 'line', worker_type: 'writing', instructions: 'Write a line.' }),
    );
    const next = (
      await ok(post(a, 'tasks', { label: 'next', worker_type: 'writing', instructions: 'Go on.', inputs: ['line'] }))
    ).task;
    await claimableOnB(task, 'writing');
    const waiting = get(a, `tasks/${task}/wait`, { from: 'queued', timeoutMs: 60000 });
    const claimed = await ok(post(b, 'claims', { task }));
    assert.equal(claimed.task.id, task);
    assert.equal(claimed.task.state, 'claimed');
    assert.deepEqual(claimed.inputs, {});
    assert.equal((await ok(waiting)).state, 'claimed', 'the wait ends when the claim arrives');
    await until(async () => (await get(b, `tasks/${next}`)).status === 200, 30000, 'B to see the second task');
    await refused(post(b, 'claims', { task: next }), 409, 'wrong_state', 'inputs-not-ready');

    assert.ok((await ok(post(b, `claims/${claimed.claim}/renew`, { leaseMs: 120000 }))).entry);
    const { delivery } = await ok(post(b, `claims/${claimed.claim}/deliver`, { text: 'a line', model: 'pen' }));
    await currentOnA(task, delivery);
    await refused(get(a, `tasks/${task}/result`), 409, 'wrong_state', 'not-accepted');
    await refused(post(b, `deliveries/${delivery}/judge`, { verdict: 'accept' }), 403, 'not_allowed', 'not-judge');
    assert.ok((await ok(post(a, `deliveries/${delivery}/judge`, { verdict: 'accept', note: 'good' }))).entry);
    assert.equal((await ok(get(a, `tasks/${task}/wait`))).state, 'accepted');
    const result = await ok(get(a, `tasks/${task}/result`));
    assert.equal(result.text, 'a line');
    assert.equal(result.contentType, 'text/plain');
    assert.equal(result.bytes, 6);
    assert.equal(result.delivery, delivery);
    assert.equal(result.record.model, 'pen');

    assert.equal((await ok(get(a, `tasks/${encodeURIComponent(`${a.node.key}/line`)}`))).id, task);
    const accepted = await ok(get(a, 'tasks', { state: 'accepted', workerType: 'writing' }));
    assert.deepEqual(
      accepted.tasks.map((t: any) => t.label),
      ['line'],
    );

    await claimableOnB(next, 'writing');
    const withInput = await ok(post(b, 'claims', { task: next }));
    assert.equal(withInput.inputs[task].text, 'a line');
    assert.ok((await ok(post(b, `claims/${withInput.claim}/release`))).entry);

    const idle = (await ok(post(a, 'tasks', { label: 'idle', worker_type: 'nobody', instructions: 'Wait.' }))).task;
    const started = Date.now();
    assert.equal((await ok(get(a, `tasks/${idle}/wait`, { from: 'queued', timeoutMs: 300 }))).state, 'queued');
    assert.ok(Date.now() - started >= 250, 'the wait lasts until its time limit');
  });

  test('binary deliveries and results, and blocks, travel as raw bytes', T, async () => {
    const { task } = await ok(post(a, 'tasks', { label: 'png', worker_type: 'image', instructions: 'Draw.' }));
    await claimableOnB(task, 'image');
    const { claim } = await ok(post(b, 'claims', { task }));
    const png = crypto.randomBytes(40000);
    const { delivery } = await ok(call(b, 'POST', `claims/${claim}/deliver`, { bytes: png, contentType: 'image/png' }));
    await currentOnA(task, delivery);
    await ok(post(a, `deliveries/${delivery}/judge`, { verdict: 'accept' }));
    const r = await get(a, `tasks/${task}/result`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('x-bitbreak-delivery'), delivery);
    assert.deepEqual(r.bytes, png);

    const block = Buffer.from([0, 1, 2, 255]);
    const put = await ok(call(a, 'POST', 'blocks', { bytes: block, contentType: 'application/json' }));
    assert.equal(put.bytes, 4);
    const got = await get(b, `blocks/${put.cid}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(got.bytes, block);
    await refused(get(a, `blocks/${unknownCid()}`, { timeoutMs: 500 }), 404, 'block_not_found');
  });

  test('plans, records, withdrawing, failing and releasing', T, async () => {
    const plan = await ok(
      post(a, 'plans', {
        name: 'book',
        tasks: [
          { label: 'chapter', worker_type: 'writing', instructions: 'Write.', inputs: ['outline'] },
          { label: 'outline', worker_type: 'writing', instructions: 'Outline.' },
        ],
      }),
    );
    assert.equal(plan.plan, 'book');
    assert.deepEqual(Object.keys(plan.tasks).sort(), ['chapter', 'outline']);
    const { task: epilogue } = await ok(
      post(a, 'plans/book/tasks', { label: 'epilogue', worker_type: 'nobody', instructions: 'End.' }),
    );
    await refused(
      post(a, 'plans/none/tasks', { label: 'x', instructions: 'x' }),
      422,
      'invalid_reference',
      'unknown-plan',
    );
    assert.ok((await ok(post(a, 'plans/book/close'))).entry);
    const book = (await ok(get(a, 'plans'))).plans.find((p: any) => p.name === 'book');
    assert.ok(book.closed);
    assert.equal(book.tasks.length, 3);
    assert.ok((await ok(post(a, `tasks/${epilogue}/withdraw`, { reason: 'not needed' }))).entry);
    assert.equal((await ok(get(a, `tasks/${epilogue}`))).state, 'withdrawn');

    assert.ok((await ok(post(a, 'records', { kind: 'rec:test/note', content: { text: 'hello' } }))).entry);
    await refused(post(a, 'records', { kind: 'note', content: {} }), 400, 'bad_request');

    await claimableOnB(plan.tasks.outline, 'writing');
    const first = await ok(post(b, 'claims', { task: plan.tasks.outline }));
    assert.ok((await ok(post(b, `claims/${first.claim}/fail`, { reason: 'no ideas' }))).entry);
    const second = await ok(post(b, 'claims', { task: plan.tasks.outline }));
    assert.ok((await ok(post(b, `claims/${second.claim}/release`))).entry);
    const outline = await until(async () => {
      const t = await ok(get(a, `tasks/${plan.tasks.outline}`));
      return t.claims.length === 2 && t.claims.every((c: any) => c.ended) && t;
    });
    assert.equal(outline.attemptsUsed, 1, 'a failure uses an attempt and a release does not');
    assert.equal(outline.lastReason, 'no ideas');
  });

  test('what needs a member, and following entries, with long polls', T, async () => {
    const needs = await ok(get(a, 'needs'));
    for (const part of ['tasks', 'verdicts', 'signatures']) assert.ok(Array.isArray(needs[part]), part);
    assert.equal(typeof needs.cursor, 'string');
    const { task } = await ok(post(a, 'tasks', { label: 'needs-me', worker_type: 'writing', instructions: 'Hi.' }));
    const waiting = get(a, 'needs', { wait: 60000, cursor: needs.cursor });
    await claimableOnB(task, 'writing');
    const { claim } = await ok(post(b, 'claims', { task }));
    const { delivery } = await ok(post(b, `claims/${claim}/deliver`, { text: 'hi' }));
    const woke = await ok(waiting);
    assert.ok(
      woke.verdicts.some((v: any) => v.delivery.id === delivery),
      'the wait ends when a verdict is owed',
    );
    const quiet = await ok(get(a, 'needs', { wait: 300, cursor: woke.cursor }));
    assert.equal(quiet.cursor, woke.cursor, 'nothing new');
    assert.equal((await ok(get(b, 'needs', { key: a.node.key }))).key, a.node.key);

    const first = await ok(get(a, 'entries', { named: 'laws', limit: 1 }));
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].kind, 'genesis');
    const rest = await ok(get(a, 'entries', { named: 'laws', cursor: first.cursor, limit: 1000 }));
    assert.ok(rest.entries.length > 3);
    assert.ok(rest.entries.every((e: any) => e.kind !== 'genesis'));
    const notes = await ok(get(a, 'entries', { kind: 'rec:test/note' }));
    const nothing = await ok(get(a, 'entries', { kind: 'rec:test/note', cursor: notes.cursor, wait: 300 }));
    assert.deepEqual(nothing.entries, []);
    assert.equal(nothing.cursor, notes.cursor);

    const onB = await until(async () => {
      const page = await ok(get(b, 'entries', { kind: 'rec:test/note' }));
      return page.entries.length > 0 && page;
    });
    const following = get(b, 'entries', { kind: 'rec:test/note', cursor: onB.cursor, wait: 60000 });
    const { entry } = await ok(post(a, 'records', { kind: 'rec:test/note', content: { text: 'later' } }));
    assert.deepEqual(
      (await ok(following)).entries.map((e: any) => e.hash),
      [entry],
    );

    const owed = await ok(get(a, 'entries', { named: 'verdicts-i-owe' }));
    assert.ok(owed.entries.some((e: any) => e.hash === delivery));
    assert.deepEqual((await ok(get(a, 'invalid'))).invalid, []);
    await refused(get(a, 'entries', { named: 'everything' }), 400, 'bad_request', 'invalid-filter');
    await refused(get(a, 'entries', { cursor: 'nope' }), 400, 'bad_request', 'invalid-cursor');
    await refused(get(a, 'needs', { wait: 10, cursor: 'nope' }), 400, 'bad_request', 'invalid-cursor');
  });

  test('malformed requests and refusals answer with their codes', T, async () => {
    const r = await call(a, 'POST', 'tasks', { bytes: Buffer.from('{not json'), contentType: 'application/json' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.rule, 'invalid-json');
    await refused(get(a, 'tasks/nothere1'), 404, 'not_found', 'unknown-task');
    await refused(get(a, 'tasks/nothere1/wait', { from: 'sleeping' }), 400, 'bad_request', 'invalid-query');
    await refused(get(a, 'needs', { wait: 'soon' }), 400, 'bad_request', 'invalid-query');
    await refused(post(a, 'tasks', { label: 'bad', instructions: 'x', attempts: 0 }), 400, 'bad_request');
    await refused(post(a, 'claims', { task: 'nothere1' }), 422, 'invalid_reference');
    await refused(call(a, 'DELETE', 'tasks'), 404, 'not_found', 'unknown-route');

    const { task } = await ok(post(a, 'tasks', { label: 'held', worker_type: 'writing', instructions: 'Mine.' }));
    await claimableOnB(task, 'writing');
    const { claim } = await ok(post(b, 'claims', { task }));
    await until(async () => (await ok(get(a, `tasks/${task}`))).claims.length === 1, 30000, 'A to see the claim');
    await refused(post(a, 'claims', { task }), 409, 'claimed', 'lease-live');
    await ok(post(b, `claims/${claim}/release`));
  });

  test('held claims and sessions', T, async () => {
    const { task } = await ok(post(a, 'tasks', { label: 'in-session', worker_type: 'writing', instructions: 'Do.' }));
    const plain = (await ok(post(a, 'tasks', { label: 'no-session', worker_type: 'writing', instructions: 'Do.' })))
      .task;
    await claimableOnB(task, 'writing');
    await claimableOnB(plain, 'writing');
    await refused(post(b, 'claims', { task, session: 'nope' }), 404, 'not_found', 'unknown-session');
    assert.equal((await ok(get(b, `tasks/${task}`))).claims.length, 0, 'an unknown session claims nothing');

    const session = await ok(post(b, 'sessions'));
    assert.equal(session.ttlMs, 30000);
    const inSession = await ok(post(b, 'claims', { task, session: session.id }));
    assert.equal(inSession.held.session, session.id);
    assert.equal(inSession.held.claim, inSession.claim);
    assert.ok(inSession.held.renewsUntil <= session.lastPing + session.ttlMs + 1000);
    const withoutSession = await ok(post(b, 'claims', { task: plain, leaseMs: 3000 }));
    assert.equal(withoutSession.held.session, null);
    assert.equal(withoutSession.held.renewsUntil, withoutSession.held.since + 3_600_000);
    await until(
      async () => {
        const c = (await ok(get(b, `tasks/${plain}`))).claims[0];
        return c.lastRenewal.hash !== c.id;
      },
      10000,
      'the daemon to renew the held claim',
    );
    assert.deepEqual(
      (await ok(get(b, 'claims'))).claims.map((h: any) => h.claim).sort(),
      [inSession.claim, withoutSession.claim].sort(),
    );

    const pinged = await ok(post(b, `sessions/${session.id}/ping`));
    assert.ok(pinged.lastPing >= session.lastPing);
    await ok(call(b, 'DELETE', `sessions/${session.id}`));
    await refused(post(b, `sessions/${session.id}/ping`), 404, 'not_found', 'unknown-session');
    assert.deepEqual(
      (await ok(get(b, 'claims'))).claims.map((h: any) => h.claim),
      [withoutSession.claim],
      'ending the session stops holding its claim',
    );
    await ok(post(b, `claims/${withoutSession.claim}/deliver`, { text: 'done' }));
    assert.deepEqual((await ok(get(b, 'claims'))).claims, [], 'a delivered claim is no longer held');
    await ok(post(b, `claims/${inSession.claim}/release`));
  });

  test('manual approval, refusal, revocation and removal', T, async () => {
    const c = await startDaemon(testConfig(path.join(dir, 'c'), {}, 'c'));
    try {
      const first = await ok(post(a, 'invitations', {}));
      await refused(
        post(c, 'colony/open', { ticket: first.ticket, name: 'cee', approvalTimeoutMs: 0 }),
        409,
        'wrong_state',
        'admission-pending',
      );
      const [request] = (await ok(get(a, 'admissions'))).admissions;
      assert.deepEqual([request.key, request.name, request.invitation], [c.node.key, 'cee', first.invitation]);
      assert.deepEqual(
        (await ok(get(a, 'needs'))).admissions.map((r: any) => r.id),
        [request.id],
      );
      assert.deepEqual(await ok(post(a, `admissions/${request.id}/refuse`)), { request: request.id });
      assert.deepEqual((await ok(get(a, 'admissions'))).admissions, []);
      await refused(post(c, 'colony/open', { ticket: first.ticket }), 403, 'not_allowed', 'admission-refused');
      await refused(post(a, `admissions/${request.id}/admit`), 404, 'not_found', 'unknown-request');

      const revoked = await ok(post(a, 'invitations', {}));
      assert.ok((await ok(post(a, `invitations/${revoked.invitation}/revoke`))).entry);
      await refused(post(a, `invitations/${revoked.invitation}/revoke`), 409, 'wrong_state', 'invitation-revoked');
      await refused(post(b, `invitations/${first.invitation}/revoke`), 403, 'not_allowed', 'not-inviter');
      await refused(post(c, 'colony/open', { ticket: revoked.ticket }), 409, 'wrong_state', 'invitation-revoked');

      const second = await ok(post(a, 'invitations', {}));
      const waiting = post(c, 'colony/open', { ticket: second.ticket, approvalTimeoutMs: 60000 });
      const pending = await until(
        async () => (await ok(get(a, 'admissions'))).admissions[0],
        30000,
        'the request to arrive',
      );
      const admitted = await ok(post(a, `admissions/${pending.id}/admit`));
      assert.ok(admitted.entry);
      assert.equal((await ok(waiting)).colony.name, 'routes', 'the waiting open ends once the request is admitted');
      await until(
        async () => (await ok(get(a, 'colony'))).admitted.some((m: any) => m.key === c.node.key),
        30000,
        'A to see C admitted',
      );
      await until(async () => (await ok(get(c, 'needs'))).admission, 30000, 'C to see its admission');
      assert.ok((await ok(post(c, 'join'))).entry);
      await until(
        async () => (await ok(get(b, 'colony'))).members.some((m: any) => m.key === c.node.key),
        30000,
        'B to see C join',
      );

      await refused(post(c, `members/${b.node.key}/remove`), 403, 'not_allowed');
      await refused(post(a, `members/${a.node.key}/remove`), 409, 'wrong_state', 'use-leave');
      assert.ok((await ok(post(a, `members/${c.node.key}/remove`, { reason: 'testing' }))).entry);
      for (const d of [a, b])
        await until(
          async () =>
            (await ok(get(d, 'colony'))).formerMembers.some((m: any) => m.key === c.node.key && m.state === 'removed'),
          30000,
          'every member to see the removal',
        );
      await until(async () => (await ok(get(c, 'status'))).peers === 0, 30000, "the members' nodes to hang up on C");
      await refused(post(a, `members/${c.node.key}/remove`), 422, 'invalid_reference', 'unknown-member');
    } finally {
      await c.stop();
    }
  });
  test('leaving', T, async () => {
    assert.ok((await ok(post(b, 'leave'))).entry);
    await until(
      async () => !(await ok(get(a, 'colony'))).members.some((m: any) => m.key === b.node.key),
      30000,
      'A to see B leave',
    );
    await refused(post(b, 'leave'), 403, 'not_allowed', 'not-a-member');
  });
});

describe("the claimable route follows the node's trust setting", { concurrency: false }, () => {
  let a: RunningDaemon; // trusts every member, by default
  let b: RunningDaemon; // trusts only A

  before(async () => {
    const dir = tmpDir('trust');
    a = await startDaemon(testConfig(path.join(dir, 'a'), {}, 'a'));
    b = await startDaemon(testConfig(path.join(dir, 'b'), { node: { trust: { members: [a.node.key] } } }, 'b'));
    await ok(post(a, 'colony/found', { name: 'trust' }));
    await bringIn(a, b);
  });
  after(async () => {
    await Promise.all([a?.stop(), b?.stop()]);
  });

  test('GET /claimable lists only the tasks that trusted members posted, as the handlers take them', T, async () => {
    const fromA = (await ok(post(a, 'tasks', { label: 'from-a', worker_type: 'writing', instructions: 'Write.' })))
      .task;
    const fromB = (await ok(post(b, 'tasks', { label: 'from-b', worker_type: 'writing', instructions: 'Write.' })))
      .task;
    const claimable = async (d: RunningDaemon, types?: string) =>
      (await ok(get(d, 'claimable', { types }))).tasks.map((t: any) => t.id).sort();
    await until(async () => (await claimable(a)).length === 2, 30000, 'A to see both tasks');
    await until(async () => (await ok(get(b, 'tasks'))).tasks.length === 2, 30000, 'B to see both tasks');
    assert.deepEqual(await claimable(a), [fromA, fromB].sort(), 'A trusts every member');
    assert.deepEqual(await claimable(b), [fromA], 'B trusts only A, so it lists no task of its own');
    assert.deepEqual(await claimable(b, 'writing'), [fromA], 'with worker types too');
    assert.equal((await ok(get(b, `tasks/${fromB}`))).state, 'queued', 'the task is still in the log, unclaimed');
  });
});
