import { readFile } from 'node:fs/promises';
import { factors, type Pipeline } from '@greenfleet/shared';
import type { Types } from 'mongoose';
import { recordAudit } from '../../core/audit.js';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import { JobRun } from '../../models/jobRun.js';
import { Charger } from '../chargers/model.js';
import { AirMin, EpisodeLabel, TelemetryMin, VanEvent } from '../telemetry/model.js';
import { Van } from '../vans/model.js';
import type { HistoryBucket } from '../anomaly/baselines.js';
import { BACKTEST_DAYS, runBacktest, runHotDay, WARMUP_MS, type BacktestData, type BacktestParams, type BacktestResult, type HotDayResult, type Sensitivity } from './backtest.js';
import { AlertRule, DEFAULT_RULES, GUARD_AIR_C, RULE_KEYS, type RuleDef, type RuleKey, type RuleParams } from './model.js';
import type { RuleStore } from './store.js';

/**
 * Settings › Alert rules and Integrations (module ⑩; EXT-ANM-03, EXT-SET-01…06, EXT-SET-10).
 * Rules are read from the database by the detector's RuleStore; Save writes them, audits the
 * change and reloads the store at once, so new thresholds apply to the next readings.
 */

export interface RulesServiceEnv {
  OCM_API_KEY?: string | undefined;
  GOOGLE_CLIENT_ID?: string | undefined;
  GOOGLE_CLIENT_SECRET?: string | undefined;
  MICROSOFT_CLIENT_ID?: string | undefined;
  MICROSOFT_CLIENT_SECRET?: string | undefined;
  STORAGE_LIMIT_MB: number;
}

/** A user, or the system (id null: the daily demo reset). */
type Actor = { id: string | null; name: string; requestId?: string | null };

/** Fixed actions of the rules without an action select (Q7): only Battery overheating is editable. */
export const FIXED_ACTION: Record<Exclude<RuleKey, 'battery_heat'>, RuleDef['action']> = { low_charge: 'approve', idle: 'alert', telemetry_delay: 'alert' };

export interface RuleInput {
  key: RuleKey;
  enabled: boolean;
  action?: RuleDef['action'];
  audience?: RuleDef['audience'];
  params: RuleParams;
}

export interface DataSources {
  /** Vans with telemetry in the last 3 min. */
  mqttConnected: number;
  fleetSize: number;
  osmDate: string | null;
  ocmKey: boolean;
  tariff: string;
}

export interface BacktestResponse extends BacktestResult {
  hotDay: HotDayResult | null;
}

const CACHE_MS = 10 * 60_000;
/** A finished replay this old is still shown while a new one runs: one day of a 30-day window. */
const STALE_MS = 24 * 3_600_000;
/** Limit and window pairs kept (each is a few hundred bytes). */
const KEEP = 8;
interface Replay { results: BacktestResult[]; hot: Map<Sensitivity, HotDayResult> }

export class RulesService {
  /** Finished replays by limit and window, newest last, and the ones running now. */
  private readonly done = new Map<string, { at: number; replay: Replay }>();
  private readonly running = new Map<string, Promise<Replay>>();

  constructor(
    private readonly d: {
      orgId: Types.ObjectId;
      clock: Clock;
      log: Logger;
      rules: RuleStore;
      pipeline: () => Pipeline | null;
      env: RulesServiceEnv;
      /** server/data/sources.json (OSM download date and licence). */
      sourcesPath: string;
    },
  ) {}

  async list(): Promise<{ rules: RuleDef[]; dataSources: DataSources }> {
    const docs = await AlertRule.find({ orgId: this.d.orgId }).lean();
    const rules = DEFAULT_RULES.map((def) => {
      const doc = docs.find((x) => x.key === def.key);
      if (!doc) return def;
      const params = { ...def.params, ...Object.fromEntries(Object.entries(doc.params ?? {}).filter(([, v]) => typeof v === 'number')) };
      return { key: def.key, enabled: doc.enabled, action: doc.action as RuleDef['action'], audience: doc.audience as RuleDef['audience'], params };
    });
    return { rules, dataSources: await this.dataSources() };
  }

