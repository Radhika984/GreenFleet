import { baseRate, intervalCost } from './tariff.js';

/**
 * Charging scheduler (EXT-CHS-03, data-api §7 "Scheduler"). A pure function over 15-minute
 * slots from now to the horizon (the next shift start, 08:00 local).
 *
 * Each van's state of charge is forecast slot by slot: a working van draws its measured
 * working power (kWh per working hour, from its own routes); a van that is charging draws
 * nothing and gains the charger's power × the simulator's charge efficiency, with the
 * simulator's taper above 90 %. The forecast must keep a working van at or above the planning
 * floor, and a van must reach the policy target before each of its shifts starts inside the
 * horizon, and by the horizon when it is off shift then ("reaching target % before the next
 * shift"; before, only the horizon counted, and a plan made after 20:00, whose
 * horizon is the 08:00 after next, left drivers low overnight to top up during the next shift).
 * A shift-start target that cannot be reached before the shift is waived, never made up by
 * charging during the shift; the floor still holds.
 *
 * - **Unmanaged:** a van plugs in as soon as it returns: when its forecast reaches the floor,
 *   at the end of its shift, or now if it is parked below target − 5 %, and charges at once
 *   to the target on the first free bay. Only the physical bays limit it.
 * - **Smart:** lowest peak, then cost. First the lowest depot load, in whole
 *   bays, under which every van still meets its constraints (no van short, and no shift-start target
 *   given up, that the policy's own limits would not leave short or give up); then, under that cap, the greedy below. Reason: cost first put
 *   every van into the solar window, so on a full day the smart peak was all 8 bays, as high as
 *   unmanaged, while the screen said "spread across the day".
 *   Greedy: repeatedly take the van whose forecast first breaks a constraint and give
 *   it one more 15-minute slot before that point: the cheapest slot (tariff), then one next to
 *   a slot it already has (one depot visit, not many), then the least-loaded slot (spreads the
 *   peak), then the latest (keeps the van working). A slot is allowed only while
 *   ≤ `maxBays` vans and Σ kW ≤ `maxKw` at the depot. Fixed sessions (urgent ones and those
 *   already charging) are placed first and never move.
 *   `preferSolar = false` drops the tariff from the choice (cost is still computed at the
 *   real tariff).
 *   Never worse than unmanaged: the unmanaged plan of the same inputs is itself a
 *   plan, so its timing is the smart plan when it is better in this strict order: (1) fewer vans short
 *   of a target or below the 10 % reserve, (2) then the lower peak, (3) then the lower net cost (only
 *   when the policy prefers the solar hours). It must stay within the policy's bay and kW limits. Reason: the search caps whole bays at full bay
 *   power while the peak is measured in kW, where a battery above 90 % tapers, so on equal bay counts
 *   unmanaged could read a kW lower (52 vs 51 kW, demo run 2), and it lets a van dip under the 20 %
 *   planning floor, which the search never does.
 *
 * Simulation assumptions: the drive to and from the depot is inside the slot (15-minute
 * granularity); the planning floor is 20 % (a delivery trip plus the way back with the 10 %
 * reserve; the operations rule still sends a van to charge whenever the next trip won't fit).
 */

export const SLOT_MS = 15 * 60_000;
const HOUR = 3_600_000;

/** Mirrors the simulator's battery (simulator/src/config.ts SIM; a test keeps them equal). */
export const CHARGE_MODEL = { efficiency: 0.9, taperFromPct: 90, taperMinFraction: 0.3 } as const;
/**
 * floorPct: planning floor; parkedSlackPct: unmanaged plugs a parked van in below target − 5 %;
 * shiftDriftPct: a van parked off shift within 2 points of the target has reached it and drifted:
 * the parked auxiliary load (simulator 0.05 kW) uses about 0.4 kWh (1.9 points of 21.3 kWh) in an
 * 8-hour night. Its shift-start target is what it has now, so it is not sent back for a separate
 * half-point visit (full-day test with the real operations module, 14 Dec 2026: every van that
 * drifted got a 45-minute visit in the last quarter hour, and the lowest-peak search raised the cap
 * to 8 bays for it). A van below target − 2 is still charged to the full target;
 * minVisitSlots: a new depot visit is at least 3 slots (45 min, assumption) so the smart plan
 * never sends a van in for a 15-minute top-up.
 */
