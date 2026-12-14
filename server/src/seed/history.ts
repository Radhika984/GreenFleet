import { Battery } from '@greenfleet/simulator';
import { dieselKgPerKm, factors, gridKgForKwh, HUB_POWER_WHEN_UNKNOWN_KW } from '@greenfleet/shared';
import { IST_OFFSET_MS, localDay, localMidnight, rng, type Rng } from '@greenfleet/shared';
export { IST_OFFSET_MS, localDay, localMidnight };
import { DAY_MS, SERVICE_INTERVAL_DAYS, type VanProfile } from './profiles.js';

/**
 * Seeded history (EXT-STO-02, C3). Everything here is flagged `seeded: true` and is a
 * deterministic simulation, not measured data:
 * - 13 months of per-van daily aggregates and fleet daily totals (carbon from the cited
 *   factors, consumption-based per C5),
 * - monthly battery health (SoH) and cycle counts,
 * - service, tyre-rotation and battery heat events,
 * - 30 days of the slim per-minute series (pack temperature, discharge, voltage sag)
 *   used by the backtest, with the heat episodes behind the events above. The pack
 *   temperature comes from the simulator's own battery model (same physics as live), and
 *   about a third of the shifts include a public-hub charging session entered straight from
 *   driving and left by driving off (or parking for lunch), so the detector's driving and
 *   charging βs are learnt in every mode from the first start.
 * Climate normals and habit ranges are seed assumptions.
 */

export const SHIFT_HOURS = { start: 8, end: 20 } as const; // local, end exclusive
export const SLIM_DAYS = 30;
export const TYRE_ROTATION_KM = 10_000;
export const REAL_EVENT_C = 46; // backtest "real heat event" threshold (data-api §7)

/** Approximate monthly mean daily max/min air temperature, Ghaziabad (°C). Assumption. */
const CLIMATE: [number, number][] = [
  [20, 7], [24, 10], [30, 15], [36, 21], [40, 26], [39, 28],
  [35, 27], [34, 27], [34, 25], [33, 19], [28, 13], [22, 8],
];
/** Extra energy use by month (AC, heat, cold). Assumption. */
const SEASON_E: Record<number, number> = { 0: 0.03, 4: 0.04, 5: 0.07, 6: 0.07, 7: 0.04, 8: 0.04, 11: 0.03 };

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export interface VanDailyRow {
  v: string; d: string; km: number; kwhDriven: number; kwhCharged: number; kwhOffPeak: number; idlePct: number;
  dropsTotal: number; dropsDone: number; dropsOnTime: number; maxTempC: number | null; soh: number; seeded: true;
}
export interface FleetDailyRow {
  d: string; vans: number; km: number; kwhDriven: number; kwhCharged: number; kwhOffPeak: number; idlePct: number;
  dropsDone: number; dropsOnTime: number; dieselKg: number; gridKg: number; netKg: number; seeded: true;
}
export interface HealthRow { v: string; m: string; soh: number; cycles: number; seeded: true }
export interface EventRow { v: string; type: 'battery_warm' | 'tyre_rotation' | 'service' | 'heat_event'; at: Date; data: Record<string, unknown>; seeded: true }
export interface MinuteBucket { v: string; h: Date; n: number; slim: { t: number[]; kw: number[]; sag: number[] }; expireAt: Date; seeded: true }
export interface VanUpdate {
  code: string;
  odoKmAtSeed: number;
  service: { lastServiceAt: Date | null; lastServiceKm: number | null; lastTyreRotationKm: number | null };
}

export interface History {
  periodStart: string;
  periodEnd: string;
  vanDaily: VanDailyRow[];
  fleetDaily: FleetDailyRow[];
  health: HealthRow[];
  events: EventRow[];
  minutes: MinuteBucket[];
  vanUpdates: VanUpdate[];
}

interface Episode {
  startMin: number; // minutes after shift start
  riseMin: number;
  extraC: number;
}

/** First day of the month 12 months before `today`'s month → 13 calendar months incl. the current one. */
export function periodStartFor(today: Date): string {
  const d = localDay(today);
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7)) - 1;
  return new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);
}

