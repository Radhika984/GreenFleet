import type { Telemetry } from '@greenfleet/shared';
import type { Bus, Detection, DetectionKind } from '../../core/bus.js';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/log.js';
import type { RuleStore } from '../rules/store.js';
import { GUARD_AIR_C } from '../rules/model.js';
import type { Ingest } from '../telemetry/ingest.js';
import { VanEvent } from '../telemetry/model.js';
import type { Baselines } from './baselines.js';
import { ModeGroupSettle, dischargeOf, ewKwStep, fleetMedian, forecast, loadParts, modeOf, sagPerKwOf, thermalModeOf, type Load, type Metric, type Mode } from './stats.js';

/**
 * Anomaly detection and forecast (module ③; FR-02, EXT-ANM-01…04, data-api §7).
 *
 * On every 1 Hz sample: z of the pack's excess over the fleet median pack temperature (same
 * mode; all reporting vans when fewer than 5 are in it), of discharge per km and of sag per kW,
 * against the van's own baseline for the current mode (the fleet's until the van has 120
 * minutes), and the 5-minute temperature trend. A battery heat detection opens when, for 10
 * consecutive seconds, z ≥ the rule's z or the forecast crosses the limit within the rule's
 * window. A pack at the absolute guard (max(45 °C, air + 14 °C); 12 until 15 Dec 2026) or above with z below the
 * rule's z opens a separate "High pack temperature" detection (`pack_hot`, warning; owner,
 * 12 Dec 2026): the guard is a safety limit on the actual temperature, so a fleet-wide problem
 * still alarms, but a pack that is hot only because it works hard on a hot day is not a fault.
 * Threshold rules (low charge, idle, telemetry delayed) open at their boundary.
 * Detections go on the bus; module ⑤ turns them into incidents.
 */

export const DEBOUNCE_SAMPLES = 10; // 10 consecutive 1 Hz samples
export const CLEAR_Z = 2.0; // an episode ends after 2 min below this (and no forecast crossing)
export const CLEAR_SAMPLES = 120;
export const WARM_Z = 2.5; // "battery warm" episodes (predicted maintenance, data-api §7)
export const WARM_MIN_MS = 60_000;
export const CHART_STEP_MS = 10_000;
export const CHART_SPAN_MS = 30 * 60_000;
export const DELAY_CHECK_MS = 5000;
/** A heat alarm stays open while any module is at or above this. */
export const HOT_MODULE_C = 50;

/** Hot-day heat target: max(fixed °C, ambient + offset); the fixed value without a sensor reading. */
export function heatTarget(fixedC: number, ambientC: number | null, offsetC: number): number {
  return ambientC === null ? fixedC : Math.max(fixedC, Math.round((ambientC + offsetC) * 10) / 10);
}

const METRIC_KIND: Record<Exclude<Metric, 'packExcess'>, DetectionKind> = { discharge: 'discharge_high', sagPerKw: 'voltage_sag' };

interface Episode {
  run: number; // consecutive samples meeting the condition
  open: boolean;
  openedAt: number;
  clearRun: number;
}
const episode = (): Episode => ({ run: 0, open: false, openedAt: 0, clearRun: 0 });

