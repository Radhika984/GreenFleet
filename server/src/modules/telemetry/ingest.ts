import {
  dieselKgPerKm,
  factors,
  gridKgForKwh,
  inSolarWindow,
  localDay,
  project,
  rangeKm,
  type Telemetry,
  type VanEventMsg,
} from '@greenfleet/shared';
import type { Bus } from '../../core/bus.js';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import { AirMin, FleetDaily, HealthMonthly, SLIM_RETENTION_DAYS, TelemetryHour, TelemetryMin, TelemetryRaw, VanDaily, VanEvent, VanState } from './model.js';
import { retryingJob, type RetryingJob } from '../../jobs/retry.js';

/**
 * Telemetry ingest (EXT-SIM-02, FR-01, docs/data-api.md §2.3 and §7).
 *
 * MQTT → validated message → in-memory cache (live map, tiles, status)
 *   → telemetryRaw: one insertMany per second (TTL 1 h)
 *   → telemetryMin: one bulkWrite per minute (hour buckets, scaled ints)
 *   → telemetryHour ($inc), vanDaily and fleetDaily for today ($set from memory)
 *   → vanState snapshot every 60 s (restart continuity)
 */

export type VanStatus = 'moving' | 'charging' | 'depot' | 'watch' | 'critical';
export type Activity = 'driving' | 'at_drop' | 'idle' | 'queued' | 'charging' | 'depot' | 'stopped';

export const STALE_MS = 3 * 60_000; // Alert rule default (CLAUDE.md §4); the rule value comes from settings in M10
export const DEPOT_RADIUS_M = 150;
export const DEFAULT_KWH_PER_KM = 0.138; // before 14 days of data exist (data-api §7)
const MAX_GAP_S = 5; // longer gaps between messages count no energy (lost samples)
const MAX_KM_STEP = 2; // a larger odometer jump between messages is ignored
const OCV_MARGIN_PCT = 2; // the OCV fit is used up to 2·sd + 2 % SoC beyond its mean

/** Scaled integer encodings of the per-minute arrays (int32). */
export const SCALE = { lat: 1e5, lon: 1e5, soc: 10, tAvg: 10, tMax: 10, mod: 10, kw: 10, volt: 10, spd: 10, km: 1000, kwh: 1000 } as const;
const FULL_KEYS = Object.keys(SCALE) as (keyof typeof SCALE)[];

interface MinuteAcc {
  start: number; // minute start, epoch ms
  n: number;
  lat: number;
  lon: number;
  soc: number;
  tSum: number;
  tMax: number;
  modMax: number;
  kwSum: number;
  voltSum: number;
  spdSum: number;
  km: number;
  kwh: number;
  kwhCh: number;
  sagSum: number;
  sagN: number;
  ambSum: number;
  ambN: number;
  drive: number;
  idle: number;
  charge: number;
}

interface DayTotals {
  d: string;
  km: number;
  kwhDriven: number;
  kwhCharged: number;
  kwhOffPeak: number;
  idleMin: number;
  routeMin: number;
  maxTempC: number | null;
  dropsTotal: number;
  dropsDone: number;
  dropsOnTime: number;
}

