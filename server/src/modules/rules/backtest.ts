import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { Baselines, type HistoryBucket, type HistoryEvent, type ReplayMinute } from '../anomaly/baselines.js';
import { heatTarget } from '../anomaly/detector.js';
import { forecast } from '../anomaly/stats.js';
import { climateAirC, REAL_EVENT_C } from '../../seed/history.js';

/**
 * Alert-rule backtest (module ⑩; EXT-SET-02, data-api §7 "Backtest", A5, Q12).
 *
 * Replays the stored per-minute slim series (pack °C, kW, sag; seeded and live) through the
 * detector's own pieces: a fresh set of baselines learns minute by minute exactly as the bootstrap
 * does (Baselines.replay), and each minute is scored against the baseline as it stood before that
 * minute, as live: z of the load-adjusted excess over the same-mode fleet median (or all vans), the
 * first-order forecast over the last 5 minutes, and the guard. Learning skips the recorded heat,
 * warm and derate episodes (as the bootstrap does), so the rule's z never changes what is learnt:
 * one pass scores every sensitivity (2.5 / 3.0 / 3.5) at once.
 *
 * Window: the last 30 days are scored; the day before them only teaches the baselines (warm-up;
 * the seed stores 31 days, ). With less history, scoring starts 24 h after the
 * first minute and the days shown say so.
 *
 * Ground truth: labelled abnormal episodes (`episodeLabels`): the seed's
 * (the generator knows which episodes it made abnormal) and live injected demo faults. Minute
 * resolution, not 1 Hz: a minute counts as hot when its mean meets the condition.
 * - alert: a battery-heat detection episode (z ≥ the rule's z, or the forecast crosses the target
 *   within the window); hot minutes on a van within 30 min of each other are one alert;
 * - correct: the alert overlaps a labelled episode on that van; false: it overlaps none;
 * - real event: a labelled episode whose pack reached ≥ 46 °C (REAL_EVENT_C); caught when an
 *   overlapping alert opened before the pack's last minute at ≥ 46 °C; margin = the alert's
 *   target (50 °C in December) − the pack temperature when it opened;
 * - early warning: a labelled episode that stayed below 46 °C; warned when an alert overlaps it;
 * - "High pack temperature" (guard reached with z below the rule's z, no forecast): counted apart.
 *
 * The air for the hot-day guard and target is the fleet air per minute (airMin); minutes without
 * it use the fixed 45 / 50 °C, as live does without an ambient reading.
 *
 * Hot-day scenario: the same minutes shifted so the median driving pack is
 * about 40 °C, the air shifted by the same amount (the seed's climate air where none is stored).
 * A uniform shift leaves every excess and z unchanged, so what it tests is the forecast target and
 * the guard (max(50, air + 17), max(45, air + 14)); real events come from the unshifted packs.
 */

export const BACKTEST_DAYS = 30;
export const SENSITIVITIES = [2.5, 3.0, 3.5] as const;
export type Sensitivity = (typeof SENSITIVITIES)[number];
const MERGE_MS = 30 * 60_000;
/** Learning-only time before the scored window (the replay starts from empty baselines). */
export const WARMUP_MS = 24 * 3_600_000;
/** A real event caught with less margin than this reads "caught only x °C before …" (assumption). */
export const LATE_MARGIN_C = 3;
export const HOT_DAY_PACK_C = 40;

export interface BacktestParams {
  limitC: number;
  windowMin: number;
  guardC: number;
  guardAirC: number;
  limitAirC: number;
}

export interface BacktestResult {
  z: Sensitivity;
  days: number;
  alerts: number;
  /** Alerts that overlap no labelled episode. */
  falseAlarms: number;
  /** Labelled episodes whose pack reached ≥ 46 °C. */
  realEvents: number;
  caught: number;
  missed: number;
  /** Smallest margin over the caught events, °C (null when none was caught). */
  minMarginC: number | null;
  /** Caught events with a margin below LATE_MARGIN_C. */
  late: number;
  /** Labelled episodes that stayed below 46 °C, and how many of them an alert overlapped. */
  earlyWarnings: number;
  warned: number;
  /** Alerts raised by the forecast alone (z below the rule's z). */
  forecastAlerts: number;
  /** "High pack temperature" alarms (guard reached, z below the rule's z, no forecast). */
  guardOnly: number;
  text: string;
}

