import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { TelemetryMin, VanEvent } from '../telemetry/model.js';
import { Baseline } from './model.js';
import { BETA_MAX, BETA_MAX_SE, BETA_MIN, BETA_MIN_N, EwStat, LOAD_PARTS, LoadFit, ModeGroupSettle, METRICS, MIN_BASELINE_N, MODES, betaUsable, dischargeOf, ewKwStep, fleetMedian, loadParts, modeOf, sagPerKwOf, thermalModeOf, type Load, type LoadPart, type Metric, type Mode, type PartFit } from './stats.js';

export const FLEET = '*';

export interface MinuteSample {
  v: string;
  start: number; // minute start, epoch ms
  excess: number; // mean of (pack °C − fleet median pack °C) over the minute
  kw: number; // mean kW
  sag: number | null; // mean voltage sag V
  spd: number | null; // mean km/h; null when unknown (seeded minutes)
  /** Thermal mode of the minute, for the pack excess; defaults to the minute's own mode. */
  tMode?: Mode;
  /** Means of (8-min driving / charging load − its median in the comparison group), kW; null = unknown. */
  loadDiff?: Load | null;
}

/** One β (driving or charging load) for a van and thermal mode. */
export interface BetaPart {
  beta: number;
  source: 'van' | 'fleet' | 'none';
  /** Standard error of the β used (°C/kW), null without a fit. */
  se: number | null;
  sdKw: number;
  /** The fleet fit was outside 0–2 °C/kW and was clamped. */
  clamped: boolean;
  /** Why this source: the van's own fit, or why it is not used. */
  why: string;
  /**
   * The last precise β of this source, kept because the current fit is imprecise (owner,
   * 12 Dec 2026): recent minutes without variation in a load say nothing new about β.
   */
  held: boolean;
  /** Days since a held β was last precise (null when not held). */
  heldAgeDays: number | null;
}

/** A held own β older than this falls back to the fleet's last precise β. */
export const HELD_BETA_MAX_AGE_MS = 14 * 86_400_000;

export interface BetaInfo {
  drive: BetaPart;
  charge: BetaPart;
  /** R² and minutes of the fit the driving β came from. */
  r2: number | null;
  n: number;
}

type Stats = Record<Metric, EwStat>;
const emptyStats = (): Stats => ({ packExcess: new EwStat(), discharge: new EwStat(), sagPerKw: new EwStat() });

/** Per-van and fleet baselines per mode (data-api §7). */
export class Baselines {
  private readonly map = new Map<string, { stats: Stats; fit: LoadFit; lastMinute: number; held: Record<LoadPart, number | null>; heldAt: Record<LoadPart, number | null> }>();
  private readonly betaSource = new Map<string, string>(); // last logged "source|reason" per van and mode
  private dirty = new Set<string>();

  constructor(
    private readonly log: Logger,
    private readonly clock: Clock,
  ) {}

  private key(v: string, mode: Mode) {
    return `${v}|${mode}`;
  }

  private entry(v: string, mode: Mode) {
    const k = this.key(v, mode);
    let e = this.map.get(k);
    if (!e) {
      e = { stats: emptyStats(), fit: new LoadFit(), lastMinute: 0, held: { drive: null, charge: null }, heldAt: { drive: null, charge: null } };
      this.map.set(k, e);
    }
    return e;
  }

