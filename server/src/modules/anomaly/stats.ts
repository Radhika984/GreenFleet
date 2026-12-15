/**
 * Anomaly statistics (docs/data-api.md §7, EXT-ANM-01/02).
 *
 * Baseline: exponentially weighted mean and variance of per-minute values, half-life 3 days
 * of minutes (4,320 samples). Until a statistic has seen that many samples it behaves as a
 * running average (weight 1/(n+1)), so a new van does not anchor on its first minute.
 */

export const HALF_LIFE_SAMPLES = 3 * 24 * 60;
const ALPHA = 1 - 2 ** (-1 / HALF_LIFE_SAMPLES);

export type Mode = 'drive' | 'charge' | 'idle';
export const MODES: readonly Mode[] = ['drive', 'charge', 'idle'];

/**
 * The three monitored signals (EXT-ANM-01), normalised so driving style is not an anomaly:
 * - packExcess: pack temperature minus the fleet median pack temperature at that moment,
 *   in the same mode, °C. All vans share the same air, so this removes
 *   the effect of weather and time of day; the absolute 45 °C guard and the 50 °C forecast
 *   cover a problem that affects the whole fleet;
 * - discharge: discharge rate per km, kWh/km, while driving at ≥ 10 km/h;
 * - sagPerKw: voltage sag per kW of load, V/kW, at ≥ 2 kW (tracks internal resistance).
 */
export type Metric = 'packExcess' | 'discharge' | 'sagPerKw';
export const METRICS: readonly Metric[] = ['packExcess', 'discharge', 'sagPerKw'];

export const DISCHARGE_MIN_KPH = 10;
export const SAG_MIN_KW = 2;

/** Discharge per km, or null when the van is not driving fast enough for it to mean anything. */
export function dischargeOf(kw: number, spdKph: number): number | null {
  return spdKph >= DISCHARGE_MIN_KPH && kw > 0 ? kw / spdKph : null;
}

/** Voltage sag per kW of load, or null at low load or without an OCV fit. */
export function sagPerKwOf(sagV: number | null, kw: number): number | null {
  return sagV !== null && kw >= SAG_MIN_KW ? sagV / kw : null;
}

/** A z is only computed once a baseline has this many minutes (data-api §7). */
export const MIN_BASELINE_N = 120;

/**
 * Lowest standard deviation used for z (assumption): stops a very steady signal from turning
 * a tiny change into a huge z. 0.5 °C, 0.01 kWh/km, 0.05 V/kW.
 */
export const SD_FLOOR: Readonly<Record<Metric, number>> = { packExcess: 0.5, discharge: 0.01, sagPerKw: 0.05 };

/** Fewer vans than this in a mode → the median of all reporting vans is used. */
export const MIN_MODE_VANS = 5;
/**
 * Join hysteresis (module ⑩ investigation, 14 Dec 2026; proposed): a mode group becomes the
 * comparison group only after it has held at least 5 vans for the pack's thermal time constant;
 * below 5 the comparison is all reporting vans at once, as before. Reason: when the 5th van joins,
 * the reference switches from all vans to the group in one second (median temperature and median
 * loads together), and the vans that have just joined are still warm from driving (sweep, seed 1,
 * 8 °C: 2 false alarms at 13:07 as the charge group reached 5).
 */
export const MODE_GROUP_SETTLE_MS = 8 * 60_000;