export interface HotDayResult {
  shiftC: number;
  medianDrivePackC: number;
  falseAlarms: number;
  forecastFalseAlarms: number;
  zFalseAlarms: number;
  guardOnly: number;
  realEvents: number;
  caught: number;
  text: string;
}

/** A labelled abnormal episode; `to` null = still open (an injected fault not yet cleared). */
export interface EpisodeLabelIn {
  v: string;
  from: number;
  to: number | null;
  kind: string;
}

interface VanRun {
  temps: { t: number; c: number }[];
  lastHot: Record<Sensitivity, number>;
  lastGuard: Record<Sensitivity, number>;
}

export interface Alert {
  v: string;
  at: number;
  /** Last hot minute of the episode (hot minutes within 30 min of each other are one alert). */
  lastAt: number;
  tp: number;
  targetC: number;
  trigger: 'z' | 'forecast';
}

export interface LabelRun {
  v: string;
  from: number;
  to: number;
  scored: boolean;
  /** First and last minute with the (unshifted) pack ≥ 46 °C; null when it never got there. */
  hotFirst: number | null;
  hotLast: number | null;
}

/** Data for one replay: minute buckets sorted by hour (cursor or array), recorded episodes, labels, fleet air. */
export interface BacktestData {
  buckets: () => AsyncIterable<HistoryBucket> | Iterable<HistoryBucket>;
  events: readonly HistoryEvent[];
  labels: readonly EpisodeLabelIn[];
  /** Fleet air °C at a minute start, or null. */
  airAt: (start: number) => number | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const word = (n: number) => (['no', 'one', 'two', 'three', 'four', 'five'][n] ?? String(n));

/** The info-box sentence, from the computed numbers, in the design's pattern (20, 21). */
export function backtestText(r: Pick<BacktestResult, 'alerts' | 'falseAlarms' | 'realEvents' | 'missed' | 'late' | 'minMarginC'>, limitC: number): string {
  if (r.alerts === 0) return r.realEvents > 0 ? `No alerts, but ${word(r.missed)} real heat event${r.missed === 1 ? '' : 's'} missed.` : 'No alerts and no real heat events.';
  const head = `${plural(r.alerts, 'alert')}, ${r.falseAlarms === 0 ? 'no false alarms' : r.falseAlarms === 1 ? '1 false alarm' : `${r.falseAlarms} of them false alarms`}`;
  if (r.falseAlarms * 2 > r.alerts) return `${head}. Drivers would learn to ignore it.`;
  if (r.missed > 0) return `${head}, but ${word(r.missed)} real heat event${r.missed === 1 ? '' : 's'} missed.`;
  if (r.late > 0 && r.minMarginC !== null) return `${head}, but ${word(r.late)} heat event${r.late === 1 ? '' : 's'} caught only ${r.minMarginC.toFixed(1)}°C before ${limitC}°C.`;
  if (r.realEvents > 0 && r.minMarginC !== null) return `${head}. Every real heat event caught at least ${Math.floor(r.minMarginC)}°C before ${limitC}°C.`;
  return `${head}. No real heat events in this period.`;
}

/**
 * One replay. `shiftC` adds a uniform offset to every pack temperature and to the air (hot day);
 * real events always come from the unshifted temperatures.
 */
async function replay(data: BacktestData, p: BacktestParams, log: Logger, clock: Clock, shiftC = 0) {
  const now = clock.now().getTime();
  const b = new Baselines(log, clock);
  const vans = new Map<string, VanRun>();
  const alerts: Record<Sensitivity, Alert[]> = { 2.5: [], 3: [], 3.5: [] };
  const guard: Record<Sensitivity, number> = { 2.5: 0, 3: 0, 3.5: 0 };
  const labels = new Map<string, LabelRun[]>();
  const all: LabelRun[] = [];
  const windowMs = p.windowMin * 60_000;
  let scoredFrom: number | null = null;
  const observe = (m: ReplayMinute) => {
    if (scoredFrom === null) {
      scoredFrom = Math.max(now - BACKTEST_DAYS * 86_400_000, m.start + WARMUP_MS);
      for (const l of data.labels) {
        const run: LabelRun = { v: l.v, from: l.from, to: l.to ?? now, scored: l.from >= scoredFrom && l.from <= now, hotFirst: null, hotLast: null };
        all.push(run);
        labels.set(l.v, [...(labels.get(l.v) ?? []), run]);
      }
    }
    const scored = m.start >= scoredFrom;
    let r = vans.get(m.v);
    if (!r) {
      r = { temps: [], lastHot: { 2.5: -Infinity, 3: -Infinity, 3.5: -Infinity }, lastGuard: { 2.5: -Infinity, 3: -Infinity, 3.5: -Infinity } };
      vans.set(m.v, r);
    }
    if (m.tp - shiftC >= REAL_EVENT_C) {
      for (const l of labels.get(m.v) ?? []) {
        if (m.start < l.from || m.start > l.to) continue;
        l.hotFirst ??= m.start;
        l.hotLast = m.start;
      }
    }
    // A gap in the minutes (end of a shift) restarts the forecast's history.
    const prev = r.temps[r.temps.length - 1];
    if (prev && m.start - prev.t > 5 * 60_000) r.temps = [];
    r.temps.push({ t: m.start, c: m.tp });
    while (r.temps.length > 0 && r.temps[0]!.t < m.start - 6 * 60_000) r.temps.shift();

    const xs = b.excessStat(m.v, m.tMode);
    const loadAdj = xs && m.loadDiff ? xs.beta.drive.beta * m.loadDiff.d + xs.beta.charge.beta * m.loadDiff.c : 0;
    const z = xs ? xs.stat.z(m.tp - m.medianC - loadAdj, 'packExcess') : null;
    const air = data.airAt(m.start);
    const airC = air === null ? null : air + shiftC;
    const targetC = heatTarget(p.limitC, airC, p.limitAirC);
    const guardC = heatTarget(p.guardC, airC, p.guardAirC);
    const fc = forecast(r.temps, targetC);
    const cross = fc.crossAt !== null && fc.crossAt - m.start <= windowMs;
    for (const s of SENSITIVITIES) {
      const zHot = z !== null && z >= s;
      if (zHot || cross) {
        if (scored && m.start - r.lastHot[s] <= MERGE_MS) {
          const open = alerts[s].findLast((a) => a.v === m.v);
          if (open) open.lastAt = m.start;
        }
        if (scored && m.start - r.lastHot[s] > MERGE_MS) {
          alerts[s].push({ v: m.v, at: m.start, lastAt: m.start, tp: m.tp, targetC, trigger: zHot ? 'z' : 'forecast' });
        }
        r.lastHot[s] = m.start;
      } else if (m.tp >= guardC) {
        if (scored && m.start - r.lastGuard[s] > MERGE_MS && m.start - r.lastHot[s] > MERGE_MS) guard[s]++;
        r.lastGuard[s] = m.start;
      }
    }
  };
  await b.replay(data.buckets(), data.events, observe);
  return { alerts, guard, labels: all, scoredFrom: scoredFrom as number | null };
}

export function score(z: Sensitivity, alerts: Alert[], labels: LabelRun[]) {
  const overlaps = (a: Alert, l: LabelRun) => l.v === a.v && a.at <= l.to && a.lastAt >= l.from;
  const falseAlarms = alerts.filter((a) => !labels.some((l) => overlaps(a, l)));
  const scored = labels.filter((l) => l.scored);
  const real = scored.filter((l) => l.hotLast !== null);
  const early = scored.filter((l) => l.hotLast === null);
  let caught = 0;
  let late = 0;
  let minMarginC: number | null = null;
  for (const l of real) {
    // Caught: an overlapping alert opened before the pack's last minute at ≥ 46 °C.
    const first = alerts.find((a) => overlaps(a, l) && a.at <= l.hotLast!);
    if (!first) continue;
    caught++;
    const margin = Math.round((first.targetC - first.tp) * 10) / 10;
    if (margin < LATE_MARGIN_C) late++;
    minMarginC = minMarginC === null ? margin : Math.min(minMarginC, margin);
  }
  const warned = early.filter((l) => alerts.some((a) => overlaps(a, l))).length;
  return { z, falseAlarms, realEvents: real.length, caught, late, minMarginC, missed: real.length - caught, earlyWarnings: early.length, warned };
}

export async function runBacktest(data: BacktestData, p: BacktestParams, d: { log: Logger; clock: Clock }): Promise<BacktestResult[]> {
  const now = d.clock.now().getTime();
  const { alerts, guard, labels, scoredFrom } = await replay(data, p, d.log, d.clock);
  // Days scored: from the end of the warm-up to now ("Replayed on the last n days", A5).
  const days = scoredFrom === null ? 0 : Math.min(BACKTEST_DAYS, Math.max(0, Math.round((now - scoredFrom) / 86_400_000)));
  return SENSITIVITIES.map((z) => {
    const s = score(z, alerts[z], labels);
    const r = {
      z, days, alerts: alerts[z].length, falseAlarms: s.falseAlarms.length, realEvents: s.realEvents, caught: s.caught, missed: s.missed,
      minMarginC: s.minMarginC, late: s.late, earlyWarnings: s.earlyWarnings, warned: s.warned,
      forecastAlerts: alerts[z].filter((a) => a.trigger === 'forecast').length, guardOnly: guard[z],
    };
    return { ...r, text: backtestText(r, p.limitC) };
  });
}

/** Median pack °C of the driving minutes (kW ≥ 1) in the data. */
async function medianDrivePack(data: BacktestData): Promise<number | null> {
  const xs: number[] = [];
  for await (const b of data.buckets()) {
    if (!b.slim) continue;
    for (let i = 0; i < 60; i++) {
      const t = b.slim.t[i];
      const kw = b.slim.kw[i];
      if (t !== null && t !== undefined && kw !== null && kw !== undefined && kw >= 10) xs.push(t / 10);
    }
  }
  if (xs.length === 0) return null;
  xs.sort((a, c) => a - c);
  return xs[xs.length >> 1]!;
}

/** The hot-day scenario, every sensitivity from one replay. */
export async function runHotDay(data: BacktestData, p: BacktestParams, d: { log: Logger; clock: Clock }): Promise<Map<Sensitivity, HotDayResult> | null> {
  const med = await medianDrivePack(data);
  if (med === null) return null;
  const shiftC = Math.round((HOT_DAY_PACK_C - med) * 10) / 10;
  const shifted: BacktestData = {
    ...data,
    // Stored air where there is some, else the seed's climate air for that hour (assumption).
    airAt: (start) => {
      const a = data.airAt(start);
      if (a !== null) return a;
      const local = new Date(start + 5.5 * 3_600_000);
      return climateAirC(local.getUTCMonth(), local.getUTCHours() + local.getUTCMinutes() / 60);
    },
    buckets: async function* () {
      for await (const b of data.buckets()) {
        if (!b.slim) continue;
        yield { ...b, slim: { ...b.slim, t: b.slim.t.map((x) => (x === null || x === undefined ? x : x + Math.round(shiftC * 10))) } } as HistoryBucket;
      }
    },
  };
  const { alerts, guard, labels } = await replay(shifted, p, d.log, d.clock, shiftC);
  const out = new Map<Sensitivity, HotDayResult>();
  for (const z of SENSITIVITIES) {
    const s = score(z, alerts[z], labels);
    const falseF = s.falseAlarms.filter((a) => a.trigger === 'forecast').length;
    const falseZ = s.falseAlarms.length - falseF;
    const text =
      `Hot day (packs about ${HOT_DAY_PACK_C}°C, air +${shiftC.toFixed(1)}°C): ${plural(s.falseAlarms.length, 'false alarm')}` +
      ` (${falseF} from the forecast, ${falseZ} from z), ${plural(guard[z], 'High pack temperature warning')}; ${s.caught} of ${s.realEvents} real heat events caught.`;
    out.set(z, {
      shiftC, medianDrivePackC: med, falseAlarms: s.falseAlarms.length, forecastFalseAlarms: falseF, zFalseAlarms: falseZ, guardOnly: guard[z],
      realEvents: s.realEvents, caught: s.caught, text,
    });
  }
  return out;
}
