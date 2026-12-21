import { IST_OFFSET_MS, haversineM, inArea, localDay, localMidnight, project } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import { recordAudit } from '../../core/audit.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { Org } from '../../models/org.js';
import { User } from '../../models/user.js';
import { Charger } from '../chargers/model.js';
import { Incident, type IncidentType } from '../incidents/model.js';
import { maintenanceFor, maintenanceForMany, type VanMaintenance } from '../maintenance/load.js';
import { MAINT, type MaintenanceItem } from '../maintenance/predict.js';
import { DayPlan, Route } from '../ops/model.js';
import type { RoadGraph } from '../routing/graph.js';
import type { Ingest, VanLive } from '../telemetry/ingest.js';
import { HealthMonthly, TelemetryMin, VanEvent } from '../telemetry/model.js';
import { Van } from '../vans/model.js';

/**
 * Organization, fleet summary, the Fleet table and the Vehicle page (docs/data-api.md §6.2, §6.3;
 * EXT-SET-07, EXT-DRV-05, EXT-CMD-13, EXT-FLT-01…06, EXT-VEH-01…07). Everything is computed from live
 * telemetry (the ingest) and stored history; nothing is padded.
 */

export interface FleetDeps {
  orgId: Types.ObjectId;
  clock: Clock;
  log: Logger;
  ingest: Ingest;
  graph: RoadGraph;
  /** Live anomaly band of a van (A2), null before its baseline exists. */
  band: (code: string) => { lo: number; hi: number } | null;
  /** Charging-policy target % (bay "to 80%"). */
  targetPct: () => number;
  /** Nearest OSM place label of a position (Fleet "Now"). */
  placeOf: (x: number, y: number) => string | null;
  /** Today's net CO₂ (Command KPI, the same figure as GET /carbon/today). */
  co2TodayKg: () => number;
  /** Moves the depot in the live pipeline (operations, ingest, optimizer, charging). */
  relocateDepot: (nodeId: number, xy: { x: number; y: number }) => Promise<string[]>;
}

type Actor = { id: string; requestId?: string | null };

/** Fleet pill text per open incident type, most important first (A3: critical before watch). */
const INCIDENT_STATUS: [IncidentType, string][] = [
  ['battery_heat', 'Overheating'],
  ['pack_hot', 'High pack temperature'],
  ['driver_report', 'Driver report'],
  ['low_charge', 'Low charge'],
  ['idle', 'Idle'],
  ['telemetry_delay', 'Telemetry delayed'],
  ['charger_fault', 'Charger fault'],
];

const ACTIVITY_WORD: Record<string, string> = {
  driving: 'on route', at_drop: 'at a drop', idle: 'idle', queued: 'queued at a hub', charging: 'charging', depot: 'at depot', stopped: 'stopped',
};