interface Watch {
  /** Latest sample (pack °C, thermal mode, 8-min loads), for the fleet median. */
  cur: { t: number; tp: number; mode: Mode; ld: number; lc: number } | null;
  /**
   * Driving kW and charging kW, each averaged over the thermal time constant (fix D, owner
   * 12 Dec 2026). Their difference is the signed average (the thermal mode), their sum the
   * |kW| average; each is a load for the load adjustment, with its own β.
   */
  ewD: number | null;
  ewC: number | null;
  /**
   * Per minute start: sums of the raw excess and the load differences, the thermal mode at its
   * end, and whether any second of it was in a heat or warm episode, a BMS derate or had a
   * module ≥ 50 °C (then neither the baseline nor the β fit learns from it).
   */
  excessByMin: Map<number, { sum: number; n: number; loadSumD: number; loadSumC: number; loadN: number; mode: Mode; held: boolean }>;
  /**
   * Last 6 min of pack temperature on the van's own clock (`t` = van time, ms): each sample's clock gap ×
   * its time scale. Under the demo's 30× pacing a clock second is 30 van seconds, so a fit on clock time
   * would show a 30× steeper trend; the forecast is fitted here and its crossing converted back to the clock.
   */
  temps: { t: number; c: number }[];
  /** The van's own clock (ms), advanced by clock gap × time scale. */
  vanT: number;
  chart: [number, number][]; // 10 s points over 30 min
  heat: Episode;
  /** Pack at the guard with z below the rule's z: "High pack temperature" (warning). */
  packHot: Episode;
  metric: Record<Exclude<Metric, 'packExcess'>, Episode>;
  warm: { since: number | null; endAt: number; peakC: number; maxZ: number; below: number; escalated: boolean };
  rule: { low_charge: boolean; idle: boolean; telemetry_delay: boolean };
  last: {
    t: number;
    mode: Mode;
    z: Record<Metric, number | null>;
    baseline: 'van' | 'fleet' | null;
    medianC: number;
    excessC: number;
    /** β_d · ΔL_d + β_c · ΔL_c, °C: the part of the excess explained by working harder. */
    loadAdjC: number;
    beta: { drive: { value: number; source: 'van' | 'fleet' | 'none' }; charge: { value: number; source: 'van' | 'fleet' | 'none' }; r2: number | null };
    loadDiff: Load | null;
    /** °C per minute of van time: the pack's real rate, also under demo pacing. */
    slopeCPerMin: number | null;
    /** Clock time (ms) of the crossing, at the time scale in force. */
    forecastAt: number | null;
    timeScale: number;
  } | null;
}

export interface DetectorDeps {
  bus: Bus;
  ingest: Ingest;
  baselines: Baselines;
  rules: RuleStore;
  log: Logger;
  clock: Clock;
  /**
   * Simulator gate for "Telemetry delayed". When given: while the simulator
   * reports offline no per-van delay opens (one outage, shown in /api/health and Settings › Data
   * sources), and after it comes back online per-van delays resume after `graceMs`. Without it
   * (the offline sweep, unit tests) every van is checked as before.
   */
  simulatorGate?: { onlineSince: () => number | null; graceMs: number };
}

/** Grace after the simulator comes back online before per-van delays can open. */
export const SIM_RECONNECT_GRACE_MS = 2 * 60_000;

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

export class Detector {
  private readonly watches = new Map<string, Watch>();
  private readonly off: (() => void)[] = [];
  private timers: NodeJS.Timeout[] = [];
  private readonly writes: Promise<unknown>[] = [];
  private readonly settle = new ModeGroupSettle();
  private settled: { at: number; ready: Record<Mode, boolean> } | null = null;

  constructor(private readonly d: DetectorDeps) {}

  /** Must start after the ingest, so the ingest has applied a sample before it is scored. */
  start(): void {
    this.off.push(this.d.bus.on('telemetry', (t) => this.onTelemetry(t)));
    this.off.push(
      this.d.bus.on('minute', (m) => {
        const w = this.watches.get(m.v);
        if (!w) return;
        const ex = w.excessByMin.get(m.start);
        for (const k of w.excessByMin.keys()) if (k <= m.start) w.excessByMin.delete(k);
        // Minutes with an episode, a derate or a hot module never teach the baseline or the β
        // fit that a fault is normal.
        if (!ex || ex.held || w.heat.open || w.warm.since !== null) return;
        const loadDiff = ex.loadN === ex.n ? { d: ex.loadSumD / ex.loadN, c: ex.loadSumC / ex.loadN } : null;
        this.d.baselines.add({ v: m.v, start: m.start, excess: ex.sum / ex.n, kw: m.kw, sag: m.sag, spd: m.spd, tMode: ex.mode, loadDiff });
      }),
    );
    this.timers.push(setInterval(() => this.checkDelays(), DELAY_CHECK_MS));
    this.timers.push(setInterval(() => void this.d.baselines.save().catch((err: unknown) => this.d.log.error('baselines save failed', { err })), 60_000));
    for (const t of this.timers) t.unref();
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    for (const f of this.off) f();
    await Promise.allSettled(this.writes);
    await this.d.baselines.save();
  }

