import { Schema, model, type Types } from 'mongoose';

/**
 * Alert rules (docs/data-api.md §2.1, EXT-ANM-03, Q7). Thresholds are read by the detector
 * (module ③); the Settings › Alert rules API and audit come in module ⑩.
 */
export const RULE_KEYS = ['battery_heat', 'low_charge', 'idle', 'telemetry_delay'] as const;
export type RuleKey = (typeof RULE_KEYS)[number];
export type RuleAction = 'auto' | 'approve' | 'alert';

export interface RuleParams {
  z?: number; // battery_heat: alarm z (2.5 | 3.0 | 3.5)
  limitC?: number; // battery_heat: limit 40–60 °C
  windowMin?: number; // battery_heat: forecast window 5–60 min
  guardC?: number; // battery_heat: absolute guard, pack °C that alarms whatever the z
  // battery_heat, hot days: guard = max(guardC, air + guardAirC),
  // forecast target = max(limitC, air + limitAirC). Module ⑩'s hot-day backtest tuned them:
  // guardAirC 14, limitAirC 17 confirmed.
  guardAirC?: number;
  limitAirC?: number;
  pct?: number; // low_charge: 5–50 %
  min?: number; // idle 1–120 min, telemetry_delay 1–60 min
}

export interface RuleDef {
  key: RuleKey;
  enabled: boolean;
  action: RuleAction;
  audience: 'dispatcher' | 'all_dispatchers';
  params: RuleParams;
}

/**
 * Hot-day guard offset: guard = max(45 °C, air + GUARD_AIR_C) (was 12). Reason:
 * module ⑩'s hot-day backtest (packs about 40 °C) gave 117 "High pack temperature" warnings at
 * air + 12 °C and 22 at air + 14 °C, with every real heat event (9 of 9) still caught; the
 * forecast target stays at air + 17 °C (air + 19 °C missed 3 of 9). Re-measured after the
 * replay's first-minute fix and the labelled seed (15 Dec 2026): 100 → 0 warnings (seed of
 * 2030-03-13, 8 of 8 real events caught) and 124 → 0 (seed of 2026-12-15, 3 of 3).
 */
export const GUARD_AIR_C = 14;

/** The design's defaults (Settings › Alert rules, screenshot 20). */
export const DEFAULT_RULES: readonly RuleDef[] = [
  { key: 'battery_heat', enabled: true, action: 'auto', audience: 'dispatcher', params: { z: 3.0, limitC: 50, windowMin: 15, guardC: 45, guardAirC: GUARD_AIR_C, limitAirC: 17 } },
  { key: 'low_charge', enabled: true, action: 'approve', audience: 'dispatcher', params: { pct: 15 } },
  { key: 'idle', enabled: true, action: 'alert', audience: 'dispatcher', params: { min: 10 } },
  { key: 'telemetry_delay', enabled: true, action: 'alert', audience: 'dispatcher', params: { min: 3 } },
];

const alertRuleSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    key: { type: String, required: true, enum: RULE_KEYS },
    enabled: { type: Boolean, required: true },
    action: { type: String, required: true, enum: ['auto', 'approve', 'alert'] },
    audience: { type: String, required: true, enum: ['dispatcher', 'all_dispatchers'] },
    params: {
      z: { type: Number, enum: [2.5, 3.0, 3.5] },
      limitC: { type: Number, min: 40, max: 60 },
      windowMin: { type: Number, min: 5, max: 60 },
      guardC: { type: Number, min: 35, max: 60 },
      guardAirC: { type: Number, min: 5, max: 30 },
      limitAirC: { type: Number, min: 5, max: 30 },
      pct: { type: Number, min: 5, max: 50 },
      min: { type: Number, min: 1, max: 120 },
    },
  },
  { versionKey: false, timestamps: true },
);
alertRuleSchema.index({ orgId: 1, key: 1 }, { unique: true });
export const AlertRule = model('AlertRule', alertRuleSchema, 'alertRules');

/** Inserts any missing default rule for an org (never overwrites a saved rule). */
export async function ensureDefaultRules(orgId: Types.ObjectId): Promise<number> {
  const res = await AlertRule.bulkWrite(
    DEFAULT_RULES.map((r) => ({ updateOne: { filter: { orgId, key: r.key }, update: { $setOnInsert: { orgId, ...r } }, upsert: true } })),
  );
  return res.upsertedCount;
}