/** Linear open-circuit-voltage fit on rest samples (sag = expected OCV − measured, data-api §7). */
export class OcvFit {
  n = 0;
  sx = 0;
  sy = 0;
  sxx = 0;
  sxy = 0;
  add(soc: number, volt: number): void {
    this.n++;
    this.sx += soc;
    this.sy += volt;
    this.sxx += soc * soc;
    this.sxy += soc * volt;
  }
  /**
   * Expected OCV at soc, or null until the fit has ≥ 60 rest samples spread over ≥ 5 % SoC,
   * and only near the SoC range it was fitted on: mean ± (2·sd + 2) %. Extrapolating far
   * outside it tilts with the 0.1 V rounding of the voltage: a fit at 66 ± 2.2 % read 0.33 V
   * high at 36 % and raised two false voltage-sag alarms in the M3 re-run (EV-08).
   */
  at(soc: number): number | null {
    if (this.n < 60) return null;
    const den = this.n * this.sxx - this.sx * this.sx;
    const variance = den / (this.n * this.n);
    if (variance < 4) return null; // SoC variance < 4 (sd < 2 %): no slope yet
    const mean = this.sx / this.n;
    if (Math.abs(soc - mean) > 2 * Math.sqrt(variance) + OCV_MARGIN_PCT) return null;
    const b = (this.n * this.sxy - this.sx * this.sy) / den;
    const a = (this.sy - b * this.sx) / this.n;
    return a + b * soc;
  }
  toJSON() {
    return { n: this.n, sx: this.sx, sy: this.sy, sxx: this.sxx, sxy: this.sxy };
  }
  static from(o: unknown): OcvFit {
    const f = new OcvFit();
    if (o && typeof o === 'object') Object.assign(f, o);
    return f;
  }
}

export interface VanLive {
  code: string;
  last: Telemetry;
  x: number;
  y: number;
  recvAt: number;
  plugged: { where: string; bayN: number | null; chargerId: string | null } | null;
  idle: boolean;
  /** Telemetry time the current idle spell started (idle_start), or null. */
  idleSince: number | null;
  queued: boolean;
  atDrop: boolean;
  /** The van's BMS reports a thermal derate (bms_derate … bms_derate_end). */
  derating: boolean;
  /** Latest voltage sag (V), null until the van's OCV fit exists. */
  sag: number | null;
  kwhPerKm14d: number;
  capacityKwh: number;
  /** Cumulative kWh driven since the server started (trip energy = difference). */
  kwhCounter: number;
  ocv: OcvFit;
  min: MinuteAcc | null;
  day: DayTotals;
}

export interface IngestOptions {
  bus: Bus;
  log: Logger;
  clock: Clock;
  depot: { x: number; y: number };
  /** Open-incident severity per van (M5). */
  attention?: (code: string) => 'critical' | 'watch' | null;
  capacityKwh?: number;
  /** "Telemetry delayed" threshold (Alert rules); default 3 min. */
  staleMs?: () => number;
  /** false: raw 1 Hz rows are not buffered for writing (the offline false-alarm sweep). */
  keepRaw?: boolean;
}