  private watch(v: string): Watch {
    let w = this.watches.get(v);
    if (!w) {
      w = {
        cur: null, ewD: null, ewC: null, excessByMin: new Map(), temps: [], vanT: 0, chart: [], heat: episode(), packHot: episode(), metric: { discharge: episode(), sagPerKw: episode() },
        warm: { since: null, endAt: 0, peakC: 0, maxZ: 0, below: 0, escalated: false },
        rule: { low_charge: false, idle: false, telemetry_delay: false }, last: null,
      };
      this.watches.set(v, w);
    }
    return w;
  }

  /** Fleet median pack temperature now, over the vans that are reporting (not stale). */
  private median(mode: Mode, now: number) {
    const staleMs = this.d.ingest.staleMs();
    const vans: { tp: number; mode: Mode; ld: number; lc: number }[] = [];
    for (const w of this.watches.values()) if (w.cur && now - w.cur.t <= staleMs) vans.push(w.cur);
    // Join hysteresis (stats.ts MODE_GROUP_SETTLE_MS): updated once per second of telemetry.
    const sec = Math.floor(now / 1000);
    if (this.settled?.at !== sec) this.settled = { at: sec, ready: this.settle.update(vans.map((x) => x.mode), now) };
    return fleetMedian(vans, mode, this.settled.ready[mode])!;
  }

  private z(v: string, mode: Mode, metric: Metric, x: number | null) {
    if (x === null) return { z: null, source: null };
    const s = this.d.baselines.stat(v, mode, metric);
    return s ? { z: s.stat.z(x, metric), source: s.source } : { z: null, source: null };
  }

