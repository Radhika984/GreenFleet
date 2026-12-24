import { HUB_POWER_WHEN_UNKNOWN_KW, IST_OFFSET_MS, localDay, localMidnight, tariffRateAt, type VanEventMsg } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import { recordAudit } from '../../core/audit.js';
import type { Bus } from '../../core/bus.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Org } from '../../models/org.js';
import { Bay, Charger } from '../chargers/model.js';
import { DayPlan, Route } from '../ops/model.js';
import type { ChargingHooks } from '../ops/operations.js';
import type { Ingest } from '../telemetry/ingest.js';
import { ChargingSession } from './model.js';
import { CHARGE_MODEL, SLOT_MS, chargeFor, chargeMinutes, planCharging, type FixedSession, type SchedResult, type SchedVan } from './scheduler.js';
import { baseRate, intervalCost, splitCost } from './tariff.js';

/**
 * Charging (module ⑧): the plan, the depot bays and the public hubs as the Charging screen
 * shows them (design-lock §3.6), the Smart scheduling switch and Settings › Charging policy.
 *
 * The plan is re-made every quarter hour, when a van plugs in or unplugs, on an urgent stop,
 * and when the switch or the policy changes. Both plans are always computed, so the stats can
 * show the saving against the unmanaged plan. Only the active mode's sessions are stored and
 * followed by operations.
 *
 * "Today" is the org-local day: what was measured so far (the ingest's charged kWh and the kWh charged in the solar-hours tariff window
 * per van) plus what the plan adds until midnight.
 * The saving compares the two plans over the same horizon (now to the next 08:00): unmanaged
 * cost − smart cost, plus the energy each leaves in the batteries at the horizon valued at the
 * base rate (smart may charge today, in the solar window, what unmanaged charges after midnight;
 * without this the cheaper plan could look dearer "today").
 *
 * Assumptions (shown in the report): the working power of a van is its measured kWh per working
 * hour over its routes of the last 24 h (fleet average if it has under an hour; with no routes
 * at all, its kWh/km at 18 km/h); a work order keeps a van off the road for about 2 h (the
 * cover van).
 */

export const CHARGING = {
  replanMs: SLOT_MS,
  debounceMs: 1500,
  workWindowMs: 24 * 3_600_000,
  minWorkMs: 3_600_000,
  speedKmhWhenUnknown: 18,
  workOrderOffRoadH: 2,
  coverMargin: 1.2,
  shiftStartHour: 8,
} as const;

const HOUR = 3_600_000;
const r1 = (n: number) => Math.round(n * 10) / 10;
/** Quarter hours within this of the peak count as the peak; its time is the first of them. */
const PEAK_TIE_KW = 0.5;

export interface OpsView {
  vans: Map<string, { code: string; id: Types.ObjectId; driver: boolean; capacityKwh: number; phase: string }>;
  chargeTargetPct: number;
  setTargetPct(pct: number): void;
  works(code: string, t: number): boolean;
  setCharging(h: ChargingHooks | null): void;
}

export interface ChargingDeps {
  orgId: Types.ObjectId;
  clock: Clock;
  log: Logger;
  bus: Bus;
  ingest: Ingest;
  ops: OpsView;
  hubStatus: (id: string) => { connectors: number; free: number; queue: number; waitMin: number } | null;
  /** Depot position (map metres), for the hubs' distance. */
  depot: { x: number; y: number };
  emit: (room: string, event: string, payload: unknown) => void;
}

export interface Policy {
  targetPct: number;
  preferSolar: boolean;
  maxBays: number;
  maxKw: number;
}

/** A user, or the system (id null: the daily demo reset). */
type Actor = { id: string | null; name: string; requestId?: string | null };

interface PlanState {
  at: number;
  version: number;
  smart: SchedResult;
  unmanaged: SchedResult;
  fixed: (FixedSession & { kwhToday: number; offPeakToday: number; costToday: number })[];
  /** Planned depot sessions with their bay, of the active mode. */
  rows: { code: string; start: number; end: number; bayN: number | null; toPct: number }[];
  capacity: Map<string, number>;
}

export class ChargingService implements ChargingHooks {
  private smartOn = true;
  private policy: Policy = { targetPct: 100, preferSolar: true, maxBays: 8, maxKw: 59.2 };
  private bayKw = 7.4;
  private version = 0;
  private state: PlanState | null = null;
  /** Planned (not yet claimed) depot sessions per van, in time order. */
  private planned = new Map<string, { id: string; start: number; toPct: number }[]>();
  /** Vans that claimed a depot top-up and have not plugged in yet (on their way, or about to plug). */
  private onWay = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly off: (() => void)[] = [];
  private stopped = false;

  constructor(private readonly d: ChargingDeps) {}

  async start(): Promise<void> {
    const org = await Org.findById(this.d.orgId, { chargingPolicy: 1, smartCharging: 1 }).lean();
    if (org?.chargingPolicy) this.policy = { ...org.chargingPolicy };
    this.smartOn = org?.smartCharging?.enabled ?? true;
    const bay = await Bay.findOne({ orgId: this.d.orgId }, { powerKw: 1 }).sort({ powerKw: -1 }).lean();
    this.bayKw = bay?.powerKw ?? this.bayKw;
    this.d.ops.setTargetPct(this.policy.targetPct);
    this.d.ops.setCharging(this);
    this.off.push(this.d.bus.on('vanEvent', (e) => this.serial(() => this.onVanEvent(e))));
    await this.replan('start');
    this.timer = setInterval(() => this.requestReplan('quarter hour'), CHARGING.replanMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    for (const f of this.off) f();
    this.d.ops.setCharging(null);
    await this.chain;
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn).catch((err: unknown) => this.d.log.error('charging error', { err }));
    return this.chain;
  }