const MAINT_TITLE: Record<MaintenanceItem['key'], string> = {
  cooling: 'Battery cooling check', tyres: 'Tyre rotation', brakes: 'Brake pads', service: 'Scheduled service',
};
const ORDINAL = ['', 'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth'];

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const fmtKm = (n: number) => Math.round(n).toLocaleString('en-IN');
const hhmm = (t: number) => new Date(t + IST_OFFSET_MS).toISOString().slice(11, 16);

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** "Now" / "in 3 days" (Fleet "Next service", A6). */
export function dueLabel(days: number | null): string {
  if (days === null) return '—';
  if (days <= 0) return 'Now';
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

/** A valid IANA time zone (Settings › Organization). */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface OpenInc {
  code: string;
  vanId: string;
  type: IncidentType;
  severity: string;
  openedAt: Date;
}

export class FleetService {
  constructor(private readonly d: FleetDeps) {}

  // ---- Organization (EXT-SET-07; dispatch number EXT-DRV-05) ------------------------------------------------------------

  async org() {
    const o = await Org.findById(this.d.orgId, { name: 1, depot: 1, timeZone: 1, dispatchPhone: 1 }).lean();
    if (!o) throw new AppError(404, 'NOT_FOUND', 'Organization not found.');
    return this.orgView(o);
  }

  private orgView(o: { name: string; depot?: { name: string; lat: number; lon: number; nodeId?: number | null } | null; timeZone: string; dispatchPhone?: string | null }) {
    if (!o.depot) throw new Error('organization has no depot (run the seed)');
    const depot = o.depot;
    const node = depot.nodeId && this.d.graph.has(depot.nodeId) ? this.d.graph.latLonOf(depot.nodeId) : null;
    return {
      name: o.name,
      depot: {
        name: depot.name, lat: depot.lat, lon: depot.lon,
        snappedTo: node && depot.nodeId ? { nodeId: depot.nodeId, lat: node.lat, lon: node.lon, distM: Math.round(haversineM(depot, node)) } : null,
      },
      timeZone: o.timeZone,
      dispatchPhone: o.dispatchPhone ?? null,
    };
  }

  /**
   * PATCH /org (audited). The depot may move only inside the map area and is snapped to the nearest
   * road node (Q9); the bays move with it and the live pipeline follows at once.
   */
  async updateOrg(p: { name?: string; depot?: { lat: number; lon: number }; timeZone?: string; dispatchPhone?: string | null }, actor: Actor) {
    const before = await Org.findById(this.d.orgId, { name: 1, depot: 1, timeZone: 1, dispatchPhone: 1 }).lean();
    if (!before?.depot) throw new AppError(404, 'NOT_FOUND', 'Organization not found.');
    const bd = before.depot;
    if (p.timeZone !== undefined && !isTimeZone(p.timeZone)) {
      throw new AppError(400, 'VALIDATION', 'Pick a valid time zone.', { timeZone: 'Unknown time zone' });
    }
    const set: Record<string, unknown> = {};
    if (p.name !== undefined && p.name !== before.name) set.name = p.name;
    if (p.timeZone !== undefined && p.timeZone !== before.timeZone) set.timeZone = p.timeZone;
    if (p.dispatchPhone !== undefined && (p.dispatchPhone || null) !== (before.dispatchPhone ?? null)) set.dispatchPhone = p.dispatchPhone || null;
    let moveTo: number | null = null;
    if (p.depot && (p.depot.lat !== bd.lat || p.depot.lon !== bd.lon)) {
      if (!inArea(p.depot.lat, p.depot.lon)) throw new AppError(422, 'OUT_OF_AREA', 'The depot must be inside the map area.');
      const [x, y] = project(p.depot.lat, p.depot.lon);
      const snap = this.d.graph.nearest(x, y, 1000);
      if (!snap) throw new AppError(422, 'OUT_OF_AREA', 'No road within 1 km of that point. Pick a point on or near a road.');
      Object.assign(set, { 'depot.lat': p.depot.lat, 'depot.lon': p.depot.lon, 'depot.nodeId': snap.osmId });
      if (snap.osmId !== bd.nodeId) moveTo = snap.osmId;
    }
    if (Object.keys(set).length === 0) return this.orgView(before);
    const after = await Org.findByIdAndUpdate(this.d.orgId, { $set: set }, { returnDocument: 'after', projection: { name: 1, depot: 1, timeZone: 1, dispatchPhone: 1 } }).lean();
    const moved = moveTo !== null ? await this.d.relocateDepot(moveTo, this.d.graph.xyOf(moveTo)) : [];
    await recordAudit({
      orgId: this.d.orgId, actor: { type: 'user', id: actor.id }, action: 'org.update', target: { type: 'org', id: String(this.d.orgId) },
      before: { name: before.name, depot: { lat: bd.lat, lon: bd.lon, nodeId: bd.nodeId }, timeZone: before.timeZone, dispatchPhone: before.dispatchPhone ?? null },
      after: { name: after!.name, depot: { lat: after!.depot?.lat, lon: after!.depot?.lon, nodeId: after!.depot?.nodeId }, timeZone: after!.timeZone, dispatchPhone: after!.dispatchPhone ?? null, vansMoved: moved },
      requestId: actor.requestId ?? null,
    }, this.d.clock);
    this.d.log.info('organization updated', { fields: Object.keys(set), vansMoved: moved.length });
    return this.orgView(after!);
  }

  // ---- shared live helpers ---------------------------------------------------------------

  private async openIncidents(): Promise<Map<string, OpenInc[]>> {
    const docs = await Incident.find({ state: 'open' }, { code: 1, vanId: 1, type: 1, severity: 1, openedAt: 1 }).lean();
    const out = new Map<string, OpenInc[]>();
    for (const i of docs) {
      const list = out.get(i.vanId) ?? [];
      list.push({ code: i.code, vanId: i.vanId, type: i.type as IncidentType, severity: i.severity, openedAt: i.openedAt });
      out.set(i.vanId, list);
    }
    return out;
  }

  /** The Fleet pill text: the most important open incident, else charging / at depot / on route (A3). */
  private primaryStatus(live: VanLive | undefined, open: OpenInc[]): { text: string; fromIncident: boolean } {
    for (const [type, label] of INCIDENT_STATUS) {
      if (!open.some((i) => i.type === type)) continue;
      if (type === 'idle' && live?.idleSince) {
        const min = Math.max(1, Math.floor((this.d.clock.now().getTime() - live.idleSince) / 60_000));
        return { text: `Idle ${min} min`, fromIncident: true };
      }
      return { text: label, fromIncident: true };
    }
    if (!live) return { text: 'No data', fromIncident: false };
    const s = this.d.ingest.status(live);
    return { text: s === 'charging' ? 'Charging' : s === 'depot' ? 'At depot' : 'On route', fromIncident: false };
  }

  private nowText(live: VanLive | undefined, route: { purpose: string; from: string; to: string } | undefined, hubName: (id: string | null) => string | null): string {
    if (!live) return '—';
    if (route?.purpose === 'reroute') return route.to === 'Return to depot' ? 'Rerouting to the depot' : `Rerouting to ${route.to}`;
    if (live.plugged) {
      if (live.plugged.where === 'depot' || live.plugged.bayN !== null) return `Depot bay ${live.plugged.bayN ?? '—'} · to ${this.d.targetPct()}%`;
      return `Charging at ${hubName(live.plugged.chargerId) ?? 'a public hub'}`;
    }
    if (live.queued) return `Queued at ${route?.to ?? 'a public hub'}`;
    if (this.d.ingest.atDepot(live)) return 'Depot';
    const act = this.d.ingest.activity(live);
    if (act === 'at_drop' || act === 'idle' || act === 'stopped') return this.d.placeOf(live.x, live.y) ?? '—';
    if (route) return `${route.from} → ${route.to}`;
    return this.d.placeOf(live.x, live.y) ?? '—';
  }

  private async latestSoh(codes: string[] | null): Promise<Map<string, { soh: number; cycles: number }>> {
    const rows = await HealthMonthly.aggregate<{ _id: string; soh: number; cycles: number }>([
      ...(codes ? [{ $match: { v: { $in: codes } } }] : []),
      { $sort: { m: -1 } },
      { $group: { _id: '$v', soh: { $first: '$soh' }, cycles: { $first: '$cycles' } } },
    ]);
    return new Map(rows.map((r) => [r._id, { soh: r.soh, cycles: r.cycles }]));
  }

  private async hubNames(): Promise<(id: string | null) => string | null> {
    const names = new Map((await Charger.find({}, { displayName: 1 }).lean()).map((c) => [String(c._id), c.displayName]));
    return (id) => (id ? (names.get(id) ?? null) : null);
  }

  // ---- Fleet summary (EXT-CMD-13 KPIs, EXT-FLT-01 hero) -------------------------------------------------

  async summary() {
    const counts = this.d.ingest.counts();
    const lives = [...this.d.ingest.vans.values()];
    const socs = lives.map((l) => l.last.soc);
    let done = 0, total = 0, onTime = 0;
    for (const l of lives) {
      done += l.day.dropsDone;
      total += l.day.dropsTotal;
      onTime += l.day.dropsOnTime;
    }
    const soh = await this.latestSoh(null);
    const maint = await maintenanceForMany(null, this.d.clock.now());
    const fleetSize = await Van.countDocuments({});
    return {
      counts: { all: fleetSize, moving: counts.moving + counts.attention, charging: counts.charging, attention: counts.attention, depot: counts.depot },
      legend: counts.legend,
      kpis: {
        onRoad: counts.moving + counts.attention,
        fleetSize,
        charging: counts.charging,
        atDepot: counts.depot,
        fleetSocPct: socs.length ? Math.round(socs.reduce((a, b) => a + b, 0) / socs.length) : null,
        rangeKm: Math.round(lives.reduce((a, l) => a + this.d.ingest.rangeKm(l), 0)),
        drops: { done, total, onTimePct: done > 0 ? Math.round((onTime / done) * 100) : null },
        co2TodayKg: Math.round(this.d.co2TodayKg()),
      },
      healthMedian: (() => {
        const m = median([...soh.values()].map((s) => s.soh));
        return m === null ? null : r1(m);
      })(),
      dueForService: [...maint.values()].filter((m) => m.next && m.next.dueDays !== null && m.next.dueDays <= 7).length,
    };
  }

  // ---- Fleet table (EXT-FLT-01…06) ---------------------------------------------------------

  async vans() {
    const vans = await Van.find({}, { code: 1, plate: 1, driverId: 1 }).sort({ code: 1 }).lean();
    const drivers = new Map(
      (await User.find({ _id: { $in: vans.map((v) => v.driverId).filter(Boolean) } }, { name: 1 }).lean()).map((u) => [String(u._id), u.name]),
    );
    const open = await this.openIncidents();
    const routes = new Map((await Route.find({ active: true }, { v: 1, purpose: 1, from: 1, to: 1 }).lean()).map((r) => [r.v, r]));
    const soh = await this.latestSoh(null);
    const maint = await maintenanceForMany(null, this.d.clock.now());
    const hubName = await this.hubNames();
    return vans.map((v) => {
      const live = this.d.ingest.vans.get(v.code);
      const next = maint.get(v.code)?.next ?? null;
      return {
        id: v.code,
        code: v.code,
        plate: v.plate,
        status: live ? this.d.ingest.status(live) : 'depot',
        statusText: this.primaryStatus(live, open.get(v.code) ?? []).text,
        driver: v.driverId ? (drivers.get(String(v.driverId)) ?? null) : null,
        socPct: live ? r1(live.last.soc) : null,
        rangeKm: live ? Math.round(this.d.ingest.rangeKm(live)) : null,
        packC: live ? r1(live.last.tp) : null,
        sohPct: soh.get(v.code) ? r1(soh.get(v.code)!.soh) : null,
        nextService: { label: dueLabel(next?.dueDays ?? null), days: next?.dueDays ?? null, title: next ? MAINT_TITLE[next.key] : null },
        now: this.nowText(live, routes.get(v.code), hubName),
        stale: live ? this.d.ingest.isStale(live) : true,
        staleMin: this.staleMin(live),
      };
    });
  }

  /** Whole minutes since a silent van last reported ("No data 4 min"); null while it reports, or if it never did. */
  private staleMin(live: VanLive | undefined): number | null {
    return live && this.d.ingest.isStale(live) ? Math.floor((this.d.clock.now().getTime() - live.recvAt) / 60_000) : null;
  }

  // ---- Vehicle page (EXT-VEH-01…07) ---------------------------------------------------------

  private async vanDoc(code: string) {
    const van = await Van.findOne({ code }).lean();
    if (!van) throw new AppError(404, 'NOT_FOUND', 'Vehicle not found.');
    return van;
  }

  async van(code: string) {
    const van = await this.vanDoc(code);
    const live = this.d.ingest.vans.get(code);
    const driver = van.driverId ? await User.findById(van.driverId, { name: 1 }).lean() : null;
    const open = (await this.openIncidents()).get(code) ?? [];
    const route = await Route.findOne({ v: code, active: true }, { purpose: 1, from: 1, to: 1 }).lean();
    const soh = (await this.latestSoh([code])).get(code);
    const primary = this.primaryStatus(live, open);
    const word = live ? (route?.purpose === 'reroute' ? 'rerouting' : ACTIVITY_WORD[this.d.ingest.activity(live)]) : null;
    const mt = live?.last.mt ?? [];
    const hottest = mt.length ? mt.reduce((b, c, i) => (c > mt[b]! ? i : b), 0) : null;
    const heat = open.find((i) => i.type === 'battery_heat' || i.type === 'pack_hot') ?? open[0] ?? null;
    return {
      code: van.code,
      plate: van.plate,
      model: van.model,
      capacityKwh: van.capacityKwh,
      inServiceSince: van.inServiceSince.toISOString(),
      driver: driver ? { id: String(driver._id), name: driver.name } : null,
      status: live ? this.d.ingest.status(live) : 'depot',
      statusText: primary.fromIncident && word && !primary.text.toLowerCase().startsWith(word) ? `${primary.text} · ${word}` : primary.text,
      activity: live ? this.d.ingest.activity(live) : null,
      stale: live ? this.d.ingest.isStale(live) : true,
      staleMin: this.staleMin(live),
      at: live ? new Date(live.last.t).toISOString() : null,
      socPct: live ? r1(live.last.soc) : null,
      rangeKm: live ? Math.round(this.d.ingest.rangeKm(live)) : null,
      packC: live ? r1(live.last.tp) : null,
      modules: mt.map(r1),
      hottest: hottest !== null ? { module: hottest + 1, c: r1(mt[hottest]!), blink: mt[hottest]! >= 43 } : null,
      derating: live?.derating ?? false,
      band: (() => {
        const b = this.d.band(code);
        return b ? { lo: r1(b.lo), hi: r1(b.hi) } : null;
      })(),
      odo: live ? r1(live.last.odo) : null,
      kmToday: live ? r1(live.day.km) : null,
      kwhPerKm14d: live ? r3(live.kwhPerKm14d) : null,
      sohPct: soh ? r1(soh.soh) : null,
      openIncident: heat ? { code: heat.code, type: heat.type } : null,
    };
  }

  /** Battery health trend (EXT-VEH-03): the van's monthly SoH against the fleet median that month. */
  async health(code: string, months: number) {
    await this.vanDoc(code);
    const rows = await HealthMonthly.find({ v: code }, { m: 1, soh: 1, cycles: 1, seeded: 1 }).sort({ m: -1 }).limit(months).lean();
    rows.reverse();
    const fleet = await HealthMonthly.aggregate<{ _id: string; sohs: number[] }>([
      { $match: { m: { $in: rows.map((r) => r.m) } } },
      { $group: { _id: '$m', sohs: { $push: '$soh' } } },
    ]);
    const med = new Map(fleet.map((f) => [f._id, median(f.sohs)]));
    return {
      months: rows.map((r) => ({ month: r.m, sohPct: r2(r.soh), fleetMedianPct: med.get(r.m) !== null && med.get(r.m) !== undefined ? r2(med.get(r.m)!) : null, seeded: !!r.seeded })),
      cycles: rows.length ? rows[rows.length - 1]!.cycles : null,
    };
  }

  /** Battery temperature today (EXT-VEH-04): per-minute pack °C since local midnight, the normal band and an open incident. */
  async temperatureToday(code: string) {
    await this.vanDoc(code);
    const now = this.d.clock.now();
    const from = localMidnight(localDay(now));
    const docs = await TelemetryMin.find({ v: code, h: { $gte: new Date(Math.floor(from.getTime() / 3_600_000) * 3_600_000), $lte: now } }, { h: 1, 'slim.t': 1 })
      .sort({ h: 1 })
      .lean();
    const points: [number, number][] = [];
    for (const d of docs) {
      const t = d.slim?.t ?? [];
      for (let i = 0; i < t.length; i++) {
        const at = d.h.getTime() + i * 60_000;
        const v = t[i];
        if (v === null || v === undefined || at < from.getTime() || at > now.getTime()) continue;
        points.push([at, v / 10]);
      }
    }
    const open = ((await this.openIncidents()).get(code) ?? []).find((i) => i.type === 'battery_heat' || i.type === 'pack_hot');
    const b = this.d.band(code);
    return { from: from.toISOString(), points, band: b ? { lo: r1(b.lo), hi: r1(b.hi) } : null, incidentCode: open?.code ?? null };
  }

  /** Trips today (EXT-VEH-07): the van's routes that started on the day (org-local). */
  async trips(code: string, date: string | undefined) {
    await this.vanDoc(code);
    const now = this.d.clock.now();
    const day = date ?? localDay(now);
    const from = localMidnight(day);
    const to = new Date(from.getTime() + 86_400_000);
    const routes = await Route.find({ v: code, startedAt: { $gte: from, $lt: to }, lengthM: { $gt: 0 } }).sort({ startedAt: 1 }).lean();
    // Drops really delivered on each trip: a trip cut short by a reroute, or still going, has fewer than it set out with.
    const plans = await DayPlan.find({ _id: { $in: routes.map((r) => r.planId).filter(Boolean) } }, { drops: 1 }).lean();
    const delivered = new Map(plans.map((p) => [String(p._id), p.drops.filter((x) => x.deliveredAt)]));
    const dropsOf = (r: (typeof routes)[number]) => {
      const done = r.planId ? delivered.get(String(r.planId)) : undefined;
      if (!done) return r.drops.length;
      const until = r.endedAt ?? now;
      return done.filter((x) => r.drops.includes(x.n) && x.deliveredAt! >= r.startedAt && x.deliveredAt! <= until).length;
    };
    const live = this.d.ingest.vans.get(code);
    const base = live?.kwhPerKm14d ?? null;
    return {
      date: day,
      baselineKwhPerKm: base !== null ? r3(base) : null,
      trips: routes.map((r, i) => {
        const inProgress = r.active && !r.endedAt;
        const endOdo = inProgress ? (live?.last.odo ?? null) : (r.endOdo ?? routes[i + 1]?.startOdo ?? null);
        const km = r.startOdo !== null && r.startOdo !== undefined && endOdo !== null ? Math.max(0, endOdo - r.startOdo) : null;
        const kwh = inProgress ? null : r.kwh;
        const kwhPerKm = !inProgress && km && km > 0.05 && kwh !== null ? kwh / km : null;
        return {
          startedAt: r.startedAt.toISOString(),
          from: r.purpose === 'reroute' ? 'Reroute' : r.from,
          to: r.to,
          purpose: r.purpose,
          km: km !== null ? r1(km) : null,
          kwh: kwh !== null ? r1(kwh) : null,
          kwhPerKm: kwhPerKm !== null ? r2(kwhPerKm) : null,
          drops: dropsOf(r),
          inProgress,
          high: kwhPerKm !== null && base !== null && kwhPerKm > base * 1.1,
        };
      }),
    };
  }

  /** Predicted maintenance (EXT-VEH-05) and incident history (EXT-VEH-06). */
  async maintenance(code: string) {
    await this.vanDoc(code);
    const now = this.d.clock.now();
    const m = (await maintenanceFor(code, now))!;
    const heatIncidents = await Incident.find(
      { vanId: code, type: 'battery_heat', openedAt: { $gte: new Date(now.getTime() - MAINT.coolingWindowDays * 86_400_000) } },
      { code: 1, openedAt: 1 },
    ).sort({ openedAt: -1 }).limit(1).lean();
    const predicted = [...m.items]
      .sort((a, b) => (a.dueDays ?? Infinity) - (b.dueDays ?? Infinity))
      .map((it) => this.predictedView(it, m, heatIncidents[0]?.code ?? null));
    const incidents = await Incident.find({ vanId: code }, { code: 1, type: 1, severity: 1, openedAt: 1, seeded: 1 }).sort({ openedAt: -1 }).limit(10).lean();
    const warm = await VanEvent.find({ v: code, type: 'battery_warm' }, { at: 1 }).sort({ at: -1 }).limit(10).lean();
    const history = [
      ...incidents.map((i) => ({
        title: INCIDENT_TITLE_SHORT[i.type as IncidentType] ?? i.type, at: i.openedAt.toISOString(),
        tone: i.severity === 'critical' ? 'critical' : 'watch', incidentCode: i.code,
      })),
      ...warm.map((e) => ({ title: 'Battery warm, self-resolved', at: e.at.toISOString(), tone: 'watch', incidentCode: null })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 10);
    return { predicted, history };
  }

  private predictedView(it: MaintenanceItem, m: VanMaintenance, heatCode: string | null) {
    const title = MAINT_TITLE[it.key];
    const urgent = it.urgency === 'now';
    switch (it.key) {
      case 'cooling': {
        const n = Number(it.facts.events);
        const raised = heatCode ? `Raised by ${heatCode}. ` : '';
        return {
          key: it.key, title, urgent, due: urgent ? 'Now' : 'Soon', dueDays: it.dueDays,
          reason: urgent
            ? `${raised}${ORDINAL[n] ?? `${n}th`} heat event in 30 days, so the pattern is unlikely to be a one-off.`
            : `${raised}${ORDINAL[n] ?? `${n}th`} heat event in 30 days. One more makes the check due now.`,
        };
      }
      case 'tyres':
        return { key: it.key, title, urgent, due: dueLabel(it.dueDays), dueDays: it.dueDays, reason: `Every ${fmtKm(MAINT.tyreRotationKm)} km · ${fmtKm(it.kmLeft ?? 0)} km to go` };
      case 'brakes':
        return {
          key: it.key, title, urgent, due: `~${fmtKm(Math.round((it.kmLeft ?? 0) / 100) * 100)} km`, dueDays: it.dueDays,
          reason: m.input.regenShare > 0 ? 'Estimated from regen use and stop count' : 'Estimated from stop count (regenerative braking is not modelled)',
        };
      case 'service':
        return {
          key: it.key, title, urgent, due: dueLabel(it.dueDays), dueDays: it.dueDays,
          reason: `Every ${fmtKm(MAINT.serviceKm)} km or ${MAINT.serviceMonths} months · ${fmtKm(it.kmLeft ?? 0)} km to go`,
        };
    }
  }

  /** Next maintenance of a van, for the Driver app's My van tab ("Cooling check, after shift"). */
  async nextServiceFor(code: string): Promise<{ label: string; days: number | null; title: string | null }> {
    const m = await maintenanceFor(code, this.d.clock.now());
    const next = m?.next ?? null;
    return { label: next ? `${MAINT_TITLE[next.key]}, ${dueLabel(next.dueDays).toLowerCase()}` : '—', days: next?.dueDays ?? null, title: next ? MAINT_TITLE[next.key] : null };
  }

  /** For tests and the Driver app. */
  static hhmm = hhmm;
}

const INCIDENT_TITLE_SHORT: Partial<Record<IncidentType, string>> = {
  battery_heat: 'Battery overheating', pack_hot: 'High pack temperature', low_charge: 'Low charge', idle: 'Idle at drop',
  telemetry_delay: 'Telemetry delayed', driver_report: 'Driver report', charger_fault: 'Charger fault',
};

/** Drops of a van's active plan today (Driver app Today tab). */
export async function activePlan(code: string) {
  return DayPlan.findOne({ v: code, state: 'active' }).sort({ 'shift.start': -1 }).lean();
}