const emptyDay = (d: string): DayTotals => ({
  d, km: 0, kwhDriven: 0, kwhCharged: 0, kwhOffPeak: 0, idleMin: 0, routeMin: 0, maxTempC: null, dropsTotal: 0, dropsDone: 0, dropsOnTime: 0,
});
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export class Ingest {
  readonly vans = new Map<string, VanLive>();
  private raw: Record<string, unknown>[] = [];
  private kwhPerKm = new Map<string, number>();
  private soh = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private kwhJob: RetryingJob | null = null;
  private flushing = Promise.resolve();
  private stats = { received: 0, ignored: 0, rawWritten: 0, rawFailed: 0, minutesWritten: 0 };
  private readonly unsubscribe: (() => void)[] = [];

  constructor(private readonly o: IngestOptions) {}

  /** Loads per-van context (14-day kWh/km, SoH, today's totals, last state) and starts the flush timers. */
  async start(): Promise<void> {
    await this.refreshKwhPerKm();
    const latest = await HealthMonthly.aggregate<{ _id: string; soh: number }>([
      { $sort: { m: -1 } },
      { $group: { _id: '$v', soh: { $first: '$soh' } } },
    ]);
    for (const h of latest) this.soh.set(h._id, h.soh);
    for (const s of await VanState.find().lean()) {
      const last = s.last as Telemetry;
      const live = this.newLive(last);
      live.plugged = (s.plugged as VanLive['plugged']) ?? null;
      live.ocv = OcvFit.from((s as { ocv?: unknown }).ocv);
      live.derating = (s as { derating?: boolean }).derating === true;
      live.recvAt = last.t;
      this.vans.set(s.v, live);
    }
    const today = localDay(this.o.clock.now());
    for (const d of await VanDaily.find({ d: today, seeded: { $ne: true } }).lean()) {
      const live = this.vans.get(d.v);
      if (!live) continue;
      live.day = {
        d: today, km: d.km, kwhDriven: d.kwhDriven, kwhCharged: d.kwhCharged, kwhOffPeak: d.kwhOffPeak,
        idleMin: d.idleMin ?? 0, routeMin: d.routeMin ?? 0, maxTempC: d.maxTempC ?? null,
        dropsTotal: d.dropsTotal, dropsDone: d.dropsDone, dropsOnTime: d.dropsOnTime,
      };
    }
    this.unsubscribe.push(this.o.bus.on('telemetry', (t) => this.onTelemetry(t)));
    this.unsubscribe.push(this.o.bus.on('vanEvent', (e) => this.onEvent(e)));
    this.timers.push(setInterval(() => this.queue(() => this.flushRaw()), 1000));
    this.timers.push(setInterval(() => this.queue(() => this.flushMinutes(false)), 5000));
    this.timers.push(setInterval(() => this.queue(() => this.snapshot()), 60_000));
    // Hourly; a failed refresh (a database drop) is retried after 1, 5 and 15 min (jobs/retry.ts).
    this.kwhJob = retryingJob({ name: 'kWh/km refresh', log: this.o.log, attempt: () => this.queued(() => this.refreshKwhPerKm()) });
    this.timers.push(setInterval(() => !this.kwhJob?.pending() && void this.kwhJob?.run(), 3_600_000));
    for (const t of this.timers) t.unref();
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.kwhJob?.stop();
    for (const u of this.unsubscribe) u();
    this.queue(async () => {
      await this.flushRaw();
      await this.flushMinutes(true);
      await this.snapshot();
    });
    await this.flushing;
  }

  /** Serialises DB flushes so they never overlap. */
  /** Like queue(), but the caller gets the outcome (the chain itself goes on after a failure). */
  private queued(fn: () => Promise<void>): Promise<void> {
    const p = this.flushing.then(fn);
    this.flushing = p.catch(() => undefined);
    return p;
  }

  private queue(fn: () => Promise<void>): void {
    this.flushing = this.flushing.then(fn).catch((err: unknown) => this.o.log.error('ingest flush failed', { err }));
  }

  /** Waits for every queued flush (tests). */
  async drain(): Promise<void> {
    this.queue(() => this.flushRaw());
    await this.flushing;
  }

  getStats() {
    return { ...this.stats, vans: this.vans.size };
  }

  private newLive(t: Telemetry): VanLive {
    const [x, y] = project(t.lat, t.lon);
    return {
      code: t.id, last: t, x, y, recvAt: this.o.clock.now().getTime(), plugged: null, idle: false, idleSince: null, queued: false, atDrop: false, derating: false, sag: null,
      kwhPerKm14d: this.kwhPerKm.get(t.id) ?? DEFAULT_KWH_PER_KM,
      capacityKwh: this.o.capacityKwh ?? factors.batteryCapacity.value,
      kwhCounter: 0, ocv: new OcvFit(), min: null, day: emptyDay(localDay(t.t)),
    };
  }

  onTelemetry(t: Telemetry): void {
    this.stats.received++;
    let live = this.vans.get(t.id);
    const isNew = !live;
    if (!live) {
      live = this.newLive(t);
      this.vans.set(t.id, live);
    }
    const prev = live.last;
    if (!isNew && t.t <= prev.t) {
      this.stats.ignored++; // duplicate or out of order
      return;
    }
    // Energy and distance since the previous message (simulated seconds = wall seconds × ts).
    const gapS = isNew ? 0 : (t.t - prev.t) / 1000;
    const dtS = gapS > MAX_GAP_S ? 0 : gapS * t.ts;
    const dKm = isNew ? 0 : t.odo - prev.odo;
    const km = dKm > 0 && dKm < MAX_KM_STEP ? dKm : 0;
    const kwh = t.kw > 0 ? (t.kw * dtS) / 3600 : 0;
    const kwhCh = t.kw < 0 ? (-t.kw * dtS) / 3600 : 0;

    const [x, y] = project(t.lat, t.lon);
    live.last = t;
    live.x = x;
    live.y = y;
    live.recvAt = this.o.clock.now().getTime();
    live.kwhCounter += kwh;

    // Rest samples feed the OCV fit; sag needs a fitted OCV.
    if (Math.abs(t.kw) < 0.3 && t.spd < 0.5) live.ocv.add(t.soc, t.volt);
    const ocv = live.ocv.at(t.soc);
    const sag = ocv === null ? null : Math.max(0, ocv - t.volt);
    live.sag = sag;

    // Day rollover (org-local).
    const d = localDay(t.t);
    if (live.day.d !== d) {
      this.queueDay(live.code, live.day);
      live.day = emptyDay(d);
    }
    const day = live.day;
    day.km += km;
    day.kwhDriven += kwh;
    day.kwhCharged += kwhCh;
    if (inSolarWindow(t.t)) day.kwhOffPeak += kwhCh;
    day.maxTempC = Math.max(day.maxTempC ?? -Infinity, t.tp);

    // Per-minute accumulator.
    const mStart = Math.floor(t.t / 60_000) * 60_000;
    if (live.min && live.min.start !== mStart) {
      this.pendingMinutes.push({ code: live.code, m: live.min });
      live.min = null;
    }
    const m = (live.min ??= {
      start: mStart, n: 0, lat: 0, lon: 0, soc: 0, tSum: 0, tMax: -Infinity, modMax: -Infinity, kwSum: 0, voltSum: 0, spdSum: 0,
      km: 0, kwh: 0, kwhCh: 0, sagSum: 0, sagN: 0, ambSum: 0, ambN: 0, drive: 0, idle: 0, charge: 0,
    });
    m.n++;
    m.lat = t.lat;
    m.lon = t.lon;
    m.soc = t.soc;
    m.tSum += t.tp;
    m.tMax = Math.max(m.tMax, t.tp);
    m.modMax = Math.max(m.modMax, ...t.mt);
    m.kwSum += t.kw;
    m.voltSum += t.volt;
    m.spdSum += t.spd;
    m.km += km;
    m.kwh += kwh;
    m.kwhCh += kwhCh;
    if (sag !== null) {
      m.sagSum += sag;
      m.sagN++;
    }
    if (typeof t.amb === 'number') {
      m.ambSum += t.amb;
      m.ambN++;
    }
    if (t.kw < 0) m.charge++;
    else if (t.spd > 2) m.drive++;
    else if (live.idle) m.idle++;

    if (this.o.keepRaw !== false) this.raw.push({
      v: t.id, t: new Date(t.t), lat: t.lat, lon: t.lon, hdg: t.hdg, spd: t.spd, soc: t.soc, tp: t.tp, mt: t.mt, kw: t.kw,
      volt: t.volt, odo: t.odo, ts: t.ts,
    });
  }

  onEvent(e: VanEventMsg): void {
    const live = this.vans.get(e.id);
    if (!live) return;
    switch (e.type) {
      case 'plugged':
        live.plugged = {
          where: String(e.data.where ?? 'bay'),
          bayN: typeof e.data.bayN === 'number' ? e.data.bayN : null,
          chargerId: typeof e.data.chargerId === 'string' ? e.data.chargerId : null,
        };
        live.queued = false;
        break;
      case 'unplugged':
      case 'charge_complete':
        live.plugged = null;
        break;
      case 'queued':
        live.queued = true;
        break;
      case 'idle_start':
        live.idle = true;
        live.idleSince = e.t;
        break;
      case 'idle_end':
        live.idle = false;
        live.idleSince = null;
        break;
      case 'arrived':
        live.atDrop = e.data.kind === 'drop';
        break;
      case 'drop_delivered':
      case 'plan_complete':
        live.atDrop = false;
        live.idle = false;
        live.idleSince = null;
        break;
      // BMS thermal protection: one timeline event per derate episode.
      case 'bms_derate': {
        live.derating = true;
        const doc = { v: e.id, type: 'bms_derate' as const, at: new Date(e.t), seeded: false, data: { ...e.data, endAt: null } };
        this.queue(async () => void (await VanEvent.create(doc)));
        break;
      }
      case 'bms_derate_end': {
        live.derating = false;
        const end = e.data;
        this.queue(async () => {
          const open = await VanEvent.findOne({ v: e.id, type: 'bms_derate', 'data.endAt': null }).sort({ at: -1 });
          if (!open) return;
          const durationS = Math.round((e.t - open.at.getTime()) / 1000);
          await VanEvent.updateOne({ _id: open._id }, { $set: { 'data.endAt': new Date(e.t), 'data.durationS': durationS, 'data.peakC': end.peakC ?? null, 'data.minLimitPct': end.minLimitPct ?? null, 'data.endC': end.moduleC ?? null } });
        });
        break;
      }
    }
  }

  /** Drops for today's totals (set by operations whenever a plan changes or a drop is delivered). */
  setDrops(code: string, drops: { total: number; done: number; onTime: number }): void {
    const live = this.vans.get(code);
    if (!live) return;
    live.day.dropsTotal = drops.total;
    live.day.dropsDone = drops.done;
    live.day.dropsOnTime = drops.onTime;
  }

  // ---- derived live state -------------------------------------------------------------

  staleMs(): number {
    return this.o.staleMs?.() ?? STALE_MS;
  }

  isStale(live: VanLive, now = this.o.clock.now().getTime()): boolean {
    return now - live.recvAt > this.staleMs();
  }

  /** The depot moved (Settings › Organization). */
  setDepot(xy: { x: number; y: number }): void {
    this.o.depot = xy;
  }

  atDepot(live: VanLive): boolean {
    return Math.hypot(live.x - this.o.depot.x, live.y - this.o.depot.y) <= DEPOT_RADIUS_M && live.last.spd < 1;
  }

  /** Status (data-api §7, A3): critical > watch > charging > depot > moving. Stale only changes the colour. */
  status(live: VanLive): VanStatus {
    const att = this.o.attention?.(live.code) ?? null;
    if (att) return att;
    if (live.plugged) return 'charging';
    if (this.atDepot(live)) return 'depot';
    return 'moving';
  }

  activity(live: VanLive): Activity {
    if (live.plugged) return 'charging';
    if (live.queued) return 'queued';
    if (live.idle) return 'idle';
    if (live.last.spd > 1) return 'driving';
    if (live.atDrop) return 'at_drop';
    if (this.atDepot(live)) return 'depot';
    return 'stopped';
  }

  rangeKm(live: VanLive): number {
    return rangeKm(live.last.soc, live.kwhPerKm14d, live.capacityKwh);
  }

  positions(): { id: string; x: number; y: number; hdg: number; spd: number; status: VanStatus; stale: boolean }[] {
    const now = this.o.clock.now().getTime();
    return [...this.vans.values()].map((l) => ({
      id: l.code, x: Math.round(l.x * 10) / 10, y: Math.round(l.y * 10) / 10, hdg: l.last.hdg, spd: l.last.spd,
      status: this.status(l), stale: this.isStale(l, now),
    }));
  }

  vanUpdate(code: string) {
    const l = this.vans.get(code);
    if (!l) return null;
    return {
      id: code, t: l.last.t, x: Math.round(l.x * 10) / 10, y: Math.round(l.y * 10) / 10, hdg: l.last.hdg, soc: l.last.soc, rangeKm: Math.round(this.rangeKm(l)), tp: l.last.tp, mt: l.last.mt, kw: l.last.kw,
      volt: l.last.volt, spd: l.last.spd, odo: Math.round(l.last.odo * 10) / 10, kmToday: Math.round(l.day.km * 10) / 10,
      kwhPerKm14d: r3(l.kwhPerKm14d), status: this.status(l), activity: this.activity(l), stale: this.isStale(l), ts: l.last.ts,
      plugged: l.plugged,
    };
  }

  counts() {
    const legend = { moving: 0, charging: 0, watch: 0, critical: 0, depot: 0 };
    for (const l of this.vans.values()) legend[this.status(l)]++;
    return {
      all: this.vans.size,
      moving: legend.moving,
      charging: legend.charging,
      attention: legend.watch + legend.critical,
      depot: legend.depot,
      legend,
    };
  }

  // ---- persistence ----------------------------------------------------------------------

  private pendingMinutes: { code: string; m: MinuteAcc }[] = [];
  private pendingDays: { code: string; day: DayTotals }[] = [];

  private queueDay(code: string, day: DayTotals): void {
    this.pendingDays.push({ code, day: { ...day } });
  }

  private async flushRaw(): Promise<void> {
    if (this.raw.length === 0) return;
    const docs = this.raw;
    this.raw = [];
    try {
      await TelemetryRaw.insertMany(docs, { ordered: false, lean: true });
      this.stats.rawWritten += docs.length;
    } catch (err) {
      this.stats.rawFailed += docs.length;
      this.o.log.warn('raw telemetry insert failed', { err, count: docs.length });
    }
  }

  /**
   * Takes the finished minutes (and, when `all`, the current ones) and emits each as a
   * 'minute' event (the anomaly baselines learn from it). flushMinutes writes what it returns;
   * the offline false-alarm sweep calls it directly, with no database.
   */
  takeMinutes(all: boolean): { code: string; m: MinuteAcc }[] {
    const now = this.o.clock.now().getTime();
    for (const live of this.vans.values()) {
      // A minute is finished once its end is 5 s in the past (late messages of a stalled van).
      if (live.min && (all || live.min.start + 65_000 <= now)) {
        this.pendingMinutes.push({ code: live.code, m: live.min });
        live.min = null;
      }
    }
    const minutes = this.pendingMinutes;
    this.pendingMinutes = [];
    for (const { code, m } of minutes) {
      this.o.bus.emit('minute', {
        v: code, start: m.start, tp: m.tSum / m.n, kw: m.kwSum / m.n, sag: m.sagN > 0 ? m.sagSum / m.sagN : null, spd: m.spdSum / m.n,
      });
    }
    return minutes;
  }

  /**
   * Writes finished minutes (and, when `all`, the current ones) into the hour buckets, the
   * hour aggregates, today's per-van totals and today's fleet totals.
   */
  async flushMinutes(all: boolean): Promise<void> {
    const minutes = this.takeMinutes(all);
    const days = this.pendingDays;
    this.pendingDays = [];
    if (minutes.length === 0 && days.length === 0) return;

    const minOps: Parameters<typeof TelemetryMin.bulkWrite>[0] = [];
    const hourOps: Parameters<typeof TelemetryHour.bulkWrite>[0] = [];
    for (const { code, m } of minutes) {
      const h = new Date(Math.floor(m.start / 3_600_000) * 3_600_000);
      const i = Math.floor((m.start - h.getTime()) / 60_000);
      const values: Record<keyof typeof SCALE, number> = {
        lat: m.lat, lon: m.lon, soc: m.soc, tAvg: m.tSum / m.n, tMax: m.tMax, mod: m.modMax, kw: m.kwSum / m.n,
        volt: m.voltSum / m.n, spd: m.spdSum / m.n, km: m.km, kwh: m.kwh,
      };
      const set: Record<string, number | null> = {};
      for (const k of FULL_KEYS) set[`full.${k}.${i}`] = Math.round(values[k] * SCALE[k]);
      set[`slim.t.${i}`] = Math.round((m.tSum / m.n) * 10);
      set[`slim.kw.${i}`] = Math.round((m.kwSum / m.n) * 10);
      set[`slim.sag.${i}`] = m.sagN > 0 ? Math.round((m.sagSum / m.sagN) * 10) : null;
      const nulls = () => Array.from({ length: 60 }, () => null);
      minOps.push({
        updateOne: {
          filter: { v: code, h },
          update: {
            $setOnInsert: {
              full: Object.fromEntries(FULL_KEYS.map((k) => [k, nulls()])),
              slim: { t: nulls(), kw: nulls(), sag: nulls() },
              n: 0,
              expireAt: new Date(h.getTime() + SLIM_RETENTION_DAYS * 86_400_000),
              seeded: false,
            },
          },
          upsert: true,
        },
      });
      minOps.push({ updateOne: { filter: { v: code, h }, update: { $set: set, $inc: { n: 1 } } } });
      // Minute classification by the majority of its samples.
      const cls = m.charge * 2 >= m.n ? 'chargeMin' : m.drive * 2 >= m.n ? 'driveMin' : m.idle * 2 >= m.n ? 'idleMin' : 'stopMin';
      hourOps.push({
        updateOne: {
          filter: { v: code, h },
          update: {
            $inc: { km: r3(m.km), kwh: r3(m.kwh), kwhCharged: r3(m.kwhCh), tSum: Math.round((m.tSum / m.n) * 10) / 10, n: 1, [cls]: 1 },
            $max: { tMax: Math.round(m.tMax * 10) / 10 },
          },
          upsert: true,
        },
      });
      const live = this.vans.get(code);
      if (live && live.day.d === localDay(m.start)) {
        if (cls === 'idleMin') live.day.idleMin++;
        if (cls !== 'chargeMin' && !this.atDepot(live)) live.day.routeMin++;
      }
    }
    if (minOps.length) {
      await TelemetryMin.bulkWrite(minOps, { ordered: true });
      this.stats.minutesWritten += minutes.length;
    }
    if (hourOps.length) await TelemetryHour.bulkWrite(hourOps, { ordered: false });
    await this.writeAir(minutes);
    await this.writeDays(days);
  }

  /** Fleet air per minute (module ⑩): the median of the vans' ambient readings that minute. */
  private async writeAir(minutes: { code: string; m: MinuteAcc }[]): Promise<void> {
    const byMin = new Map<number, number[]>();
    for (const { m } of minutes) if (m.ambN > 0) byMin.set(m.start, [...(byMin.get(m.start) ?? []), m.ambSum / m.ambN]);
    if (byMin.size === 0) return;
    const ops: Parameters<typeof AirMin.bulkWrite>[0] = [];
    for (const [start, xs] of byMin) {
      const h = new Date(Math.floor(start / 3_600_000) * 3_600_000);
      const i = Math.floor((start - h.getTime()) / 60_000);
      const sorted = [...xs].sort((a, b) => a - b);
      const mid = sorted.length >> 1;
      const med = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      ops.push({
        updateOne: {
          filter: { h },
          update: { $setOnInsert: { a: Array.from({ length: 60 }, () => null), expireAt: new Date(h.getTime() + SLIM_RETENTION_DAYS * 86_400_000), seeded: false } },
          upsert: true,
        },
      });
      ops.push({ updateOne: { filter: { h }, update: { $set: { [`a.${i}`]: Math.round(med * 10) } } } });
    }
    await AirMin.bulkWrite(ops, { ordered: true });
  }

  private async writeDays(extra: { code: string; day: DayTotals }[]): Promise<void> {
    const rows = [...extra, ...[...this.vans.values()].map((l) => ({ code: l.code, day: l.day }))];
    const ops: Parameters<typeof VanDaily.bulkWrite>[0] = rows.map(({ code, day }) => ({
      updateOne: {
        filter: { v: code, d: day.d },
        update: {
          $set: {
            km: r2(day.km), kwhDriven: r3(day.kwhDriven), kwhCharged: r3(day.kwhCharged), kwhOffPeak: r3(day.kwhOffPeak),
            idleMin: day.idleMin, routeMin: day.routeMin,
            idlePct: day.routeMin > 0 ? Math.round((day.idleMin / day.routeMin) * 1000) / 10 : 0,
            maxTempC: day.maxTempC === null ? null : Math.round(day.maxTempC * 10) / 10,
            dropsTotal: day.dropsTotal, dropsDone: day.dropsDone, dropsOnTime: day.dropsOnTime,
            seeded: false,
          },
          $setOnInsert: { soh: this.soh.get(code) ?? 100 },
        },
        upsert: true,
      },
    }));
    if (ops.length) await VanDaily.bulkWrite(ops, { ordered: false });
    for (const d of new Set(rows.map((r) => r.day.d))) await this.writeFleetDay(d);
  }

  /** Fleet totals for a live day, from the per-van rows (same formulas as the seeded history). */
  private async writeFleetDay(d: string): Promise<void> {
    const rows = (await VanDaily.find({ d, seeded: { $ne: true } }).lean()).filter((r) => r.km > 0 || r.kwhCharged > 0);
    if (rows.length === 0) return;
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((a, r) => a + f(r), 0);
    const km = sum((r) => r.km);
    const kwhDriven = sum((r) => r.kwhDriven);
    const dieselKg = km * dieselKgPerKm();
    const gridKg = gridKgForKwh(kwhDriven);
    await FleetDaily.updateOne(
      { d },
      {
        $set: {
          vans: rows.length, km: r2(km), kwhDriven: r2(kwhDriven), kwhCharged: r2(sum((r) => r.kwhCharged)),
          kwhOffPeak: r2(sum((r) => r.kwhOffPeak)), idlePct: Math.round((sum((r) => r.idlePct) / rows.length) * 10) / 10,
          dropsDone: sum((r) => r.dropsDone), dropsOnTime: sum((r) => r.dropsOnTime),
          dieselKg: r2(dieselKg), gridKg: r2(gridKg), netKg: r2(dieselKg - gridKg), seeded: false,
        },
      },
      { upsert: true },
    );
  }

  private async snapshot(): Promise<void> {
    const now = this.o.clock.now();
    const ops = [...this.vans.values()].map((l) => ({
      updateOne: {
        filter: { v: l.code },
        update: {
          $set: {
            last: l.last, status: this.status(l), activity: this.activity(l),
            staleSince: this.isStale(l) ? new Date(l.recvAt) : null, kmToday: r2(l.day.km), kwhPerKm14d: l.kwhPerKm14d,
            plugged: l.plugged, ocv: l.ocv.toJSON(), derating: l.derating, updatedAt: now,
          },
        },
        upsert: true,
      },
    }));
    if (ops.length) await VanState.bulkWrite(ops, { ordered: false });
  }

  /** Measured kWh/km over the last 14 complete days (EXT-FLT-05); 0.138 until a van has 20 km. */
  private async refreshKwhPerKm(): Promise<void> {
    const today = localDay(this.o.clock.now());
    const from = localDay(this.o.clock.now().getTime() - 14 * 86_400_000);
    const rows = await VanDaily.aggregate<{ _id: string; km: number; kwh: number }>([
      { $match: { d: { $gte: from, $lt: today } } },
      { $group: { _id: '$v', km: { $sum: '$km' }, kwh: { $sum: '$kwhDriven' } } },
    ]);
    for (const r of rows) if (r.km >= 20) this.kwhPerKm.set(r._id, r.kwh / r.km);
    for (const l of this.vans.values()) l.kwhPerKm14d = this.kwhPerKm.get(l.code) ?? DEFAULT_KWH_PER_KM;
  }

  kwhPerKmOf(code: string): number {
    return this.kwhPerKm.get(code) ?? DEFAULT_KWH_PER_KM;
  }
}