function sohAt(p: VanProfile, at: number, today: number): number {
  const months = (t: number) => Math.max(0, (t - p.inServiceSince.getTime()) / (30.44 * DAY_MS));
  const rate = (100 - p.sohNow) / Math.max(months(today), 1);
  return r1(100 - rate * months(at));
}

function isWorkingDay(r: Rng, day: string): boolean {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return dow === 0 ? r.chance(0.25) : r.chance(0.97);
}

/** A public-hub charging session in a seeded shift (minutes after shift start). */
export interface HubSession {
  startMin: number;
  durMin: number;
}

/** Charging power at a hub in the seeded history: the approved 7.4 kW assumption. */
export const SEED_HUB_KW = HUB_POWER_WHEN_UNKNOWN_KW.value;
const LUNCH = { start: 300, end: 340 }; // 13:00–13:40
const LEAD_MIN = 15; // driving into and out of a hub session

/**
 * The hub session of a shift, or none (about a third of shifts): 25–60 min, entered from
 * 15 min of driving; a quarter of them end at the lunch break (charge, then parked), the rest
 * are followed by 15 min of driving off.
 */
export function planHubSession(r: Rng): HubSession | null {
  if (!r.chance(0.35)) return null;
  const durMin = r.int(25, 60);
  if (r.chance(0.25)) return { startMin: LUNCH.start - durMin, durMin };
  const morning = r.chance(0.5);
  const startMin = morning ? r.int(LEAD_MIN + 30, LUNCH.start - durMin - LEAD_MIN) : r.int(LUNCH.end + LEAD_MIN, 12 * 60 - durMin - LEAD_MIN - 10);
  return { startMin, durMin };
}

/**
 * One shift of per-minute values. The pack is the simulator's Battery (module offsets, first-order
 * approach to air + 4 °C + 1.1 °C per kW of driving or 0.55 per kW of charging, τ 8 min),
 * stepped once a minute with the minute's load; heat episodes are added on top.
 */
export function shiftSeries(r: Rng, month: number, episodes: Episode[], hub: HubSession | null = null) {
  const [mx, mn] = CLIMATE[month]!;
  const minutes = (SHIFT_HOURS.end - SHIFT_HOURS.start) * 60;
  const air = (min: number) => {
    const hour = SHIFT_HOURS.start + min / 60;
    return mn + (mx - mn) * Math.max(0, Math.sin((Math.PI * (hour - 6)) / 16));
  };
  const extra = (min: number) => {
    let e = 0;
    for (const ep of episodes) {
      const t = min - ep.startMin;
      if (t < 0) continue;
      if (t <= ep.riseMin) e += (ep.extraC * t) / ep.riseMin;
      else if (t <= ep.riseMin + 5) e += ep.extraC;
      else e += ep.extraC * Math.exp(-(t - ep.riseMin - 5) / 15);
    }
    return e;
  };
  const t: number[] = [];
  const kw: number[] = [];
  const sag: number[] = [];
  const battery = new Battery(factors.batteryCapacity.value, 90, air(0), () => r.next());
  let driving = true;
  const drive = () => clamp(r.normal(6.2, 1.8), 0.8, 14);
  for (let m = 0; m < minutes; m++) {
    const lunch = m >= LUNCH.start && m < LUNCH.end;
    const hubEnd = hub ? hub.startMin + hub.durMin : -1;
    const charging = hub !== null && m >= hub.startMin && m < hubEnd;
    const lead = hub !== null && ((m >= hub.startMin - LEAD_MIN && m < hub.startMin) || (!lunch && m >= hubEnd && m < hubEnd + LEAD_MIN));
    let k: number;
    if (charging) k = -SEED_HUB_KW;
    else if (lunch) {
      driving = false;
      k = clamp(r.normal(0.25, 0.1), 0, 1);
    } else {
      driving = lead || (driving ? !r.chance(0.08) : r.chance(0.25));
      k = driving ? drive() : clamp(r.normal(0.25, 0.1), 0, 1);
    }
    battery.step(k, 60, air(m));
    const temp = battery.packC + extra(m) + r.normal(0, 0.05);
    t.push(Math.round(temp * 10));
    kw.push(Math.round(k * 10));
    sag.push(Math.round(clamp(k * 0.85 + r.normal(0, 0.15), 0, 20) * 10));
  }
  return { t, kw, sag };
}