  /**
   * Folds one per-minute sample into the van's and the fleet's baselines: the pack excess
   * under the minute's thermal mode, discharge and sag under its instantaneous mode.
   */
  add(m: MinuteSample): void {
    // Without a speed (seeded minutes) a positive load of ≥ 1 kW means driving.
    const iMode = modeOf(m.kw, m.spd ?? (m.kw >= 1 ? 30 : 0));
    const tMode = m.tMode ?? iMode;
    const discharge = m.spd === null ? null : dischargeOf(m.kw, m.spd);
    const sagPerKw = sagPerKwOf(m.sag, m.kw);
    for (const v of [m.v, FLEET]) {
      const eT = this.entry(v, tMode);
      const eI = this.entry(v, iMode);
      // A minute already folded in is skipped (restart, bootstrap overlap); the fleet takes all.
      const freshT = v === FLEET || m.start > eT.lastMinute;
      const freshI = v === FLEET || m.start > eI.lastMinute;
      if (freshT) {
        // The raw excess (fallback without load data) and the (load, excess) pair for the fit.
        const loadDiff = m.loadDiff ?? null;
        eT.stats.packExcess.add(m.excess);
        if (loadDiff !== null) eT.fit.add(loadDiff, m.excess);
        this.dirty.add(this.key(v, tMode));
      }
      if (freshI) {
        if (discharge !== null) eI.stats.discharge.add(discharge);
        if (sagPerKw !== null) eI.stats.sagPerKw.add(sagPerKw);
        this.dirty.add(this.key(v, iMode));
      }
      if (freshT) eT.lastMinute = Math.max(eT.lastMinute, m.start);
      if (freshI) eI.lastMinute = Math.max(eI.lastMinute, m.start);
    }
  }

  /** The statistic used for a z: the van's own once it has 120 minutes, else the fleet's. */
  stat(v: string, mode: Mode, metric: Metric): { stat: EwStat; source: 'van' | 'fleet' } | null {
    const own = this.map.get(this.key(v, mode))?.stats[metric];
    if (own && own.n >= MIN_BASELINE_N) return { stat: own, source: 'van' };
    const fleet = this.map.get(this.key(FLEET, mode))?.stats[metric];
    if (fleet && fleet.n >= MIN_BASELINE_N) return { stat: fleet, source: 'fleet' };
    return null;
  }

