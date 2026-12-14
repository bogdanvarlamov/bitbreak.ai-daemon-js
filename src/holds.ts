// Claims the daemon holds for callers, and the sessions that keep some of them alive. The daemon
// holds every claim made through the control API, so that a person can claim with one command and
// deliver with another, and an agent doesn't renew leases itself. It renews each one every third of
// its lease until the claim ends (delivered, failed or released), its task settles, the hold limit
// passes, or the session it was made in ends. Then it stops renewing and lets the lease lapse: the
// attempt counts, and another member can claim the task once the lease has lapsed (4.1, 4.3). A
// session ends when the caller ends it, or when its time to live passes after its last ping (4.2).
import crypto from 'node:crypto';
import { DEFAULT_LEASE_MS, type Hash, type Logger } from '@bitbreak/sdk';
import { DaemonError } from './errors.js';

/** How long the daemon renews a held claim, unless the config says otherwise: 60 minutes. */
export const DEFAULT_HOLD_MS = 3_600_000;
/** How long a session lasts after its last ping, unless the config says otherwise. */
export const DEFAULT_SESSION_TTL_MS = 30_000;

/** A held claim, as the control API lists it. */
export interface HeldClaim {
  claim: Hash;
  task: Hash;
  /** The session the claim was made in, or null. */
  session: string | null;
  /** When the daemon started holding it, by the daemon's clock. */
  since: number;
  /** When renewals stop: at the hold limit, or sooner when the session's time to live runs out first without a ping. */
  renewsUntil: number;
  /** The claim's last renewal, or the claim itself, by the daemon's clock. */
  lastRenewal: number;
}

export interface Session {
  id: string;
  createdAt: number;
  lastPing: number;
  /** The session ends this long after its last ping. */
  ttlMs: number;
}

/** What holding claims needs of the node. BitbreakNode has it. */
export interface HoldsNode {
  renew(claim: Hash): Promise<unknown>;
  /** The task, with whether it is settled and how its claims ended; null when there is none. */
  task(id: Hash): Promise<{ settled: boolean; claims: Array<{ id: Hash; ended: string | null }> } | null>;
}

export interface HoldsOptions {
  holdMs?: number;
  holdMsByType?: Record<string, number>;
  sessionTtlMs?: number;
  logger: Logger;
  /** The daemon's clock. Tests give a fake one. */
  clock?: () => number;
}

interface Hold {
  claim: Hash;
  task: Hash;
  session: string | null;
  since: number;
  leaseMs: number;
  holdMs: number;
  lastRenewal: number;
}

function positive(name: string, v: number | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  if (!Number.isSafeInteger(v) || v <= 0)
    throw new Error(`claims.${name} must be a positive whole number of milliseconds`);
  return v;
}

