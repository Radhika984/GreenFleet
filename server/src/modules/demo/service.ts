import type { Types } from 'mongoose';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { retryingJob, type RetryingJob } from '../../jobs/retry.js';
import { localParts } from '../../jobs/storageGuard.js';
import { Audit } from '../../models/audit.js';
import { Org } from '../../models/org.js';
import { Login } from '../auth/model.js';
import type { DemoFaults } from './faults.js';
import { DEMO_STATE_ID, DemoState } from './model.js';

/**
 * Demo injection for the hosted demo (module ⑪; CLAUDE.md "Demo mode"; ).
 * One simulation is shared by every visitor, so every rule is global, not per user:
 *
 * 1. Auto-inject, once per dispatcher sign-in, about 6 s after Command loads: only if no
 *    Battery overheating incident is open and the last injection (any source) was at least
 *    10 minutes ago. Shift + O follows the same rules with a 2-minute cooldown.
 * 2. Only while the target van is driving: an idle van is waited for up to 2 minutes, then the
 *    request is given up quietly (logged). EV-07 itself is kept on delivery trips:
 *    when a dispatcher opens Command, or a request finds it stopped, operations sends it on
 *    its next trip at once (`dispatch`), so it is driving within seconds.
 * 3. A daily reset at 03:00 in the org's time zone closes injected incidents still open ("Demo
 *    reset"), clears the demo faults and returns paced vans to normal time; audited.
 * 4. Two requests at the same moment inject once: the claim (`demoState.pending`) is one atomic
 *    update in MongoDB.
 *
 * Everything here exists only when DEMO_MODE=true (the runtime does not create the service
 * otherwise, and the route answers 404).
 */

export const DEMO_TARGET = 'EV-07';
/** The design's hot module ("module 4", Vehicle.dc.html), index 3. */
export const DEMO_MODULE = 3;
export const AUTO_DELAY_MS = 6_000;
export const AUTO_COOLDOWN_MS = 10 * 60_000;
export const KEY_COOLDOWN_MS = 2 * 60_000;
export const WAIT_DRIVING_MS = 2 * 60_000;
/** While waiting for EV-07 to drive, operations is asked again to send it out this often. */
export const REDISPATCH_MS = 10_000;
/** A claim older than this belongs to a request that died with its process (a restart). */
export const STALE_CLAIM_MS = WAIT_DRIVING_MS + 60_000;
export const RESET_HOUR = 3;
export const RESET_REASON = 'Demo reset';

export type InjectSource = 'auto' | 'key';

export type InjectResult =
  | { status: 'injected'; vanId: string }
  | { status: 'waiting'; vanId: string; maxWaitS: number; done: Promise<'injected' | 'skipped'> }
  | { status: 'refused'; code: 'INCIDENT_OPEN' | 'INJECT_PENDING' | 'DEMO_COOLDOWN' | 'UNKNOWN_VAN'; retryAfterS?: number };

export interface DemoServiceDeps {
  orgId: Types.ObjectId;
  clock: Clock;
  log: Logger;
  faults: DemoFaults;
  /** An open Battery overheating incident anywhere in the fleet. */
  heatIncidentOpen: () => boolean;
  /** Closes the injected incidents still open; returns their codes. */
  closeInjected: (reason: string) => Promise<string[]>;
  /** The van exists in the live fleet. */
  knownVan: (code: string) => boolean;
  /** The van is driving now (fresh telemetry, moving, not plugged, queued or idle). */
  isDriving: (code: string) => boolean;
  /** Sends the demo van on its next delivery trip now if it is not on a route (operations). */
  dispatch?: (code: string) => Promise<unknown>;
  /**
   * The fault is in: a heat alarm the detector still holds for this van from an earlier episode
   * (its incident already closed, the pack still cooling) ends now, so this fault is a new incident.
   */
  newEpisode?: (code: string) => void;
  /** The daily reset restores the settings a demo session may change and removes the vans it added. */
  restore?: () => Promise<{ restored: string[]; vansRemoved: string[] }>;
  /** Test hooks. */
  timing?: { autoDelayMs?: number; pollMs?: number; resetCheckMs?: number; resetRetryMs?: readonly number[] };
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

export class DemoService {
  private resetTimer: NodeJS.Timeout | null = null;
  private resetJob: RetryingJob | null = null;
  private readonly timers = new Set<NodeJS.Timeout>();
  /** Bumped by a reset and by stop(): a wait from before gives up. */
  private generation = 0;
  private stopped = false;

  constructor(private readonly d: DemoServiceDeps) {}

  private get sleep() {
    return this.d.sleep ?? realSleep;
  }

