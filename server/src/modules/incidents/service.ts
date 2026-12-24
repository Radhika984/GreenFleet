import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { CHARGER_SEARCH, HUB_POWER_WHEN_UNKNOWN_KW, factors } from '@greenfleet/shared';
import { recordAudit } from '../../core/audit.js';
import type { Bus, Detection, DetectionKind } from '../../core/bus.js';
import type { Clock } from '../../core/clock.js';
import type { NotifyInput } from '../notifications/service.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Counter, nextSeq } from '../../models/counter.js';
import { Org } from '../../models/org.js';
import { User } from '../../models/user.js';
import { Bay } from '../chargers/model.js';
import { DEMO_PACE, type DemoFaults } from '../demo/faults.js';
import { DayPlan, Route } from '../ops/model.js';
import type { Operations } from '../ops/operations.js';
import type { Planner } from '../ops/planner.js';
import { detourCost, topUpPct, type DropStop } from '../routing/detour.js';
import { TRAVEL_TIME_FACTOR, type RoadGraph } from '../routing/graph.js';
import type { ChargeOption, Hub, OptionsResult, RouteOptimizer } from '../routing/optimizer.js';
import type { RuleStore } from '../rules/store.js';
import type { Ingest, VanLive } from '../telemetry/ingest.js';
import { VanEvent } from '../telemetry/model.js';
import { Van } from '../vans/model.js';
import { Incident, Push, type IncidentType, type ManagedBy } from './model.js';

/**
 * Incidents, Autopilot and approvals (module ⑤; EXT-AUT-01…03, EXT-INC-01…06, EXT-SIM-04).
 *
 * A detection (module ③) opens an incident. Its rule's action and the org's Autopilot switch
 * decide who acts:
 *   - alert only (and every rule with no reroute: idle, telemetry, High pack temperature) → managedBy alert;
 *   - reroute automatically, Autopilot on → the optimizer scores the chargers, the van is
 *     rerouted and the driver gets a push; decision time = detection received → route published;
 *   - otherwise (approval, or Autopilot off) → the scored options wait for a dispatcher.
 * Approve / override are conditional updates guarded by a per-incident action lock, so two
 * concurrent actions cannot both win (409 STATE_CHANGED). Every action is audited.
 *
 * Resolution: a heat incident resolves when its fault is cleared, the BMS derate has ended and
 * the hottest module is below 50 °C, whatever the pack z. The others
 * resolve when their detection clears.
 */

export const INCIDENT_TITLE: Record<IncidentType, string> = {
  battery_heat: 'Battery overheating',
  pack_hot: 'High pack temperature',
  low_charge: 'Low charge',
  idle: 'Idle at drop',
  telemetry_delay: 'Telemetry delayed',
  driver_report: 'Driver report',
  charger_fault: 'Charger fault',
};
const RULE_TITLE: Record<string, string> = {
  battery_heat: 'Battery overheating', low_charge: 'Low charge', idle: 'Idle at drop', telemetry_delay: 'Telemetry delayed',
};
const KIND_TYPE: Partial<Record<DetectionKind, { type: IncidentType; severity: 'critical' | 'warning'; ruleKey: string }>> = {
  battery_heat: { type: 'battery_heat', severity: 'critical', ruleKey: 'battery_heat' },
  pack_hot: { type: 'pack_hot', severity: 'warning', ruleKey: 'battery_heat' },
  low_charge: { type: 'low_charge', severity: 'warning', ruleKey: 'low_charge' },
  idle: { type: 'idle', severity: 'warning', ruleKey: 'idle' },
  telemetry_delay: { type: 'telemetry_delay', severity: 'warning', ruleKey: 'telemetry_delay' },
};
/** Incident types the rule may reroute (the others are alert only, Q7). */
const REROUTABLE = new Set<IncidentType>(['battery_heat', 'low_charge']);
/** Hottest-module limit for resolving a heat incident. */
export const RESOLVE_HOTTEST_BELOW_C = 50;
const CANDIDATES_KEPT = 3;
/** Incident numbers start after 2400; seeded incidents take the first ones. */
export const INCIDENT_SEQ_BASE = 2400;
/** Detections with no Alert rule in Settings: van timeline events only, never incidents. */
const TIMELINE_ONLY = new Set<DetectionKind>(['discharge_high', 'voltage_sag']);

export type Actor = { type: 'autopilot' } | { type: 'user'; id: string; name: string; requestId?: string | null };

export interface IncidentServiceDeps {
  bus: Bus;
  log: Logger;
  clock: Clock;
  rules: RuleStore;
  ingest: Ingest;
  ops: Operations;
  optimizer: RouteOptimizer;
  graph: RoadGraph;
  planner: Planner;
  faults: DemoFaults;
  hubs: Hub[];
  orgId: Types.ObjectId;
  emit: (room: string, event: string, payload: unknown) => void;
  /** Interval of the resolution check, ms (default 1000). */
  checkMs?: number;
  /** The detector's live series of a van: an open heat incident's chart goes on after the detection (Phase 8). */
  series?: (code: string) => { points: [number, number][]; forecastAt: number | null; trendCPerMin: number | null; timeScale?: number } | null;
  /** The bell (module ⑦): a row when an incident opens and when it resolves. Must not throw. */
  notify?: (n: NotifyInput) => Promise<void>;
  /** The charging plan (module ⑧): each reroute is an urgent session that never moves. */
  charging?: { urgent(u: UrgentStop): Promise<void>; urgentMoved?(incidentCode: string, byMs: number): Promise<void> };
  /**
   * Demo pacing (EXT-DEMO-04, DEMO_MODE only): an injected heat incident's van runs at 30× from
   * the reroute to the close. Off: injected incidents run in real time (tests, DEMO_MODE=false).
   */
  demoPacing?: boolean;
}

/** Timeline notes of the demo pacing (existing timeline items; ). */
export const PACE_NOTE = {
  on: { text: `Demo time ×${DEMO_PACE}`, sub: `Demo pacing: from here this van's simulation runs ${DEMO_PACE}× faster until the incident closes. Decision and acknowledgement times are measured in real time.` },
  off: { text: 'Demo time back to normal', sub: "The van's simulation runs in real time again." },
} as const;

/** Points above the low-charge threshold a reroute stop's top-up leaves on arrival back at the depot. */
export const TOPUP_MARGIN_PCT = 5;

export interface UrgentStop {
  vanCode: string; kind: 'hub' | 'depot'; chargerId: string | null; bayN: number | null; reason: 'heat' | 'low';
  arriveAt: number; chargeMin: number; waitMin: number; powerKw: number; incidentCode: string;
  /** The top-up the stop charges to (default the policy target). */
  toPct?: number;
}

/** A charging stop: now, or after the van's next drop (low charge, EXT-CMD-09). */
interface StopPlan {
  afterDrop: { n: number; nodeId: number } | null;
  addsMin: number | null;
  lateDrops: number | null;
  arriveAt: number;
  chargeMin: number;
  /** The top-up the stop charges to: the drops left after it, the way back to the depot and the reserve. */
  toPct: number;
}

interface OpenRef {
  id: Types.ObjectId;
  code: string;
  vanId: string;
  type: IncidentType;
  severity: 'critical' | 'warning';
  /** When the chart was last saved (clock ms), and whether its forecast is saved. */
  chartSavedAt?: number;
  forecastSaved?: boolean;
  /** Where the slow drive to the charger is measured from (telemetry ms, odometer km), and the last check. */
  slow?: { t: number; odo: number; checkedAt: number };
}

/** The arrival estimate of a slowed van is measured over at least this long, and moved by at least this much. */
const ETA_CHECK_MS = 5_000;

/** The arrival at the speed the van really makes, or null while it has covered no ground. */
export function measuredArrival(remainingKm: number, coveredKm: number, overMs: number, now: number): number | null {
  if (coveredKm <= 0 || overMs <= 0) return null;
  return now + (Math.max(0, remainingKm) / coveredKm) * overMs;
}

/** An incident's chart goes on for this long after the detection. */
export const CHART_AFTER_MS = 30 * 60_000;
const CHART_SAVE_MS = 60_000;