export const SCHED = { floorPct: 20, parkedSlackPct: 5, minVisitSlots: 3, shiftDriftPct: 2, reservePct: 10 } as const;

/** Charger power drawn at this state of charge (the simulator's taper). */
export function chargerKwAt(soc: number, powerKw: number): number {
  const m = CHARGE_MODEL;
  const taper = soc <= m.taperFromPct ? 1 : 1 - ((1 - m.taperMinFraction) * (soc - m.taperFromPct)) / (100 - m.taperFromPct);
  return powerKw * Math.max(m.taperMinFraction, taper);
}

/**
 * Charges from `fromPct` for `ms` at `powerKw` (capped at `capPct`).
 * Returns the new SoC, the charger kWh and the time actually spent charging.
 */
export function chargeFor(fromPct: number, ms: number, capacityKwh: number, powerKw: number, capPct: number): { soc: number; kwh: number; usedMs: number } {
  let soc = fromPct;
  let kwh = 0;
  let used = 0;
  const step = 60_000;
  while (used < ms && soc < capPct - 1e-9) {
    const dt = Math.min(step, ms - used);
    const kw = chargerKwAt(soc, powerKw);
    const gainPct = ((kw * (dt / HOUR) * CHARGE_MODEL.efficiency) / capacityKwh) * 100;
    if (soc + gainPct >= capPct) {
      const frac = (capPct - soc) / gainPct;
      kwh += kw * (dt / HOUR) * frac;
      used += dt * frac;
      soc = capPct;
      break;
    }
    soc += gainPct;
    kwh += kw * (dt / HOUR);
    used += dt;
  }
  return { soc, kwh, usedMs: used };
}

/** Minutes to charge from `fromPct` to `toPct` at `powerKw`. */
export function chargeMinutes(fromPct: number, toPct: number, capacityKwh: number, powerKw: number): number {
  if (toPct <= fromPct) return 0;
  return chargeFor(fromPct, 48 * HOUR, capacityKwh, powerKw, toPct).usedMs / 60_000;
}

export interface SchedVan {
  code: string;
  capacityKwh: number;
  soc: number;
  /** Battery kW drawn while working (measured), 0 for a van without a driver. */
  workKw: number;
  /** Is the van working (on its delivery shift) at time t? */
  works: (t: number) => boolean;
  /** SoC the van must have at the horizon (off shift then), or null. */
  endTargetPct: number | null;
}

/** A session that does not move: already charging, or urgent (an incident's reroute). */
export interface FixedSession {
  code: string;
  start: number;
  end: number;
  powerKw: number;
  atDepot: boolean;
  toPct: number;
}

export interface SchedInput {
  now: number;
  horizonEnd: number;
  mode: 'smart' | 'unmanaged';
  rateAt: (t: number) => number;
  preferSolar: boolean;
  bayKw: number;
  /** Working depot bays. */
  bays: number;
  maxBays: number;
  maxKw: number;
  targetPct: number;
  floorPct?: number;
  vans: SchedVan[];
  fixed: FixedSession[];
}

export interface PlannedSession {
  code: string;
  start: number;
  end: number;
  kwh: number;
  offPeakKwh: number;
  costRs: number;
  fromPct: number;
  toPct: number;
}

export interface SchedResult {
  /** Slot boundaries: b[0] = now, b[i] = the quarter-hour grid, b[n] = horizon. */
  bounds: number[];
  sessions: PlannedSession[];
  /** Average depot kW per slot: planned sessions plus fixed depot sessions. */
  depotKw: number[];
  /** Vans the plan could not keep above the floor or bring to the target (capacity). */
  short: string[];
  /** Smart: the depot-load cap the plan was made under, in bays (lowest peak first). */
  capBays?: number;
  /** Smart: 'unmanaged' when the unmanaged plan's timing was better and is used (never worse than unmanaged). */
  timing?: 'search' | 'unmanaged';
  /** Depot bays in use per slot (planned and fixed depot sessions). */
  baysUsed: number[];
  /** Smart: shift-start targets the plan gave up on ("<van>@<epoch ms>"): no slot before that shift. */
  waived: string[];
  /** Forecast SoC of each van at every boundary, with the plan. */
  soc: Map<string, number[]>;
}