  async start(): Promise<void> {
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $setOnInsert: { lastInjectAt: null, pending: null, lastResetDay: null } }, { upsert: true });
    // A claim left by a request that died with the previous process is released at once.
    await DemoState.updateOne({ _id: DEMO_STATE_ID, pending: { $ne: null } }, { $set: { pending: null } });
    // Each attempt (scheduled or a retry) re-checks that the day's reset is still due, so a check
    // that raced with a failed attempt or a retry can never reset twice in a day.
    this.resetJob = retryingJob({
      name: 'demo reset',
      log: this.d.log,
      attempt: async () => {
        if (await this.resetDue()) await this.reset();
      },
      delaysMs: this.d.timing?.resetRetryMs,
    });
    const check = () => {
      if (this.stopped || this.resetJob?.pending()) return;
      void this.resetDue()
        // A retry may have been scheduled while the check read the database: leave it to the retry.
        .then((due) => (due && !this.resetJob?.pending() ? this.resetJob?.run() : undefined))
        .catch((err: unknown) => this.d.log.error('demo reset schedule check failed', { err }));
    };
    check();
    this.resetTimer = setInterval(check, this.d.timing?.resetCheckMs ?? 60_000);
    this.resetTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.resetTimer) clearInterval(this.resetTimer);
    this.resetJob?.stop();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Command loaded for a dispatcher session (`command:opened`). The first time for this sign-in
   * (atomic on `logins.autoInjectDone`), an auto-injection on EV-07 is requested 6 s later.
   * Returns whether this call scheduled it.
   */
  async onCommandOpened(s: { userId: string; jti: string | null }): Promise<boolean> {
    if (this.stopped || !s.jti) return false;
    const first = await Login.findOneAndUpdate({ jti: s.jti, autoInjectDone: false }, { $set: { autoInjectDone: true } }, { projection: { _id: 1 } }).lean();
    if (!first) return false;
    // EV-07 leaves now (it is driving by the time the injection is requested 6 s later).
    if (!this.d.heatIncidentOpen() && !this.d.faults.isInjected(DEMO_TARGET)) void this.wake(DEMO_TARGET);
    const t = setTimeout(() => {
      this.timers.delete(t);
      void this.request(DEMO_TARGET, 'auto', s.userId)
        .then((r) => {
          if (r.status === 'refused') this.d.log.info('demo auto-inject not needed', { reason: r.code, retryAfterS: r.retryAfterS ?? null });
        })
        .catch((err: unknown) => this.d.log.error('demo auto-inject failed', { err }));
    }, this.d.timing?.autoDelayMs ?? AUTO_DELAY_MS);
    t.unref?.();
    this.timers.add(t);
    return true;
  }

  /** An injection request (auto on sign-in, or Shift + O with `source` key). */
  async request(code: string, source: InjectSource, userId: string | null): Promise<InjectResult> {
    if (!this.d.knownVan(code)) return { status: 'refused', code: 'UNKNOWN_VAN' };
    if (this.d.heatIncidentOpen() || this.d.faults.isInjected(code)) return { status: 'refused', code: 'INCIDENT_OPEN' };
    const now = this.d.clock.now();
    const cooldownMs = source === 'auto' ? AUTO_COOLDOWN_MS : KEY_COOLDOWN_MS;
    const claimed = await DemoState.findOneAndUpdate(
      {
        _id: DEMO_STATE_ID,
        $and: [
          { $or: [{ pending: null }, { 'pending.since': { $lte: new Date(now.getTime() - STALE_CLAIM_MS) } }] },
          { $or: [{ lastInjectAt: null }, { lastInjectAt: { $lte: new Date(now.getTime() - cooldownMs) } }] },
        ],
      },
      { $set: { pending: { since: now, source, van: code } } },
      { projection: { _id: 1 } },
    ).lean();
    if (!claimed) {
      const st = await DemoState.findById(DEMO_STATE_ID, { pending: 1, lastInjectAt: 1 }).lean();
      if (st?.pending && st.pending.since.getTime() > now.getTime() - STALE_CLAIM_MS) return { status: 'refused', code: 'INJECT_PENDING' };
      const waitMs = (st?.lastInjectAt?.getTime() ?? 0) + cooldownMs - now.getTime();
      return { status: 'refused', code: 'DEMO_COOLDOWN', retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    if (this.d.isDriving(code)) {
      const ok = await this.inject(code, source, userId, now).catch(async (err: unknown) => {
        await this.release().catch(() => undefined);
        throw err;
      });
      return ok ? { status: 'injected', vanId: code } : { status: 'refused', code: 'INCIDENT_OPEN' };
    }
    if (code === DEMO_TARGET) await this.wake(code);
    this.d.log.info('demo inject waiting for the van to drive', { van: code, source, maxWaitS: WAIT_DRIVING_MS / 1000 });
    const done = this.waitThenInject(code, source, userId, now);
    return { status: 'waiting', vanId: code, maxWaitS: WAIT_DRIVING_MS / 1000, done };
  }

  /** Asks operations to send the demo van on its next trip (errors are logged, never thrown). */
  private async wake(code: string): Promise<void> {
    if (!this.d.dispatch || this.d.isDriving(code)) return;
    try {
      const r = await this.d.dispatch(code);
      this.d.log.info('demo van dispatch', { van: code, result: r });
    } catch (err) {
      this.d.log.error('demo van dispatch failed', { van: code, err });
    }
  }

  private async waitThenInject(code: string, source: InjectSource, userId: string | null, since: Date): Promise<'injected' | 'skipped'> {
    const gen = this.generation;
    const pollMs = this.d.timing?.pollMs ?? 1000;
    let lastWake = since.getTime();
    try {
      for (;;) {
        await this.sleep(pollMs);
        if (gen !== this.generation) return await this.giveUp(code, source, 'reset or stopped');
        const now = this.d.clock.now();
        if (this.d.isDriving(code)) {
          return (await this.inject(code, source, userId, now)) ? 'injected' : 'skipped';
        }
        // EV-07 still stopped (it may have just reached the depot when first asked): ask again
        // every 10 s while waiting.
        if (code === DEMO_TARGET && now.getTime() - lastWake >= REDISPATCH_MS) {
          lastWake = now.getTime();
          await this.wake(code);
        }
        if (now.getTime() - since.getTime() >= WAIT_DRIVING_MS) return await this.giveUp(code, source, 'van did not start driving within 2 minutes');
      }
    } catch (err) {
      this.d.log.error('demo inject wait failed', { van: code, err });
      await this.release().catch(() => undefined);
      return 'skipped';
    }
  }

  private async giveUp(code: string, source: InjectSource, why: string): Promise<'skipped'> {
    await this.release();
    this.d.log.info('demo inject skipped', { van: code, source, why });
    return 'skipped';
  }

  private async release(): Promise<void> {
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { pending: null } });
  }

  /** Injects under the claim. A heat incident that opened meanwhile wins: nothing is injected. */
  private async inject(code: string, source: InjectSource, userId: string | null, at: Date): Promise<boolean> {
    if (this.d.heatIncidentOpen() || this.d.faults.isInjected(code)) {
      await this.giveUp(code, source, 'an overheating incident opened meanwhile');
      return false;
    }
    await this.d.faults.inject(code, DEMO_MODULE);
    // No overheating incident is open (checked above), so a heat alarm still held is an old one.
    this.d.newEpisode?.(code);
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: at, lastInjectSource: source, pending: null } });
    await Audit.create({
      orgId: this.d.orgId,
      actor: source === 'key' && userId ? { type: 'user', id: userId } : { type: 'system', id: null },
      action: 'demo.inject',
      target: { type: 'van', id: code },
      before: null,
      after: { source, module: DEMO_MODULE + 1, ...(source === 'auto' && userId ? { signedInUser: userId } : {}) },
      at,
    });
    return true;
  }

  // ---- daily reset ----------------------------------------------------------------------------

  private async timeZone(): Promise<string> {
    return (await Org.findOne({ _id: this.d.orgId }, { timeZone: 1 }).lean())?.timeZone ?? 'Asia/Kolkata';
  }

  /** At or after 03:00 local and not yet run that local day. */
  async resetDue(): Promise<boolean> {
    const p = localParts(this.d.clock.now(), await this.timeZone());
    if (p.hour < RESET_HOUR) return false;
    const st = await DemoState.findById(DEMO_STATE_ID, { lastResetDay: 1 }).lean();
    return st?.lastResetDay !== p.day;
  }

  /**
   * The daily demo reset: injected incidents still open closed with "Demo reset" (their pacing
   * ends with them), active demo faults cleared, paced vans back to normal time, any injection in
   * flight dropped. One audit entry per run, also when there was nothing to reset.
   */
  async reset(): Promise<{ incidents: string[]; faults: string[]; paced: string[]; restored: string[]; vansRemoved: string[] }> {
    const at = this.d.clock.now();
    const day = localParts(at, await this.timeZone()).day;
    this.generation++;
    const incidents = await this.d.closeInjected(RESET_REASON);
    const { faults, paced } = await this.d.faults.resetAll();
    // The settings a demo session may change, and the vans it added.
    const { restored, vansRemoved } = (await this.d.restore?.()) ?? { restored: [], vansRemoved: [] };
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { pending: null, lastResetDay: day } });
    await Audit.create({
      orgId: this.d.orgId,
      actor: { type: 'system', id: null },
      action: 'demo.reset',
      target: { type: 'demo', id: null },
      before: null,
      after: { day, incidents, faults, paced, restored, vansRemoved },
      at,
    });
    this.d.log.info('demo reset', { day, incidents, faults, paced, restored, vansRemoved });
    return { incidents, faults, paced, restored, vansRemoved };
  }
}