  /**
   * β_drive and β_charge (°C per kW of load difference) for a van and thermal mode, each on its
   * own: the van's fit when it has enough minutes, is precise and lies in 0–2 °C/kW; otherwise
   * the fleet's, clamped to 0–2; with no usable fleet fit either, 0 (no adjustment). Each change
   * of source or reason is logged, per van, mode and load.
   */
  beta(v: string, mode: Mode): BetaInfo {
    const own = v === FLEET ? null : (this.map.get(this.key(v, mode))?.fit.fit() ?? null);
    const fl = this.map.get(this.key(FLEET, mode))?.fit.fit() ?? null;
    const r3 = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);
    const why = (f: PartFit, n: number, who: string) =>
      f.reason === 'few'
        ? `${who}too few minutes (${n} < ${BETA_MIN_N})`
        : f.reason === 'imprecise'
          ? `${who}β imprecise (SE ${f.se === null ? 'n/a: load never varied' : `${r3(f.se)} > ${BETA_MAX_SE} °C/kW`})`
          : !betaUsable(f)
            ? `${who}β ${r3(f.beta)} outside ${BETA_MIN}–${BETA_MAX} °C/kW`
            : `${who}fit`;
    const ownE = v === FLEET ? undefined : this.map.get(this.key(v, mode));
    const flE = this.map.get(this.key(FLEET, mode));
    // The time a β was last precise: the data time of the entry's latest minute (so a β replayed
    // from history carries its real age), or now for an entry with no minutes yet.
    // "Now" for ages: the clock, or the latest minute folded in when history runs ahead of it.
    const now = Math.max(this.clock.now().getTime(), ownE?.lastMinute ?? 0, flE?.lastMinute ?? 0);
    const hold = (e: typeof ownE, p: LoadPart, b: number) => {
      if (!e) return;
      const at = e.lastMinute || now;
      if (e.held[p] !== b || e.heldAt[p] !== at) {
        e.held[p] = b;
        e.heldAt[p] = at;
        this.dirty.add(this.key(e === flE ? FLEET : v, mode));
      }
    };
    const days = (at: number | null) => (at === null ? null : Math.round(((now - at) / 86_400_000) * 10) / 10);
    const pick = (p: LoadPart): BetaPart => {
      const f0 = fl?.[p];
      // The fleet's last precise β is kept whenever the fleet fit is precise, used or not.
      if (f0 && f0.beta !== null) hold(flE, p, Math.min(BETA_MAX, Math.max(BETA_MIN, f0.beta)));
      const o = own?.[p];
      const ownWhy = !own || !o ? 'no minutes yet' : why(o, own.n, 'own ');
      if (o && betaUsable(o)) {
        hold(ownE, p, o.beta!);
        return { beta: o.beta!, source: 'van', se: o.se, sdKw: o.sdKw, clamped: false, why: 'own fit', held: false, heldAgeDays: null };
      }
      const f = fl?.[p];
      if (f && f.beta !== null) {
        const b = Math.min(BETA_MAX, Math.max(BETA_MIN, f.beta));
        return { beta: b, source: 'fleet', se: f.se, sdKw: f.sdKw, clamped: b !== f.beta, why: ownWhy, held: false, heldAgeDays: null };
      }
      const flWhy = !fl || !f ? 'no fleet minutes' : why(f, fl.n, 'fleet ');
      // Neither fit is precise now: keep the last precise β, the van's own first while it is at
      // most 14 days old, then the fleet's.
      const ownHeld = ownE?.held[p] ?? null;
      const ownAt = ownE?.heldAt[p] ?? null;
      let expired = '';
      if (ownHeld !== null) {
        if (ownAt === null || now - ownAt <= HELD_BETA_MAX_AGE_MS) {
          return { beta: ownHeld, source: 'van', se: null, sdKw: o?.sdKw ?? 0, clamped: false, why: `${ownWhy}; ${flWhy}; last precise own β kept`, held: true, heldAgeDays: days(ownAt) };
        }
        expired = '; own held β older than 14 days';
      }
      const flHeld = flE?.held[p] ?? null;
      if (flHeld !== null) {
        return { beta: flHeld, source: 'fleet', se: null, sdKw: f?.sdKw ?? 0, clamped: false, why: `${ownWhy}; ${flWhy}${expired}; last precise fleet β kept`, held: true, heldAgeDays: days(flE?.heldAt[p] ?? null) };
      }
      return { beta: 0, source: 'none', se: null, sdKw: f?.sdKw ?? 0, clamped: false, why: `${ownWhy}; ${flWhy}${expired}`, held: false, heldAgeDays: null };
    };
    const out: BetaInfo = { drive: pick('drive'), charge: pick('charge'), r2: null, n: 0 };
    const src = out.drive.source === 'van' ? own : fl;
    out.r2 = src?.r2 ?? null;
    out.n = src?.n ?? 0;
    if (v !== FLEET) {
      for (const p of LOAD_PARTS) {
        const b = out[p];
        const k = `${this.key(v, mode)}|${p}`;
        const tag = `${b.source}|${b.why.replace(/[\d.]+/g, '#')}`;
        const prev = this.betaSource.get(k);
        if (prev === tag) continue;
        this.betaSource.set(k, tag);
        if (prev !== undefined || b.source !== 'van') {
          this.log.info('load β source', { van: v, mode, load: p, source: b.source, why: b.why, beta: r3(b.beta), se: r3(b.se), ownBeta: r3(own?.[p].rawBeta ?? null), ownN: own?.n ?? 0, clamped: b.clamped, held: b.held, heldAgeDays: b.heldAgeDays });
        }
      }
    }
    return out;
  }

  /** Per mode and load: which source each van uses for β and why (logged at start). */
  betaSummary(vans: readonly string[]): Record<Mode, Record<string, Record<LoadPart, { source: BetaPart['source']; beta: number; why: string; held: boolean; heldAgeDays: number | null }>>> {
    const out = {} as ReturnType<Baselines['betaSummary']>;
    for (const mode of MODES) {
      out[mode] = {};
      for (const v of vans) {
        const b = this.beta(v, mode);
        const row = (x: BetaPart) => ({ source: x.source, beta: Math.round(x.beta * 1000) / 1000, why: x.why, held: x.held, heldAgeDays: x.heldAgeDays });
        out[mode][v] = { drive: row(b.drive), charge: row(b.charge) };
      }
    }
    return out;
  }

  /**
   * Statistic of the load-adjusted excess (excess − β_d·ΔL_d − β_c·ΔL_c) for a z, from the fit's
   * own weighted moments with the current βs: mean = ȳ − β·x̄, variance = Syy − 2β·Sxy + βᵀ·Sxx·β.
   * Always consistent with the βs, however they change. The van's moments once it has 120
   * minutes, else the fleet's; without load data, the raw excess baseline and β = 0.
   */
  excessStat(v: string, mode: Mode): { stat: EwStat; source: 'van' | 'fleet'; beta: BetaInfo } | null {
    const beta = this.beta(v, mode);
    for (const [who, source] of [[v, 'van'], [FLEET, 'fleet']] as const) {
      const f = this.map.get(this.key(who, mode))?.fit;
      if (f && f.n >= MIN_BASELINE_N) {
        const bd = beta.drive.beta;
        const bc = beta.charge.beta;
        const variance = Math.max(0, f.cyy - 2 * bd * f.cdy - 2 * bc * f.ccy + bd * bd * f.cdd + 2 * bd * bc * f.cdc + bc * bc * f.ccc);
        return { stat: new EwStat(f.my - bd * f.md - bc * f.mc, variance, f.n), source, beta };
      }
    }
    const raw = this.stat(v, mode, 'packExcess');
    const none = (b: BetaPart): BetaPart => ({ ...b, beta: 0, source: 'none', held: false, heldAgeDays: null });
    return raw ? { ...raw, beta: { ...beta, drive: none(beta.drive), charge: none(beta.charge) } } : null;
  }

  /**
   * Normal band (A2) in °C: the fleet median now + the expected load effect (β · loadDiff) +
   * the van's usual adjusted excess ± 2σ, for the mode.
   */
  band(v: string, mode: Mode, medianC: number, loadAdjC = 0): { lo: number; hi: number } | null {
    const s = this.excessStat(v, mode);
    if (!s) return null;
    const sd = s.stat.sd('packExcess');
    const c = medianC + loadAdjC + s.stat.mean;
    return { lo: c - 2 * sd, hi: c + 2 * sd };
  }

  size(): number {
    return this.map.size;
  }

  /** Loads saved baselines; on a fresh database builds them once from the stored minute history. */
  async load(): Promise<{ loaded: number; bootstrapped: number }> {
    const docs = await Baseline.find().lean();
    for (const d of docs) {
      const e = this.entry(d.v, d.mode as Mode);
      for (const m of METRICS) e.stats[m] = EwStat.from(d[m] as { mean?: number; variance?: number; n?: number });
      e.fit = LoadFit.from((d as { fit?: Parameters<typeof LoadFit.from>[0] }).fit);
      const hb = (d as { heldBeta?: { drive?: number | null; charge?: number | null; driveAt?: Date | null; chargeAt?: Date | null } }).heldBeta;
      e.lastMinute = d.lastMinute?.getTime() ?? 0;
      e.held = { drive: hb?.drive ?? null, charge: hb?.charge ?? null };
      // Saved before the age was kept: date it to the entry's last minute.
      const at = (x: Date | null | undefined, b: number | null) => (b === null ? null : (x?.getTime() ?? (e.lastMinute || null)));
      e.heldAt = { drive: at(hb?.driveAt, e.held.drive), charge: at(hb?.chargeAt, e.held.charge) };
    }
    if (docs.length > 0) {
      this.logBetaSummary();
      return { loaded: docs.length, bootstrapped: 0 };
    }
    const minutes = await this.bootstrap();
    await this.save();
    this.logBetaSummary();
    return { loaded: 0, bootstrapped: minutes };
  }

  /** One line per mode and load: how many vans use their own β, the fleet's or none, and each van's reason. */
  private logBetaSummary(): void {
    const vans = [...new Set([...this.map.keys()].map((k) => k.split('|')[0]!))].filter((v) => v !== FLEET).sort();
    const sum = this.betaSummary(vans);
    for (const mode of MODES) {
      for (const p of LOAD_PARTS) {
        const rows = Object.entries(sum[mode]).map(([v, r]) => [v, r[p]] as const);
        this.log.info('load β by van', {
          mode,
          load: p,
          van: rows.filter(([, r]) => r.source === 'van').length,
          fleet: rows.filter(([, r]) => r.source === 'fleet').length,
          none: rows.filter(([, r]) => r.source === 'none').length,
          held: rows.filter(([, r]) => r.held).length,
          vans: Object.fromEntries(rows.map(([v, r]) => [v, `${r.source} ${r.beta}: ${r.why}`])),
        });
      }
    }
  }

  /**
   * Replays telemetryMin.slim (seeded and live, oldest first) into the baselines. The buckets
   * of one hour are taken together, so each minute's excess is measured against that minute's
   * fleet median in the same thermal mode, exactly as live.
   */
  private async bootstrap(): Promise<number> {
    const events = await VanEvent.find({ type: { $in: ['heat_event', 'battery_warm', 'bms_derate'] } }, { v: 1, type: 1, at: 1, data: 1 }).lean();
    const cursor = TelemetryMin.find({}, { v: 1, h: 1, slim: 1, 'full.spd': 1, seeded: 1 }).sort({ h: 1, v: 1 }).lean().cursor();
    return this.replay(cursor as AsyncIterable<HistoryBucket>, events as HistoryEvent[]);
  }

  /**
   * Replays minute buckets into the baselines, hour by hour (an array is sorted first; a cursor
   * must come sorted by hour).
   * Used by the bootstrap from the database, and by the offline sweep with the seeded history
   * in memory, so both start exactly as a freshly seeded database does.
   */
  async replay(buckets: AsyncIterable<HistoryBucket> | Iterable<HistoryBucket>, events: readonly HistoryEvent[], observe?: (m: ReplayMinute) => void): Promise<number> {
    let count = 0;
    let skipped = 0;
    let hour: number | null = null;
    // Minutes near a heat or warm episode or inside a BMS derate are left out of the baselines
    // and the β fit (live does the same), so fault heat cannot leak into them.
    const excluded = episodeWindows(events);
    // Each hour's buckets must arrive together (the fleet median is per minute across vans):
    // an in-memory array is sorted here; the database cursor is sorted by the query.
    if (Array.isArray(buckets)) buckets = [...(buckets as HistoryBucket[])].sort((a, b) => a.h.getTime() - b.h.getTime() || (a.v < b.v ? -1 : a.v > b.v ? 1 : 0));
    const isExcluded = (v: string, t: number) => (excluded.get(v) ?? []).some(([a, b]) => t >= a && t < b);
    const ewD = new Map<string, number>(); // per van: driving kW over the thermal time constant
    const ewC = new Map<string, number>(); // per van: charging kW over the same constant
    const lastAt = new Map<string, number>(); // per van: start of its previous minute
    const settle = new ModeGroupSettle(); // join hysteresis, as live (stats.ts MODE_GROUP_SETTLE_MS)
    let group: { v: string; h: Date; slim: { t: (number | null)[]; kw: (number | null)[]; sag: (number | null)[] }; spd?: (number | null)[]; seeded?: boolean }[] = [];
    const flush = () => {
      if (hour === null) return;
      // An hour with both live and seeded minutes (the seed re-run after live data existed, or a
      // dev database) mixes two different worlds in one fleet median: only the live ones are used.
      if (group.some((g) => g.seeded === true) && group.some((g) => g.seeded !== true)) group = group.filter((g) => g.seeded !== true);
      for (let i = 0; i < 60; i++) {
        const rows: { v: string; tp: number; kw: number; sag: number | null; spd: number | null; mode: Mode; ld: number; lc: number }[] = [];
        for (const b of group) {
          const t = b.slim.t[i];
          const kw = b.slim.kw[i];
          if (t === null || t === undefined || kw === null || kw === undefined) continue;
          const sag = b.slim.sag[i];
          const sp = b.spd?.[i];
          const spd = sp === null || sp === undefined ? null : sp / 10;
          // The minute's mean kW stands in for its driving and charging parts: within a minute
          // a van drives, charges or idles, so the sign rarely changes.
          const parts = loadParts(kw / 10);
          // A gap in a van's minutes (overnight between seeded shifts, a restart) means it stood
          // parked: its 8-minute loads decay over the gap first (module ⑩, 14 Dec 2026). Without
          // this the first minute of every shift kept last evening's loads, and the backtest found
          // every van "hot" at 08:00.
          const start0 = b.h.getTime() + i * 60_000;
          const prevAt = lastAt.get(b.v);
          lastAt.set(b.v, start0);
          const gapS = prevAt === undefined ? 0 : (start0 - prevAt) / 1000 - 60;
          // A van's first minute in the history starts from parked (0 kW), as the seeded shifts do
          // and as its pack (at air temperature) shows. Starting from the minute's own kW made
          // every van that set off at once look "fully loaded" in its first minute, so the slower
          // ones read cooler than their load and the next ones hot (module ⑩, 15 Dec 2026: 11
          // vans "hot" at 08:00 on the first Monday of the backtest).
          let d0 = ewD.get(b.v) ?? 0;
          let c0 = ewC.get(b.v) ?? 0;
          if (gapS > 0) {
            d0 = ewKwStep(d0, 0, gapS);
            c0 = ewKwStep(c0, 0, gapS);
          }
          const ed = ewKwStep(d0, parts.d, 60);
          const ec = ewKwStep(c0, parts.c, 60);
          ewD.set(b.v, ed);
          ewC.set(b.v, ec);
          rows.push({ v: b.v, tp: t / 10, kw: kw / 10, sag: sag === null || sag === undefined ? null : sag / 10, spd, mode: thermalModeOf(ed - ec, ed + ec), ld: ed, lc: ec });
        }
        const start = hour + i * 60_000;
        const ready = settle.update(rows.map((r) => r.mode), start);
        // One comparison per mode and minute, not per van (the same rows give the same median).
        const medians = new Map<Mode, NonNullable<ReturnType<typeof fleetMedian>>>();
        for (const r of rows) {
          const excludedNow = isExcluded(r.v, start);
          if (excludedNow && !observe) {
            skipped++;
            continue;
          }
          let med = medians.get(r.mode);
          if (!med) medians.set(r.mode, (med = fleetMedian(rows, r.mode, ready[r.mode])!));
          const loadDiff = med.medianLoad === null ? null : { d: r.ld - med.medianLoad.d, c: r.lc - med.medianLoad.c };
          observe?.({ v: r.v, start, tp: r.tp, kw: r.kw, tMode: r.mode, medianC: med.medianC, medianScope: med.scope, medianN: med.n, loadDiff, excluded: excludedNow });
          if (excludedNow) {
            skipped++;
            continue;
          }
          this.add({ v: r.v, start, excess: r.tp - med.medianC, kw: r.kw, sag: r.sag, spd: r.spd, tMode: r.mode, loadDiff });
          count++;
        }
      }
      group = [];
    };
    for await (const b of buckets) {
      if (!b.slim) continue;
      const h = b.h.getTime();
      if (h !== hour) {
        flush();
        hour = h;
        // Let the server do its other work between two hours: a month took 22 s in one go, which froze
        // the map, the simulator and sign-in while Settings replayed its backtest (Phase 8, 21 Dec 2026).
        await new Promise<void>((r) => setImmediate(r));
      }
      group.push({ v: b.v, h: b.h, slim: b.slim as never, spd: (b.full as { spd?: (number | null)[] } | undefined)?.spd, seeded: b.seeded === true });
    }
    flush();
    const fleetDrive = this.beta(FLEET, 'drive');
    this.log.info('baselines bootstrapped from minute history', {
      minutes: count, skippedNearEpisodes: skipped, baselines: this.map.size,
      fleetDriveBeta: Math.round(fleetDrive.drive.beta * 1000) / 1000, fleetDriveChargeBeta: Math.round(fleetDrive.charge.beta * 1000) / 1000,
      fleetDriveR2: fleetDrive.r2 === null ? null : Math.round(fleetDrive.r2 * 1000) / 1000,
    });
    return count;
  }

  async save(): Promise<void> {
    const keys = [...this.dirty];
    this.dirty = new Set();
    if (keys.length === 0) return;
    const now = this.clock.now();
    await Baseline.bulkWrite(
      keys.map((k) => {
        const [v, mode] = k.split('|') as [string, Mode];
        const e = this.map.get(k)!;
        return {
          updateOne: {
            filter: { v, mode },
            update: {
              $set: {
                packExcess: e.stats.packExcess.toJSON(), discharge: e.stats.discharge.toJSON(), sagPerKw: e.stats.sagPerKw.toJSON(), fit: e.fit.toJSON(),
                heldBeta: { ...e.held, driveAt: e.heldAt.drive ? new Date(e.heldAt.drive) : null, chargeAt: e.heldAt.charge ? new Date(e.heldAt.charge) : null },
                lastMinute: e.lastMinute ? new Date(e.lastMinute) : null, updatedAt: now,
              },
            },
            upsert: true,
          },
        };
      }),
      { ordered: false },
    );
  }

  /** For tests and the status line. */
  raw(v: string, mode: Mode): Stats | null {
    return this.map.get(this.key(v, mode))?.stats ?? null;
  }
}