interface Track {
  van: SchedVan;
  charging: boolean[];
  /** Fixed session power per slot (0 when none) and its cap. */
  fixedKw: number[];
  fixedCap: number[];
  fixedDepot: boolean[];
  /** Unmanaged: slots the van waits at the depot for a bay (parked, not driving). */
  parked: boolean[];
  soc: number[];
  kwh: number[];
  /** Time actually spent charging in each slot (ms; less than the slot once the target is reached). */
  used: number[];
  dead: boolean;
  /** First slot after the van's fixed sessions: it is already handled until then. */
  freeFrom: number;
  /** Boundaries where one of its shifts starts, the target it needs there, and those waived. */
  shiftStarts: number[];
  shiftTarget: number;
  waived: Set<number>;
  /** The target at the horizon (null: none), with the same drift allowance as shiftTarget. */
  endTarget: number | null;
}

/** The shift-start target: the policy's, or what a parked off-shift van that drifted from it has now. */
function driftedTarget(v: SchedVan, input: SchedInput): number {
  const parkedOffShift = !v.works(input.now);
  return parkedOffShift && v.soc >= input.targetPct - SCHED.shiftDriftPct ? Math.min(input.targetPct, v.soc) : input.targetPct;
}

function boundsOf(now: number, end: number): number[] {
  const b = [now];
  for (let t = Math.floor(now / SLOT_MS) * SLOT_MS + SLOT_MS; t < end; t += SLOT_MS) b.push(t);
  b.push(Math.max(end, now));
  return b;
}

/** Forecast of one van (SoC at every boundary, charger kWh per slot). */
function simulate(tr: Track, b: number[], targetPct: number, bayKw: number): void {
  const v = tr.van;
  let soc = v.soc;
  tr.soc[0] = soc;
  for (let i = 0; i < b.length - 1; i++) {
    const dur = b[i + 1]! - b[i]!;
    let kwh = 0;
    let used = 0;
    if (tr.fixedKw[i]! > 0) {
      const r = chargeFor(soc, dur, v.capacityKwh, tr.fixedKw[i]!, tr.fixedCap[i]!);
      soc = r.soc;
      kwh = r.kwh;
      used = r.usedMs;
    } else if (tr.charging[i]) {
      const r = chargeFor(soc, dur, v.capacityKwh, bayKw, targetPct);
      soc = r.soc;
      kwh = r.kwh;
      used = r.usedMs;
    } else if (!tr.parked[i] && v.works((b[i]! + b[i + 1]!) / 2)) {
      soc -= ((v.workKw * (dur / HOUR)) / v.capacityKwh) * 100;
    }
    tr.kwh[i] = kwh;
    tr.used[i] = used;
    tr.soc[i + 1] = soc;
  }
}

/** First boundary index where the van breaks a constraint, or -1. */
function violation(tr: Track, floor: number): number {
  const n = tr.soc.length - 1;
  let first = -1;
  // Below the floor and not rising (driving, or parked below it).
  for (let k = Math.max(1, tr.freeFrom + 1); k <= n; k++) {
    if (tr.soc[k]! < floor - 1e-9 && tr.soc[k]! < tr.soc[k - 1]! + 1e-9) {
      first = k;
      break;
    }
  }
  // Below the target when a shift starts.
  for (const k of tr.shiftStarts) {
    if (first !== -1 && k >= first) break;
    if (k >= Math.max(1, tr.freeFrom + 1) && !tr.waived.has(k) && tr.soc[k]! < tr.shiftTarget - 0.5) {
      first = k;
      break;
    }
  }
  if (first !== -1) return first;
  const end = tr.endTarget;
  if (end !== null && tr.soc[n]! < end - 0.5) return n;
  return -1;
}

/** Boundaries where the van's shift starts (working in the slot after, not in the one before). */
function shiftStartsOf(van: SchedVan, b: number[]): number[] {
  const out: number[] = [];
  for (let k = 1; k < b.length - 1; k++) {
    if (van.works((b[k]! + b[k + 1]!) / 2) && !van.works((b[k - 1]! + b[k]!) / 2)) out.push(k);
  }
  return out;
}

export function planCharging(input: SchedInput): SchedResult {
  if (input.mode !== 'smart') return planOnce(input);
  const searched = lowestPeakPlan(input);
  const u = planOnce({ ...input, mode: 'unmanaged' });
  return preferUnmanaged(input, searched, u)
    ? { ...u, waived: [], capBays: Math.max(0, ...u.baysUsed), timing: 'unmanaged' }
    : { ...searched, timing: 'search' };
}

