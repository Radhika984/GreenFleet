import { rng } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import { fixedClock } from '../core/clock.js';
import { createMemoryLogger, type Logger } from '../core/log.js';
import { Counter } from '../models/counter.js';
import { Baselines, type ReplayMinute } from '../modules/anomaly/baselines.js';
import { forecast, type Mode } from '../modules/anomaly/stats.js';
import { Charger } from '../modules/chargers/model.js';
import { Incident } from '../modules/incidents/model.js';
import { whyChosen } from '../modules/incidents/service.js';
import { MapLayer } from '../modules/map/model.js';
import { Planner, type Place } from '../modules/ops/planner.js';
import { detourCost } from '../modules/routing/detour.js';
import { loadRoadGraph } from '../modules/routing/graph.js';
import { RouteOptimizer, type ChargerStatusSource, type Hub } from '../modules/routing/optimizer.js';
import { DEFAULT_RULES } from '../modules/rules/model.js';
import { TelemetryMin, VanDaily, VanEvent } from '../modules/telemetry/model.js';
import { Van } from '../modules/vans/model.js';
import { localDay, localMidnight, SHIFT_HOURS } from './history.js';

/**
 * Seeded resolved incidents: the design's "Resolved · 5", built from real
 * heat events and warm episodes in the seeded history, so the Incidents list, the van's incident
 * history and the Login hero fallback have data on a freshly seeded database.
 *
 * Each one is found by the live rules, not invented: the seeded minutes are replayed through the
 * same baselines as the server's bootstrap, and an episode becomes an incident only where the
 * battery rule would have alarmed (load-adjusted z ≥ the rule's z against the baseline as it stood
 * then, or a first-order forecast crossing the limit within the window). The chart, z, margin,
 * trend and forecast come from those minutes; the charger scores from the real optimizer on the
 * real road graph, timed (that measured scoring time is the decision time).
 *
 * Seeded assumptions (labelled on each incident, facts.seededAssumptions), because seeded minutes
 * hold only pack temperature, load and sag:
 *   - position: the drop the van last passed on a plan made by the same planner for that shift;
 *   - charge %: 100 % at the shift start minus the seeded minutes' net kWh;
 *   - chargers: scored with no queue and every depot bay free (no simulator state exists);
 *   - driver acknowledgement: drawn from the simulated phones' delay model (lognormal, median 20 s);
 *   - resolution: the first minute after arrival with z < 2 and the pack below the limit (no
 *     module temperatures or BMS events exist in the seeded minutes).
 * They take the first incident numbers (INC-2401…), oldest first; live incidents follow.
 */

export const INCIDENT_SEQ_START = 2400;
export const SEEDED_INCIDENTS = 5;
const CHART_MS = 30 * 60_000;
const CLEAR_Z = 2;
const PHONE = { medianS: 20, sigma: 0.6, minS: 6, maxS: 90, device: 'driver app (simulated)' } as const;

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

interface Row extends ReplayMinute {
  z: number | null;
  zSource: 'van' | 'fleet' | null;
  band: { lo: number; hi: number } | null;
  loadAdjC: number;
}