/** Tracks, per mode, since when the mode group has held at least 5 vans. */
export class ModeGroupSettle {
  private since: Record<Mode, number | null> = { drive: null, charge: null, idle: null };
  private startAt: number | null = null;
  /** Call once per instant with the vans' modes; returns, per mode, whether its group is settled. */
  update(modes: readonly Mode[], now: number): Record<Mode, boolean> {
    const out = {} as Record<Mode, boolean>;
    if (modes.length > 0) this.startAt ??= now;
    // A group that forms while watching starts (a restart: the vans' first messages arrive over
    // the first seconds) had no other reference before it: it is taken as settled.
    const starting = this.startAt !== null && now - this.startAt < MODE_GROUP_SETTLE_MS;
    for (const m of ['drive', 'charge', 'idle'] as const) {
      const n = modes.filter((x) => x === m).length;
      if (n < MIN_MODE_VANS) this.since[m] = null;
      else this.since[m] ??= starting ? now - MODE_GROUP_SETTLE_MS : now;
      out[m] = this.since[m] !== null && now - this.since[m]! >= MODE_GROUP_SETTLE_MS;
    }
    return out;
  }
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Fleet median pack temperature for a mode: over the vans in that mode, or over all of them
 * when fewer than MIN_MODE_VANS are in it. With load averages on every van, also the group's
 * medians of the driving and charging load (fix D).
 */
export function fleetMedian(
  vans: readonly { tp: number; mode: Mode; ld?: number; lc?: number }[],
  mode: Mode,
  /** False while a mode group that has just reached 5 vans is not yet settled (join hysteresis). */
  modeReady = true,
): { medianC: number; medianLoad: Load | null; n: number; scope: 'mode' | 'all' } | null {
  const same = vans.filter((x) => x.mode === mode);
  const group = same.length >= MIN_MODE_VANS && modeReady ? same : vans;
  if (group.length === 0) return null;
  const all = group.every((x) => x.ld !== undefined && x.lc !== undefined);
  return {
    medianC: median(group.map((x) => x.tp))!,
    medianLoad: all ? { d: median(group.map((x) => x.ld!))!, c: median(group.map((x) => x.lc!))! } : null,
    n: group.length,
    scope: group === same ? 'mode' : 'all',
  };
}

/** A load split into its driving part (kW out of the pack) and its charging part (kW in). */
export interface Load {
  d: number;
  c: number;
}
export type LoadPart = 'drive' | 'charge';
export const LOAD_PARTS: readonly LoadPart[] = ['drive', 'charge'];

/** Driving and charging parts of a signed kW (+ discharge, − charge). */
export function loadParts(kw: number): Load {
  return { d: Math.max(0, kw), c: Math.max(0, -kw) };
}

/**
 * Load adjustment (two loads since 12 Dec, fix D). A van working harder
 * than its comparison group runs a warmer pack, which is normal (M3 run 8: EV-22 at 55 km/h,
 * 5.5 kW against a median 2.5 kW, was 3.4 °C above the median and raised a false alarm). The
 * z is taken on
 *   excess − β_drive · ΔL_drive − β_charge · ΔL_charge,
 * ΔL = the van's 8-min average of the driving (or charging) kW − the group's median of it, with
 * the thermal mode's time constant and group (the mode itself uses the signed average). Two
 * loads, because a kW of charging heats the pack less than a kW of driving: with one β per
 * mode on |kW|, a van leaving a 15 kW hub (still in the charge group) or plugging in with a
 * pack warm from driving was adjusted by the charging β for heat that came from driving
 * (sweep, 12 Dec 2026: 17 of 18 false alarms). β_drive and β_charge (°C per kW) are a joint
 * least-squares fit of the per-minute excess on both load differences, learnt only from minutes
 * with no heat or warm episode, no BMS derate and every module < 50 °C, so fault heat cannot
 * leak into them.
 */
export const BETA_MIN = 0;
export const BETA_MAX = 2;
/**
 * Each β is used when the fit has at least 240 minutes and that β is precise: standard error
 * ≤ 0.1 °C/kW (it replaced a fixed 0.5 kW minimum load spread, which threw
 * away a well-determined fleet fit of 8,000+ minutes with a 0.40 kW spread). SE_k = √(residual
 * variance · (C⁻¹)_kk ÷ n_ind), C the load covariance matrix, n_ind the independent minutes:
 * the exponentially weighted sample size, min(n, (2 − α)/α), divided by 16, because the loads
 * are averaged over 8 minutes and neighbouring minutes are not independent (one per 2τ).
 */
export const BETA_MIN_N = 240;
export const BETA_MAX_SE = 0.1;
export const BETA_AUTOCORR_MIN = 16;
export type FitReason = 'ok' | 'few' | 'imprecise';
const SPREAD_EPS = 1e-6; // kW²: a load that never varies has no β

export interface PartFit {
  beta: number | null;
  rawBeta: number | null;
  se: number | null;
  sdKw: number;
  reason: FitReason;
}
export interface LoadFitResult {
  drive: PartFit;
  charge: PartFit;
  r2: number | null;
  n: number;
}

export class LoadFit {
  constructor(
    public md = 0, // EW means: driving load diff, charging load diff, excess
    public mc = 0,
    public my = 0,
    public cdd = 0, // EW (co)variances about the means
    public cdc = 0,
    public ccc = 0,
    public cdy = 0,
    public ccy = 0,
    public cyy = 0,
    public n = 0,
  ) {}