/** Highest depot load of a plan (kW, slot average). */
export function peakOf(r: SchedResult): number {
  return r.depotKw.reduce((m, kw) => Math.max(m, kw), 0);
}

/** Session cost less the energy left in the batteries at the horizon, at the base rate (the screen's saving). */
export function netCostOf(input: SchedInput, r: SchedResult): number {
  let rs = r.sessions.reduce((a, x) => a + x.costRs, 0);
  for (const v of input.vans) {
    const soc = r.soc.get(v.code);
    if (soc) rs -= (Math.max(0, soc[soc.length - 1]!) / 100) * v.capacityKwh / CHARGE_MODEL.efficiency * baseRate();
  }
  return rs;
}

/** Vans a plan leaves below the reserve, or short of a shift-start or horizon target ("<van>" once). */
export function hardShortOf(input: SchedInput, r: SchedResult): string[] {
  const out: string[] = [];
  const n = r.bounds.length - 1;
  for (const v of input.vans) {
    const soc = r.soc.get(v.code);
    if (!soc) continue;
    const target = driftedTarget(v, input);
    const starts = v.workKw > 0 ? shiftStartsOf(v, r.bounds) : [];
    const end = v.endTargetPct === null ? null : target < input.targetPct ? Math.min(v.endTargetPct, target) : v.endTargetPct;
    const low = soc.some((x, k) => k > 0 && x < SCHED.reservePct - 1e-9 && x < soc[k - 1]! + 1e-9);
    const missed = starts.some((k) => soc[k]! < target - 0.5) || (end !== null && soc[n]! < end - 0.5);
    if (low || missed) out.push(v.code);
  }
  return out;
}

const PEAK_EPS_KW = 1e-6;
const COST_EPS_RS = 1e-6;

/** The unmanaged plan of the same inputs is a better smart plan: lower peak, or the same peak for less. */
export function preferUnmanaged(input: SchedInput, smart: SchedResult, u: SchedResult): boolean {
  // Within the policy's limits (unmanaged uses every physical bay), or no more than the search already
  // uses in that slot (fixed sessions hold their bays in both plans). The owner's limits come before all.
  const bayCap = Math.min(input.bays, input.maxBays);
  if (u.baysUsed.some((k, i) => k > Math.max(bayCap, smart.baysUsed[i]!))) return false;
  if (u.depotKw.some((kw, i) => kw > Math.max(input.maxKw, smart.depotKw[i]!) + 1e-9)) return false;
  // 1. Fewer vans short of a target or under the reserve (a waived target counts).
  const sh = hardCountOf(input, smart);
  const uh = hardShortOf(input, u).length;
  if (uh !== sh) return uh < sh;
  // 2. Then the lower peak.
  const ps = peakOf(smart);
  const pu = peakOf(u);
  if (pu < ps - PEAK_EPS_KW) return true;
  if (pu > ps + PEAK_EPS_KW) return false;
  // 3. Then the lower net cost, only when the policy prefers the solar-hours tariff (otherwise the tariff does not steer).
  return input.preferSolar && netCostOf(input, u) < netCostOf(input, smart) - COST_EPS_RS;
}

/** Vans a plan leaves short of a target or under the reserve, a target the smart plan waived included. */
export function hardCountOf(input: SchedInput, r: SchedResult): number {
  return new Set([...hardShortOf(input, r), ...r.waived.map((w) => w.slice(0, w.lastIndexOf('@')))]).size;
}