export async function seedIncidents(o: { log: Logger; orgId: Types.ObjectId; today: Date; depotNodeId: number; count?: number }): Promise<{ codes: string[]; considered: number; belowRule: number }> {
  const count = o.count ?? SEEDED_INCIDENTS;
  await Incident.deleteMany({ seeded: true });
  const todayStart = localMidnight(localDay(o.today)).getTime();
  const episodes = await VanEvent.find({ seeded: true, type: { $in: ['heat_event', 'battery_warm'] }, at: { $lt: new Date(todayStart) } }, { v: 1, type: 1, at: 1, data: 1 })
    .sort({ at: -1 })
    .lean();
  if (episodes.length === 0) return { codes: [], considered: 0, belowRule: 0 };

  // The shift of each episode: every minute of it is kept (charge % integrates from the start).
  const shiftOf = (at: Date) => {
    const mid = localMidnight(localDay(at)).getTime();
    return [mid + SHIFT_HOURS.start * 3_600_000, mid + SHIFT_HOURS.end * 3_600_000] as const;
  };
  const windows = new Map<string, (readonly [number, number])[]>();
  for (const e of episodes) windows.set(e.v, [...(windows.get(e.v) ?? []), shiftOf(e.at)]);
  const wanted = (v: string, t: number) => (windows.get(v) ?? []).some(([a, b]) => t >= a && t < b);

  // Replay the seeded minutes exactly as the bootstrap does, scoring each wanted minute against
  // the baseline as it stood before that minute.
  const ruleZ = DEFAULT_RULES.find((r) => r.key === 'battery_heat')!.params.z ?? 3;
  const limitC = DEFAULT_RULES.find((r) => r.key === 'battery_heat')!.params.limitC ?? 50;
  const windowMs = (DEFAULT_RULES.find((r) => r.key === 'battery_heat')!.params.windowMin ?? 15) * 60_000;
  const b = new Baselines(createMemoryLogger(), fixedClock(o.today));
  const rows = new Map<string, Row[]>();
  const allEvents = await VanEvent.find({ type: { $in: ['heat_event', 'battery_warm', 'bms_derate'] } }, { v: 1, type: 1, at: 1, data: 1 }).lean();
  const cursor = TelemetryMin.find({}, { v: 1, h: 1, slim: 1, 'full.spd': 1, seeded: 1 }).sort({ h: 1, v: 1 }).lean().cursor();
  await b.replay(cursor as never, allEvents as never, (m) => {
    if (!wanted(m.v, m.start)) return;
    const xs = b.excessStat(m.v, m.tMode);
    const loadAdjC = xs && m.loadDiff ? xs.beta.drive.beta * m.loadDiff.d + xs.beta.charge.beta * m.loadDiff.c : 0;
    const excess = m.tp - m.medianC;
    const row: Row = {
      ...m,
      z: xs ? xs.stat.z(excess - loadAdjC, 'packExcess') : null,
      zSource: xs?.source ?? null,
      band: b.band(m.v, m.tMode, m.medianC, loadAdjC),
      loadAdjC,
    };
    rows.set(m.v, [...(rows.get(m.v) ?? []), row]);
  });

  const graph = await loadRoadGraph();
  const labels = await MapLayer.findOne({ zoom: 0, layer: 'labels' }, { labels: 1 }).lean();
  const places: Place[] = (labels?.labels ?? [])
    .filter((l) => l.kind === 'place' && l.text && typeof l.x === 'number' && typeof l.y === 'number')
    .map((l) => ({ text: l.text!, x: l.x!, y: l.y! }));
  const chargers = await Charger.find({ nodeId: { $ne: null } }, { displayName: 1, nodeId: 1, powerKw: 1, connectors: 1 }).lean();
  const hubs: Hub[] = chargers.map((c) => ({ id: String(c._id), name: c.displayName ?? 'Charger', nodeId: c.nodeId!, powerKw: c.powerKw ?? null }));
  const connectors = new Map(chargers.map((c) => [String(c._id), c.connectors ?? 1]));
  const status: ChargerStatusSource = {
    hub: (id) => ({ connectors: connectors.get(id) ?? 1, free: connectors.get(id) ?? 1, queue: 0, waitMin: 0 }),
    depot: () => ({ freeBays: 8, nextFreeMin: null }),
  };
  const optimizer = new RouteOptimizer(graph, { nodeId: o.depotNodeId, name: 'Return to depot' }, hubs, status);
  const vans = new Map((await Van.find({}, { code: 1, capacityKwh: 1, plate: 1, driverId: 1 }).lean()).map((v) => [v.code, v]));

  const built: Record<string, unknown>[] = [];
  let considered = 0;
  let belowRule = 0;
  const used = new Set<string>(); // one incident per van-shift
  for (const ep of episodes) {
    if (built.length >= count) break;
    const [shiftStart, shiftEnd] = shiftOf(ep.at);
    const key = `${ep.v}|${shiftStart}`;
    if (used.has(key)) continue;
    considered++;
    const vr = (rows.get(ep.v) ?? []).filter((r) => r.start >= shiftStart && r.start < shiftEnd).sort((a, b2) => a.start - b2.start);
    // The live rule: z ≥ the rule's z, or the forecast crossing the limit within the window.
    let det: { i: number; trigger: 'z' | 'forecast'; fc: ReturnType<typeof forecast> } | null = null;
    // Only around the episode: from its rise (≤ 45 min before its peak time) to 40 min after.
    const from = ep.at.getTime() - 45 * 60_000;
    const to = ep.at.getTime() + 40 * 60_000;
    for (let i = 0; i < vr.length && !det; i++) {
      const r = vr[i]!;
      if (r.start < from || r.start > to) continue;
      const fc = forecast(vr.slice(Math.max(0, i - 5), i + 1).map((x) => ({ t: x.start, c: x.tp })), limitC);
      if (r.z !== null && r.z >= ruleZ) det = { i, trigger: 'z', fc };
      else if (fc.crossAt !== null && fc.crossAt - r.start <= windowMs) det = { i, trigger: 'forecast', fc };
    }
    if (!det) {
      belowRule++;
      continue;
    }
    const d = vr[det.i]!;
    const van = vans.get(ep.v);
    if (!van) continue;
    const capacity = van.capacityKwh;
    // Charge %: 100 % at the shift start minus the net kWh of the seeded minutes before detection.
    const kwh = vr.slice(0, det.i).reduce((s, r) => s + r.kw / 60, 0);
    const soc = Math.max(1, Math.min(100, 100 - (kwh / capacity) * 100));
    const daily = await VanDaily.find({ v: ep.v, d: { $lt: localDay(ep.at) } }, { km: 1, kwhDriven: 1 }).sort({ d: -1 }).limit(14).lean();
    const km = daily.reduce((s, x) => s + (x.km ?? 0), 0);
    const kwhPerKm = km > 0 ? daily.reduce((s, x) => s + (x.kwhDriven ?? 0), 0) / km : 0.138;
    // Position: the drop the van last passed on the planner's plan for that shift.
    const r = rng(`seed-incident:${ep.v}:${shiftStart}`);
    let planner: Planner | null = null;
    let plan: ReturnType<Planner['plan']> = [];
    try {
      planner = new Planner(graph, places, () => r.next());
      plan = planner.plan({ startNodeId: o.depotNodeId, startAt: new Date(shiftStart) });
    } catch {
      plan = []; // a graph too small to plan a shift: the van is placed at the depot
    }
    const passed = plan.filter((p) => p.due.getTime() <= d.start);
    const at = passed.length ? passed[passed.length - 1]! : null;
    const pos = at ? { x: at.x, y: at.y } : graph.xyOf(o.depotNodeId);

    const t0 = performance.now();
    const scored = optimizer.options({ van: { code: ep.v, x: pos.x, y: pos.y, soc, kwhPerKm, capacityKwh: capacity }, now: d.start, forecastAt: det.fc.crossAt });
    const decisionMs = performance.now() - t0;
    if (!scored || scored.options.length === 0) continue;
    const best = scored.options[0]!;
    const drops = plan.filter((p) => p.due.getTime() > d.start).map((p) => ({ n: p.n, nodeId: p.nodeId, dueAt: p.due.getTime(), dwellS: planner!.dwellS(p.parcels) }));
    const chargeMin = (Math.max(0, 100 - best.arrivalPct) / 100) * capacity / (best.kind === 'hub' ? (hubs.find((h) => h.id === best.chargerId)?.powerKw ?? 7.4) : 7.4) * 60;
    const detour = detourCost(graph, { fromNodeId: scored.fromNodeId, now: d.start, drops, via: { nodeId: best.nodeId, stopMin: best.waitMin + chargeMin } });

    const sentAt = d.start + decisionMs;
    const ackS = Math.min(PHONE.maxS, Math.max(PHONE.minS, Math.exp(Math.log(PHONE.medianS) + PHONE.sigma * r.normal(0, 1))));
    const ackAt = sentAt + ackS * 1000;
    const arriveAt = best.arriveAt;
    const back = vr.find((x) => x.start >= arriveAt && x.tp < limitC && (x.z === null || x.z < CLEAR_Z));
    if (!back) continue;
    used.add(key);
    const chart = vr.filter((x) => x.start >= d.start - CHART_MS && x.start <= d.start).map((x) => [x.start, r1(x.tp)] as [number, number]);
    // "Temperature started rising": the start of the final continuous rise before detection.
    let k = chart.length - 1;
    while (k > 0 && chart[k - 1]![1] <= chart[k]![1] + 0.05) k--;
    const trend = det.fc.slopeCPerMin === null ? null : r2(det.fc.slopeCPerMin);
    const events: Record<string, unknown>[] = [];
    if (chart.length > 2 && d.start - chart[k]![0] >= 30_000) {
      const hi = d.band?.hi ?? null;
      events.push({ at: new Date(chart[k]![0]), kind: 'rising', text: 'Temperature started rising', sub: `${trend !== null ? `+${trend}°C/min` : 'rising'}, ${hi !== null && chart[k]![1] <= hi ? 'still inside its normal range' : `from ${chart[k]![1]}°C`}` });
    }
    events.push({
      at: new Date(d.start), kind: 'detected', text: det.trigger === 'z' ? 'Anomaly detected' : 'Forecast crosses the limit',
      sub: det.trigger === 'z' ? `z ${r2(d.z!)} against ${d.zSource === 'van' ? `${ep.v}'s own 14-day baseline` : 'the fleet baseline'}` : `Steady state ${r1(det.fc.steadyC!)}°C is above the ${limitC}°C limit`,
    });
    events.push({ at: new Date(sentAt), kind: 'reroute', text: `Reroute chosen, ${scored.options.length} chargers scored`, sub: whyChosen(best, scored.options) });
    events.push({ at: new Date(ackAt), kind: 'acknowledged', text: 'Driver acknowledged', sub: `The driver tapped “Start navigation” · ${PHONE.device}` });
    events.push({ at: new Date(arriveAt), kind: 'arrived', text: `Arrived at ${best.kind === 'depot' ? 'the depot' : best.name}`, sub: 'Plugging in to charge' });
    events.push({ at: new Date(back.start), kind: 'resolved', text: 'Resolved', sub: 'Temperature back to normal' });
    // The timeline is in time order (a van at its charger "arrives" before the driver confirms).
    events.sort((a, b2) => (a.at as Date).getTime() - (b2.at as Date).getTime());

    const keep = scored.options.slice(0, 3);
    built.push({
      orgId: o.orgId, vanId: ep.v, type: 'battery_heat', severity: 'critical', state: 'resolved', managedBy: 'autopilot', ruleKey: 'battery_heat',
      injected: false, seeded: true, openedAt: new Date(d.start), detectedAt: new Date(d.start), resolvedAt: new Date(back.start), resolution: 'Temperature back to normal',
      facts: {
        caughtC: r1(d.tp), marginC: r1(limitC - d.tp), limitC, ruleZ, guardC: 45, z: d.z === null ? null : r2(d.z), fleetMedianC: r1(d.medianC), excessC: r1(d.tp - d.medianC),
        medianScope: d.medianScope, medianVans: d.medianN, trigger: det.trigger, forecastAt: det.fc.crossAt === null ? null : Math.round(det.fc.crossAt),
        forecastSteadyC: det.fc.steadyC === null ? null : r1(det.fc.steadyC), trendCPerMin: trend, mode: d.tMode as Mode, baseline: d.zSource, loadAdjC: r1(d.loadAdjC),
        plate: van.plate, driverName: null, place: at?.place ?? null, street: at?.street ?? null, soc: Math.round(soc),
        decisionMs: r1(decisionMs), decisionBy: 'autopilot', candidatesScored: scored.options.length, scoredMs: r1(scored.scoredMs), widened: scored.widened, nearChargers: scored.nearChargers,
        ackMs: Math.round(ackAt - sentAt), ackDevice: PHONE.device, chargeMin: Math.round(chargeMin), episode: ep.type, episodePeakC: (ep.data as { peakC?: number })?.peakC ?? null,
        seededAssumptions: `position ${at ? 'from the planned shift' : 'at the depot (no plan)'}; charge % from the seeded energy; chargers scored with no queue; acknowledgement from the simulated phone model; decision time = measured scoring time`,
      },
      candidates: keep.map((c) => ({
        optionId: c.optionId, kind: c.kind, chargerId: c.chargerId, name: c.name, distanceKm: r1(c.distanceKm), driveMin: r1(c.driveMin), waitMin: Math.round(c.waitMin),
        arrivalPct: Math.round(c.arrivalPct), score: r2(c.score), parts: c.parts, late: c.late, free: c.free, chosen: c.optionId === best.optionId,
      })),
      chart: { band: d.band, points: chart, limitC, forecastAt: det.fc.crossAt, stepS: 60 },
      events, costs: { detourMin: detour ? Math.round(detour.detourMin) : null, lateDrops: detour?.lateDrops ?? null },
      reroute: { optionId: best.optionId, routeId: null, pushId: null, sentAt: new Date(sentAt), arrivedAt: new Date(arriveAt) },
      resolve: { faultCleared: false, derate: false, hottestC: null, detectionOpen: false },
    });
  }

  // Oldest first take INC-2401…; the live counter continues after them.
  built.sort((a, b2) => (a.openedAt as Date).getTime() - (b2.openedAt as Date).getTime());
  let codes = built.map((_, i) => `INC-${INCIDENT_SEQ_START + 1 + i}`);
  // Re-seeding a database that already has live incidents: those numbers are taken, so the
  // seeded ones take the next free numbers instead.
  if (await Incident.exists({ code: { $in: codes } })) {
    const doc = await Counter.findOneAndUpdate({ _id: 'INC' }, { $max: { seq: INCIDENT_SEQ_START } }, { upsert: true, returnDocument: 'after' }).lean();
    const from = (doc?.seq ?? INCIDENT_SEQ_START) + 1;
    codes = built.map((_, i) => `INC-${from + i}`);
  }
  await Incident.insertMany(built.map((x, i) => ({ ...x, code: codes[i] })));
  const last = codes.length ? Number(codes[codes.length - 1]!.slice(4)) : INCIDENT_SEQ_START;
  await Counter.updateOne({ _id: 'INC' }, { $max: { seq: last } }, { upsert: true });
  o.log.info('seed incidents', { codes, considered, belowRule });
  return { codes, considered, belowRule };
}
