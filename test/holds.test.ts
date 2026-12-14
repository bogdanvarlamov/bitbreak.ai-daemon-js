// Held claims and sessions, with a fake clock and a fake node: renewals every third of the lease,
// the hold limit and its per worker type values, the end of a claim, session pings and their time
// to live, and the list of held claims.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BitbreakError } from '@bitbreak/sdk';
import { DaemonError, Holds, type HoldsNode, type HoldsOptions } from '../src/index.js';
import { testLogger } from './helpers.js';

const LEASE = 30_000;

/** A node with one task per claim, whose renewals the test counts. */
class FakeNode implements HoldsNode {
  readonly renewals: Array<{ claim: string; at: number }> = [];
  readonly ended = new Set<string>();
  readonly settled = new Set<string>();
  failRenewals = false;

  constructor(private readonly clock: () => number) {}

  async renew(claim: string) {
    if (this.failRenewals) throw new BitbreakError('not_allowed', 'the claim was released', { rule: 'claim-ended' });
    this.renewals.push({ claim, at: this.clock() });
    return `renewal-${this.renewals.length}`;
  }

  async task(id: string) {
    const claim = `claim-of-${id}`;
    return {
      settled: this.settled.has(id),
      claims: [{ id: claim, ended: this.ended.has(claim) ? 'delivered' : null }],
    };
  }

  renewalsOf(claim: string) {
    return this.renewals.filter((r) => r.claim === claim).map((r) => r.at);
  }
}

function setup(opts: Partial<HoldsOptions> = {}) {
  let now = 0;
  const clock = () => now;
  const node = new FakeNode(clock);
  const logger = testLogger('holds');
  const holds = new Holds(node, { logger, clock, ...opts });
  /** Move the clock on to `t`, a tick every second, as the daemon ticks. */
  const runTo = async (t: number) => {
    while (now < t) {
      now = Math.min(t, now + 1000);
      await holds.tick();
    }
  };
  const hold = (task: string, extra: { workerType?: string | null; session?: string | null; leaseMs?: number } = {}) =>
    holds.hold({ claim: `claim-of-${task}`, task, workerType: extra.workerType ?? null, leaseMs: LEASE, ...extra });
  return { node, holds, logger, runTo, hold, clock, set: (t: number) => (now = t) };
}

describe('held claims', () => {
  test('are renewed every third of the lease until the hold limit, then left to lapse', async () => {
    const { node, holds, logger, runTo, hold } = setup({ holdMs: 60_000 });
    const held = hold('t1');
    assert.deepEqual(held, {
      claim: 'claim-of-t1',
      task: 't1',
      session: null,
      since: 0,
      renewsUntil: 60_000,
      lastRenewal: 0,
    });
    await runTo(59_000);
    assert.deepEqual(node.renewalsOf('claim-of-t1'), [10_000, 20_000, 30_000, 40_000, 50_000]);
    assert.equal(holds.get('claim-of-t1')!.lastRenewal, 50_000);
    await runTo(120_000);
    assert.equal(node.renewalsOf('claim-of-t1').length, 5, 'no renewal at or after the hold limit');
    assert.deepEqual(holds.list(), []);
    assert.ok(logger.lines.some((l) => /stopped renewing claim claim-of-t1 .*hold limit of 60000 ms/.test(l)));
  });

  test("a worker type's hold limit applies to its tasks, and the default to the others", async () => {
    const { node, runTo, hold } = setup({ holdMs: 60_000, holdMsByType: { translation: 25_000 } });
    hold('short', { workerType: 'translation' });
    hold('long', { workerType: 'summarization' });
    hold('addressed', { workerType: null });
    await runTo(100_000);
    assert.deepEqual(node.renewalsOf('claim-of-short'), [10_000, 20_000]);
    assert.equal(node.renewalsOf('claim-of-long').length, 5);
    assert.equal(node.renewalsOf('claim-of-addressed').length, 5);
  });

  test('a renewal by the caller resets the clock, and a new lease length changes how often the daemon renews', async () => {
    const { node, holds, runTo, hold } = setup();
    hold('t1');
    await runTo(5_000);
    holds.renewed('claim-of-t1', 9_000);
    await runTo(20_000);
    assert.deepEqual(node.renewalsOf('claim-of-t1'), [8_000, 11_000, 14_000, 17_000, 20_000]);
  });

  test('a claim that ends, or whose task settles, is let go without another renewal', async () => {
    const { node, holds, runTo, hold } = setup();
    hold('delivered');
    hold('settled');
    hold('dropped');
    await runTo(10_000);
    assert.equal(node.renewals.length, 3);
    node.ended.add('claim-of-delivered');
    node.settled.add('settled');
    holds.drop('claim-of-dropped');
    await runTo(60_000);
    assert.equal(node.renewals.length, 3);
    assert.deepEqual(holds.list(), []);
  });

  test('a renewal that fails lets the claim go and says why', async () => {
    const { node, holds, logger, runTo, hold } = setup();
    hold('t1');
    node.failRenewals = true;
    await runTo(10_000);
    assert.deepEqual(holds.list(), []);
    assert.ok(logger.lines.some((l) => /claim-of-t1 .*renewing it failed: the claim was released/.test(l)));
    node.failRenewals = false;
    await runTo(30_000);
    assert.equal(node.renewals.length, 0);
  });

  test('stopping ends every hold and session', async () => {
    const { node, holds, runTo, hold } = setup();
    const s = holds.openSession();
    hold('t1');
    hold('t2', { session: s.id });
    holds.stop();
    await runTo(60_000);
    assert.equal(node.renewals.length, 0);
    assert.deepEqual(holds.list(), []);
    assert.throws(
      () => holds.ping(s.id),
      (err: any) => err.code === 'not_found',
    );
  });

  test('refuses a hold limit or a time to live that is not a positive number of milliseconds', () => {
    const logger = testLogger('holds');
    const node = new FakeNode(() => 0);
    assert.throws(() => new Holds(node, { logger, holdMs: 0 }), /claims\.holdMs/);
    assert.throws(() => new Holds(node, { logger, sessionTtlMs: -5 }), /claims\.sessionTtlMs/);
    assert.throws(() => new Holds(node, { logger, holdMsByType: { a: 1.5 } }), /claims\.holdMsByType\.a/);
  });
});