  add(x: Load, y: number): void {
    const a = Math.max(ALPHA, 1 / (this.n + 1));
    const dd = x.d - this.md;
    const dc = x.c - this.mc;
    const dy = y - this.my;
    this.md += a * dd;
    this.mc += a * dc;
    this.my += a * dy;
    // Exponentially weighted (co)variances, the same update as EwStat.
    const upd = (c: number, p: number) => (this.n === 0 ? 0 : (1 - a) * (c + a * p));
    this.cdd = upd(this.cdd, dd * dd);
    this.cdc = upd(this.cdc, dd * dc);
    this.ccc = upd(this.ccc, dc * dc);
    this.cdy = upd(this.cdy, dd * dy);
    this.ccy = upd(this.ccy, dc * dy);
    this.cyy = upd(this.cyy, dy * dy);
    this.n++;
  }

  /**
   * Joint least squares of the excess on both load differences. A load that never varied in
   * these minutes (e.g. charging, for a van that never charges in this mode) gets no β and the
   * other is fitted alone. Each β gets its own standard error and reason.
   */
  fit(): LoadFitResult {
    const part = (sd: number, reason: FitReason, beta: number | null = null, se: number | null = null): PartFit => ({
      beta: reason === 'ok' ? beta : null, rawBeta: beta, se, sdKw: sd, reason,
    });
    const sdD = Math.sqrt(Math.max(0, this.cdd));
    const sdC = Math.sqrt(Math.max(0, this.ccc));
    if (this.n < BETA_MIN_N) return { drive: part(sdD, 'few'), charge: part(sdC, 'few'), r2: null, n: this.n };
    const nInd = Math.min(this.n, (2 - ALPHA) / ALPHA) / BETA_AUTOCORR_MIN;
    const judge = (sd: number, beta: number, se: number) => part(sd, se > BETA_MAX_SE ? 'imprecise' : 'ok', beta, se);
    const hasD = this.cdd > SPREAD_EPS;
    const hasC = this.ccc > SPREAD_EPS;
    const det = this.cdd * this.ccc - this.cdc * this.cdc;
    if (hasD && hasC && det > SPREAD_EPS * Math.max(this.cdd, this.ccc)) {
      const bd = (this.ccc * this.cdy - this.cdc * this.ccy) / det;
      const bc = (this.cdd * this.ccy - this.cdc * this.cdy) / det;
      const resVar = Math.max(0, this.cyy - bd * this.cdy - bc * this.ccy);
      const r2 = this.cyy > 0 ? 1 - resVar / this.cyy : null;
      return {
        drive: judge(sdD, bd, Math.sqrt((resVar * (this.ccc / det)) / nInd)),
        charge: judge(sdC, bc, Math.sqrt((resVar * (this.cdd / det)) / nInd)),
        r2, n: this.n,
      };
    }
    // One load (or neither) varied: fit the other alone.
    const one = (cxx: number, cxy: number, sd: number) => {
      const b = cxy / cxx;
      const resVar = Math.max(0, this.cyy - b * cxy);
      return { p: judge(sd, b, Math.sqrt(resVar / (nInd * cxx))), r2: this.cyy > 0 ? 1 - resVar / this.cyy : null };
    };
    if (hasD && (!hasC || this.cdd >= this.ccc)) {
      const f = one(this.cdd, this.cdy, sdD);
      return { drive: f.p, charge: part(sdC, 'imprecise'), r2: f.r2, n: this.n };
    }
    if (hasC) {
      const f = one(this.ccc, this.ccy, sdC);
      return { drive: part(sdD, 'imprecise'), charge: f.p, r2: f.r2, n: this.n };
    }
    return { drive: part(sdD, 'imprecise'), charge: part(sdC, 'imprecise'), r2: null, n: this.n };
  }