  onTelemetry(t: Telemetry): void {
    const live = this.d.ingest.vans.get(t.id);
    if (!live || live.last.t !== t.t) return; // the ingest ignored it (duplicate, out of order)
    const v = t.id;
    const w = this.watch(v);
    const mode = modeOf(t.kw, t.spd); // this second's mode: discharge and sag
    const dtS = w.cur ? Math.min(5, (t.t - w.cur.t) / 1000) * t.ts : 0;
    const vanGapMs = w.cur ? Math.max(0, t.t - w.cur.t) * t.ts : 0; // van time since the last sample
    const parts = loadParts(t.kw);
    w.ewD = ewKwStep(w.ewD, parts.d, dtS);
    w.ewC = ewKwStep(w.ewC, parts.c, dtS);
    const tMode = thermalModeOf(w.ewD - w.ewC, w.ewD + w.ewC); // thermal mode: pack temperature
    w.cur = { t: t.t, tp: t.tp, mode: tMode, ld: w.ewD, lc: w.ewC };
    const med = this.median(tMode, t.t);
    const excess = t.tp - med.medianC;
    // Load adjustment (two loads, fix D): the excess explained by higher
    // 8-min driving or charging loads than the comparison group's medians is normal; z is
    // taken on what is left.
    const loadDiff: Load | null = med.medianLoad === null ? null : { d: w.ewD - med.medianLoad.d, c: w.ewC - med.medianLoad.c };
    const xs = this.d.baselines.excessStat(v, tMode);
    const bD = xs?.beta.drive ?? { beta: 0, source: 'none' as const };
    const bC = xs?.beta.charge ?? { beta: 0, source: 'none' as const };
    const loadAdj = loadDiff === null ? 0 : bD.beta * loadDiff.d + bC.beta * loadDiff.c;
    const hotModule = Math.max(...t.mt) >= HOT_MODULE_C;
    const mStart = Math.floor(t.t / 60_000) * 60_000;
    const acc = w.excessByMin.get(mStart) ?? { sum: 0, n: 0, loadSumD: 0, loadSumC: 0, loadN: 0, mode: tMode, held: false };
    acc.sum += excess;
    acc.n++;
    if (loadDiff !== null) {
      acc.loadSumD += loadDiff.d;
      acc.loadSumC += loadDiff.c;
      acc.loadN++;
    }
    acc.mode = tMode;
    if (w.heat.open || w.warm.since !== null || live.derating || hotModule) acc.held = true;
    w.excessByMin.set(mStart, acc);

    // History for the forecast and the incident chart.
    w.vanT += vanGapMs;
    w.temps.push({ t: w.vanT, c: t.tp });
    while (w.temps.length > 0 && w.temps[0]!.t < w.vanT - 6 * 60_000) w.temps.shift();
    const lastPoint = w.chart[w.chart.length - 1];
    if (!lastPoint || t.t - lastPoint[0] >= CHART_STEP_MS) w.chart.push([t.t, t.tp]);
    while (w.chart.length > 0 && w.chart[0]![0] < t.t - CHART_SPAN_MS) w.chart.shift();

    // A telemetry delay ends with the first message.
    if (w.rule.telemetry_delay) this.clear(w, 'telemetry_delay', v, t.t, 'telemetry resumed');

    const heatRule = this.d.rules.get('battery_heat');
    const ruleZ = heatRule.params.z ?? 3;
    const windowMs = (heatRule.params.windowMin ?? 15) * 60_000;
    // Hot days: the guard and the forecast target follow the van's
    // ambient sensor; in December they stay at the fixed 45 / 50 °C.
    const amb = t.amb ?? null;
    const guardC = heatTarget(heatRule.params.guardC ?? 45, amb, heatRule.params.guardAirC ?? GUARD_AIR_C);
    const limitC = heatTarget(heatRule.params.limitC ?? 50, amb, heatRule.params.limitAirC ?? 17);

    const zt = xs ? { z: xs.stat.z(excess - loadAdj, 'packExcess'), source: xs.source } : { z: null, source: null };
    const zd = this.z(v, mode, 'discharge', dischargeOf(t.kw, t.spd));
    const zs = this.z(v, mode, 'sagPerKw', sagPerKwOf(live.sag, t.kw));
    // Fitted on van time; the crossing goes back to the clock at this second's scale (1 except for a
    // paced demo van, whose arrival is rescaled the same way).
    const fcVan = forecast(w.temps, limitC);
    const fc = { ...fcVan, crossAt: fcVan.crossAt === null ? null : t.t + (fcVan.crossAt - w.vanT) / t.ts };
    const crossSoon = fcVan.crossAt !== null && fcVan.crossAt - w.vanT <= windowMs;
    w.last = { t: t.t, mode: tMode, z: { packExcess: zt.z, discharge: zd.z, sagPerKw: zs.z }, baseline: zt.source, medianC: med.medianC, excessC: excess, loadAdjC: loadAdj, beta: { drive: { value: bD.beta, source: bD.source }, charge: { value: bC.beta, source: bC.source }, r2: xs?.beta.r2 ?? null }, loadDiff, slopeCPerMin: fc.slopeCPerMin, forecastAt: fc.crossAt, timeScale: t.ts };

    // ---- battery heat ------------------------------------------------------------------
    const zHot = zt.z !== null && zt.z >= ruleZ;
    const guardHot = t.tp >= guardC;
    const hot = heatRule.enabled && (zHot || crossSoon);
    const h = w.heat;
    h.run = hot ? h.run + 1 : 0;
    const hottest = t.mt.indexOf(Math.max(...t.mt));
    const facts = () => ({
      caughtC: r1(t.tp), marginC: r1(limitC - t.tp), limitC, ruleZ, guardC, z: zt.z === null ? null : r2(zt.z),
      fleetMedianC: r1(med.medianC), excessC: r1(excess), medianScope: med.scope, medianVans: med.n,
      trigger: zHot ? 'z' : crossSoon ? 'forecast' : 'guard', guardHot, forecastAt: fc.crossAt === null ? null : Math.round(fc.crossAt), forecastSteadyC: fc.steadyC === null ? null : r1(fc.steadyC),
      trendCPerMin: fc.slopeCPerMin === null ? null : r2(fc.slopeCPerMin), mode: tMode, baseline: zt.source,
      zDischarge: zd.z === null ? null : r2(zd.z), zSagPerKw: zs.z === null ? null : r2(zs.z),
      hottestModule: hottest + 1, hottestC: r1(t.mt[hottest]!), timeScale: t.ts, ambientC: amb,
      loadDiffDriveKw: loadDiff === null ? null : r2(loadDiff.d), loadDiffChargeKw: loadDiff === null ? null : r2(loadDiff.c),
      betaDriveCPerKw: r2(bD.beta), betaDriveSource: bD.source, betaChargeCPerKw: r2(bC.beta), betaChargeSource: bC.source,
      loadAdjC: r1(loadAdj), adjExcessC: r1(excess - loadAdj),
    });
    if (!h.open && h.run >= DEBOUNCE_SAMPLES) {
      h.open = true;
      h.openedAt = t.t;
      h.clearRun = 0;
      if (w.warm.since !== null) w.warm.escalated = true;
      const f = facts();
      // The chart holds the detection's own reading, so its marker shows the temperature in the facts.
      if (w.chart[w.chart.length - 1]?.[0] !== t.t) w.chart.push([t.t, t.tp]);
      // A "High pack temperature" alarm already open becomes this heat alarm.
      if (w.packHot.open) {
        w.packHot.open = false;
        w.packHot.run = 0;
        this.d.bus.emit('detectionCleared', { kind: 'pack_hot', v, at: t.t, reason: 'escalated to a battery heat alarm' });
      }
      this.open(
        { kind: 'battery_heat', v, at: t.t, facts: f, chart: { band: this.d.baselines.band(v, tMode, med.medianC, loadAdj), points: [...w.chart], limitC, forecastAt: f.forecastAt } },
        { type: 'heat_event', data: f },
      );
    } else if (h.open) {
      // Never clear while the BMS reports a derate or any module is ≥ 50 °C:
      // under BMS protection the pack mean falls back while the faulty module stays hot.
      const protecting = live.derating || hotModule;
      const calm = (zt.z === null || zt.z < CLEAR_Z) && !crossSoon && !guardHot && !protecting;
      h.clearRun = calm ? h.clearRun + 1 : 0;
      if (h.clearRun >= CLEAR_SAMPLES) {
        h.open = false;
        h.run = 0;
        this.d.bus.emit('detectionCleared', { kind: 'battery_heat', v, at: t.t, reason: 'temperature back in its normal range' });
      }
    }

    // ---- high pack temperature (guard with z below the rule's z; ) --------
    // A safety limit on the actual temperature, a warning: the pack really is hot, but its z
    // says it is normal for its load and the fleet (e.g. a hard drive on a 38 °C day, or the
    // whole fleet at a depot with failed cooling). It is not opened while a heat alarm is.
    const ph = w.packHot;
    ph.run = heatRule.enabled && guardHot && !h.open ? ph.run + 1 : 0;
    if (!ph.open && ph.run >= DEBOUNCE_SAMPLES) {
      ph.open = true;
      ph.openedAt = t.t;
      ph.clearRun = 0;
      this.open({ kind: 'pack_hot', v, at: t.t, facts: { ...facts(), trigger: 'guard', severity: 'warning' } });
    } else if (ph.open) {
      ph.clearRun = t.tp < guardC ? ph.clearRun + 1 : 0;
      if (ph.clearRun >= CLEAR_SAMPLES) {
        ph.open = false;
        ph.run = 0;
        this.d.bus.emit('detectionCleared', { kind: 'pack_hot', v, at: t.t, reason: 'pack below the guard' });
      }
    }

    // ---- battery warm (self-resolving episodes, z ≥ 2.5 for ≥ 60 s) -------------------------
    const wm = w.warm;
    if (zt.z !== null && zt.z >= WARM_Z) {
      if (wm.since === null) Object.assign(wm, { since: t.t, peakC: t.tp, maxZ: zt.z, below: 0, escalated: h.open });
      wm.peakC = Math.max(wm.peakC, t.tp);
      wm.maxZ = Math.max(wm.maxZ, zt.z);
      wm.below = 0;
    } else if (wm.since !== null) {
      if (wm.below === 0) wm.endAt = t.t; // the first sample back below ends the episode
      wm.below++;
      if (wm.below >= 60) {
        const dur = wm.endAt - wm.since;
        if (dur >= WARM_MIN_MS && !wm.escalated) {
          this.record(v, 'battery_warm', new Date(wm.since), { peakC: r1(wm.peakC), maxZ: r2(wm.maxZ), durationS: Math.round(dur / 1000), selfResolved: true });
        }
        wm.since = null;
      }
    }

    // ---- discharge and sag per kW (same sensitivity as the battery rule) ----------------------
    for (const [metric, zr] of [['discharge', zd], ['sagPerKw', zs]] as const) {
      const ep = w.metric[metric];
      const high = heatRule.enabled && zr.z !== null && zr.z >= ruleZ;
      ep.run = high ? ep.run + 1 : 0;
      if (!ep.open && ep.run >= DEBOUNCE_SAMPLES) {
        ep.open = true;
        ep.openedAt = t.t;
        ep.clearRun = 0;
        this.open({ kind: METRIC_KIND[metric], v, at: t.t, facts: { metric, z: r2(zr.z!), ruleZ, mode, baseline: zr.source, kw: t.kw, spd: t.spd } });
      } else if (ep.open) {
        ep.clearRun = zr.z === null || zr.z < CLEAR_Z ? ep.clearRun + 1 : 0;
        if (ep.clearRun >= CLEAR_SAMPLES) {
          ep.open = false;
          ep.run = 0;
          this.d.bus.emit('detectionCleared', { kind: METRIC_KIND[metric], v, at: t.t, reason: 'back in its normal range' });
        }
      }
    }

    // ---- threshold rules ----------------------------------------------------------------
    const low = this.d.rules.get('low_charge');
    const dropsLeft = live.day.dropsTotal - live.day.dropsDone;
    const lowNow = low.enabled && t.soc < (low.params.pct ?? 15) && dropsLeft > 0 && !live.plugged;
    if (lowNow && !w.rule.low_charge) {
      w.rule.low_charge = true;
      this.open({ kind: 'low_charge', v, at: t.t, facts: { soc: t.soc, pct: low.params.pct ?? 15, dropsLeft, rangeKm: Math.round(this.d.ingest.rangeKm(live)) } });
    } else if (!lowNow && w.rule.low_charge) {
      this.clear(w, 'low_charge', v, t.t, live.plugged ? 'charging' : dropsLeft === 0 ? 'no drops left' : 'charge above the threshold');
    }

    const idle = this.d.rules.get('idle');
    const idleMs = (idle.params.min ?? 10) * 60_000;
    const idleNow = idle.enabled && live.idleSince !== null && t.t - live.idleSince > idleMs;
    if (idleNow && !w.rule.idle) {
      w.rule.idle = true;
      this.open({ kind: 'idle', v, at: t.t, facts: { idleSince: live.idleSince, min: idle.params.min ?? 10, idleMin: r1((t.t - live.idleSince!) / 60_000) } });
    } else if (!idleNow && w.rule.idle) {
      this.clear(w, 'idle', v, t.t, 'moving again');
    }
  }

