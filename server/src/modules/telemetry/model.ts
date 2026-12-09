import { Schema, model } from 'mongoose';

/**
 * Per-minute hour buckets (docs/data-api.md §2.3). Values are scaled int32 (×10).
 * `full` is removed after 14 days; the document expires 30 days after its hour (Q12).
 * Seeded buckets (C3) carry seeded: true and only the slim series.
 */
const telemetryMinSchema = new Schema(
  {
    v: { type: String, required: true }, // van code
    h: { type: Date, required: true }, // hour start (UTC)
    n: { type: Number, required: true },
    full: { type: Schema.Types.Mixed, default: undefined },
    slim: {
      t: { type: [Number], required: true }, // pack temperature °C ×10, one per minute
      kw: { type: [Number], required: true }, // discharge kW ×10
      sag: { type: [Number], required: true }, // voltage sag V ×10
    },
    expireAt: { type: Date, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
telemetryMinSchema.index({ v: 1, h: 1 }, { unique: true });
telemetryMinSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
telemetryMinSchema.index({ h: 1 });
export const TelemetryMin = model('TelemetryMin', telemetryMinSchema, 'telemetryMin');

const vanDailySchema = new Schema(
  {
    v: { type: String, required: true },
    d: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // org-local date
    km: { type: Number, required: true },
    kwhDriven: { type: Number, required: true },
    kwhCharged: { type: Number, required: true },
    kwhSolar: { type: Number, required: true },
    idlePct: { type: Number, required: true },
    dropsTotal: { type: Number, required: true },
    dropsDone: { type: Number, required: true },
    dropsOnTime: { type: Number, required: true },
    maxTempC: { type: Number, default: null },
    soh: { type: Number, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
vanDailySchema.index({ v: 1, d: 1 }, { unique: true });
vanDailySchema.index({ d: 1 });
export const VanDaily = model('VanDaily', vanDailySchema, 'vanDaily');

const fleetDailySchema = new Schema(
  {
    d: { type: String, required: true },
    vans: { type: Number, required: true },
    km: { type: Number, required: true },
    kwhDriven: { type: Number, required: true },
    kwhCharged: { type: Number, required: true },
    kwhSolar: { type: Number, required: true },
    idlePct: { type: Number, required: true },
    dropsDone: { type: Number, required: true },
    dropsOnTime: { type: Number, required: true },
    dieselKg: { type: Number, required: true },
    gridKg: { type: Number, required: true },
    netKg: { type: Number, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
fleetDailySchema.index({ d: 1 }, { unique: true });
export const FleetDaily = model('FleetDaily', fleetDailySchema, 'fleetDaily');

const healthMonthlySchema = new Schema(
  {
    v: { type: String, required: true },
    m: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    soh: { type: Number, required: true },
    cycles: { type: Number, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
healthMonthlySchema.index({ v: 1, m: 1 }, { unique: true });
export const HealthMonthly = model('HealthMonthly', healthMonthlySchema, 'healthMonthly');

const vanEventSchema = new Schema(
  {
    v: { type: String, required: true },
    type: { type: String, required: true, enum: ['battery_warm', 'tyre_rotation', 'service', 'heat_event'] },
    at: { type: Date, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
vanEventSchema.index({ v: 1, at: -1 });
export const VanEvent = model('VanEvent', vanEventSchema, 'vanEvents');
