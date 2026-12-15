// Held claims and sessions on real daemons (4.1 to 4.4, 1.5). A member's daemon renews the claims
// made through its API while it holds them, and stops at the hold limit of the task's worker type,
// once the session a claim was made in stops pinging, and when the daemon stops. It then lets the
// lease lapse rather than release the claim: the attempt counts, and once the lease and the SDK's
// grace period have passed, another member can claim the task.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LEASE_GRACE_MS } from '@bitbreak/sdk';
import { startDaemon, type RunningDaemon } from '../src/index.js';
import { call, ok, refused, testConfig, tmpDir, until } from './helpers.js';

/** The shortest lease the SDK takes, so that renewals show quickly. */
const LEASE = 1000;
/** B's hold limit for the tasks of worker type `short`. */
const HOLD = 4000;
/** How long B's sessions last after their last ping. */
const TTL = 2000;
/** How much later than the daemon's decision a renewal's timestamp can be. */
const SLACK = 500;

const get = (d: RunningDaemon, route: string, query?: Record<string, string | number | undefined>) =>
  call(d, 'GET', route, { query });
const post = (d: RunningDaemon, route: string, json: unknown = {}) => call(d, 'POST', route, { json });

describe('held claims on real daemons', { concurrency: false }, () => {
  let a: RunningDaemon; // posts the tasks, and claims them once B's leases lapse
  let b: RunningDaemon; // claims through its API, with a short hold limit and session time to live

  before(async () => {
    const dir = tmpDir('held');
    a = await startDaemon(testConfig(path.join(dir, 'a'), {}, 'a'));
    b = await startDaemon(
      testConfig(path.join(dir, 'b'), { claims: { holdMsByType: { short: HOLD }, sessionTtlMs: TTL } }, 'b'),
    );
    await ok(post(a, 'colony/found', { name: 'held', private: true }));
    const { details } = await ok(post(a, 'invitations', { key: b.node.key }));
    await ok(post(b, 'colony/open', { details }));
    await until(async () => (await ok(get(b, 'needs'))).invitation, 30000, 'B to see its invitation');
    await ok(post(b, 'join'));
    await until(
      async () => (await ok(get(a, 'colony'))).foundingMembers.includes(b.node.key),
      30000,
      'A to see B join',
    );
  });
  after(async () => {
    await Promise.all([a?.stop(), b?.stop()]);
  });

  test(
    'stop at the hold limit, when the session stops pinging, and when the daemon stops, and then lapse',
    { timeout: 120000 },
    async () => {
      const postTask = async (label: string, type: string) =>
        (await ok(post(a, 'tasks', { label, worker_type: type, instructions: 'Hold on.' }))).task as string;
      const tasks = {
        limit: await postTask('limit', 'short'),
        session: await postTask('session', 'writing'),
        stop: await postTask('stop', 'writing'),
      };
      await until(
        async () => (await ok(get(b, 'claimable'))).tasks.length === 3,
        30000,
        'B to be able to claim the three tasks',
      );
      const session = await ok(post(b, 'sessions'));
      assert.equal(session.ttlMs, TTL, "the config's session time to live");
      const claims = {
        limit: await ok(post(b, 'claims', { task: tasks.limit, leaseMs: LEASE })),
        session: await ok(post(b, 'claims', { task: tasks.session, leaseMs: LEASE, session: session.id })),
        stop: await ok(post(b, 'claims', { task: tasks.stop, leaseMs: LEASE })),
      };
      assert.equal(claims.limit.held.renewsUntil, claims.limit.held.since + HOLD, "the worker type's hold limit");
      assert.equal(claims.session.held.session, session.id);
      assert.equal(claims.stop.held.session, null);
      assert.equal(claims.stop.held.renewsUntil, claims.stop.held.since + 3_600_000, 'the default hold limit');

      // The session pings for three seconds, and then stops.
      let lastPing = session.lastPing;
      for (let i = 0; i < 6; i++) {
        await sleep(500);
        lastPing = (await ok(post(b, `sessions/${session.id}/ping`))).lastPing;
      }
      await until(
        async () => {
          const held = (await ok(get(b, 'claims'))).claims.map((h: any) => h.claim);
          return held.length === 1 && held[0] === claims.stop.claim;
        },
        10000,
        'the hold limit and the end of the session to end two of the holds',
      );
      await refused(post(b, `sessions/${session.id}/ping`), 404, 'not_found', 'unknown-session');

      // While B held the claims, its daemon renewed them, and A saw the renewals.
      const onA = async (k: keyof typeof tasks) =>
        (await ok(get(a, `tasks/${tasks[k]}`))).claims.find((c: any) => c.id === claims[k].claim);
      for (const k of ['limit', 'session', 'stop'] as const)
        await until(async () => (await onA(k)).lastRenewal.hash !== claims[k].claim, 10000, `A to see ${k} renewed`);
      const stoppedAt = Date.now();
      await b.stop();

      // The renewals stopped: none at or after the hold limit, or after the session's time to live.
      // No claim was released: each lease lapses, and its attempt counts.
      const last = { limit: await onA('limit'), session: await onA('session'), stop: await onA('stop') };
      assert.ok(last.limit.lastRenewal.ts < claims.limit.held.since + HOLD + SLACK, 'no renewal after the hold limit');
      assert.ok(last.session.lastRenewal.ts <= lastPing + TTL + SLACK, 'no renewal after the session ended');
      assert.ok(last.stop.lastRenewal.ts <= stoppedAt + SLACK, 'no renewal after the daemon stopped');
      for (const k of ['limit', 'session', 'stop'] as const) {
        assert.equal(last[k].ended, null, `${k} was not released`);
        assert.equal(last[k].leaseMs, LEASE);
        await refused(post(a, 'claims', { task: tasks[k] }), 409, 'claimed', 'lease-live');
      }

      // Once the leases and the grace period have passed, A claims each task.
      const lapsed = Math.max(
        ...Object.values(last).map((c: any) => c.lastRenewal.ts + c.lastRenewal.leaseMs + LEASE_GRACE_MS),
      );
      await sleep(Math.max(0, lapsed - Date.now()) + 1000);
      for (const k of ['limit', 'session', 'stop'] as const) {
        await ok(post(a, 'claims', { task: tasks[k] }));
        const t = await ok(get(a, `tasks/${tasks[k]}`));
        assert.deepEqual(
          t.claims.map((c: any) => [c.by, c.ended, c.live]),
          [
            [b.node.key, null, false],
            [a.node.key, null, true],
          ],
          `${k}: B's claim lapsed, and A's holds the task`,
        );
        assert.equal(t.attemptsUsed, 2, `${k}: the lapsed claim used an attempt`);
      }
    },
  );
});