/** Smart's own search: lowest peak first (bay-cap search), then cost; before the comparison with unmanaged. */
export function lowestPeakPlan(input: SchedInput): SchedResult {
  // Lowest peak first: the fewest bays' worth of depot load that leaves no van short beyond those
  // the policy's own limits leave short (binary search: more room is assumed never to make a van
  // shorter; the full-limit plan is the fallback when no smaller cap works).
  const full = planOnce(input);
  const maxBays = Math.max(0, Math.min(input.bays, input.maxBays, Math.floor((input.maxKw + 1e-9) / input.bayKw)));
  if (maxBays <= 1) return { ...full, capBays: maxBays };
  // A cap must not leave a van short, nor give up a shift-start target, that the full limit would
  // not (full-day test with the real operations module, 14 Dec 2026: with only the short list
  // compared, a cap too low to reach a van before 08:00 waived its target and was accepted, and the
  // van started its shift at 83 %).
  const shortOk = (r: SchedResult) => r.short.every((c) => full.short.includes(c)) && r.waived.every((w) => full.waived.includes(w));
  const capped = (k: number) => planOnce({ ...input, maxBays: Math.min(input.maxBays, k), maxKw: Math.min(input.maxKw, k * input.bayKw) });
  let lo = 1;
  let hi = maxBays;
  let best: SchedResult = full;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const r = capped(mid);
    if (shortOk(r)) {
      best = r;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return { ...best, capBays: hi };
}

function planOnce(input: SchedInput): SchedResult {
  const floor = input.floorPct ?? SCHED.floorPct;
  const b = boundsOf(input.now, input.horizonEnd);
  const n = b.length - 1;
  const bayLimit = Math.max(0, Math.min(input.bays, input.mode === 'smart' ? input.maxBays : input.bays));
  const kwLimit = input.mode === 'smart' ? input.maxKw : Infinity;

  const tracks = new Map<string, Track>();
  for (const v of input.vans) {
    tracks.set(v.code, {
      van: v, charging: new Array(n).fill(false), fixedKw: new Array(n).fill(0), fixedCap: new Array(n).fill(100),
      fixedDepot: new Array(n).fill(false), parked: new Array(n).fill(false), soc: new Array(n + 1).fill(v.soc), kwh: new Array(n).fill(0), used: new Array(n).fill(0), dead: false, freeFrom: 0,
      shiftStarts: v.workKw > 0 ? shiftStartsOf(v, b) : [], shiftTarget: driftedTarget(v, input), waived: new Set(),
      endTarget: v.endTargetPct === null ? null : driftedTarget(v, input) < input.targetPct ? Math.min(v.endTargetPct, driftedTarget(v, input)) : v.endTargetPct,
    });
  }
  // Fixed sessions occupy their slots (a bay and its power when at the depot).
  const count = new Array(n).fill(0);
  const load = new Array(n).fill(0);
  for (const f of input.fixed) {
    const tr = tracks.get(f.code);
    for (let i = 0; i < n; i++) {
      if (b[i + 1]! <= f.start || b[i]! >= f.end) continue;
      if (tr) {
        tr.freeFrom = Math.max(tr.freeFrom, i + 1);
        tr.fixedKw[i] = f.powerKw;
        tr.fixedCap[i] = f.toPct;
        tr.fixedDepot[i] = f.atDepot;
      }
      if (f.atDepot) {
        count[i]++;
        load[i] += f.powerKw;
      }
    }
  }
  for (const tr of tracks.values()) simulate(tr, b, input.targetPct, input.bayKw);

  const fits = (i: number) => count[i] + 1 <= bayLimit && load[i] + input.bayKw <= kwLimit + 1e-9;
  const take = (tr: Track, i: number) => {
    tr.charging[i] = true;
    count[i]++;
    load[i] += input.bayKw;
  };

  if (input.mode === 'unmanaged') {
    unmanaged(input, b, tracks, floor, fits, take);
  } else {
    smart(input, b, tracks, floor, fits, take, (i) => load[i]);
  }

  // Sessions = runs of planned slots; depot kW per slot from the forecast energy.
  const sessions: PlannedSession[] = [];
  const depotKw = new Array(n).fill(0);
  const short: string[] = [];
  const waived: string[] = [];
  for (const tr of tracks.values()) {
    simulate(tr, b, input.targetPct, input.bayKw);
    if (tr.dead || violation(tr, floor) !== -1) short.push(tr.van.code);
    for (const k of tr.waived) waived.push(`${tr.van.code}@${b[k]}`);
    let i = 0;
    while (i < n) {
      if (tr.fixedKw[i]! > 0 && tr.fixedDepot[i]) depotKw[i] += tr.kwh[i]! / ((b[i + 1]! - b[i]!) / HOUR);
      if (!tr.charging[i]) {
        i++;
        continue;
      }
      const s = i;
      let kwh = 0;
      let offPeakKwh = 0;
      let costRs = 0;
      let end = b[s]!;
      while (i < n && tr.charging[i]) {
        const dur = b[i + 1]! - b[i]!;
        const kw = tr.kwh[i]! / (dur / HOUR);
        depotKw[i] += kw;
        if (tr.kwh[i]! > 1e-9) {
          // Energy flows from the slot start until the cap is reached.
          const usedMs = Math.min(dur, tr.used[i]!);
          const c = intervalCost(b[i]!, b[i]! + usedMs, usedMs > 0 ? tr.kwh[i]! / (usedMs / HOUR) : 0);
          kwh += tr.kwh[i]!;
          offPeakKwh += c.offPeakKwh;
          costRs += c.costRs;
          end = b[i]! + usedMs;
        }
        i++;
      }
      if (kwh > 1e-6) {
        sessions.push({ code: tr.van.code, start: b[s]!, end, kwh, offPeakKwh, costRs, fromPct: tr.soc[s]!, toPct: tr.soc[i]! });
      } else {
        for (let k = s; k < i; k++) tr.charging[k] = false;
      }
    }
  }
  sessions.sort((x, y) => x.start - y.start || x.code.localeCompare(y.code));
  const baysUsed = new Array(n).fill(0);
  for (const tr of tracks.values()) for (let i = 0; i < n; i++) if (tr.charging[i] || (tr.fixedKw[i]! > 0 && tr.fixedDepot[i])) baysUsed[i]++;
  // Fixed depot sessions of vans the plan does not know still hold a bay.
  for (const f of input.fixed) if (f.atDepot && !tracks.has(f.code)) for (let i = 0; i < n; i++) if (b[i + 1]! > f.start && b[i]! < f.end) baysUsed[i]++;
  const soc = new Map([...tracks.values()].map((tr) => [tr.van.code, tr.soc.slice()]));
  return { bounds: b, sessions, depotKw, short, waived, soc, baysUsed };
}

function unmanaged(input: SchedInput, b: number[], tracks: Map<string, Track>, floor: number, fits: (i: number) => boolean, take: (tr: Track, i: number) => void): void {
  const n = b.length - 1;
  const waitingSince = new Map<string, number>();
  const chargingUntil = new Map<string, number>();
  const soc = new Map<string, number>();
  for (const tr of tracks.values()) soc.set(tr.van.code, tr.van.soc);
  /** Slots a charge to the target takes from boundary i. */
  const runFrom = (tr: Track, i: number): number => {
    let s = soc.get(tr.van.code)!;
    let k = i;
    while (k < n && s < input.targetPct - 1e-6) {
      s = chargeFor(s, b[k + 1]! - b[k]!, tr.van.capacityKwh, input.bayKw, input.targetPct).soc;
      k++;
    }
    return k - i;
  };
  for (let i = 0; i < n; i++) {
    const mid = (b[i]! + b[i + 1]!) / 2;
    // Who needs to plug in at this boundary?
    for (const tr of tracks.values()) {
      const c = tr.van.code;
      if (i < tr.freeFrom || i < (chargingUntil.get(c) ?? 0) || waitingSince.has(c)) continue;
      const s = soc.get(c)!;
      const working = tr.van.works(mid);
      const wasWorking = i > 0 && tr.van.works((b[i - 1]! + b[i]!) / 2);
      const offShiftLow = !working && s < input.targetPct - SCHED.parkedSlackPct && (i === 0 || wasWorking || tr.van.workKw === 0);
      if ((working && s <= floor) || offShiftLow) waitingSince.set(c, i);
    }
    // First come, first served: a van plugs in where a bay stays free until it reaches the target.
    for (const [c] of [...waitingSince.entries()].sort((x, y) => x[1] - y[1] || x[0].localeCompare(y[0]))) {
      const tr = tracks.get(c)!;
      const len = Math.max(1, runFrom(tr, i));
      let free = true;
      for (let k = i; k < i + len && k < n; k++) if (!fits(k)) free = false;
      if (!free) continue;
      waitingSince.delete(c);
      for (let k = i; k < i + len && k < n; k++) take(tr, k);
      chargingUntil.set(c, i + len);
    }
    for (const c of waitingSince.keys()) tracks.get(c)!.parked[i] = true;
    for (const tr of tracks.values()) simulateOne(tr, b, i, soc, input);
  }
}

/** One slot of the forecast for the unmanaged walk (waiting vans are parked: no drive). */
function simulateOne(tr: Track, b: number[], i: number, soc: Map<string, number>, input: SchedInput): void {
  const v = tr.van;
  const dur = b[i + 1]! - b[i]!;
  let s = soc.get(v.code)!;
  if (tr.fixedKw[i]! > 0) s = chargeFor(s, dur, v.capacityKwh, tr.fixedKw[i]!, tr.fixedCap[i]!).soc;
  else if (tr.charging[i]) s = chargeFor(s, dur, v.capacityKwh, input.bayKw, input.targetPct).soc;
  else if (!tr.parked[i] && v.works((b[i]! + b[i + 1]!) / 2)) s -= ((v.workKw * (dur / HOUR)) / v.capacityKwh) * 100;
  soc.set(v.code, s);
}

function smart(
  input: SchedInput, b: number[], tracks: Map<string, Track>, floor: number, fits: (i: number) => boolean, take: (tr: Track, i: number) => void, loadAt: (i: number) => number,
): void {
  const n = b.length - 1;
  const rates = Array.from({ length: n }, (_, i) => input.rateAt(b[i]!));
  const maxIter = tracks.size * n + 10;
  for (let iter = 0; iter < maxIter; iter++) {
    let pick: Track | null = null;
    let pickV = Infinity;
    for (const tr of tracks.values()) {
      if (tr.dead) continue;
      const v = violation(tr, floor);
      // Ties: for a floor, the emptiest van first; for a shift-start target, the van nearest to it first
      // (emptiest first spent the bays before 08:00 on vans that could not reach it,
      // and waived targets unmanaged reaches).
      const nearer = (p: Track) => (tr.shiftStarts.includes(v) ? tr.soc[v]! > p.soc[v]! : tr.soc[0]! < p.soc[0]!);
      if (v !== -1 && (v < pickV || (v === pickV && pick && nearer(pick)))) {
        pick = tr;
        pickV = v;
      }
    }
    if (!pick) return;
    const tr = pick;
    // A slot helps only if its energy reaches the violation: the forecast must stay below the
    // target from the slot to it (a later charge that hits the target would absorb the gain).
    const headroom = new Array<boolean>(n + 1).fill(false);
    let below = true;
    for (let k = Math.min(pickV, n); k >= 0; k--) {
      below = below && tr.soc[k]! < input.targetPct - 0.01;
      headroom[k] = below;
    }
    const ok = (j: number) => j >= tr.freeFrom && !tr.charging[j] && (j < pickV ? headroom[j]! : tr.soc[j]! < input.targetPct - 0.01) && fits(j);
    const isAdjacent = (j: number) => (j > 0 && tr.charging[j - 1]) || (j + 1 < n && tr.charging[j + 1]);
    /** Slots a pick at j takes: one next to an existing visit, else a whole minimum visit (or none). */
    const run = (j: number): number[] | null => {
      if (!ok(j)) return null;
      if (isAdjacent(j)) return [j];
      const out = [j];
      for (let k = j + 1; out.length < SCHED.minVisitSlots; k++) {
        if (k >= n || tr.charging[k] || !fits(k)) return null;
        out.push(k);
      }
      return out;
    };
    let best: number[] | null = null;
    let bestKey: number[] | null = null;
    for (let j = 0; j < pickV && j < n; j++) {
      const r = run(j);
      if (!r) continue;
      const cost = input.preferSolar ? r.reduce((a, k) => a + rates[k]!, 0) / r.length : 0;
      const key = [cost, isAdjacent(j) ? 0 : 1, Math.max(...r.map(loadAt)), -j];
      if (!bestKey || less(key, bestKey)) {
        best = r;
        bestKey = key;
      }
    }
    // A shift-start target with no room before the shift: waived (never charged during the shift).
    if (!best && tr.shiftStarts.includes(pickV) && tr.soc[pickV]! >= floor - 1e-9) {
      tr.waived.add(pickV);
      continue;
    }
    // Nothing before the violation (bays full): the earliest slot after it (the van waits).
    if (!best) for (let j = pickV; j < n; j++) { const r = run(j); if (r) { best = r; break; } }
    if (!best) {
      tr.dead = true;
      continue;
    }
    for (const k of best) take(tr, k);
    simulate(tr, b, input.targetPct, input.bayKw);
  }

}

function less(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]! - 1e-9) return true;
    if (a[i]! > b[i]! + 1e-9) return false;
  }
  return false;
}