  /** "Telemetry delayed": no message for longer than the rule's minutes (checked every 5 s). */
  checkDelays(): void {
    const rule = this.d.rules.get('telemetry_delay');
    if (!rule.enabled) return;
    const ms = (rule.params.min ?? 3) * 60_000;
    const now = this.d.clock.now().getTime();
    const gate = this.d.simulatorGate;
    if (gate) {
      const since = gate.onlineSince();
      if (since === null || now - since < gate.graceMs) return;
    }
    for (const live of this.d.ingest.vans.values()) {
      const w = this.watch(live.code);
      if (!w.rule.telemetry_delay && now - live.recvAt > ms) {
        w.rule.telemetry_delay = true;
        this.open({ kind: 'telemetry_delay', v: live.code, at: now, facts: { lastMessageAt: live.recvAt, min: rule.params.min ?? 3, silentMin: r1((now - live.recvAt) / 60_000) } });
      }
    }
  }

  private open(det: Detection, event?: { type: 'heat_event'; data: Record<string, unknown> }): void {
    this.d.log.info('detection', { kind: det.kind, van: det.v, ...det.facts });
    if (event) this.record(det.v, event.type, new Date(det.at), event.data);
    this.d.bus.emit('detection', det);
  }

  private clear(w: Watch, kind: 'low_charge' | 'idle' | 'telemetry_delay', v: string, at: number, reason: string): void {
    w.rule[kind] = false;
    this.d.bus.emit('detectionCleared', { kind, v, at, reason });
  }