  /** Re-plans shortly (several triggers in a burst make one plan). */
  requestReplan(reason: string): void {
    if (this.stopped) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.serial(() => this.doReplan(reason));
    }, CHARGING.debounceMs);
    this.debounce.unref();
  }

  /** Re-plans now (resolves when the new plan is stored and published). */
  replan(reason: string): Promise<void> {
    return this.serial(() => this.doReplan(reason));
  }

  // ---- operations hooks (ChargingHooks) -------------------------------------------------------

  smart(): boolean {
    return this.smartOn;
  }

  isDue(code: string, now: number, withinMs: number): boolean {
    const next = this.planned.get(code)?.[0];
    return !!next && next.start <= now + withinMs;
  }

  async takeDue(code: string, now: number, withinMs: number): Promise<{ toPct: number } | null> {
    const list = this.planned.get(code);
    const next = list?.[0];
    if (!next || next.start > now + withinMs) return null;
    // Only while a bay is free under the plan's depot-load cap (lowest peak first): a working van can
    // claim its slot only between trips, so it comes in early or late, and those visits must not push
    // the peak past the plan (full-day test, 14 Dec 2026). Otherwise it makes one more trip and the next
    // plan places it again; a van that cannot make its next trip charges anyway (operations' own rule).
    if (this.smartOn) {
      const cap = this.state?.smart.capBays;
      const atBays = [...this.d.ingest.vans.values()].filter((l) => l.plugged?.where === 'bay').length;
      // Vans already claimed and on their way count too: a driver claims up to a trip ahead, so
      // several claims passed while the first were still driving back, and all plugged in over the
      // cap (full-day test with the real operations module, 14 Dec 2026).
      const coming = [...this.onWay].filter((c) => c !== code).length;
      if (cap !== undefined && atBays + coming + 1 > cap) return null;
    }
    list!.shift();
    this.onWay.add(code);
    await ChargingSession.updateOne({ _id: next.id, status: 'planned' }, { $set: { movable: false, dispatchedAt: new Date(now) } });
    return { toPct: next.toPct };
  }

  // ---- sessions from the vans -------------------------------------------------------------------

  private async onVanEvent(e: VanEventMsg): Promise<void> {
    if (e.type !== 'plugged' && e.type !== 'unplugged') return;
    const now = this.d.clock.now();
    const live = this.d.ingest.vans.get(e.id);
    const soc = typeof e.data.soc === 'number' ? e.data.soc : (live?.last.soc ?? null);
    if (e.type === 'plugged') {
      if (e.data.where !== 'hub') this.onWay.delete(e.id);
      const where = e.data.where === 'hub' ? 'hub' : 'bay';
      const bayN = typeof e.data.bayN === 'number' ? e.data.bayN : null;
      const chargerId = typeof e.data.chargerId === 'string' ? e.data.chargerId : null;
      const powerKw = where === 'bay' ? this.bayKw : await this.hubPowerKw(chargerId);
      // The planned session the van came for: an urgent stop at this charger, else a claimed top-up.
      const match =
        (await ChargingSession.findOne({ vanId: e.id, status: 'planned', urgent: true, where }).sort({ plannedStart: 1 }).lean()) ??
        (where === 'bay' ? await ChargingSession.findOne({ vanId: e.id, status: 'planned', dispatchedAt: { $ne: null } }).sort({ plannedStart: 1 }).lean() : null);
      if (match) {
        await ChargingSession.updateOne(
          { _id: match._id },
          { $set: { status: 'active', actualStart: now, fromPct: soc, bayN, chargerId: chargerId ?? match.chargerId, powerKw, movable: false } },
        );
      } else {
        await ChargingSession.create({
          orgId: this.d.orgId, date: localDay(now), vanId: e.id, where, bayN, chargerId, actualStart: now, fromPct: soc,
          toPct: this.d.ops.chargeTargetPct, powerKw, urgent: false, movable: false, status: 'active', source: 'ops', createdAt: now,
        });
      }
      await this.publishBays();
      this.requestReplan('plugged');
      return;
    }
    // unplugged
    const active = await ChargingSession.findOne({ vanId: e.id, status: 'active' }).sort({ actualStart: -1 }).lean();
    if (active) {
      const cap = live?.capacityKwh ?? 21.3;
      const from = active.fromPct ?? soc ?? 0;
      const kwh = soc !== null ? Math.max(0, ((soc - from) / 100) * cap / CHARGE_MODEL.efficiency) : 0;
      const start = active.actualStart ? active.actualStart.getTime() : now.getTime();
      const c = intervalCost(start, now.getTime(), now.getTime() > start ? kwh / ((now.getTime() - start) / HOUR) : 0);
      await ChargingSession.updateOne({ _id: active._id }, { $set: { status: 'done', actualEnd: now, toPct: soc, kwh: Math.round(kwh * 100) / 100, offPeakKwh: Math.round(c.offPeakKwh * 100) / 100 } });
    }
    await this.publishBays();
    this.requestReplan('unplugged');
  }

  /**
   * An incident's reroute (module ⑤): an urgent session that never moves. A new one replaces the
   * van's earlier urgent stop that it has not reached.
   */
  async urgent(u: {
    vanCode: string; kind: 'hub' | 'depot'; chargerId: string | null; bayN: number | null; reason: 'heat' | 'low';
    arriveAt: number; chargeMin: number; waitMin: number; powerKw: number; incidentCode: string; toPct?: number;
  }): Promise<void> {
    const now = this.d.clock.now();
    await ChargingSession.updateMany({ vanId: u.vanCode, status: 'planned', urgent: true }, { $set: { status: 'cancelled' } });
    const where = u.kind === 'hub' ? 'hub' : 'bay';
    let place = 'Depot';
    if (u.kind === 'hub' && u.chargerId) {
      const c = await Charger.findById(u.chargerId, { placeLabel: 1, displayName: 1 }).lean().catch(() => null);
      place = c?.placeLabel ?? c?.displayName.split(' · ')[0] ?? 'Hub';
    }
    const label = `${u.kind === 'depot' ? (u.bayN ? `Bay ${u.bayN}` : 'Depot') : place} · ${u.reason}`;
    const start = u.arriveAt + u.waitMin * 60_000;
    await ChargingSession.create({
      orgId: this.d.orgId, date: localDay(new Date(start)), vanId: u.vanCode, where, bayN: u.bayN, chargerId: u.chargerId,
      plannedStart: new Date(start), plannedEnd: new Date(start + u.chargeMin * 60_000), urgent: true, movable: false,
      toPct: Math.min(this.d.ops.chargeTargetPct, u.toPct ?? this.d.ops.chargeTargetPct), powerKw: u.powerKw, status: 'planned', source: 'urgent', reason: u.reason, incidentCode: u.incidentCode,
      label, createdAt: now,
    });
    await this.publishBays();
    this.requestReplan('urgent');
  }

  /** The van of an incident's urgent session arrives at another time: the session moves with it, wait and length kept. */
  async urgentMoved(incidentCode: string, byMs: number): Promise<void> {
    const s = await ChargingSession.findOne({ incidentCode, source: 'urgent', status: 'planned' }, { plannedStart: 1, plannedEnd: 1 }).lean();
    if (!s?.plannedStart || !s.plannedEnd) return;
    await ChargingSession.updateOne({ _id: s._id, status: 'planned' }, { $set: { plannedStart: new Date(s.plannedStart.getTime() + byMs), plannedEnd: new Date(s.plannedEnd.getTime() + byMs) } });
    await this.publishBays();
  }

  private async hubPowerKw(chargerId: string | null): Promise<number> {
    if (!chargerId) return HUB_POWER_WHEN_UNKNOWN_KW.value;
    const c = await Charger.findById(chargerId, { powerKw: 1 }).lean().catch(() => null);
    return c?.powerKw ?? HUB_POWER_WHEN_UNKNOWN_KW.value;
  }

  // ---- planning ------------------------------------------------------------------------------------

  /** The next shift start (08:00 local) at least 12 h ahead: the plan's horizon. */
  horizonEnd(now: number): number {
    let t = localMidnight(localDay(new Date(now))).getTime() + CHARGING.shiftStartHour * HOUR;
    while (t < now + 12 * HOUR) t += 24 * HOUR;
    return t;
  }

  /** Measured working power (battery kW while on routes) per van, last 24 h. */
  private async workKw(now: number): Promise<Map<string, number>> {
    const rows = await Route.aggregate<{ _id: string; kwh: number; ms: number }>([
      { $match: { startedAt: { $gte: new Date(now - CHARGING.workWindowMs) }, endedAt: { $ne: null }, kwh: { $gt: 0 } } },
      { $group: { _id: '$v', kwh: { $sum: '$kwh' }, ms: { $sum: { $subtract: ['$endedAt', '$startedAt'] } } } },
    ]);
    const out = new Map<string, number>();
    let fk = 0;
    let fms = 0;
    for (const r of rows) {
      fk += r.kwh;
      fms += r.ms;
      if (r.ms >= CHARGING.minWorkMs) out.set(r._id, r.kwh / (r.ms / HOUR));
    }
    const fleet = fms >= CHARGING.minWorkMs ? fk / (fms / HOUR) : null;
    for (const code of this.d.ops.vans.keys()) {
      if (!out.has(code)) out.set(code, fleet ?? this.d.ingest.kwhPerKmOf(code) * CHARGING.speedKmhWhenUnknown);
    }
    return out;
  }

  private async doReplan(reason: string): Promise<void> {
    if (this.stopped) return;
    const t0 = performance.now();
    const now = this.d.clock.now().getTime();
    const horizonEnd = this.horizonEnd(now);
    const target = this.policy.targetPct;
    const workKw = await this.workKw(now);
    const faultBays = await Bay.countDocuments({ orgId: this.d.orgId, state: 'fault' });
    const totalBays = await Bay.countDocuments({ orgId: this.d.orgId });

    // Fixed: vans plugged in now, and urgent stops not reached yet.
    const fixed: PlanState['fixed'] = [];
    const sessions = await ChargingSession.find({ status: { $in: ['active', 'planned'] } }).lean();
    // Claimed depot top-ups not plugged in yet, from what is stored.
    this.onWay = new Set(
      sessions
        .filter(
          (x) =>
            x.status === 'planned' && x.dispatchedAt && x.where === 'bay' && !this.d.ingest.vans.get(x.vanId)?.plugged &&
            // A claim the van never followed (2 h past its planned end) no longer holds a bay.
            (x.plannedEnd?.getTime() ?? 0) > now - 2 * HOUR,
        )
        .map((x) => x.vanId),
    );
    const activeBy = new Map(sessions.filter((s) => s.status === 'active').map((s) => [s.vanId, s]));
    const eod = localMidnight(localDay(new Date(now))).getTime() + 24 * HOUR;
    const pushFixed = (f: FixedSession, socFrom: number, cap: number) => {
      const until = Math.min(f.end, eod);
      let kwhToday = 0;
      let offPeakToday = 0;
      let costToday = 0;
      if (until > Math.max(f.start, now)) {
        const r = chargeFor(socFrom, until - Math.max(f.start, now), cap, f.powerKw, f.toPct);
        if (r.usedMs > 0) {
          const c = intervalCost(Math.max(f.start, now), Math.max(f.start, now) + r.usedMs, r.kwh / (r.usedMs / HOUR));
          kwhToday = c.kwh;
          offPeakToday = c.offPeakKwh;
          costToday = c.costRs;
        }
      }
      fixed.push({ ...f, kwhToday, offPeakToday, costToday });
    };
    const vans: SchedVan[] = [];
    for (const ov of this.d.ops.vans.values()) {
      const live = this.d.ingest.vans.get(ov.code);
      if (!live) continue;
      const soc = live.last.soc;
      const cap = live.capacityKwh || ov.capacityKwh;
      const works = (t: number) => this.d.ops.works(ov.code, t);
      vans.push({
        code: ov.code, capacityKwh: cap, soc, workKw: ov.driver ? (workKw.get(ov.code) ?? 0) : 0, works,
        endTargetPct: works(horizonEnd - 60_000) ? null : target,
      });
      if (live.plugged) {
        const a = activeBy.get(ov.code);
        const toPct = Math.min(100, a?.toPct ?? target);
        const powerKw = a?.powerKw ?? (live.plugged.where === 'bay' ? this.bayKw : HUB_POWER_WHEN_UNKNOWN_KW.value);
        const end = now + chargeMinutes(soc, toPct, cap, powerKw) * 60_000;
        pushFixed({ code: ov.code, start: now, end: Math.max(end, now + 60_000), powerKw, atDepot: live.plugged.where === 'bay', toPct }, soc, cap);
      }
    }
    for (const s of sessions) {
      if (s.status !== 'planned' || !s.plannedStart || !s.plannedEnd) continue;
      const claimed = !!s.dispatchedAt;
      if (!s.urgent && !claimed) continue;
      if (this.d.ingest.vans.get(s.vanId)?.plugged) continue;
      const live = this.d.ingest.vans.get(s.vanId);
      const cap = live?.capacityKwh ?? 21.3;
      const start = Math.max(now, s.plannedStart.getTime());
      const dur = s.plannedEnd.getTime() - s.plannedStart.getTime();
      pushFixed({ code: s.vanId, start, end: start + Math.max(dur, 60_000), powerKw: s.powerKw ?? this.bayKw, atDepot: s.where === 'bay', toPct: s.toPct ?? target }, live?.last.soc ?? 50, cap);
    }

    const base = {
      now, horizonEnd, rateAt: (t: number) => tariffRateAt(new Date(t)), preferSolar: this.policy.preferSolar, bayKw: this.bayKw,
      bays: Math.max(0, totalBays - faultBays), maxBays: this.policy.maxBays, maxKw: this.policy.maxKw, targetPct: target, vans, fixed,
    };
    const smart = planCharging({ ...base, mode: 'smart' });
    const unmanaged = planCharging({ ...base, mode: 'unmanaged' });
    const chosen = this.smartOn ? smart : unmanaged;
    const rows = this.assignBays(chosen, fixed, totalBays, await Bay.find({ orgId: this.d.orgId, state: 'fault' }, { n: 1 }).lean(), await this.reservedBays());

    // Store the active mode's movable sessions (replacing the previous plan's).
    const version = ++this.version;
    const at = new Date(now);
    await ChargingSession.deleteMany({ status: 'planned', source: 'plan', dispatchedAt: null });
    const docs = await ChargingSession.insertMany(
      rows.map((r) => ({
        orgId: this.d.orgId, date: localDay(new Date(r.start)), vanId: r.code, where: 'bay', bayN: r.bayN, plannedStart: new Date(r.start), plannedEnd: new Date(r.end),
        kwh: Math.round(r.kwh * 100) / 100, offPeakKwh: Math.round(r.offPeakKwh * 100) / 100, urgent: false, movable: true, fromPct: r1(r.fromPct), toPct: r1(r.toPct),
        powerKw: this.bayKw, planVersion: version, mode: this.smartOn ? 'smart' : 'unmanaged', status: 'planned', source: 'plan', label: r.bayN ? `Bay ${r.bayN}` : 'Depot', createdAt: at,
      })),
    );
    const planned = new Map<string, { id: string; start: number; toPct: number }[]>();
    for (const doc of docs) {
      const list = planned.get(doc.vanId) ?? [];
      list.push({ id: String(doc._id), start: doc.plannedStart!.getTime(), toPct: Math.min(100, Math.ceil(doc.toPct ?? target)) });
      planned.set(doc.vanId, list);
    }
    for (const list of planned.values()) list.sort((a, b) => a.start - b.start);
    this.planned = planned;
    this.state = {
      at: now, version, smart, unmanaged, fixed, rows: rows.map((r) => ({ code: r.code, start: r.start, end: r.end, bayN: r.bayN, toPct: r.toPct })),
      capacity: new Map(vans.map((v) => [v.code, v.capacityKwh])),
    };
    this.d.log.info('charging plan', {
      reason, version, mode: this.smartOn ? 'smart' : 'unmanaged', sessions: rows.length, fixed: fixed.length,
      short: chosen.short.length, ms: Math.round(performance.now() - t0),
    });
    this.d.emit('org', 'plan:update', await this.plan());
  }

  /** Van code → the bay held for it on its way in. */
  private async reservedBays(): Promise<Map<string, number>> {
    const code = new Map([...this.d.ops.vans.values()].map((v) => [String(v.id), v.code]));
    const docs = await Bay.find({ orgId: this.d.orgId, state: 'reserved', vanId: { $ne: null } }, { n: 1, vanId: 1 }).lean();
    return new Map(docs.flatMap((b) => (code.has(String(b.vanId)) ? [[code.get(String(b.vanId))!, b.n] as const] : [])));
  }

  /**
   * Bay numbers for planned sessions: a van on its way in keeps the bay held for it, so the plan and
   * the bay tiles name the same one; the others take the lowest working bay free for the whole session.
   */
  private assignBays(r: SchedResult, fixed: FixedSession[], totalBays: number, faults: { n: number }[], reserved: Map<string, number>) {
    const busy = new Map<number, [number, number][]>();
    for (let n = 1; n <= totalBays; n++) busy.set(n, []);
    for (const f of faults) busy.delete(f.n);
    for (const ov of this.d.ops.vans.values()) {
      const live = this.d.ingest.vans.get(ov.code);
      const bayN = live?.plugged?.where === 'bay' ? live.plugged.bayN : null;
      const f = fixed.find((x) => x.code === ov.code && x.atDepot);
      if (bayN && f) busy.get(bayN)?.push([f.start, f.end]);
    }
    const free = (n: number, a: number, b: number) => (busy.get(n) ?? []).every(([s, e]) => b <= s || a >= e);
    // Fixed depot sessions without a known bay (urgent, claimed) take one first.
    for (const f of fixed) {
      if (!f.atDepot) continue;
      const live = this.d.ingest.vans.get(f.code);
      if (live?.plugged?.where === 'bay') continue;
      const held = reserved.get(f.code);
      const n = [held ?? 0, ...[...busy.keys()].sort((x, y) => x - y)].find((k) => busy.has(k) && free(k, f.start, f.end));
      if (n !== undefined) busy.get(n)!.push([f.start, f.end]);
    }
    const first = new Map<string, (typeof r.sessions)[number]>();
    for (const s of r.sessions) if (reserved.has(s.code) && s.start < (first.get(s.code)?.start ?? Infinity)) first.set(s.code, s);
    const kept = new Map<object, number>();
    for (const [code, s] of first) {
      const n = reserved.get(code)!;
      if (!busy.has(n) || !free(n, s.start, s.end)) continue;
      busy.get(n)!.push([s.start, s.end]);
      kept.set(s, n);
    }
    return r.sessions.map((s) => {
      if (kept.has(s)) return { ...s, bayN: kept.get(s)! };
      const n = [...busy.keys()].sort((x, y) => x - y).find((k) => free(k, s.start, s.end)) ?? null;
      if (n !== null) busy.get(n)!.push([s.start, s.end]);
      return { ...s, bayN: n };
    });
  }

  // ---- views ---------------------------------------------------------------------------------------

  /** Today's cost, peak and share charged in the solar-hours tariff window (grid energy at the cheaper rate) for one mode (EXT-CHS-04, EXT-TAR-03). */
  private async todayStats(mode: 'smart' | 'unmanaged', now: number) {
    const st = this.state!;
    const r = mode === 'smart' ? st.smart : st.unmanaged;
    const today = localDay(new Date(now));
    const midnight = localMidnight(today).getTime();
    const eod = midnight + 24 * HOUR;
    // Measured so far today (energy at the charger, per van).
    let kwh = 0;
    let offPeak = 0;
    for (const live of this.d.ingest.vans.values()) {
      if (live.day.d !== today) continue;
      kwh += live.day.kwhCharged;
      offPeak += live.day.kwhOffPeak;
    }
    let cost = splitCost(kwh, offPeak);
    // Still to come today: fixed sessions, then the plan.
    for (const f of st.fixed) {
      kwh += f.kwhToday;
      offPeak += f.offPeakToday;
      cost += f.costToday;
    }
    for (const s of r.sessions) {
      if (s.start >= eod) continue;
      const until = Math.min(s.end, eod);
      const kw = s.end > s.start ? s.kwh / ((s.end - s.start) / HOUR) : 0;
      const c = until >= s.end ? { kwh: s.kwh, offPeakKwh: s.offPeakKwh, costRs: s.costRs } : intervalCost(s.start, until, kw);
      kwh += c.kwh;
      offPeak += c.offPeakKwh;
      cost += c.costRs;
    }
    // Peak depot load per quarter hour today: done and active sessions at the bays, then the plan. The
    // peak note compares the two modes over one wider window, midnight to the plan's horizon (the next
    // 08:00), the same for both: cut at midnight, an evening plan compared smart's
    // load tonight with unmanaged's after midnight, and the note read "above unmanaged" for a plan whose
    // peak was lower. The figure itself stays today's (at night: the sessions the vans really made).
    const peakEnd = Math.max(eod, r.bounds[r.bounds.length - 1]!);
    const slots = new Map<number, number>();
    const add = (a: number, b: number, kw: number) => {
      for (let t = Math.floor(a / SLOT_MS) * SLOT_MS; t < b; t += SLOT_MS) {
        if (t < midnight || t >= peakEnd) continue;
        const overlap = (Math.min(b, t + SLOT_MS) - Math.max(a, t)) / SLOT_MS;
        slots.set(t, (slots.get(t) ?? 0) + kw * overlap);
      }
    };
    const past = await ChargingSession.find({ where: 'bay', actualStart: { $ne: null, $lt: new Date(now) }, $or: [{ actualEnd: null }, { actualEnd: { $gte: new Date(midnight) } }] }).lean();
    for (const s of past) {
      const a = s.actualStart!.getTime();
      const b = s.actualEnd ? s.actualEnd.getTime() : now;
      if (!s.actualEnd) {
        add(a, b, s.powerKw ?? this.bayKw);
        continue;
      }
      // A finished session at the load the battery really took: full power, then the taper above 90 %
      // (the charge model), scaled to its recorded kWh. Spread evenly, a session that tapered at the end
      // read low at its start, and the night figure's peak fell a quarter hour late (full-day test, 24 Dec 2026).
      const cap = this.d.ingest.vans.get(s.vanId)?.capacityKwh || 21.3;
      const profile = sessionProfile(a, b, s.fromPct, s.toPct, s.powerKw ?? this.bayKw, cap, s.kwh ?? 0);
      for (const [t0, t1, kw] of profile) add(t0, t1, kw);
    }
    for (let i = 0; i < r.depotKw.length; i++) {
      const a = r.bounds[i]!;
      const b = r.bounds[i + 1]!;
      if (r.depotKw[i]! > 0) add(a, b, r.depotKw[i]!);
    }
    // The peak's time is the start of the plateau: the first quarter hour within 0.5 kW of the peak (the
    // screen shows whole kW). Finished sessions are spread at their average power, so a flat stretch of
    // full bays reads a few tenths of a kW apart and the strict maximum could fall a quarter hour late
    // (full-day test, 14 Dec 2026).
    const window = [...slots.entries()].sort((x, y) => x[0] - y[0]);
    const windowPeakKw = window.reduce((m, [, kw]) => Math.max(m, kw), 0);
    const sorted = window.filter(([t]) => t < eod);
    const peakKw = sorted.reduce((m, [, kw]) => Math.max(m, kw), 0);
    const peakAt = peakKw > 1e-6 ? sorted.find(([, kw]) => kw >= peakKw - PEAK_TIE_KW)![0] : null;
    return { kwh, offPeak, cost, peakKw, peakAt, windowPeakKw };
  }

  /** Unmanaged − smart over the plan horizon, with the energy left in the batteries at the base rate. */
  private horizonSaving(st: PlanState): number {
    const cost = (r: SchedResult) => r.sessions.reduce((a, x) => a + x.costRs, 0);
    const stored = (r: SchedResult) => {
      let kwh = 0;
      for (const [code, soc] of r.soc) kwh += (Math.max(0, soc[soc.length - 1]!) / 100) * (st.capacity.get(code) ?? 21.3) / CHARGE_MODEL.efficiency;
      return kwh;
    };
    return cost(st.unmanaged) - cost(st.smart) + (stored(st.smart) - stored(st.unmanaged)) * baseRate();
  }

  /** GET /charging/plan (EXT-CHS-02…04). */
  async plan() {
    if (!this.state) await this.replan('view');
    const st = this.state!;
    const now = st.at;
    const today = localDay(new Date(now));
    const [s, u] = await Promise.all([this.todayStats('smart', now), this.todayStats('unmanaged', now)]);
    const cur = this.smartOn ? s : u;
    const saving = Math.round(this.horizonSaving(st));
    const fmt = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
    const hhmm = (t: number) => new Date(t + 5.5 * HOUR).toISOString().slice(11, 16);

    // Rows: today's sessions that happened or are happening, the urgent stops and the active plan.
    const docs = await ChargingSession.find({ date: today, status: { $in: ['active', 'done', 'planned'] } }).sort({ plannedStart: 1, actualStart: 1 }).lean();
    const rows = docs
      .map((d) => {
        const start = (d.actualStart ?? d.plannedStart)?.getTime() ?? null;
        let end = d.actualEnd?.getTime() ?? d.plannedEnd?.getTime() ?? null;
        if (d.status === 'active') {
          const f = st.fixed.find((x) => x.code === d.vanId);
          // A van that plugged in after this plan was computed (replan still debounced) has no fixed entry yet:
          // the session runs at least until the live clock, and never ends before it started.
          end = Math.max(f ? f.end : this.d.clock.now().getTime(), start ?? 0);
        }
        if (start === null || end === null) return null;
        const kind = d.urgent ? 'urgent' : d.where === 'hub' ? 'hub' : 'depot';
        const label = d.label ?? (d.where === 'bay' ? (d.bayN ? `Bay ${d.bayN}` : 'Depot') : 'Hub');
        return { vanCode: d.vanId, start: new Date(start).toISOString(), end: new Date(end).toISOString(), kind, label, status: d.status, movable: d.movable && d.status === 'planned' };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return {
      smart: this.smartOn,
      now: new Date(now).toISOString(),
      planVersion: st.version,
      rows,
      stats: {
        costRs: Math.round(cur.cost),
        costText: fmt(cur.cost),
        costNote: costNoteFor(this.smartOn, saving),
        savingRs: saving,
        monthlyRs: saving * 30,
        peakKw: Math.round(cur.peakKw),
        peakNote: peakNoteFor(this.smartOn, s.windowPeakKw, u.windowPeakKw, cur.peakAt !== null ? hhmm(cur.peakAt) : null),
        /** The two modes' peaks the note compares: midnight to the plan's horizon, the same window for both. */
        peakCompare: { smartKw: Math.round(s.windowPeakKw), unmanagedKw: Math.round(u.windowPeakKw), until: new Date(st.smart.bounds[st.smart.bounds.length - 1]!).toISOString() },
        peakAt: cur.peakAt !== null ? new Date(cur.peakAt).toISOString() : null,
        solarHoursPct: cur.kwh > 0 ? Math.round((cur.offPeak / cur.kwh) * 100) : 0,
        kwh: r1(cur.kwh),
        unmanaged: { costRs: Math.round(u.cost), peakKw: Math.round(u.peakKw), solarHoursPct: u.kwh > 0 ? Math.round((u.offPeak / u.kwh) * 100) : 0 },
        tariff: { baseRs: baseRate(), solarWindow: '09:00–16:00' },
      },
      short: (this.smartOn ? st.smart : st.unmanaged).short,
    };
  }

  /** GET /charging/bays (EXT-CHS-01): the 8 bay tiles and the header counts. */
  async bays() {
    const docs = await Bay.find({ orgId: this.d.orgId }).sort({ n: 1 }).lean();
    const now = this.d.clock.now().getTime();
    const target = this.policy.targetPct;
    const counts = { charging: 0, complete: 0, reserved: 0, free: 0, fault: 0 };
    const codeOf = (id: unknown) => (id ? ([...this.d.ops.vans.values()].find((v) => v.id.equals(id as Types.ObjectId))?.code ?? null) : null);
    const active = new Map((await ChargingSession.find({ status: 'active', where: 'bay' }, { vanId: 1, toPct: 1 }).lean()).map((s) => [s.vanId, s]));
    const bays = await Promise.all(
      docs.map(async (b) => {
        counts[b.state as keyof typeof counts]++;
        const vanCode = codeOf(b.vanId);
        const live = vanCode ? this.d.ingest.vans.get(vanCode) : undefined;
        const soc = live ? Math.round(live.last.soc) : null;
        const out = { n: b.n, state: b.state, vanCode, soc, toPct: null as number | null, minutes: null as number | null, etaAt: null as string | null, outAt: null as string | null, fault: b.fault ?? null, powerKw: b.powerKw };
        if (b.state === 'charging' && live) {
          const toPct = Math.round(Math.min(100, active.get(vanCode!)?.toPct ?? target));
          out.toPct = toPct;
          out.minutes = Math.round(chargeMinutes(live.last.soc, toPct, live.capacityKwh, b.powerKw));
        } else if (b.state === 'reserved' && vanCode) {
          const route = await Route.findOne({ v: vanCode, active: true }, { etaAt: 1 }).lean();
          out.etaAt = route?.etaAt ? route.etaAt.toISOString() : null;
        } else if (b.state === 'complete' && vanCode) {
          out.outAt = this.outAt(vanCode, now);
        }
        return out;
      }),
    );
    return { counts, tariffText: `demo tariff ₹${baseRate().toFixed(2)}/kWh`, bays };
  }

  /** When a fully charged van leaves its bay: now on shift, else the next shift start; none without a driver. */
  private outAt(code: string, now: number): string | null {
    const ov = this.d.ops.vans.get(code);
    if (!ov?.driver) return null;
    if (this.d.ops.works(code, now)) return new Date(now).toISOString();
    let t = now;
    for (let i = 0; i < 96 && !this.d.ops.works(code, t); i++) t = (Math.floor(t / SLOT_MS) + 1) * SLOT_MS;
    return new Date(t).toISOString();
  }

  /**
   * Public hubs (EXT-CHS-05): the real stations from the seed with the simulated queue. Each hub carries
   * its own source and licence: in this area Open Charge Map has none, so all three
   * are OpenStreetMap records (ODbL); the caption names the sources of the hubs shown, never a fixed one.
   */
  async hubs(): Promise<{ source: string; sourceText: string; assumptionsText: string | null; queueEstimated: true; hubs: (HubRow & { context: string | null })[] }> {
    const hubs = await this.hubRows();
    return { ...hubsCaption(hubs), assumptionsText: hubAssumptionsText(hubs), queueEstimated: true, hubs: hubs.map((h) => ({ ...h, context: hubContext(h) })) };
  }

  /**
   * GET /chargers (Command map markers, EXT-OCM-02): every real hub with its live, estimated
   * state and the context line of the hub cards ('EV-07 arriving 14:38', '~18 min wait', 'EV-16 charging').
   */
  async chargers() {
    const xy = new Map((await Charger.find({}, { x: 1, y: 1 }).lean()).map((c) => [String(c._id), { x: Math.round(c.x * 10) / 10, y: Math.round(c.y * 10) / 10 }]));
    return (await this.hubRows()).map((h) => ({
      id: h.id, name: h.name, connectors: h.connectors, location: h.location, ...(xy.get(h.id) ?? { x: 0, y: 0 }),
      free: h.free, queue: h.queue, waitMin: h.waitMin, estimated: true as const, context: hubContext(h),
    }));
  }

  /** The depot moved (Settings › Organization): hub distances are measured from the new position. */
  setDepot(xy: { x: number; y: number }): void {
    this.d.depot = xy;
  }

  private async hubRows(): Promise<HubRow[]> {
    const docs = await Charger.find({}, { displayName: 1, name: 1, connectors: 1, powerKw: 1, placeLabel: 1, roadName: 1, address: 1, source: 1, sourceId: 1, licence: 1, x: 1, y: 1 }).lean();
    const now = this.d.clock.now();
    const rerouting = await Route.find({ active: true, purpose: 'reroute', targetId: { $ne: null } }, { v: 1, targetId: 1, etaAt: 1 }).lean();
    const plugged = [...this.d.ingest.vans.entries()].filter(([, l]) => l.plugged?.where === 'hub' || l.queued);
    const dx = (c: { x: number; y: number }) => Math.hypot(c.x - this.d.depot.x, c.y - this.d.depot.y);
    return docs
      .map((c) => {
        const id = String(c._id);
        const st = this.d.hubStatus(id);
        return {
          id, name: c.displayName, ...chargerSource(c.source, c.sourceId, c.licence),
          connectors: c.connectors ?? st?.connectors ?? 1, connectorsAssumed: c.connectors === null,
          powerKw: c.powerKw ?? HUB_POWER_WHEN_UNKNOWN_KW.value, powerAssumed: c.powerKw === null,
          assumptionTitle: null as string | null,
          location: c.roadName ?? c.placeLabel ?? c.address ?? null,
          free: st?.free ?? null, queue: st?.queue ?? null, waitMin: st ? Math.round(st.waitMin) : null,
          arriving: rerouting.filter((r) => r.targetId === id && r.etaAt > now).map((r) => ({ vanCode: r.v, at: r.etaAt.toISOString() })),
          charging: plugged.filter(([, l]) => l.plugged?.chargerId === id).map(([code]) => code),
          distanceKm: r1(dx(c) / 1000),
        };
      })
      .map((h) => ({ ...h, assumptionTitle: hubAssumptionTitle(h) }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  async publishBays(): Promise<void> {
    this.d.emit('org', 'bays:update', await this.bays());
  }

  // ---- switch and policy ---------------------------------------------------------------------------

  /** PUT /charging/smart (EXT-CHS-03): re-plans for real, audited. */
  async setSmart(enabled: boolean, actor: Actor) {
    const at = this.d.clock.now();
    const before = this.smartOn;
    await Org.updateOne({ _id: this.d.orgId }, { $set: { 'smartCharging.enabled': enabled, 'smartCharging.changedBy': actor.id, 'smartCharging.changedAt': at } });
    this.smartOn = enabled;
    await recordAudit({
      orgId: this.d.orgId, actor: actor.id ? { type: 'user', id: actor.id } : { type: 'system', id: null }, action: 'org.smart_charging', target: { type: 'org', id: String(this.d.orgId) },
      before: { enabled: before }, after: { enabled }, requestId: actor.requestId ?? null,
    }, this.d.clock);
    await this.replan(enabled ? 'smart on' : 'smart off');
    return this.plan();
  }

  /** The seeded policy (seed/fleet.ts): what the daily demo reset restores. */
  static defaultPolicy(bays: number, bayKw: number): Policy {
    return { targetPct: 100, preferSolar: true, maxBays: bays, maxKw: Math.round(bays * bayKw * 10) / 10 };
  }

  get bayPowerKw(): number {
    return this.bayKw;
  }

  getPolicy(): Policy {
    return { ...this.policy };
  }

  /** PUT /charging-policy (EXT-SET-09): audited; the plan is re-made with it. */
  async setPolicy(p: Policy, actor: Actor): Promise<Policy> {
    const bays = await Bay.countDocuments({ orgId: this.d.orgId });
    if (p.maxBays > bays) throw new AppError(400, 'VALIDATION', `The depot has ${bays} bays.`, { maxBays: `The depot has ${bays} bays.` });
    if (p.maxKw < this.bayKw) throw new AppError(400, 'VALIDATION', `At least one bay (${this.bayKw} kW).`, { maxKw: `At least one bay (${this.bayKw} kW).` });
    const before = this.getPolicy();
    await Org.updateOne({ _id: this.d.orgId }, { $set: { chargingPolicy: p } });
    this.policy = { ...p };
    this.d.ops.setTargetPct(p.targetPct);
    await recordAudit({
      orgId: this.d.orgId, actor: actor.id ? { type: 'user', id: actor.id } : { type: 'system', id: null }, action: 'org.charging_policy', target: { type: 'org', id: String(this.d.orgId) },
      before, after: p, requestId: actor.requestId ?? null,
    }, this.d.clock);
    await this.replan('policy');
    return this.getPolicy();
  }

  // ---- cover van (EXT-VEH-09) ------------------------------------------------------------------------

  /**
   * A van that can do this van's drops while it is at the workshop (data-api §7): at the depot,
   * no drops of its own then (no driver), with SoC × range ≥ 1.2 × the drops' route km at the
   * slot (the plan's forecast SoC when the slot is inside it). Highest SoC wins. Null when there
   * are no drops to cover or no van qualifies.
   */
  async cover(vanCode: string, slotAt: number): Promise<{ vanCode: string; drops: number; offRoadH: number } | null> {
    const from = slotAt;
    const to = slotAt + CHARGING.workOrderOffRoadH * HOUR;
    const drops = await this.dropsIn(vanCode, from, to);
    if (drops === 0) return null;
    const km = drops * (await this.kmPerDrop(vanCode));
    let best: { code: string; soc: number } | null = null;
    for (const ov of this.d.ops.vans.values()) {
      if (ov.code === vanCode || ov.driver) continue;
      const live = this.d.ingest.vans.get(ov.code);
      if (!live || !this.d.ingest.atDepot(live)) continue;
      const soc = this.forecastSoc(ov.code, from) ?? live.last.soc;
      const rangeKm = ((soc / 100) * live.capacityKwh) / (live.kwhPerKm14d || this.d.ingest.kwhPerKmOf(ov.code));
      if (rangeKm < CHARGING.coverMargin * km) continue;
      if (!best || soc > best.soc) best = { code: ov.code, soc };
    }
    return best ? { vanCode: best.code, drops, offRoadH: CHARGING.workOrderOffRoadH } : null;
  }

  private forecastSoc(code: string, t: number): number | null {
    const st = this.state;
    if (!st) return null;
    const r = this.smartOn ? st.smart : st.unmanaged;
    const soc = r.soc.get(code);
    if (!soc) return null;
    const i = r.bounds.findIndex((b) => b >= t);
    return i === -1 ? null : soc[i]!;
  }

  /** The van's drops in [from, to): its plan's pending drops, else its usual number at that time of day (last 7 days). */
  private async dropsIn(code: string, from: number, to: number): Promise<number> {
    const plan = await DayPlan.findOne({ v: code, state: 'active' }, { drops: 1 }).sort({ 'shift.start': -1 }).lean();
    const pending = (plan?.drops ?? []).filter((x) => x.status === 'pending');
    const lastDue = pending.length ? Math.max(...pending.map((x) => new Date(x.due).getTime())) : -Infinity;
    if (lastDue >= to) return pending.filter((x) => { const t = new Date(x.due).getTime(); return t >= from && t < to; }).length;
    // Beyond the current plan: the van's usual drops in that time-of-day window.
    const tod = (t: number) => (t + 5.5 * HOUR) % (24 * HOUR);
    const a = tod(from);
    const b = tod(to);
    const inWin = (t: number) => (a < b ? tod(t) >= a && tod(t) < b : tod(t) >= a || tod(t) < b);
    const since = new Date(from - 7 * 24 * HOUR);
    const plans = await DayPlan.find({ v: code, 'shift.start': { $gte: since } }, { d: 1, drops: 1 }).lean();
    const perDay = new Map<string, number>();
    for (const p of plans) for (const x of p.drops) if (inWin(new Date(x.due).getTime())) perDay.set(p.d, (perDay.get(p.d) ?? 0) + 1);
    const days = [...perDay.values()];
    const usual = days.length ? Math.round(days.reduce((s, n) => s + n, 0) / days.length) : 0;
    const inPlan = pending.filter((x) => { const t = new Date(x.due).getTime(); return t >= from && t < to; }).length;
    return Math.max(inPlan, usual);
  }

  /** Route km per delivered drop (the van's drop routes, last 7 days; the fleet's if it has none). */
  private async kmPerDrop(code: string): Promise<number> {
    const since = new Date(this.d.clock.now().getTime() - 7 * 24 * HOUR);
    const agg = async (match: Record<string, unknown>) =>
      (await Route.aggregate<{ m: number; n: number }>([
        { $match: { ...match, purpose: 'drops', startedAt: { $gte: since }, endedAt: { $ne: null } } },
        { $group: { _id: null, m: { $sum: '$lengthM' }, n: { $sum: { $size: '$drops' } } } },
      ]))[0];
    const own = await agg({ v: code });
    if (own && own.n > 0) return own.m / own.n / 1000;
    const fleet = await agg({});
    if (fleet && fleet.n > 0) return fleet.m / fleet.n / 1000;
    return 2; // no routes yet: 2 km per drop (assumption, only before any trip is driven)
  }

  /** For tests and status. */
  get current(): PlanState | null {
    return this.state;
  }
}

/**
 * A finished session's load over time: minute by minute from `fromPct` at `powerKw` with the charge model's
 * taper, scaled so the total is its recorded kWh. Without both SoCs (or with no energy), the average power.
 */
export function sessionProfile(start: number, end: number, fromPct: number | null | undefined, toPct: number | null | undefined, powerKw: number, capacityKwh: number, kwh: number): [number, number, number][] {
  if (end <= start) return [];
  const flat: [number, number, number][] = [[start, end, kwh / ((end - start) / HOUR)]];
  if (fromPct == null || toPct == null || toPct <= fromPct || kwh <= 0) return flat;
  const out: [number, number, number][] = [];
  let soc = fromPct;
  let total = 0;
  for (let t = start; t < end; t += 60_000) {
    const dt = Math.min(60_000, end - t);
    const r = chargeFor(soc, dt, capacityKwh, powerKw, toPct);
    soc = r.soc;
    total += r.kwh;
    if (r.kwh > 0) out.push([t, t + dt, r.kwh / (dt / HOUR)]);
  }
  if (total <= 1e-9) return flat;
  const k = kwh / total;
  return out.map(([a, b, kw]) => [a, b, kw * k]);
}

/** The Energy cost note (Charging stats): the saving against unmanaged, a month at 30 days. */
export function costNoteFor(smart: boolean, savingRs: number): string {
  if (!smart) return 'unmanaged: everyone plugs in after shift';
  const fmt = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return savingRs > 0 ? `saves ${fmt(savingRs)} today · ≈ ${fmt(savingRs * 30)} a month` : 'no saving today against unmanaged';
}

/**
 * The Peak depot load note (Charging stats). "spread across the day" only when the smart peak, in the
 * whole kW the screen shows, is really below unmanaged: today's peak includes what
 * already happened and urgent stops at the bays, so on some days smart cannot lower it.
 */
export function peakNoteFor(smart: boolean, smartKw: number, unmanagedKw: number, peakAt: string | null): string {
  if (peakAt === null) return 'no charging today';
  if (!smart) return `all vans at ${peakAt}`;
  const below = Math.round(unmanagedKw) - Math.round(smartKw);
  if (below > 0) return 'spread across the day';
  return below === 0 ? `at ${peakAt} · same as unmanaged` : `at ${peakAt} · ${-below} kW above unmanaged`;
}

/** The hubs card caption from the sources of the hubs shown, e.g. "from OpenStreetMap · queue is estimated". */
export function hubsCaption(hubs: { sourceName: string }[]): { source: string; sourceText: string } {
  const source = [...new Set(hubs.map((h) => h.sourceName))].sort().join(' and ');
  return { source, sourceText: source ? `from ${source} · queue is estimated` : 'queue is estimated' };
}

/**
 * Charger assumptions: shown on the Charging screen, not in the CO₂
 * methodology (they do not affect CO₂). The hub's native `title` tooltip (design lock §3.6).
 */
export function hubAssumptionTitle(h: { sourceName: string; connectors: number; connectorsAssumed: boolean; powerKw: number; powerAssumed: boolean }): string | null {
  const parts: string[] = [];
  if (h.connectorsAssumed) parts.push(`Assumption: ${h.sourceName} gives no connector count; ${h.connectors} connector${h.connectors === 1 ? '' : 's'} ${h.connectors === 1 ? 'is' : 'are'} used.`);
  if (h.powerAssumed) parts.push(`Assumption: ${h.sourceName} gives no power; ${h.powerKw} kW is used.`);
  return parts.length ? parts.join(' ') : null;
}

/** The hubs caption's assumption part, e.g. "7.4 kW and 1 connector assumed where OpenStreetMap gives none"; null when no hub shown uses one. */
export function hubAssumptionsText(hubs: { sourceName: string; connectors: number; connectorsAssumed: boolean; powerKw: number; powerAssumed: boolean }[]): string | null {
  const assumed = hubs.filter((h) => h.connectorsAssumed || h.powerAssumed);
  if (!assumed.length) return null;
  const what: string[] = [];
  const kw = assumed.find((h) => h.powerAssumed)?.powerKw;
  if (kw !== undefined) what.push(`${kw} kW`);
  const n = assumed.find((h) => h.connectorsAssumed)?.connectors;
  if (n !== undefined) what.push(`${n} connector${n === 1 ? '' : 's'}`);
  const names = [...new Set(assumed.map((h) => h.sourceName))].sort();
  return `${what.join(' and ')} assumed where ${names.join(' and ')} ${names.length > 1 ? 'give' : 'gives'} none`;
}

/** Where a public hub's record comes from, shown with it. */
export function chargerSource(source: string, sourceId: string, licence: string): { source: 'osm' | 'ocm'; sourceName: string; sourceUrl: string; licence: string } {
  if (source === 'osm') {
    // sourceId is "node/123", "way/123" or "relation/123", the OSM element's own path.
    return { source: 'osm', sourceName: 'OpenStreetMap', sourceUrl: `https://www.openstreetmap.org/${sourceId}`, licence };
  }
  return { source: 'ocm', sourceName: 'Open Charge Map', sourceUrl: `https://openchargemap.org/site/poi/details/${sourceId}`, licence };
}

const hhmmLocal = (t: Date) => new Date(t.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);

/** The hub card's context after '{n} free' / 'Queue of {n}' (design: 'EV-07 arriving 14:38', '~18 min wait', 'EV-16 charging'). */
export function hubContext(h: Pick<HubRow, 'arriving' | 'charging' | 'queue' | 'waitMin'>): string | null {
  const a = [...h.arriving].sort((x, y) => x.at.localeCompare(y.at))[0];
  if (a) return `${a.vanCode} arriving ${hhmmLocal(new Date(a.at))}`;
  if (h.charging[0]) return `${h.charging[0]} charging`;
  if (h.queue && h.waitMin !== null) return `~${h.waitMin} min wait`;
  return null;
}

export interface HubRow {
  id: string;
  name: string;
  source: 'osm' | 'ocm';
  sourceName: string;
  sourceUrl: string;
  licence: string;
  connectors: number;
  connectorsAssumed: boolean;
  powerKw: number;
  powerAssumed: boolean;
  /** Native tooltip text on the "{n} connectors" text when a value is assumed, else null. */
  assumptionTitle: string | null;
  location: string | null;
  free: number | null;
  queue: number | null;
  waitMin: number | null;
  arriving: { vanCode: string; at: string }[];
  charging: string[];
  distanceKm: number;
}