export class Holds {
  private readonly holds = new Map<Hash, Hold>();
  private readonly sessions = new Map<string, Session>();
  private readonly holdMs: number;
  private readonly holdMsByType = new Map<string, number>();
  private readonly sessionTtlMs: number;
  private readonly logger: Logger;
  private readonly clock: () => number;
  private ticking: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly node: HoldsNode,
    opts: HoldsOptions,
  ) {
    this.holdMs = positive('holdMs', opts.holdMs, DEFAULT_HOLD_MS);
    for (const [type, ms] of Object.entries(opts.holdMsByType ?? {}))
      this.holdMsByType.set(type, positive(`holdMsByType.${type}`, ms, this.holdMs));
    this.sessionTtlMs = positive('sessionTtlMs', opts.sessionTtlMs, DEFAULT_SESSION_TTL_MS);
    this.logger = opts.logger;
    this.clock = opts.clock ?? Date.now;
  }

  // ---- sessions ---------------------------------------------------------------------------------

  openSession(): Session {
    const now = this.clock();
    const s: Session = { id: crypto.randomUUID(), createdAt: now, lastPing: now, ttlMs: this.sessionTtlMs };
    this.sessions.set(s.id, s);
    return { ...s };
  }

  /** Keep a session alive. Refuses a session that ended. */
  ping(id: string): Session {
    const s = this.live(id);
    s.lastPing = this.clock();
    return { ...s };
  }

  /** End a session: the daemon stops renewing its claims now. */
  endSession(id: string): Session {
    const s = this.live(id);
    this.sessions.delete(id);
    for (const h of this.holds.values()) if (h.session === id) this.letGo(h, 'its session ended');
    return { ...s };
  }

  // ---- claims -----------------------------------------------------------------------------------

  /**
   * Hold a claim the node just made, in a session or without one. A claim made in a session also
   * counts as a ping. Callers check the session with ping() before they claim.
   */
  hold(c: { claim: Hash; task: Hash; workerType: string | null; leaseMs?: number; session?: string | null }) {
    const session = c.session ?? null;
    const now = this.clock();
    const s = session === null ? undefined : this.sessions.get(session);
    if (s) s.lastPing = now;
    const holdMs = (c.workerType !== null && this.holdMsByType.get(c.workerType)) || this.holdMs;
    const h: Hold = {
      claim: c.claim,
      task: c.task,
      session,
      since: now,
      leaseMs: c.leaseMs ?? DEFAULT_LEASE_MS,
      holdMs,
      lastRenewal: now,
    };
    this.holds.set(c.claim, h);
    return this.view(h);
  }

  /** The caller renewed a held claim itself, perhaps with another lease length. */
  renewed(claim: Hash, leaseMs?: number) {
    const h = this.holds.get(claim);
    if (!h) return;
    h.lastRenewal = this.clock();
    if (leaseMs !== undefined) h.leaseMs = leaseMs;
  }

  /** The caller ended a held claim: delivered, failed or released it. */
  drop(claim: Hash) {
    this.holds.delete(claim);
  }

  get(claim: Hash): HeldClaim | null {
    const h = this.holds.get(claim);
    return h ? this.view(h) : null;
  }

  list(): HeldClaim[] {
    return [...this.holds.values()].map((h) => this.view(h));
  }

  /**
   * End the sessions whose time to live passed, let go of the claims that ended or reached their
   * limit, and renew the others when a third of their lease has passed. The daemon calls it every
   * second; a tick asked for while one runs waits for it.
   */
  tick(): Promise<void> {
    this.ticking ??= this.tickNow().finally(() => (this.ticking = null));
    return this.ticking;
  }

  /** Stop renewing every held claim, and end every session. */
  stop() {
    this.stopped = true;
    this.holds.clear();
    this.sessions.clear();
  }

  // ---- internals --------------------------------------------------------------------------------

  private async tickNow() {
    if (this.stopped) return;
    for (const s of [...this.sessions.values()]) {
      if (this.clock() - s.lastPing <= s.ttlMs) continue;
      this.sessions.delete(s.id);
      this.logger.info(`⌛ session ${s.id} ended: no ping for ${s.ttlMs} ms`);
    }
    for (const h of [...this.holds.values()]) {
      if (this.stopped) return;
      if (h.session !== null && !this.sessions.has(h.session)) {
        this.letGo(h, 'its session ended');
        continue;
      }
      if (this.clock() >= h.since + h.holdMs) {
        this.letGo(h, `it was held for the hold limit of ${h.holdMs} ms`);
        continue;
      }
      let task: Awaited<ReturnType<HoldsNode['task']>>;
      try {
        task = await this.node.task(h.task);
      } catch (err: any) {
        this.logger.warn(`⚠️  could not read task ${h.task} of held claim ${h.claim}: ${err.message}`);
        continue;
      }
      const c = task?.claims.find((x) => x.id === h.claim);
      if (!task || !c || c.ended !== null || task.settled) {
        // Nothing left to renew: the claim ended, or its task settled.
        if (this.holds.get(h.claim) === h) this.holds.delete(h.claim);
        continue;
      }
      if (this.clock() - h.lastRenewal < h.leaseMs / 3) continue;
      try {
        await this.node.renew(h.claim);
        if (this.holds.get(h.claim) === h) h.lastRenewal = this.clock();
      } catch (err: any) {
        if (this.holds.get(h.claim) === h) this.letGo(h, `renewing it failed: ${err.message}`);
      }
    }
  }

  private letGo(h: Hold, why: string) {
    this.holds.delete(h.claim);
    this.logger.warn(
      `⌛ stopped renewing claim ${h.claim} on task ${h.task}: ${why}; its lease lapses, and another member can claim the task`,
    );
  }

  /** A live session, or `not_found`. */
  private live(id: string): Session {
    const s = this.sessions.get(id);
    if (!s || this.clock() - s.lastPing > s.ttlMs) {
      if (s) this.sessions.delete(id);
      throw new DaemonError('not_found', `no session ${id}: it ended, or never was; open a new one`, {
        rule: 'unknown-session',
      });
    }
    return s;
  }

  private view(h: Hold): HeldClaim {
    const limit = h.since + h.holdMs;
    const s = h.session === null ? undefined : this.sessions.get(h.session);
    return {
      claim: h.claim,
      task: h.task,
      session: h.session,
      since: h.since,
      renewsUntil: s ? Math.min(limit, s.lastPing + s.ttlMs) : limit,
      lastRenewal: h.lastRenewal,
    };
  }
}