/** A stored minute bucket, as replayed into the baselines. */
/**
 * One replayed minute as the baselines see it (for the seeded incidents, ):
 * passed to replay's observer before the minute is folded in, so a z taken there is against the
 * baseline as it stood before that minute, as live. Minutes near an episode are passed too
 * (excluded: they are not folded in).
 */
export interface ReplayMinute {
  v: string;
  start: number;
  tp: number;
  kw: number;
  tMode: Mode;
  medianC: number;
  medianScope: 'mode' | 'all';
  medianN: number;
  loadDiff: { d: number; c: number } | null;
  excluded: boolean;
}

export interface HistoryBucket {
  v: string;
  h: Date;
  slim?: { t: (number | null)[]; kw: (number | null)[]; sag: (number | null)[] } | null;
  full?: { spd?: (number | null)[] } | null;
  seeded?: boolean;
}
export interface HistoryEvent {
  v: string;
  type: string;
  at: Date;
  data?: Record<string, unknown> | null;
}

/** Per van: [from, to) windows around heat / warm events and BMS derates (epoch ms). */
function episodeWindows(evs: readonly HistoryEvent[]): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  for (const e of evs) {
    if (e.type !== 'heat_event' && e.type !== 'battery_warm' && e.type !== 'bms_derate') continue;
    const at = e.at.getTime();
    const data = (e.data ?? {}) as { durationS?: number; endAt?: Date | string | null };
    const w: [number, number] =
      e.type === 'bms_derate'
        ? [at - 45 * 60_000, (data.endAt ? new Date(data.endAt).getTime() : at + 60 * 60_000) + 60 * 60_000]
        : [at - 45 * 60_000, at + Math.max(60 * 60_000, (data.durationS ?? 0) * 1000 + 15 * 60_000)];
    (out.get(e.v) ?? out.set(e.v, []).get(e.v)!).push(w);
  }
  return out;
}

export { MODES };