describe('sessions', () => {
  test('keep their claims renewed while they ping, and stop within the time to live after the last ping', async () => {
    const { node, holds, logger, runTo, hold, set } = setup({ sessionTtlMs: 30_000 });
    const s = holds.openSession();
    assert.deepEqual(s, { id: s.id, createdAt: 0, lastPing: 0, ttlMs: 30_000 });
    hold('t1', { session: s.id });
    hold('t2');
    for (const t of [10_000, 20_000]) {
      await runTo(t);
      assert.equal(holds.ping(s.id).lastPing, t);
    }
    assert.equal(holds.get('claim-of-t1')!.renewsUntil, 50_000, 'the last ping plus the time to live');
    assert.equal(holds.get('claim-of-t2')!.renewsUntil, 3_600_000, 'the hold limit');
    await runTo(50_000);
    assert.equal(holds.list().length, 2, 'a session lasts its whole time to live');
    await runTo(51_000);
    assert.deepEqual(
      holds.list().map((h) => h.claim),
      ['claim-of-t2'],
    );
    assert.deepEqual(node.renewalsOf('claim-of-t1'), [10_000, 20_000, 30_000, 40_000, 50_000]);
    await runTo(90_000);
    assert.equal(node.renewalsOf('claim-of-t1').length, 5, 'no renewal after the session ended');
    assert.equal(node.renewalsOf('claim-of-t2').length, 9, 'a claim without a session goes on');
    assert.ok(logger.lines.some((l) => /stopped renewing claim claim-of-t1 .*its session ended/.test(l)));
    set(95_000);
    assert.throws(
      () => holds.ping(s.id),
      (err: any) => err instanceof DaemonError && err.code === 'not_found' && err.rule === 'unknown-session',
    );
  });

  test('a ping after the time to live is refused even before a tick, and a claim in a session counts as a ping', async () => {
    const { holds, hold, set } = setup({ sessionTtlMs: 30_000 });
    const s = holds.openSession();
    set(25_000);
    hold('t1', { session: s.id });
    set(50_000);
    assert.equal(holds.ping(s.id).lastPing, 50_000, 'the claim at 25 s kept the session alive');
    set(80_001);
    assert.throws(
      () => holds.ping(s.id),
      (err: any) => err.rule === 'unknown-session',
    );
  });

  test('ending a session stops renewing its claims at once', async () => {
    const { node, holds, runTo, hold } = setup();
    const s = holds.openSession();
    const other = holds.openSession();
    hold('t1', { session: s.id });
    hold('t2', { session: other.id });
    assert.equal(holds.endSession(s.id).id, s.id);
    assert.deepEqual(
      holds.list().map((h) => [h.claim, h.session]),
      [['claim-of-t2', other.id]],
    );
    holds.ping(other.id);
    await runTo(10_000);
    assert.deepEqual(
      node.renewals.map((r) => r.claim),
      ['claim-of-t2'],
    );
    assert.throws(
      () => holds.endSession(s.id),
      (err: any) => err.code === 'not_found',
    );
    assert.throws(
      () => holds.ping('no-such-session'),
      (err: any) => err.code === 'not_found',
    );
  });
});