  toJSON() {
    return { md: this.md, mc: this.mc, my: this.my, cdd: this.cdd, cdc: this.cdc, ccc: this.ccc, cdy: this.cdy, ccy: this.ccy, cyy: this.cyy, n: this.n };
  }

  static from(o: Partial<ReturnType<LoadFit['toJSON']>> | null | undefined): LoadFit {
    // A saved one-load fit (before fix D) has no `md`: start afresh (migration 007 also clears them).
    if (!o || o.md === undefined) return new LoadFit();
    return new LoadFit(o.md, o.mc ?? 0, o.my ?? 0, o.cdd ?? 0, o.cdc ?? 0, o.ccc ?? 0, o.cdy ?? 0, o.ccy ?? 0, o.cyy ?? 0, o.n ?? 0);
  }
}

/** β usable as it is: enough data, precise and inside 0–2 °C/kW. */
export function betaUsable(f: PartFit): boolean {
  return f.beta !== null && f.beta >= BETA_MIN && f.beta <= BETA_MAX;
}

/**
 * Thermal mode (M3): pack temperature has memory, so the van's mode for comparing pack
 * temperatures comes from its load averaged over the pack's thermal time constant (8 min,
 * as the simulator and the seeded history), not from this second's load. A van that has just
 * stopped at a drop is still thermally "driving" until its pack has had time to cool.
 */
export const THERMAL_TAU_S = 480;

/** Exponentially weighted kW over the thermal time constant; first sample starts it. */
export function ewKwStep(prev: number | null, kw: number, dtS: number): number {
  return prev === null ? kw : prev + (kw - prev) * (1 - Math.exp(-dtS / THERMAL_TAU_S));
}

/**
 * Thermal mode (refined 12 Dec): idle only when the 8-min average of |kW|
 * is below 1 kW; otherwise the sign of the 8-min signed average picks charge or drive. A van
 * between driving and charging is compared with driving or charging vans, never with parked
 * ones: with the signed average alone it passed through 0 kW and was grouped with cold parked
 * vans (sweep, 12 Dec 2026: 1,292 of 2,029 false alarms).
 */
export const THERMAL_IDLE_KW = 1;
export function thermalModeOf(ewKw: number, ewAbsKw: number): Mode {
  if (ewAbsKw < THERMAL_IDLE_KW) return 'idle';
  return ewKw < 0 ? 'charge' : 'drive';
}

/** Operating mode of a sample or a minute: charging, driving, or standing. */
export function modeOf(kw: number, spdKph: number): Mode {
  if (kw < -0.5) return 'charge';
  if (spdKph > 2 || kw >= 1) return 'drive';
  return 'idle';
}

export class EwStat {
  constructor(
    public mean = 0,
    public variance = 0,
    public n = 0,
  ) {}

  add(x: number): void {
    const a = Math.max(ALPHA, 1 / (this.n + 1));
    const d = x - this.mean;
    const inc = a * d;
    this.mean += inc;
    this.variance = this.n === 0 ? 0 : (1 - a) * (this.variance + d * inc);
    this.n++;
  }