/** The chart's saved points followed by the live ones after them, up to `untilMs`. */
export function mergeSeries(saved: [number, number][], live: [number, number][], untilMs: number): [number, number][] {
  const last = saved.length ? saved[saved.length - 1]![0] : -Infinity;
  return [...saved, ...live.filter(([t]) => t > last && t <= untilMs)];
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

export class IncidentService {
  private readonly open = new Map<string, OpenRef>(); // by incident code
  private readonly chains = new Map<string, Promise<void>>();
  private readonly off: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;
  private autopilot = { enabled: false, by: null as string | null, at: null as Date | null };
  private simOnline = false;

  constructor(private readonly d: IncidentServiceDeps) {}

  async start(): Promise<void> {
    await Counter.updateOne({ _id: 'INC' }, { $max: { seq: INCIDENT_SEQ_BASE } }, { upsert: true });
    const org = await Org.findById(this.d.orgId, { autopilot: 1 }).lean();
    this.autopilot = { enabled: !!org?.autopilot?.enabled, by: org?.autopilot?.changedBy ? String(org.autopilot.changedBy) : null, at: org?.autopilot?.changedAt ?? null };
    for (const i of await Incident.find({ state: 'open' }, { code: 1, vanId: 1, type: 1, severity: 1 }).lean()) {
      this.open.set(i.code, { id: i._id, code: i.code, vanId: i.vanId, type: i.type as IncidentType, severity: i.severity as 'critical' | 'warning' });
    }
    const b = this.d.bus;
    this.off.push(b.on('detection', (det) => this.serial(det.v, () => this.onDetection(det, performance.now()))));
    this.off.push(b.on('detectionCleared', (c) => this.serial(c.v, () => this.onCleared(c.kind, c.v, c.at, c.reason))));
    this.off.push(b.on('vanEvent', (e) => {
      if (['plan_complete', 'fault_cleared', 'bms_derate', 'bms_derate_end'].includes(e.type)) void this.serial(e.id, () => this.onVanEvent(e.id, e.type, e.t, e.data));
    }));
    this.off.push(b.on('driverAck', (a) => void this.ack(a.pushId, a.vanCode, a.device, a.at).catch((err: unknown) => this.d.log.error('ack failed', { err }))));
    this.off.push(b.on('simStatus', (s) => {
      const was = this.simOnline;
      this.simOnline = s.state === 'online';
      if (this.simOnline && !was) void this.resendReroutes();
    }));
    this.timer = setInterval(() => void this.checkResolution(), this.d.checkMs ?? 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const f of this.off) f();
    await Promise.all([...this.chains.values()]);
  }

  /** Van status colour from its open incidents (data-api §7, A3). */
  attention(code: string): 'critical' | 'watch' | null {
    let out: 'critical' | 'watch' | null = null;
    for (const r of this.open.values()) {
      if (r.vanId !== code) continue;
      if (r.severity === 'critical') return 'critical';
      out = 'watch';
    }
    return out;
  }

  openCount(): number {
    return this.open.size;
  }

  get autopilotState() {
    return { ...this.autopilot };
  }

  /** Runs one van's incident work strictly in order. */
  private serial(van: string, fn: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(van) ?? Promise.resolve()).then(fn).catch((err: unknown) => this.d.log.error('incident error', { van, err }));
    this.chains.set(van, next);
    return next;
  }

  /**
   * The detector alarms held by open incidents, restored into the detector at
   * start-up so a restart neither raises them again nor loses their clearing. A heat incident
   * holds its alarm while `resolve.detectionOpen`; the others resolve when theirs clears.
   */
  static async openAlarms(orgId: Types.ObjectId): Promise<{ v: string; kind: DetectionKind; openedAt: number }[]> {
    const kindOf = new Map(Object.entries(KIND_TYPE).map(([k, m]) => [m!.type, k as DetectionKind]));
    const docs = await Incident.find({ orgId, state: 'open', type: { $in: [...kindOf.keys()] } }, { vanId: 1, type: 1, detectedAt: 1, resolve: 1 }).lean();
    return docs
      .filter((d) => d.type !== 'battery_heat' || d.resolve?.detectionOpen !== false)
      .map((d) => ({ v: d.vanId, kind: kindOf.get(d.type as IncidentType)!, openedAt: (d.detectedAt ?? new Date()).getTime() }));
  }

  private findOpen(van: string, type: IncidentType): OpenRef | null {
    for (const r of this.open.values()) if (r.vanId === van && r.type === type) return r;
    return null;
  }

  // ---- opening ------------------------------------------------------------------------

  private async onDetection(det: Detection, t0: number): Promise<void> {
    if (TIMELINE_ONLY.has(det.kind)) {
      // Settings › Alert rules has no rule for these, so they are not incidents: one event on the
      // van's timeline (Vehicle page), closed when the detection clears.
      await VanEvent.create({ v: det.v, type: det.kind as 'discharge_high' | 'voltage_sag', at: new Date(det.at), data: { ...det.facts, open: true } });
      this.d.log.info('detection recorded on the van timeline', { van: det.v, kind: det.kind });
      return;
    }
    const map = KIND_TYPE[det.kind];
    if (!map) return;
    const at = new Date(det.at);
    const existing = this.findOpen(det.v, map.type);
    if (existing) {
      // One "detected" row per incident: the alarm is open again on the same
      // open incident, with no second row. A new alarm after the incident closed is a new incident.
      await Incident.updateOne({ _id: existing.id }, { $set: { 'resolve.detectionOpen': true } });
      this.d.log.info('detection on an open incident', { code: existing.code, van: det.v, kind: det.kind });
      return this.publish(existing.code);
    }

    const rule = this.d.rules.get(map.ruleKey as Parameters<RuleStore['get']>[0]);
    const heat = map.type === 'battery_heat' || map.type === 'pack_hot';
    const injected = heat && this.d.faults.isInjected(det.v);
    const action = map.type === 'pack_hot' ? 'alert' : rule.action;
    let managedBy: ManagedBy = 'alert';
    if (REROUTABLE.has(map.type) && action !== 'alert') managedBy = action === 'auto' && this.autopilot.enabled ? 'autopilot' : 'approval';

    const seq = await nextSeq('INC');
    const code = `INC-${String(seq).padStart(4, '0')}`;
    const van = await Van.findOne({ code: det.v }, { plate: 1, driverId: 1 }).lean();
    const driver = van?.driverId ? await User.findById(van.driverId, { name: 1 }).lean() : null;
    const live = this.d.ingest.vans.get(det.v);
    const place = live ? this.placeOf(live) : { place: null, street: null };
    const events: { at: Date; kind: string; text: string; sub: string; estimate?: boolean }[] = [];
    const rising = det.kind === 'battery_heat' ? this.risingEvent(det) : null;
    if (rising) events.push(rising);
    events.push({ at, kind: 'detected', text: this.detectedText(det), sub: this.detectedSub(det) });

    const doc = await Incident.create({
      orgId: this.d.orgId, code, vanId: det.v, type: map.type, severity: map.severity, state: 'open', managedBy,
      ruleKey: map.ruleKey, injected, openedAt: at, detectedAt: at,
      facts: { ...det.facts, plate: van?.plate ?? null, driverName: driver?.name ?? null, ...place, decisionMs: null, ackMs: null, ackDevice: null },
      chart: det.chart ?? null, events,
      resolve: { faultCleared: false, derate: live?.derating ?? false, hottestC: live ? Math.max(...live.last.mt) : null, detectionOpen: true },
    });
    const ref: OpenRef = { id: doc._id, code, vanId: det.v, type: map.type, severity: map.severity };
    this.open.set(code, ref);
    this.d.log.info('incident opened', { code, van: det.v, type: map.type, managedBy, injected });
    await this.notifyIncident(code, 'incident_opened');

    if (managedBy === 'alert') return this.publish(code);

    // Score the chargers (module ④) and act, or wait for a dispatcher.
    const scored = this.score(det.v, typeof det.facts.forecastAt === 'number' ? det.facts.forecastAt : null);
    if (!scored || scored.options.length === 0) {
      await Incident.updateOne({ _id: ref.id }, {
        $set: { 'facts.candidatesScored': 0 },
        $push: { events: { at: this.d.clock.now(), kind: 'note', text: 'No charger reachable', sub: 'No real charger can be reached with the charge left' } },
      });
      return this.publish(code);
    }
    const best = scored.options[0]!;
    const stops = map.type === 'low_charge' ? await this.stopPlans(det.v, map.type, scored, scored.options.slice(0, CANDIDATES_KEPT)) : null;
    await Incident.updateOne({ _id: ref.id }, {
      $set: {
        candidates: this.candidates(scored.options, null, stops),
        'facts.candidatesScored': scored.options.length, 'facts.scoredMs': r1(scored.scoredMs),
        'facts.widened': scored.widened, 'facts.nearChargers': scored.nearChargers,
      },
    });
    if (managedBy === 'autopilot') {
      await this.dispatch(ref, best, scored, { type: 'autopilot' }, t0);
      return;
    }
    await Incident.updateOne({ _id: ref.id }, {
      $push: { events: { at: this.d.clock.now(), kind: 'approval', text: 'Waiting for your approval', sub: `Best option: ${best.name}, ${r1(best.distanceKm)} km` } },
    });
    await this.publish(code);
  }

  private detectedText(det: Detection): string {
    switch (det.kind) {
      case 'battery_heat': return det.facts.trigger === 'forecast' ? 'Forecast crosses the limit' : 'Anomaly detected';
      case 'pack_hot': return 'High pack temperature';
      case 'low_charge': return 'Charge below the threshold';
      case 'idle': return 'Idle at drop';
      case 'telemetry_delay': return 'Telemetry delayed';
      default: return 'Detected';
    }
  }

  private detectedSub(det: Detection): string {
    const f = det.facts;
    switch (det.kind) {
      case 'battery_heat':
        if (f.trigger === 'forecast') return `Steady state ${f.forecastSteadyC}°C is above the ${f.limitC}°C limit, z ${f.z}`;
        return `z ${f.z} against ${f.baseline === 'van' ? `${det.v}'s own 14-day baseline` : 'the fleet baseline'}`;
      case 'pack_hot': return `Pack at the ${f.guardC}°C guard, z ${f.z} (not a fault pattern)`;
      case 'low_charge': return `${f.soc}% with ${f.dropsLeft} drops left, ≈ ${f.rangeKm} km range`;
      case 'idle': return `Stopped for ${f.idleMin} min`;
      case 'telemetry_delay': return `No data for ${f.silentMin} min`;
      default: return '';
    }
  }

  /** "Temperature started rising": the start of the final continuous rise in the chart. */
  private risingEvent(det: Detection) {
    const pts = det.chart?.points ?? [];
    if (pts.length < 3) return null;
    let i = pts.length - 1;
    while (i > 0 && pts[i - 1]![1] <= pts[i]![1] + 0.05) i--;
    const [t, c] = pts[i]!;
    if (det.at - t < 30_000) return null;
    const hi = det.chart?.band?.hi ?? null;
    const trend = typeof det.facts.trendCPerMin === 'number' ? `+${det.facts.trendCPerMin}°C/min` : 'rising';
    return {
      at: new Date(t), kind: 'rising', text: 'Temperature started rising',
      sub: hi !== null && c <= hi ? `${trend}, still inside its normal range` : `${trend}, from ${r1(c)}°C`,
    };
  }

  private placeOf(live: VanLive): { place: string | null; street: string | null } {
    const n = this.d.graph.nearest(live.x, live.y, 300);
    return { place: this.d.planner.placeOf(live.x, live.y), street: n ? this.d.planner.streetOf(this.d.graph.idx(n.osmId)) : null };
  }

  // ---- scoring and dispatch ----------------------------------------------------------------

  private score(code: string, forecastAt: number | null): OptionsResult | null {
    const live = this.d.ingest.vans.get(code);
    if (!live) return null;
    return this.d.optimizer.options({
      van: { code, x: live.x, y: live.y, soc: live.last.soc, kwhPerKm: live.kwhPerKm14d, capacityKwh: live.capacityKwh },
      now: this.d.clock.now().getTime(),
      forecastAt,
    });
  }

  private candidates(options: ChargeOption[], chosenId: string | null, stops: Map<string, StopPlan> | null = null) {
    const kept = options.slice(0, CANDIDATES_KEPT);
    const chosen = chosenId ? options.find((o) => o.optionId === chosenId) : null;
    if (chosen && !kept.includes(chosen)) kept.push(chosen);
    return kept.map((o) => {
      const st = stops?.get(o.optionId);
      return {
        optionId: o.optionId, kind: o.kind, chargerId: o.chargerId, name: o.name, distanceKm: r1(o.distanceKm), driveMin: r1(o.driveMin),
        waitMin: Math.round(o.waitMin), arrivalPct: Math.round(o.arrivalPct), score: r2(o.score), parts: o.parts, late: o.late, free: o.free,
        chosen: o.optionId === chosenId,
        afterDrop: st?.afterDrop?.n ?? null, addsMin: st?.addsMin ?? null,
      };
    });
  }

  /**
   * Module ⑧ (EXT-CMD-09): where each option's stop goes. For low charge, after the van's next
   * drop on its current trip when the charge left still reaches the charger from there with the
   * optimizer's minimum arrival charge; otherwise now. Heat stops are always now. Every stop charges
   * only its top-up (routing/detour.ts topUpPct). The detour is the drops' new ETA chain with the stop
   * in that place, its wait and that top-up (EXT-INC-09).
   */
  private async stopPlans(van: string, type: IncidentType, scored: OptionsResult, options: ChargeOption[]): Promise<Map<string, StopPlan>> {
    const out = new Map<string, StopPlan>();
    const live = this.d.ingest.vans.get(van);
    const now = this.d.clock.now().getTime();
    const drops = await this.pendingDrops(van);
    let next: DropStop | undefined;
    const route = await Route.findOne({ v: van, active: true }, { purpose: 1, drops: 1 }).lean();
    if (type === 'low_charge' && route?.purpose === 'drops') next = drops.find((dr) => route.drops.includes(dr.n));
    const target = this.d.ops.chargeTargetPct;
    const capacity = live?.capacityKwh ?? 21.3;
    const kwhPerKm = live?.kwhPerKm14d || this.d.ingest.kwhPerKmOf(van);
    // The top-up's reserve: the low-charge threshold + 5 points on arrival back at
    // the depot, so a topped-up van does not fall under the threshold again before its last drop.
    const reservePct = (this.d.rules.get('low_charge').params.pct ?? 15) + TOPUP_MARGIN_PCT;
    // A van already on its way to charge at the depot: without the reroute it would
    // have charged there first, with the same top-up, so that charge is not counted as the detour's cost.
    let base: { nodeId: number; stopMin: number } | null = null;
    if (route?.purpose === 'charge' && live) {
      const depot = this.d.ops.depotNodeId;
      const p = this.d.graph.shortestPath(scored.fromNodeId, depot);
      if (p) {
        const arrival = live.last.soc - ((p.lengthM / 1000) * kwhPerKm / capacity) * 100;
        const { toPct } = topUpPct(this.d.graph, { fromNodeId: depot, drops, depotNodeId: depot, kwhPerKm, capacityKwh: capacity, reservePct, targetPct: target });
        base = { nodeId: depot, stopMin: (Math.max(0, toPct - arrival) / 100) * capacity / factors.depotBayPower.value * 60 };
      }
    }
    for (const opt of options) {
      const powerKw = await this.powerKw(opt);
      let afterDrop: StopPlan['afterDrop'] = null;
      let arriveAt = opt.arriveAt;
      let arrivalPct = opt.arrivalPct;
      if (next && live) {
        const p1 = this.d.graph.shortestPath(scored.fromNodeId, next.nodeId);
        const p2 = this.d.graph.shortestPath(next.nodeId, opt.nodeId);
        if (p1 && p2) {
          const viaDrop = live.last.soc - (((p1.lengthM + p2.lengthM) / 1000) * kwhPerKm / capacity) * 100;
          if (viaDrop >= CHARGER_SEARCH.minArrivalPct) {
            afterDrop = { n: next.n, nodeId: next.nodeId };
            arriveAt = now + ((p1.durationS + p2.durationS) / TRAVEL_TIME_FACTOR + next.dwellS) * 1000;
            arrivalPct = viaDrop;
          }
        }
      }
      const k = afterDrop ? drops.findIndex((dr) => dr.n === afterDrop!.n) + 1 : 0;
      // Only what the drops left after the stop and the way back to the depot need, plus the reserve:
      // before, every stop charged to the policy target ("adds 160 min" at 14 % with 3 drops left).
      const { toPct } = topUpPct(this.d.graph, { fromNodeId: opt.nodeId, drops: drops.slice(k), depotNodeId: this.d.ops.depotNodeId, kwhPerKm, capacityKwh: capacity, reservePct, targetPct: target });
      const chargeMin = (Math.max(0, toPct - arrivalPct) / 100) * capacity / powerKw * 60;
      const detour = detourCost(this.d.graph, { fromNodeId: scored.fromNodeId, now, drops, via: { nodeId: opt.nodeId, stopMin: opt.waitMin + chargeMin }, viaAfter: k, base });
      out.set(opt.optionId, { afterDrop, addsMin: detour ? Math.round(detour.detourMin) : null, lateDrops: detour ? detour.lateDrops : null, arriveAt, chargeMin, toPct });
    }
    return out;
  }

  private async powerKw(o: ChargeOption): Promise<number> {
    if (o.kind === 'hub') return this.d.hubs.find((h) => h.id === o.chargerId)?.powerKw ?? HUB_POWER_WHEN_UNKNOWN_KW.value;
    const bay = await Bay.findOne({ orgId: this.d.orgId, state: { $ne: 'fault' } }, { powerKw: 1 }).sort({ powerKw: -1 }).lean();
    return bay?.powerKw ?? factors.depotBayPower.value;
  }

  /**
   * Sends the van to the option, pushes the route to the driver and records the decision.
   * t0: performance.now() at the detection (Autopilot) or at the dispatcher's click.
   */
  private async dispatch(ref: OpenRef, opt: ChargeOption, scored: OptionsResult, actor: Actor, t0: number): Promise<void> {
    const powerKw = await this.powerKw(opt);
    const createdBy = actor.type === 'autopilot' ? 'autopilot' : actor.id;
    // Where the stop goes (module ⑧): low charge after the next drop when the charge allows it.
    const stop = (await this.stopPlans(ref.vanId, ref.type, scored, [opt])).get(opt.optionId)!;
    const { routeId, bayN } = await this.d.ops.reroute(
      ref.vanId, { kind: opt.kind, chargerId: opt.chargerId, name: opt.name, powerKw, path: opt.path, nodeId: opt.nodeId, afterDrop: stop.afterDrop, toPct: stop.toPct }, createdBy,
    );
    const decisionMs = performance.now() - t0;
    const now = this.d.clock.now();
    // Demo time: when this reroute runs at 30× (an injected heat incident in demo
    // mode, or a van already on demo time), the estimated arrival is rescaled everywhere it is shown:
    // the push, the "planned" timeline row, the route and the charging session.
    const pace = this.paceFor(ref);
    const arriveAt = pace > 1 ? now.getTime() + Math.max(0, stop.arriveAt - now.getTime()) / pace : stop.arriveAt;
    if (pace > 1) {
      const r = await Route.findOne({ routeId }, { etaAt: 1 }).lean();
      if (r) await Route.updateOne({ routeId }, { $set: { etaAt: new Date(now.getTime() + Math.max(0, r.etaAt.getTime() - now.getTime()) / pace) } });
    }

    // Detour cost (EXT-INC-09): new ETA chain of the remaining drops − old.
    const chargeMin = stop.chargeMin;
    const detour = stop.addsMin !== null ? { detourMin: stop.addsMin, lateDrops: stop.lateDrops ?? 0 } : null;
    const after = stop.afterDrop ? ` after drop ${stop.afterDrop.n}` : ' now';

    const push = await this.push(ref, {
      kind: 'reroute',
      alert: { title: `Go to ${opt.name}`, body: ref.type === 'battery_heat' ? 'Battery running hot. Drive to the charger now.' : `Charge is low. Top up at the charger${after}.` },
      route: { routeId, to: opt.name, km: r1(opt.distanceKm), arriveAt: new Date(arriveAt).toISOString(), afterDrop: stop.afterDrop?.n ?? null },
    });

    const actorText = actor.type === 'autopilot' ? 'Autopilot' : actor.name;
    await Incident.updateOne({ _id: ref.id }, {
      $set: {
        candidates: this.candidates(scored.options, opt.optionId, new Map([[opt.optionId, stop]])),
        reroute: { optionId: opt.optionId, routeId, pushId: push.pushId, sentAt: now, arrivedAt: null, afterDrop: stop.afterDrop?.n ?? null, bayN },
        'facts.decisionMs': Math.round(decisionMs * 10) / 10,
        'facts.candidatesScored': scored.options.length,
        'facts.decisionBy': actor.type === 'autopilot' ? 'autopilot' : 'dispatcher',
        'facts.chargeMin': Math.round(chargeMin),
        'facts.toPct': stop.toPct,
        'facts.powerKw': powerKw,
        'facts.ackMs': null, 'facts.ackDevice': null,
        costs: { detourMin: detour ? Math.round(detour.detourMin) : null, lateDrops: detour ? detour.lateDrops : null },
      },
      $push: {
        events: {
          $each: [
            {
              at: now, kind: 'reroute',
              text: actor.type === 'autopilot' ? `Reroute chosen, ${scored.options.length} chargers scored` : `Rerouted by ${actorText}`,
              sub: actor.type === 'autopilot' ? whyChosen(opt, scored.options) : `To ${opt.name}, ${r1(opt.distanceKm)} km`,
            },
            { at: new Date(arriveAt), kind: 'planned', text: 'Arrive and start charging', sub: opt.kind === 'depot' ? 'At a depot bay' : `${opt.name}, queue is estimated`, estimate: true },
          ],
        },
      },
    });
    await recordAudit({
      orgId: this.d.orgId, actor: actor.type === 'autopilot' ? { type: 'autopilot' } : { type: 'user', id: actor.id },
      action: 'incident.reroute', target: { type: 'incident', id: ref.code },
      after: { van: ref.vanId, optionId: opt.optionId, name: opt.name, routeId, decisionMs: Math.round(decisionMs), afterDrop: stop.afterDrop?.n ?? null, bayN },
      requestId: actor.type === 'user' ? (actor.requestId ?? null) : null,
    }, this.d.clock);
    // The charging plan: an urgent session that never moves (module ⑧).
    await this.d.charging?.urgent({
      vanCode: ref.vanId, kind: opt.kind, chargerId: opt.chargerId, bayN, reason: ref.type === 'battery_heat' ? 'heat' : 'low',
      arriveAt, chargeMin, waitMin: opt.waitMin, powerKw, incidentCode: ref.code, toPct: stop.toPct,
    }).catch((err: unknown) => this.d.log.error('urgent charging session not stored', { code: ref.code, err }));
    this.d.log.info('incident reroute', { code: ref.code, van: ref.vanId, to: opt.name, by: createdBy, decisionMs: r1(decisionMs) });
    await this.paceOn(ref, now);
    await this.publish(ref.code);
  }

  /** The time scale a reroute of this incident runs at: 30 for an injected heat incident in demo mode (or a van already on demo time), else 1. */
  private paceFor(ref: OpenRef): number {
    if (!this.d.demoPacing || ref.type !== 'battery_heat') return 1;
    return this.d.faults.pace(ref.vanId) > 1 || this.d.faults.isInjected(ref.vanId) ? DEMO_PACE : 1;
  }

  /** Demo pacing on (EXT-DEMO-04): an injected heat incident's van, from its (first) reroute. */
  private async paceOn(ref: OpenRef, at: Date): Promise<void> {
    if (!this.d.demoPacing || ref.type !== 'battery_heat') return;
    const done = await Incident.updateOne(
      { _id: ref.id, injected: true, 'facts.demoPace': { $exists: false } },
      { $set: { 'facts.demoPace': { scale: DEMO_PACE, from: at, to: null } }, $push: { events: { at, kind: 'note', ...PACE_NOTE.on } } },
    );
    if (done.modifiedCount !== 1) return;
    await this.d.faults.setPace(ref.vanId, DEMO_PACE).catch((err: unknown) => this.d.log.error('demo pacing not set', { code: ref.code, err }));
  }

  /** Demo pacing off when the incident closes. */
  private async paceOff(ref: OpenRef, at: Date): Promise<void> {
    const done = await Incident.updateOne(
      { _id: ref.id, state: 'open', 'facts.demoPace.to': null, 'facts.demoPace.scale': { $gt: 1 } },
      { $set: { 'facts.demoPace.to': at }, $push: { events: { at, kind: 'note', ...PACE_NOTE.off } } },
    );
    if (done.modifiedCount !== 1) return;
    await this.d.faults.setPace(ref.vanId, 1).catch((err: unknown) => this.d.log.error('demo pacing not cleared', { code: ref.code, err }));
  }

  private async pendingDrops(code: string): Promise<DropStop[]> {
    const plan = await DayPlan.findOne({ v: code, state: 'active' }, { drops: 1 }).sort({ 'shift.start': -1 }).lean();
    return (plan?.drops ?? [])
      .filter((d) => d.status === 'pending')
      .sort((a, b) => a.n - b.n)
      .map((d) => ({ n: d.n, nodeId: d.nodeId, dueAt: new Date(d.due).getTime(), dwellS: this.d.planner.dwellS(d.parcels) }));
  }

  private async push(ref: OpenRef, p: { kind: 'reroute'; alert: { title: string; body: string }; route: Record<string, unknown> }) {
    const pushId = `P-${randomUUID().slice(0, 13)}`;
    const sentAt = this.d.clock.now();
    await Push.create({ pushId, vanId: ref.vanId, incidentId: ref.id, kind: p.kind, payload: { alert: p.alert, route: p.route }, sentAt });
    this.d.emit(`van:${ref.vanId}`, 'driver:push', { pushId, kind: p.kind, incidentId: ref.code, alert: p.alert, route: p.route });
    return { pushId, sentAt };
  }

  // ---- driver acknowledgement (EXT-SIM-04, EXT-DRV-04) ----------------------------------------

  /** An open Battery overheating incident anywhere in the fleet (demo injection rules, ). */
  heatIncidentOpen(): boolean {
    return [...this.open.values()].some((r) => r.type === 'battery_heat');
  }

  /**
   * Daily demo reset: every injected incident still open is closed with the
   * reason "Demo reset" (its demo pacing ends with it). Returns the codes closed.
   */
  async closeInjected(reason: string): Promise<string[]> {
    const open = await Incident.find({ orgId: this.d.orgId, state: 'open', injected: true }, { code: 1 }).lean();
    const closed: string[] = [];
    for (const { code } of open) {
      const ref = this.open.get(code);
      if (!ref) continue;
      await this.serial(ref.vanId, () => this.resolve(ref, this.d.clock.now(), reason));
      closed.push(code);
    }
    return closed;
  }

  /** The daily demo reset removes a demo-added van: its open incidents close with the reason. */
  async closeForVan(vanCode: string, reason: string): Promise<string[]> {
    const open = await Incident.find({ orgId: this.d.orgId, state: 'open', vanId: vanCode }, { code: 1 }).lean();
    const closed: string[] = [];
    for (const { code } of open) {
      const ref = this.open.get(code);
      if (!ref) continue;
      await this.serial(ref.vanId, () => this.resolve(ref, this.d.clock.now(), reason));
      closed.push(code);
    }
    return closed;
  }

  /** Records a confirmation; the first one is timed (server-side, push → first ack). */
  async ack(pushId: string, vanCode: string, device: string, at: Date): Promise<{ firstAck: boolean; ackAt: string; arriveAt: string | null } | null> {
    const push = await Push.findOneAndUpdate({ pushId, vanId: vanCode }, { $push: { acks: { at, device } } }, { returnDocument: 'before' }).lean();
    if (!push) return null;
    const first = await Push.updateOne({ pushId, firstAckAt: null }, { $set: { firstAckAt: at, firstAckDevice: device } });
    const arriveAt = typeof (push.payload as { route?: { arriveAt?: string } })?.route?.arriveAt === 'string' ? (push.payload as { route: { arriveAt: string } }).route.arriveAt : null;
    if (first.modifiedCount === 1 && push.incidentId) {
      const ackMs = at.getTime() - new Date(push.sentAt).getTime();
      const inc = await Incident.findOneAndUpdate(
        { _id: push.incidentId, 'reroute.pushId': pushId },
        {
          $set: { 'facts.ackMs': ackMs, 'facts.ackDevice': device },
          $push: { events: { at, kind: 'acknowledged', text: 'Driver acknowledged', sub: await this.ackSub(push.incidentId, device) } },
        },
        { returnDocument: 'after', projection: { code: 1 } },
      ).lean();
      if (inc) {
        this.d.log.info('driver acknowledged', { code: inc.code, van: vanCode, ackMs, device });
        await this.publish(inc.code);
      }
    }
    return { firstAck: first.modifiedCount === 1, ackAt: at.toISOString(), arriveAt };
  }

  private async ackSub(incidentId: Types.ObjectId, device: string): Promise<string> {
    const inc = await Incident.findById(incidentId, { 'facts.driverName': 1 }).lean();
    const name = (inc?.facts as { driverName?: string } | undefined)?.driverName ?? 'The driver';
    return `${name} tapped “Start navigation” · ${device}`;
  }

  // ---- dispatcher actions (EXT-CMD-09, EXT-INC-06) -------------------------------------------

  /** Live options for a dispatcher: up to 3 real chargers by score, plus the depot. */
  async optionsFor(code: string) {
    const inc = await Incident.findOne({ code }, { vanId: 1, state: 1, type: 1, facts: 1 }).lean();
    if (!inc) throw new AppError(404, 'NOT_FOUND', 'Incident not found.');
    const forecastAt = (inc.facts as { forecastAt?: number | null })?.forecastAt ?? null;
    const scored = this.score(inc.vanId, typeof forecastAt === 'number' ? forecastAt : null);
    if (!scored || scored.options.length === 0) throw new AppError(422, 'NO_OPTIONS', 'No real charger can be reached from here.');
    const view = (o: ChargeOption) => ({ optionId: o.optionId, kind: o.kind, name: o.name, km: r1(o.distanceKm), waitMin: Math.round(o.waitMin), arrivalPct: Math.round(o.arrivalPct), score: r2(o.score), free: o.free, late: o.late });
    const depot = scored.options.find((o) => o.kind === 'depot') ?? null;
    return { options: scored.options.filter((o) => o.kind === 'hub').slice(0, 3).map(view), depot: depot ? view(depot) : null, widened: scored.widened };
  }

  async approve(code: string, optionId: string | undefined, actor: Extract<Actor, { type: 'user' }>) {
    return this.act(code, ['approval'], optionId, actor, 'incident.approve');
  }

  async override(code: string, optionId: string, actor: Extract<Actor, { type: 'user' }>) {
    return this.act(code, ['autopilot', 'approval', 'dispatcher'], optionId, actor, 'incident.override');
  }

  private async act(code: string, from: ManagedBy[], optionId: string | undefined, actor: Extract<Actor, { type: 'user' }>, action: string) {
    const t0 = performance.now();
    const lock = randomUUID();
    // Conditional update: the incident must still be open, in an allowed state, and not being acted on.
    const before = await Incident.findOneAndUpdate(
      { code, state: 'open', managedBy: { $in: from }, actionLock: null },
      { $set: { actionLock: lock } },
      { returnDocument: 'before' },
    ).lean();
    if (!before) {
      const exists = await Incident.exists({ code });
      if (!exists) throw new AppError(404, 'NOT_FOUND', 'Incident not found.');
      throw new AppError(409, 'STATE_CHANGED', 'This incident was already handled. Refresh to see what changed.');
    }
    try {
      if (!REROUTABLE.has(before.type as IncidentType)) throw new AppError(422, 'NO_OPTIONS', 'This incident has no reroute.');
      const ref = this.open.get(code) ?? { id: before._id, code, vanId: before.vanId, type: before.type as IncidentType, severity: before.severity as 'critical' | 'warning' };
      const forecastAt = (before.facts as { forecastAt?: number | null })?.forecastAt ?? null;
      const scored = this.score(before.vanId, typeof forecastAt === 'number' ? forecastAt : null);
      if (!scored || scored.options.length === 0) throw new AppError(422, 'NO_OPTIONS', 'No real charger can be reached from here.');
      const opt = optionId ? scored.options.find((o) => o.optionId === optionId) : scored.options[0];
      if (!opt) throw new AppError(422, 'NO_OPTIONS', 'That option is no longer available. Pick another.');
      await Incident.updateOne({ _id: before._id }, { $set: { managedBy: 'dispatcher', handledBy: actor.id, 'facts.handledByName': actor.name } });
      await recordAudit({
        orgId: this.d.orgId, actor: { type: 'user', id: actor.id }, action, target: { type: 'incident', id: code },
        before: { managedBy: before.managedBy, optionId: (before.reroute as { optionId?: string } | undefined)?.optionId ?? null },
        after: { managedBy: 'dispatcher', optionId: opt.optionId }, requestId: actor.requestId ?? null,
      }, this.d.clock);
      let failed: unknown = null;
      await this.serial(before.vanId, async () => {
        try {
          await this.dispatch(ref, opt, scored, actor, t0);
        } catch (err) {
          failed = err;
        }
      });
      if (failed) throw failed;
    } finally {
      await Incident.updateOne({ _id: before._id, actionLock: lock }, { $set: { actionLock: null } });
    }
    return this.detail(code);
  }

  // ---- Autopilot switch (EXT-CMD-05) ---------------------------------------------------------

  /** A user, or the system (id null: the daily demo reset). */
  async setAutopilot(enabled: boolean, actor: { id: string | null; name: string; requestId?: string | null }) {
    const at = this.d.clock.now();
    const before = await Org.findOneAndUpdate(
      { _id: this.d.orgId },
      { $set: { 'autopilot.enabled': enabled, 'autopilot.changedBy': actor.id, 'autopilot.changedAt': at } },
      { returnDocument: 'before', projection: { autopilot: 1 } },
    ).lean();
    this.autopilot = { enabled, by: actor.id, at };
    await recordAudit({
      orgId: this.d.orgId, actor: actor.id ? { type: 'user', id: actor.id } : { type: 'system', id: null }, action: 'org.autopilot', target: { type: 'org', id: String(this.d.orgId) },
      before: { enabled: !!before?.autopilot?.enabled }, after: { enabled }, requestId: actor.requestId ?? null,
    }, this.d.clock);
    const out = { enabled, by: actor.name, at: at.toISOString() };
    this.d.emit('org', 'org:autopilot', out);
    return out;
  }

  // ---- driver reports (EXT-DRV-08) -------------------------------------------------------------

  async driverReport(vanCode: string, userId: string, issue: string, note: string): Promise<{ incidentCode: string }> {
    const seq = await nextSeq('INC');
    const code = `INC-${String(seq).padStart(4, '0')}`;
    const at = this.d.clock.now();
    const van = await Van.findOne({ code: vanCode }, { plate: 1 }).lean();
    const user = await User.findById(userId, { name: 1 }).lean();
    const live = this.d.ingest.vans.get(vanCode);
    const doc = await Incident.create({
      orgId: this.d.orgId, code, vanId: vanCode, type: 'driver_report', severity: 'warning', state: 'open', managedBy: 'alert',
      openedAt: at, note, facts: { issue, plate: van?.plate ?? null, driverName: user?.name ?? null, ...(live ? this.placeOf(live) : {}) },
      events: [{ at, kind: 'note', text: `Driver report: ${issue}`, sub: note.slice(0, 240) }],
    });
    this.open.set(code, { id: doc._id, code, vanId: vanCode, type: 'driver_report', severity: 'warning' });
    await this.notifyIncident(code, 'incident_opened');
    await recordAudit({ orgId: this.d.orgId, actor: { type: 'user', id: userId }, action: 'incident.driver_report', target: { type: 'incident', id: code }, after: { issue } }, this.d.clock);
    await this.publish(code);
    return { incidentCode: code };
  }

  /**
   * A dispatcher messaged the driver: their open reports are acknowledged.
   * Called by messages (module ⑦).
   */
  async acknowledgeReports(vanCode: string, by: { id: string; name: string }): Promise<string[]> {
    const open = await Incident.find({ vanId: vanCode, type: 'driver_report', state: 'open', 'facts.acknowledgedAt': null }, { code: 1 }).lean();
    const at = this.d.clock.now();
    for (const inc of open) {
      const done = await Incident.updateOne(
        { _id: inc._id, state: 'open', 'facts.acknowledgedAt': null },
        {
          $set: { 'facts.acknowledgedAt': at, 'facts.acknowledgedBy': by.name, managedBy: 'dispatcher', handledBy: by.id, 'facts.handledByName': by.name },
          $push: { events: { at, kind: 'acknowledged', text: 'Report acknowledged', sub: `${by.name} messaged the driver` } },
        },
      );
      if (done.modifiedCount === 1) await this.publish(inc.code);
    }
    return open.map((i) => i.code);
  }

  /**
   * A work order created from a driver report resolves it and links the work order (owner,
   * 13 Dec 2026). Called by work orders (module ⑦).
   */
  async resolveReportByWorkOrder(code: string, workOrderCode: string, by: { id: string; name: string }): Promise<void> {
    const ref = this.open.get(code);
    const inc = await Incident.findOne({ code, type: 'driver_report', state: 'open' }, { _id: 1, vanId: 1 }).lean();
    if (!inc) throw new AppError(409, 'STATE_CHANGED', 'This report is no longer open.');
    await Incident.updateOne({ _id: inc._id }, { $set: { 'facts.workOrderCode': workOrderCode, handledBy: by.id, 'facts.handledByName': by.name, managedBy: 'dispatcher' } });
    await this.resolve(ref ?? { id: inc._id, code, vanId: inc.vanId, type: 'driver_report', severity: 'warning' }, this.d.clock.now(), `Work order ${workOrderCode} created`);
  }

  // ---- van events, resolution ------------------------------------------------------------------

  private async onVanEvent(van: string, type: string, t: number, data: Record<string, unknown>): Promise<void> {
    const ref = this.findOpen(van, 'battery_heat') ?? (type === 'plan_complete' ? this.findOpen(van, 'low_charge') : null);
    if (!ref) return;
    const at = new Date(t);
    if (type === 'plan_complete') {
      const inc = await Incident.findOne({ _id: ref.id, 'reroute.routeId': String(data.routeId), 'reroute.arrivedAt': null }, { reroute: 1, injected: 1 }).lean();
      if (!inc) return;
      const name = inc.reroute?.optionId === 'depot' ? 'the depot' : (await Incident.findById(ref.id, { candidates: 1 }).lean())?.candidates.find((c) => c.chosen)?.name ?? 'the charger';
      await Incident.updateOne({ _id: ref.id }, { $set: { 'reroute.arrivedAt': at }, $push: { events: { at, kind: 'arrived', text: `Arrived at ${name}`, sub: 'Plugging in to charge' } } });
      // Demo assumption (module ⑤, for the owner's confirmation): the injected cooling failure is
      // repaired once the van is stopped at the charger, so cooling returns.
      if (ref.type === 'battery_heat' && inc.injected) await this.d.faults.clear(van);
      return this.publish(ref.code);
    }
    if (ref.type !== 'battery_heat') return;
    if (type === 'fault_cleared') {
      await Incident.updateOne({ _id: ref.id }, { $set: { 'resolve.faultCleared': true }, $push: { events: { at, kind: 'fault_cleared', text: 'Cooling restored', sub: `Pack at ${data.packC}°C` } } });
    } else if (type === 'bms_derate') {
      await Incident.updateOne({ _id: ref.id }, { $set: { 'resolve.derate': true }, $push: { events: { at, kind: 'derate', text: 'BMS limited power', sub: `Module ${data.module} at ${data.moduleC}°C, ${data.limitPct}% power` } } });
    } else if (type === 'bms_derate_end') {
      await Incident.updateOne({ _id: ref.id }, { $set: { 'resolve.derate': false }, $push: { events: { at, kind: 'derate_end', text: 'BMS power limit ended', sub: `Hottest module ${data.moduleC}°C (peak ${data.peakC}°C)` } } });
    }
    await this.publish(ref.code);
  }

  private async onCleared(kind: DetectionKind, van: string, at: number, reason: string): Promise<void> {
    if (TIMELINE_ONLY.has(kind)) {
      await VanEvent.findOneAndUpdate(
        { v: van, type: kind as 'discharge_high' | 'voltage_sag', 'data.open': true },
        { $set: { 'data.open': false, 'data.clearedAt': at, 'data.clearedReason': reason } },
        { sort: { at: -1 } },
      );
      return;
    }
    const map = KIND_TYPE[kind];
    if (!map) return;
    const ref = this.findOpen(van, map.type);
    if (!ref) return;
    if (map.type === 'battery_heat') {
      // The heat alarm cleared; the incident resolves on its own conditions (checkResolution).
      await Incident.updateOne({ _id: ref.id }, { $set: { 'resolve.detectionOpen': false } });
      return;
    }
    await this.resolve(ref, new Date(at), this.resolutionText(map.type, reason));
  }

  private resolutionText(type: IncidentType, reason: string): string {
    if (type === 'low_charge') return reason === 'charging' ? 'Charging' : reason === 'no drops left' ? 'No drops left' : 'Charge back above the threshold';
    if (type === 'idle') return 'Moving again';
    if (type === 'telemetry_delay') return 'Signal restored';
    if (type === 'pack_hot') return reason.startsWith('escalated') ? 'Escalated to a battery overheating incident' : 'Pack below the guard';
    return reason;
  }

  /** Heat incidents: fault cleared (or, without an injected fault, the alarm cleared or the van arrived), no derate, hottest < 50 °C. */
  async checkResolution(): Promise<void> {
    for (const ref of [...this.open.values()]) {
      if (ref.type !== 'battery_heat') continue;
      await this.saveChart(ref);
      const live = this.d.ingest.vans.get(ref.vanId);
      if (!live) continue;
      await this.serial(ref.vanId, () => this.refreshArrival(ref));
      const hottest = Math.max(...live.last.mt);
      if (live.derating || hottest >= RESOLVE_HOTTEST_BELOW_C) continue;
      const inc = await Incident.findOne({ _id: ref.id, state: 'open' }, { injected: 1, resolve: 1, reroute: 1 }).lean();
      if (!inc) continue;
      const cleared = inc.injected ? !!inc.resolve?.faultCleared : !inc.resolve?.detectionOpen || !!inc.reroute?.arrivedAt;
      if (!cleared) continue;
      await this.serial(ref.vanId, () => this.resolve(ref, this.d.clock.now(), inc.injected ? 'Cooling restored, pack back to normal' : 'Temperature back to normal', { hottestC: r1(hottest) }));
    }
  }

  /**
   * The estimated arrival assumes normal speed. When the BMS limits the power the van is slower (30 % at
   * 65 °C), so the estimate would pass with the van still far away. While it is limited, or once the
   * estimate has passed, the arrival follows the speed the van really makes, everywhere it is shown:
   * the "planned" row, the push, the route and the charging session.
   */
  private async refreshArrival(ref: OpenRef): Promise<void> {
    const live = this.d.ingest.vans.get(ref.vanId);
    if (!live || !this.open.has(ref.code)) return;
    const now = this.d.clock.now().getTime();
    if (ref.slow && now - ref.slow.checkedAt < ETA_CHECK_MS) return;
    const inc = await Incident.findOne({ _id: ref.id, state: 'open', 'reroute.routeId': { $ne: null }, 'reroute.arrivedAt': null }, { reroute: 1 }).lean();
    const route = inc ? await Route.findOne({ routeId: inc.reroute!.routeId, active: true }, { routeId: 1, etaAt: 1, lengthM: 1, startOdo: 1 }).lean() : null;
    if (!inc || !route || route.startOdo == null || (!live.derating && route.etaAt.getTime() > now)) {
      ref.slow = undefined;
      return;
    }
    if (!ref.slow) {
      ref.slow = { t: live.last.t, odo: live.last.odo, checkedAt: now };
      return;
    }
    ref.slow.checkedAt = now;
    const remainingKm = route.lengthM / 1000 - (live.last.odo - route.startOdo);
    const at = measuredArrival(remainingKm, live.last.odo - ref.slow.odo, live.last.t - ref.slow.t, now);
    const shown = route.etaAt.getTime();
    // Small corrections are left alone, so the time on the screens does not flicker.
    if (at === null || Math.abs(at - shown) < Math.max(ETA_CHECK_MS, 0.2 * (at - now))) return;
    const arriveAt = new Date(Math.round(at));
    await Route.updateOne({ routeId: route.routeId }, { $set: { etaAt: arriveAt } });
    if (inc.reroute!.pushId) await Push.updateOne({ pushId: inc.reroute!.pushId }, { $set: { 'payload.route.arriveAt': arriveAt.toISOString() } });
    // The latest planned row (an override leaves the earlier one as it was).
    const doc = await Incident.findOne({ _id: ref.id }, { events: 1 }).lean();
    const i = doc ? doc.events.map((e) => e.kind).lastIndexOf('planned') : -1;
    if (i >= 0) await Incident.updateOne({ _id: ref.id, [`events.${i}.kind`]: 'planned' }, { $set: { [`events.${i}.at`]: arriveAt } });
    await this.d.charging?.urgentMoved?.(ref.code, arriveAt.getTime() - shown).catch((err: unknown) => this.d.log.error('urgent charging session not moved', { code: ref.code, err }));
    this.d.log.info('incident arrival re-estimated', { code: ref.code, van: ref.vanId, byS: Math.round((at - shown) / 1000) });
    await this.publish(ref.code);
  }

  /**
   * Keeps an open heat incident's chart going (once a minute, and at the close): the measured points
   * after the detection, and the first real forecast of the crossing when the alarm (z) came too
   * early in the rise to make one. The facts at the detection never change.
   */
  private async saveChart(ref: OpenRef, force = false): Promise<void> {
    const s = this.d.series?.(ref.vanId);
    if (!s) return;
    const now = this.d.clock.now().getTime();
    const newForecast = !ref.forecastSaved && s.forecastAt !== null && s.forecastAt > now;
    if (!force && !newForecast && now - (ref.chartSavedAt ?? 0) < CHART_SAVE_MS) return;
    const inc = await Incident.findOne({ _id: ref.id }, { chart: 1, detectedAt: 1, 'resolve.faultCleared': 1 }).lean();
    const chart = inc?.chart as { points: [number, number][]; forecastAt: number | null } | null | undefined;
    ref.chartSavedAt = now;
    if (!chart) return;
    const set: Record<string, unknown> = { 'chart.points': mergeSeries(chart.points, s.points, new Date(inc!.detectedAt ?? now).getTime() + CHART_AFTER_MS) };
    if (chart.forecastAt !== null) ref.forecastSaved = true;
    else if (newForecast && !inc!.resolve?.faultCleared) {
      Object.assign(set, { 'chart.forecastAt': s.forecastAt, 'chart.forecastMadeAt': now, 'chart.trendCPerMin': s.trendCPerMin, 'chart.forecastScale': s.timeScale ?? 1 });
      ref.forecastSaved = true;
    }
    await Incident.updateOne({ _id: ref.id }, { $set: set });
  }

  private async resolve(ref: OpenRef, at: Date, text: string, extra: Record<string, unknown> = {}): Promise<void> {
    // Demo time ends first, so the timeline reads "Demo time back to normal", then "Resolved".
    await this.paceOff(ref, at);
    if (ref.type === 'battery_heat') await this.saveChart(ref, true);
    const done = await Incident.updateOne(
      { _id: ref.id, state: 'open' },
      {
        $set: { state: 'resolved', resolvedAt: at, resolution: text, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`resolve.${k}`, v])) },
        $push: { events: { at, kind: 'resolved', text: 'Resolved', sub: text } },
      },
    );
    this.open.delete(ref.code);
    if (done.modifiedCount !== 1) return;
    this.d.log.info('incident resolved', { code: ref.code, van: ref.vanId, why: text });
    await this.publish(ref.code);
    this.d.emit('org', 'incident:closed', { id: ref.code });
    await this.notifyIncident(ref.code, 'incident_resolved');
  }

  private async notifyIncident(code: string, kind: 'incident_opened' | 'incident_resolved'): Promise<void> {
    if (!this.d.notify) return;
    const inc = await Incident.findOne({ code }, { chart: 0, events: 0, candidates: 0 }).lean();
    if (!inc) return;
    const item = listItem(inc);
    await this.d.notify({
      kind,
      refType: 'incident',
      refId: code,
      title: kind === 'incident_opened' ? `${item.title} · ${inc.vanId}` : `Resolved · ${item.title}`,
      sub: kind === 'incident_opened' ? `${code} · ${item.status}` : `${code} · ${inc.resolution ?? 'resolved'}`,
      tone: item.tone as NotifyInput['tone'],
      href: `/incidents/${code}`,
      at: kind === 'incident_opened' ? new Date(inc.openedAt) : new Date(inc.resolvedAt ?? this.d.clock.now()),
      // The rule's "Who hears about it" (module ⑩, Q4); incidents without a rule go to everyone.
      audience: inc.ruleKey ? this.d.rules.get(inc.ruleKey as Parameters<RuleStore['get']>[0])?.audience ?? 'all_dispatchers' : 'all_dispatchers',
    });
  }

  /** After a simulator re-init, the fleet's routes are reset: re-send each open incident's active reroute. */
  private async resendReroutes(): Promise<void> {
    await this.d.ops.whenInitialised();
    const open = await Incident.find({ state: 'open', 'reroute.routeId': { $ne: null }, 'reroute.arrivedAt': null }, { code: 1, vanId: 1, reroute: 1, facts: 1, type: 1, severity: 1 }).lean();
    for (const inc of open) {
      await this.serial(inc.vanId, async () => {
        const scored = this.score(inc.vanId, null);
        const opt = scored?.options.find((o) => o.optionId === inc.reroute?.optionId);
        if (!scored || !opt) {
          this.d.log.warn('reroute not re-sent after simulator re-init: option gone', { code: inc.code });
          return;
        }
        const powerKw = await this.powerKw(opt);
        const { routeId } = await this.d.ops.reroute(inc.vanId, { kind: opt.kind, chargerId: opt.chargerId, name: opt.name, powerKw, path: opt.path }, 'autopilot');
        await Incident.updateOne({ _id: inc._id }, {
          $set: { 'reroute.routeId': routeId },
          $push: { events: { at: this.d.clock.now(), kind: 'note', text: 'Route re-sent', sub: 'The simulator reconnected and reset its vans' } },
        });
        this.d.log.info('reroute re-sent after simulator re-init', { code: inc.code, van: inc.vanId, routeId });
      });
    }
  }

  // ---- views and socket.io -----------------------------------------------------------------------

  private async publish(code: string): Promise<void> {
    const inc = await Incident.findOne({ code }).lean();
    if (!inc) return;
    const item = listItem(inc);
    this.d.emit('org', 'incident:upsert', { ...item, managedBy: inc.managedBy, state: inc.state, facts: inc.facts });
    this.d.emit(`van:${inc.vanId}`, 'incident:upsert', { ...item, managedBy: inc.managedBy, state: inc.state });
  }

  async list(state: 'open' | 'resolved', limit: number) {
    const [open, resolved, items] = await Promise.all([
      Incident.countDocuments({ state: 'open' }),
      Incident.countDocuments({ state: 'resolved' }),
      Incident.find({ state }, { chart: 0, events: 0, candidates: 0 }).sort({ [state === 'open' ? 'openedAt' : 'resolvedAt']: -1 }).limit(limit).lean(),
    ]);
    return { counts: { open, resolved }, items: items.map(listItem) };
  }

  /** Needs-attention cards: critical first, then newest first (EXT-CMD-07). */
  async attentionCards() {
    const items = await Incident.find({ state: 'open' }, { chart: 0, events: 0 }).lean();
    // The bay a depot stop would get now (the lowest free one; it is reserved on approval).
    const freeBay = (await Bay.findOne({ orgId: this.d.orgId, state: 'free' }, { n: 1 }).sort({ n: 1 }).lean())?.n ?? null;
    items.sort((a, b) => (a.severity === b.severity ? new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime() : a.severity === 'critical' ? -1 : 1));
    return items.map((i) => {
      const live = this.d.ingest.vans.get(i.vanId);
      const chosen = i.candidates.find((c) => c.chosen) ?? null;
      const best = i.candidates[0] ?? null;
      return {
        ...listItem(i), severity: i.severity, vanId: i.vanId, managedBy: i.managedBy, injected: i.injected, openedAt: i.openedAt, facts: i.facts,
        live: live ? { soc: live.last.soc, tp: live.last.tp, hottestC: Math.max(...live.last.mt), forecastAt: this.d.series?.(i.vanId)?.forecastAt ?? null } : null,
        reroute: chosen ? { name: chosen.name, km: chosen.distanceKm, free: chosen.free, arrivedAt: i.reroute?.arrivedAt ?? null } : null,
        best: best
          ? {
            optionId: best.optionId, name: best.name, km: best.distanceKm, waitMin: best.waitMin, kind: best.kind,
            afterDrop: best.afterDrop ?? null, addsMin: best.addsMin ?? null, bayN: best.kind === 'depot' ? freeBay : null,
          }
          : null,
      };
    });
  }

  async detail(code: string) {
    const i = await Incident.findOne({ code }).lean();
    if (!i) throw new AppError(404, 'NOT_FOUND', 'Incident not found.');
    const { actionLock: _lock, orgId: _org, ...rest } = i;
    const chart = i.chart as { points: [number, number][] } | null;
    const van = await Van.findOne({ orgId: this.d.orgId, code: i.vanId }, { driverId: 1 }).lean();
    const driverNow = van?.driverId ? ((await User.findById(van.driverId, { name: 1 }).lean())?.name ?? null) : null;
    const live = chart && i.state === 'open' && i.type === 'battery_heat' ? this.d.series?.(i.vanId) : null;
    return {
      ...rest,
      /** Who drives the van now (for a message); the driver at the time is facts.driverName. */
      driverNow,
      chart: chart && live ? { ...chart, points: mergeSeries(chart.points, live.points, new Date(i.detectedAt ?? i.openedAt).getTime() + CHART_AFTER_MS) } : chart,
      title: INCIDENT_TITLE[i.type as IncidentType],
      // Demo pacing is declared on the policy line (an existing component), .
      policyText: i.injected ? ((i.facts as { demoPace?: unknown } | null)?.demoPace ? `Injected demo fault · demo time ${DEMO_PACE}×` : 'Injected demo fault') : i.ruleKey ? (RULE_TITLE[i.ruleKey] ?? i.ruleKey) : 'Driver report',
      avoidedCost: i.type === 'battery_heat' ? { value: factors.likelyAvoidedCost.value, unit: factors.likelyAvoidedCost.unit, label: 'A roadside stop and tow', status: factors.likelyAvoidedCost.status } : null,
      events: [...i.events].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()),
    };
  }
}