  /** PUT /rules (EXT-SET-01, 03, 04, 05): saved, audited, applied to the next readings. */
  async save(input: RuleInput[], actor: Actor): Promise<{ rules: RuleDef[]; savedAt: string }> {
    const keys = input.map((r) => r.key);
    if (new Set(keys).size !== keys.length) throw new AppError(400, 'VALIDATION', 'Each rule may appear once.');
    const before = (await this.list()).rules;
    const next: RuleDef[] = [];
    for (const r of input) {
      const cur = before.find((b) => b.key === r.key)!;
      if (r.key !== 'battery_heat' && r.action !== undefined && r.action !== FIXED_ACTION[r.key]) {
        throw new AppError(400, 'VALIDATION', 'Only Battery overheating has a choice of action.', { action: 'Only Battery overheating has a choice of action.' });
      }
      const allowed = ALLOWED_PARAMS[r.key];
      const extra = Object.keys(r.params).filter((k) => !allowed.includes(k as keyof RuleParams));
      if (extra.length > 0) throw new AppError(400, 'VALIDATION', `Unknown setting for this rule: ${extra.join(', ')}.`);
      next.push({
        key: r.key, enabled: r.enabled,
        action: r.key === 'battery_heat' ? (r.action ?? cur.action) : FIXED_ACTION[r.key],
        audience: r.audience ?? cur.audience,
        params: { ...cur.params, ...r.params },
      });
    }
    const savedAt = this.d.clock.now();
    await AlertRule.bulkWrite(
      next.map((r) => ({ updateOne: { filter: { orgId: this.d.orgId, key: r.key }, update: { $set: { enabled: r.enabled, action: r.action, audience: r.audience, params: r.params } }, upsert: true } })),
      { ordered: true },
    );
    const changed = next.filter((r) => JSON.stringify(r) !== JSON.stringify(before.find((b) => b.key === r.key)));
    if (changed.length > 0) {
      await recordAudit({
        orgId: this.d.orgId, actor: actor.id ? { type: 'user', id: actor.id } : { type: 'system', id: null }, action: 'rules.update', target: { type: 'org', id: String(this.d.orgId) },
        before: Object.fromEntries(changed.map((r) => [r.key, before.find((b) => b.key === r.key)])), after: Object.fromEntries(changed.map((r) => [r.key, r])),
        requestId: actor.requestId ?? null,
      }, this.d.clock);
    }
    await this.d.rules.reload();
    this.d.log.info('alert rules saved', { by: actor.id, changed: changed.map((r) => r.key) });
    return { rules: (await this.list()).rules, savedAt: savedAt.toISOString() };
  }

  /**
   * Data for the replay: the slim series of the last 30 days and the warm-up day before them, the
   * recorded episodes, the ground-truth labels and the fleet air.
   */
  private async data(): Promise<BacktestData> {
    const from = new Date(this.d.clock.now().getTime() - BACKTEST_DAYS * 86_400_000 - WARMUP_MS);
    const events = await VanEvent.find({ type: { $in: ['heat_event', 'battery_warm', 'bms_derate'] }, at: { $gte: new Date(from.getTime() - 86_400_000) } }, { v: 1, type: 1, at: 1, data: 1, seeded: 1 }).lean();
    const air = new Map<number, (number | null)[]>();
    for (const a of await AirMin.find({ h: { $gte: from } }, { h: 1, a: 1 }).lean()) air.set(a.h.getTime(), a.a as (number | null)[]);
    const labels = await EpisodeLabel.find({ $or: [{ to: null }, { to: { $gte: from } }] }, { v: 1, from: 1, to: 1, kind: 1 }).lean();
    return {
      events: events as never,
      labels: labels.map((l) => ({ v: l.v, from: l.from.getTime(), to: l.to ? l.to.getTime() : null, kind: l.kind })),
      airAt: (start) => {
        const h = Math.floor(start / 3_600_000) * 3_600_000;
        const v = air.get(h)?.[Math.floor((start - h) / 60_000)];
        return v === null || v === undefined ? null : v / 10;
      },
      buckets: () => TelemetryMin.find({ h: { $gte: from } }, { v: 1, h: 1, slim: 1, 'full.spd': 1, seeded: 1 }).sort({ h: 1, v: 1 }).lean().cursor() as unknown as AsyncIterable<HistoryBucket>,
    };
  }

  /**
   * POST /rules/backtest (EXT-SET-02): the replay at the chosen z with the given limit and window,
   * plus the hot-day scenario. One replay scores the three sensitivities. It depends only on the
   * history, the limit and the window, so a finished one answers at once; when it is older than
   * 10 minutes a new one starts in the background, and one older than a day is not shown.
   */
  async backtest(z: Sensitivity, limitC: number, windowMin: number): Promise<BacktestResponse> {
    const heat = this.d.rules.get('battery_heat').params;
    const p: BacktestParams = { limitC, windowMin, guardC: heat.guardC ?? 45, guardAirC: heat.guardAirC ?? GUARD_AIR_C, limitAirC: heat.limitAirC ?? 17 };
    const key = JSON.stringify(p);
    const age = this.d.clock.now().getTime() - (this.done.get(key)?.at ?? -Infinity);
    let next: Promise<Replay> | undefined;
    if (age > CACHE_MS) next = this.running.get(key) ?? this.replay(key, p);
    if (next && age <= STALE_MS) next.catch((err: unknown) => this.d.log.error('backtest failed', { err }));
    const { results, hot } = age <= STALE_MS ? this.done.get(key)!.replay : await next!;
    const r = results.find((x) => x.z === z)!;
    return { ...r, hotDay: hot.get(z) ?? null };
  }