  private record(v: string, type: 'heat_event' | 'battery_warm', at: Date, data: Record<string, unknown>): void {
    const p = VanEvent.create({ v, type, at, data, seeded: false }).catch((err: unknown) => this.d.log.error('van event write failed', { err, van: v, type }));
    this.writes.push(p);
    if (this.writes.length > 100) this.writes.splice(0, 50);
  }

  /** Live anomaly state of a van (Vehicle page, incident facts). */
  state(v: string) {
    const w = this.watches.get(v);
    if (!w?.last) return null;
    return {
      ...w.last,
      band: this.d.baselines.band(v, w.last.mode, w.last.medianC, w.last.loadAdjC),
      open: {
        battery_heat: w.heat.open, pack_hot: w.packHot.open, discharge_high: w.metric.discharge.open, voltage_sag: w.metric.sagPerKw.open,
        low_charge: w.rule.low_charge, idle: w.rule.idle, telemetry_delay: w.rule.telemetry_delay,
      },
    };
  }

  /** The live chart series of a van: 10 s points over the last 30 min and the current forecast (Incident chart). */
  series(v: string): { points: [number, number][]; forecastAt: number | null; trendCPerMin: number | null; timeScale: number } | null {
    const w = this.watches.get(v);
    if (!w?.last) return null;
    const { forecastAt, slopeCPerMin, timeScale } = w.last;
    return { points: [...w.chart], forecastAt: forecastAt === null ? null : Math.round(forecastAt), trendCPerMin: slopeCPerMin === null ? null : r2(slopeCPerMin), timeScale };
  }