/** Why the chosen option won: the weighted score parts where it beats the runner-up most. */
export function whyChosen(chosen: ChargeOption, options: ChargeOption[]): string {
  const other = options.find((o) => o.optionId !== chosen.optionId);
  if (!other) return `${chosen.name} was the only reachable charger`;
  const w = { distance: 0.5, wait: 0.3, arrival: 0.2 } as const;
  const label = { distance: 'distance', wait: chosen.free > 0 ? 'free bays' : 'a shorter wait', arrival: 'charge on arrival' } as const;
  const wins = (Object.keys(w) as (keyof typeof w)[])
    .map((k) => ({ k, d: w[k] * (chosen.parts[k] - other.parts[k]) }))
    .filter((x) => x.d > 0.005)
    .sort((a, b) => b.d - a.d)
    .slice(0, 2)
    .map((x) => label[x.k]);
  return wins.length ? `${chosen.name} won on ${wins.join(' and ')}` : `${chosen.name} had the best overall score`;
}

export interface ListSource {
  code: string;
  type: string;
  vanId: string;
  state: string;
  managedBy: string;
  severity: string;
  facts?: unknown;
  openedAt: Date;
  resolvedAt?: Date | null;
  resolution?: string | null;
  note?: string | null;
  reroute?: { routeId?: string | null; arrivedAt?: Date | null } | null;
}