  private replay(key: string, p: BacktestParams): Promise<Replay> {
    const work = (async () => {
      const t0 = performance.now();
      const at = this.d.clock.now().getTime();
      const data = await this.data();
      const deps = { log: quiet, clock: this.d.clock };
      const results = await runBacktest(data, p, deps);
      const replay: Replay = { results, hot: (await runHotDay(data, p, deps)) ?? new Map<Sensitivity, HotDayResult>() };
      this.d.log.info('backtest replayed', { days: results[0]?.days ?? 0, ms: Math.round(performance.now() - t0), ...p });
      this.done.delete(key);
      this.done.set(key, { at, replay });
      for (const k of this.done.keys()) if (this.done.size > KEEP) this.done.delete(k);
      return replay;
    })().finally(() => this.running.delete(key));
    this.running.set(key, work);
    return work;
  }

  /**
   * Starts the backtest for the saved battery rule in the background (at start-up), so Settings
   * shows it without waiting for the replay. Failures are logged, never thrown.
   */
  prime(): void {
    const h = this.d.rules.get('battery_heat').params;
    const z = (h.z ?? 3) as Sensitivity;
    this.backtest(z, h.limitC ?? 50, h.windowMin ?? 15).catch((err: unknown) => this.d.log.error('backtest failed', { err }));
  }

  async dataSources(): Promise<DataSources> {
    const p = this.d.pipeline();
    return {
      mqttConnected: p?.vansReporting ?? 0,
      fleetSize: await Van.countDocuments({}),
      osmDate: (await this.sources())?.date ?? null,
      ocmKey: !!this.d.env.OCM_API_KEY,
      tariff: 'UPERC 2026-27',
    };
  }

  private async sources(): Promise<{ date: string | null; licence: string | null } | null> {
    try {
      const j = JSON.parse(await readFile(this.d.sourcesPath, 'utf8')) as { openStreetMap?: { dataTimestamp?: string; licence?: string } };
      return { date: j.openStreetMap?.dataTimestamp?.slice(0, 10) ?? null, licence: j.openStreetMap?.licence ?? null };
    } catch {
      return null;
    }
  }

  /** GET /integrations (EXT-SET-10): read-only, live. Keys are reported as set / not set only. */
  async integrations() {
    const p = this.d.pipeline();
    const src = await this.sources();
    const [ocmStations, osmStations, guard] = await Promise.all([
      Charger.countDocuments({ source: 'ocm' }),
      Charger.countDocuments({ source: 'osm' }),
      JobRun.findById('storage-guard').lean(),
    ]);
    const g = (guard?.result ?? {}) as { usedMb?: number; sizeMb?: number };
    const usedMb = g.usedMb ?? g.sizeMb ?? null;
    return {
      mqtt: { connected: p?.vansReporting ?? 0, broker: p?.broker ?? false, simulator: p?.simulator ?? 'offline', invalidMsgs: p?.invalid ?? 0 },
      osm: { date: src?.date ?? null, licence: src?.licence ?? null, chargingStations: osmStations },
      ocm: { keySet: !!this.d.env.OCM_API_KEY, stations: ocmStations },
      google: { configured: !!(this.d.env.GOOGLE_CLIENT_ID && this.d.env.GOOGLE_CLIENT_SECRET) },
      microsoft: { configured: !!(this.d.env.MICROSOFT_CLIENT_ID && this.d.env.MICROSOFT_CLIENT_SECRET) },
      tariff: { name: 'UPERC 2026-27, LMV-11(3)', rate: factors.tariffBase.value, status: factors.tariffBase.status },
      storage: {
        usedMb: usedMb === null ? null : Math.round(usedMb * 10) / 10,
        limitMb: this.d.env.STORAGE_LIMIT_MB,
        pct: usedMb === null ? null : Math.round((usedMb / this.d.env.STORAGE_LIMIT_MB) * 1000) / 10,
        lastGuardRun: guard?.at?.toISOString() ?? null,
      },
    };
  }
}

/** Settings a rule may carry (requirements §4); the guard and hot-day offsets are not in the UI but may be tuned. */
const ALLOWED_PARAMS: Record<RuleKey, (keyof RuleParams)[]> = {
  battery_heat: ['z', 'limitC', 'windowMin', 'guardC', 'guardAirC', 'limitAirC'],
  low_charge: ['pct'],
  idle: ['min'],
  telemetry_delay: ['min'],
};

export { RULE_KEYS };

const noop = () => undefined;
const quiet: Logger = { debug: noop, info: noop, warn: noop, error: noop };