  /**
   * Restores open alarms after a restart, from the open incidents that hold
   * them, before the first sample is scored: the alarm continues (it clears by its usual rule)
   * instead of being raised a second time. Returns how many were restored.
   */
  restore(alarms: { v: string; kind: DetectionKind; openedAt: number }[]): number {
    let n = 0;
    for (const a of alarms) {
      const w = this.watch(a.v);
      const ep = a.kind === 'battery_heat' ? w.heat : a.kind === 'pack_hot' ? w.packHot : a.kind === 'discharge_high' ? w.metric.discharge : a.kind === 'voltage_sag' ? w.metric.sagPerKw : null;
      if (ep) Object.assign(ep, { open: true, openedAt: a.openedAt, run: DEBOUNCE_SAMPLES, clearRun: 0 });
      else if (a.kind === 'low_charge' || a.kind === 'idle' || a.kind === 'telemetry_delay') w.rule[a.kind] = true;
      else continue;
      n++;
    }
    if (n) this.d.log.info('open alarms restored', { alarms: alarms.map((a) => `${a.v}:${a.kind}`) });
    return n;
  }

  /**
   * A demo injection starts a new episode on this van (decisions D-002): an alarm still held from an
   * earlier one (its incident already closed, e.g. by the daily demo reset, the pack still cooling)
   * ends silently, so the injected fault opens a new incident. Without this an injection while the
   * old alarm was still clearing opened no incident. Returns whether an alarm was open.
   */
  release(v: string, kind: DetectionKind): boolean {
    const w = this.watches.get(v);
    if (!w) return false;
    const ep = kind === 'battery_heat' ? w.heat : kind === 'pack_hot' ? w.packHot : kind === 'discharge_high' ? w.metric.discharge : kind === 'voltage_sag' ? w.metric.sagPerKw : null;
    if (ep) {
      if (!ep.open) return false;
      Object.assign(ep, { open: false, run: 0, clearRun: 0 });
    } else if (kind === 'low_charge' || kind === 'idle' || kind === 'telemetry_delay') {
      if (!w.rule[kind]) return false;
      w.rule[kind] = false;
    } else return false;
    this.d.log.info('alarm released', { van: v, kind });
    return true;
  }

  /** Every detection currently open. */
  openDetections(): { v: string; kind: DetectionKind }[] {
    const out: { v: string; kind: DetectionKind }[] = [];
    for (const [v, w] of this.watches) {
      if (w.heat.open) out.push({ v, kind: 'battery_heat' });
      if (w.packHot.open) out.push({ v, kind: 'pack_hot' });
      if (w.metric.discharge.open) out.push({ v, kind: 'discharge_high' });
      if (w.metric.sagPerKw.open) out.push({ v, kind: 'voltage_sag' });
      for (const k of ['low_charge', 'idle', 'telemetry_delay'] as const) if (w.rule[k]) out.push({ v, kind: k });
    }
    return out;
  }
}