/**
 * The list's short form of a resolution, as the design's list reads ("EV-21 · topped up"); the full
 * sentence stays in the incident's timeline (visual review, 22 Dec 2026: long ones wrapped to 2 lines).
 */
const SHORT_RESOLUTION: Record<string, string> = {
  'Charge back above the threshold': 'topped up',
  'Temperature back to normal': 'back to normal',
  'Cooling restored, pack back to normal': 'cooling restored',
  'Escalated to a battery overheating incident': 'escalated',
  'Pack below the guard': 'cooled down',
};
export function shortResolution(text: string | null | undefined): string {
  if (!text) return 'resolved';
  const wo = /^Work order (WO-\d+) created$/.exec(text);
  return wo ? `work order ${wo[1]}` : (SHORT_RESOLUTION[text] ?? text.toLowerCase());
}

/** Incident list item (Incidents list, Command queue, search): title, van line, status line. */
export function listItem(i: ListSource) {
  const f = (i.facts ?? {}) as Record<string, unknown>;
  const type = i.type as IncidentType;
  let sub = i.vanId;
  let status = '';
  if (i.state === 'resolved') {
    sub = `${i.vanId} · ${shortResolution(i.resolution)}`;
    status = i.managedBy === 'autopilot' ? 'Resolved by Autopilot' : i.managedBy === 'dispatcher' && f.handledByName ? `Resolved · ${f.handledByName}` : 'Resolved';
  } else {
    if (type === 'battery_heat') sub = `${i.vanId} · ${i.reroute?.arrivedAt ? 'charging' : i.reroute?.routeId ? 'rerouting' : i.managedBy === 'approval' ? 'waiting' : 'alert'}`;
    else if (type === 'low_charge') sub = `${i.vanId} · ${f.soc}%`;
    else if (type === 'idle') sub = `${i.vanId} · ${f.idleMin} min`;
    else if (type === 'telemetry_delay') sub = `${i.vanId} · ${f.silentMin} min`;
    else if (type === 'pack_hot') sub = `${i.vanId} · ${typeof f.caughtC === 'number' ? f.caughtC : f.guardC}°C`;
    else if (type === 'driver_report') sub = `${i.vanId} · ${f.issue ?? 'report'}`;
    const acked = typeof f.ackMs === 'number';
    if (i.managedBy === 'autopilot') status = `Autopilot · ${acked ? 'driver acknowledged' : 'waiting for the driver'}`;
    else if (i.managedBy === 'approval') status = 'Waiting for your approval';
    else if (i.managedBy === 'dispatcher') status = `Handled by ${f.handledByName ?? 'a dispatcher'}${acked ? ' · driver acknowledged' : ''}`;
    else status = type === 'driver_report' && i.note ? `Driver: ${i.note.slice(0, 60)}` : 'Alert only';
  }
  return {
    code: i.code, kind: type, title: INCIDENT_TITLE[type], sub, status,
    when: (i.state === 'resolved' && i.resolvedAt ? new Date(i.resolvedAt) : new Date(i.openedAt)).toISOString(),
    tone: i.state === 'resolved' ? 'ok' : i.severity === 'critical' ? 'critical' : 'watch',
  };
}