export function generateHistory(today: Date, profiles: VanProfile[]): History {
  const periodStart = periodStartFor(today);
  const todayKey = localDay(today);
  const periodEnd = addDays(todayKey, -1);
  const slimStart = addDays(todayKey, -SLIM_DAYS);
  const todayMs = localMidnight(todayKey).getTime();
  const out: History = { periodStart, periodEnd, vanDaily: [], fleetDaily: [], health: [], events: [], minutes: [], vanUpdates: [] };

  for (const p of profiles) {
    const r = rng(`history:${p.code}`);
    const sinceKey = localDay(p.inServiceSince);
    const first = sinceKey > periodStart ? sinceKey : periodStart;
    // Odometer before the seeded period: about 6 working days a week at the van's habit.
    const preDays = Math.max(0, (localMidnight(first).getTime() - p.inServiceSince.getTime()) / DAY_MS);
    let odo = Math.round(preDays * (6 / 7) * p.avgKmPerDay);
    const odoAtDay = new Map<string, number>();
    let lastRotation: number | null = odo >= TYRE_ROTATION_KM ? Math.floor(odo / TYRE_ROTATION_KM) * TYRE_ROTATION_KM : null;
    const forcedWarm = p.code === 'EV-07' ? new Set([addDays(todayKey, -9), addDays(todayKey, -20)]) : new Set<string>();

    for (let day = first; day <= periodEnd; day = addDays(day, 1)) {
      odoAtDay.set(day, odo);
      if (!isWorkingDay(r, day)) continue;
      const month = Number(day.slice(5, 7)) - 1;
      const km = clamp(r.normal(p.avgKmPerDay, p.avgKmPerDay * 0.12), 30, 150);
      const e = p.kwhPerKmBase * (1 + (SEASON_E[month] ?? 0)) * r.normal(1, 0.03);
      const kwhDriven = km * e;
      const kwhCharged = kwhDriven * r.normal(1, 0.03);
      const dropsTotal = r.int(15, 20);
      const dropsDone = dropsTotal - (r.chance(0.05) ? 1 : 0);
      let maxTempC = r1(CLIMATE[month]![0] + r.range(7, 11));

      if (day >= slimStart) {
        const episodes: Episode[] = [];
        const severe = r.chance(0.006);
        if (forcedWarm.has(day) || severe || r.chance(0.025)) {
          episodes.push({ startMin: r.int(60, 560), riseMin: r.int(20, 40), extraC: severe ? r.range(16, 20) : r.range(6, 9) });
        }
        // Its own random stream per van-day, so the minute series never shifts the other seeded values.
        const rm = rng(`minutes:${p.code}:${day}`);
        const series = shiftSeries(rm, month, episodes, planHubSession(rm));
        const midnight = localMidnight(day).getTime();
        for (let h = 0; h < SHIFT_HOURS.end - SHIFT_HOURS.start; h++) {
          const hStart = new Date(midnight + (SHIFT_HOURS.start + h) * 3_600_000);
          const sl = (a: number[]) => a.slice(h * 60, h * 60 + 60);
          out.minutes.push({
            v: p.code, h: hStart, n: 60, slim: { t: sl(series.t), kw: sl(series.kw), sag: sl(series.sag) },
            expireAt: new Date(hStart.getTime() + SLIM_DAYS * DAY_MS), seeded: true,
          });
        }
        maxTempC = r1(Math.max(...series.t) / 10);
        for (const ep of episodes) {
          const win = series.t.slice(ep.startMin, ep.startMin + ep.riseMin + 40);
          const peakC = r1(Math.max(...win) / 10);
          const at = new Date(midnight + SHIFT_HOURS.start * 3_600_000 + (ep.startMin + ep.riseMin) * 60_000);
          out.events.push({ v: p.code, type: peakC >= REAL_EVENT_C ? 'heat_event' : 'battery_warm', at, data: { peakC }, seeded: true });
        }
      }

      out.vanDaily.push({
        v: p.code, d: day, km: r1(km), kwhDriven: r2(kwhDriven), kwhCharged: r2(kwhCharged),
        kwhOffPeak: r2(kwhCharged * r.range(0.3, 0.5)), idlePct: r1(r.range(6, 14)),
        dropsTotal, dropsDone, dropsOnTime: Math.round(dropsDone * r.range(0.88, 0.98)), maxTempC,
        soh: sohAt(p, localMidnight(day).getTime(), todayMs), seeded: true,
      });
      const before = odo;
      odo += km;
      if (Math.floor(odo / TYRE_ROTATION_KM) > Math.floor(before / TYRE_ROTATION_KM)) {
        lastRotation = Math.floor(odo / TYRE_ROTATION_KM) * TYRE_ROTATION_KM;
        out.events.push({ v: p.code, type: 'tyre_rotation', at: new Date(localMidnight(day).getTime() + 19 * 3_600_000), data: { km: lastRotation }, seeded: true });
      }
    }

    // Scheduled services every 6 months back from the last one, inside the van's life.
    let lastServiceAt: Date | null = p.lastServiceAt >= p.inServiceSince ? p.lastServiceAt : null;
    let lastServiceKm: number | null = null;
    if (lastServiceAt) {
      for (let at = lastServiceAt.getTime(); at >= Math.max(p.inServiceSince.getTime(), localMidnight(periodStart).getTime()); at -= SERVICE_INTERVAL_DAYS * DAY_MS) {
        const km = Math.round(odoAtDay.get(localDay(new Date(at))) ?? 0);
        if (at === lastServiceAt.getTime()) lastServiceKm = km;
        out.events.push({ v: p.code, type: 'service', at: new Date(at), data: { km }, seeded: true });
      }
      if (lastServiceKm === null || lastServiceKm === 0) {
        lastServiceKm = Math.round(odoAtDay.get(localDay(lastServiceAt)) ?? odo);
      }
    } else {
      lastServiceAt = null;
    }

    // Monthly health: SoH at month end (today for the current month), cycles from energy charged.
    const capacity = factors.batteryCapacity.value;
    const rows = out.vanDaily.filter((x) => x.v === p.code);
    let monthKey = periodStart.slice(0, 7);
    while (monthKey <= todayKey.slice(0, 7)) {
      const [yy, mm] = monthKey.split('-').map(Number) as [number, number];
      const monthEnd = Math.min(Date.UTC(yy, mm, 1) - IST_OFFSET_MS, todayMs);
      if (monthEnd > p.inServiceSince.getTime()) {
        const preKwh = (odoAtDay.get(first) ?? 0) * p.kwhPerKmBase;
        const kwhToDate = preKwh + rows.filter((x) => x.d.slice(0, 7) <= monthKey).reduce((s, x) => s + x.kwhCharged, 0);
        out.health.push({ v: p.code, m: monthKey, soh: sohAt(p, monthEnd, todayMs), cycles: Math.round(kwhToDate / capacity), seeded: true });
      }
      monthKey = new Date(Date.UTC(yy, mm, 1)).toISOString().slice(0, 7);
    }

    out.vanUpdates.push({ code: p.code, odoKmAtSeed: r1(odo), service: { lastServiceAt, lastServiceKm, lastTyreRotationKm: lastRotation } });
  }

  // Fleet daily totals from the van rows (carbon: consumption-based, C5).
  const byDay = new Map<string, VanDailyRow[]>();
  for (const row of out.vanDaily) byDay.set(row.d, [...(byDay.get(row.d) ?? []), row]);
  const dieselPerKm = dieselKgPerKm();
  for (const [d, rows] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sum = (f: (x: VanDailyRow) => number) => rows.reduce((s, x) => s + f(x), 0);
    const km = sum((x) => x.km);
    const kwhDriven = sum((x) => x.kwhDriven);
    const dieselKg = km * dieselPerKm;
    const gridKg = gridKgForKwh(kwhDriven);
    out.fleetDaily.push({
      d, vans: rows.length, km: r1(km), kwhDriven: r2(kwhDriven), kwhCharged: r2(sum((x) => x.kwhCharged)),
      kwhOffPeak: r2(sum((x) => x.kwhOffPeak)), idlePct: r1(sum((x) => x.idlePct) / rows.length),
      dropsDone: sum((x) => x.dropsDone), dropsOnTime: sum((x) => x.dropsOnTime),
      dieselKg: r2(dieselKg), gridKg: r2(gridKg), netKg: r2(dieselKg - gridKg), seeded: true,
    });
  }
  return out;
}