  sd(metric: Metric): number {
    return Math.max(Math.sqrt(this.variance), SD_FLOOR[metric]);
  }

  z(x: number, metric: Metric): number {
    return (x - this.mean) / this.sd(metric);
  }

  toJSON() {
    return { mean: this.mean, variance: this.variance, n: this.n };
  }

  static from(o: { mean?: number; variance?: number; n?: number } | null | undefined): EwStat {
    return new EwStat(o?.mean ?? 0, o?.variance ?? 0, o?.n ?? 0);
  }
}

/**
 * Forecast (EXT-ANM-02; first-order since 12 Dec 2026, owner-approved): least-squares slope of
 * pack temperature over the last 5 minutes (the trend shown), and a first-order approach to a
 * steady state with the pack's thermal time constant τ (8 min): T(t) = T∞ − A·e^(−t/τ),
 * fitted by least squares of T on u = e^(−(t − now)/τ) over the same 5 minutes (intercept
 * T∞; exact for a settling pack, where a plain slope lags and overstates T∞). The limit is
 * crossed only if T∞ is above it, at t = τ·ln((T∞ − T) / (T∞ − limit)), T the latest reading. Reason: a straight line ignored that a pack settles; on a
 * 38 °C day a van pulling onto a highway warmed 0.65 °C/min and the line crossed the 54–58 °C
 * target although the pack levels off near 50 °C (sweep: 475 false alarms). A rise that keeps
 * going (a cooling failure) keeps raising T∞ and still crosses. Slope above 0.05 °C/min only.
 */
export const FORECAST_WINDOW_MS = 5 * 60_000;
export const FORECAST_MIN_SLOPE = 0.05;
export const FORECAST_MIN_SPAN_MS = 60_000;

export function forecast(
  samples: readonly { t: number; c: number }[],
  limitC: number,
): { slopeCPerMin: number | null; crossAt: number | null; steadyC: number | null } {
  if (samples.length < 2) return { slopeCPerMin: null, crossAt: null, steadyC: null };
  const last = samples[samples.length - 1]!;
  const from = last.t - FORECAST_WINDOW_MS;
  let n = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let su = 0;
  let suu = 0;
  let suc = 0;
  const tauMs = THERMAL_TAU_S * 1000;
  let first = last.t;
  for (const s of samples) {
    if (s.t < from) continue;
    const x = (s.t - last.t) / 60_000; // minutes, ≤ 0
    n++;
    sx += x;
    sy += s.c;
    sxx += x * x;
    sxy += x * s.c;
    const u = Math.exp(-(s.t - last.t) / tauMs);
    su += u;
    suu += u * u;
    suc += u * s.c;
    first = Math.min(first, s.t);
  }
  if (n < 2 || last.t - first < FORECAST_MIN_SPAN_MS) return { slopeCPerMin: null, crossAt: null, steadyC: null };
  const den = n * sxx - sx * sx;
  if (den <= 0) return { slopeCPerMin: null, crossAt: null, steadyC: null };
  const slope = (n * sxy - sx * sy) / den;
  if (slope <= FORECAST_MIN_SLOPE) return { slopeCPerMin: slope, crossAt: null, steadyC: null };
  const tauMin = THERMAL_TAU_S / 60;
  const denU = n * suu - su * su;
  if (denU <= 0) return { slopeCPerMin: slope, crossAt: null, steadyC: null };
  const steadyC = (sy - ((n * suc - su * sy) / denU) * su) / n; // intercept of T on u
  if (last.c >= limitC) return { slopeCPerMin: slope, crossAt: last.t, steadyC };
  if (steadyC <= limitC) return { slopeCPerMin: slope, crossAt: null, steadyC };
  const tMin = tauMin * Math.log((steadyC - last.c) / (steadyC - limitC));
  return { slopeCPerMin: slope, crossAt: last.t + tMin * 60_000, steadyC };
}
