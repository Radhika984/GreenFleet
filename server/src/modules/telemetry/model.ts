import { Schema, model } from 'mongoose';

/**
 * Per-minute hour buckets (docs/data-api.md §2.3). Values are scaled int32 (×10).
 * `full` is removed after 14 days; the document expires 31 days after its hour (Q12; 31 since module ⑩).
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

/**
 * Fleet air temperature per minute (module ⑩), one hour bucket per hour: the median of the
 * vans' ambient sensors (°C ×10). Air is shared by the whole fleet, so it is kept once, not per
 * van. The backtest uses it for the hot-day guard and forecast target (max(45, air + 14) and
 * max(50, air + 17)), as live does. Kept as long as the slim series (31 days). Seeded hours
 * carry the seed's climate air (the air the seeded minutes were generated with).
 */
const airMinSchema = new Schema(
  {
    h: { type: Date, required: true },
    a: { type: [Number], required: true }, // °C ×10 per minute; null = no van reported
    expireAt: { type: Date, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
airMinSchema.index({ h: 1 }, { unique: true });
airMinSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const AirMin = model('AirMin', airMinSchema, 'airMin');

/** Minute history kept for the backtest: 30 scored days and the 24 h warm-up before them. */
export const SLIM_RETENTION_DAYS = 31;

/**
 * Ground-truth labels for the backtest: abnormal episodes known to be real,
 * not detections. `seed`: the generator's own (severe / warm / mild, with the heat it added);
 * `demo`: an injected demo fault, from injection until the simulator reports it cleared (`to` null
 * while it runs). Normal variation is never labelled. Kept as long as the minutes they label.
 */
const episodeLabelSchema = new Schema(
  {
    v: { type: String, required: true },
    from: { type: Date, required: true },
    to: { type: Date, default: null },
    kind: { type: String, required: true, enum: ['severe', 'warm', 'mild', 'injected'] },
    extraC: { type: Number, default: null },
    peakC: { type: Number, default: null },
    source: { type: String, required: true, enum: ['seed', 'demo'] },
    expireAt: { type: Date, required: true },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
episodeLabelSchema.index({ v: 1, from: 1 }, { unique: true });
episodeLabelSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const EpisodeLabel = model('EpisodeLabel', episodeLabelSchema, 'episodeLabels');

const vanDailySchema = new Schema(
  {
    v: { type: String, required: true },
    d: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // org-local date
    km: { type: Number, required: true },
    kwhDriven: { type: Number, required: true },
    kwhCharged: { type: Number, required: true },
    kwhOffPeak: { type: Number, required: true },
    idlePct: { type: Number, required: true },
    dropsTotal: { type: Number, required: true },
    dropsDone: { type: Number, required: true },
    dropsOnTime: { type: Number, required: true },
    maxTempC: { type: Number, default: null },
    idleMin: { type: Number, default: 0 }, // live days only: idle minutes / on-route minutes give idlePct
    routeMin: { type: Number, default: 0 },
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
    kwhOffPeak: { type: Number, required: true },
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
    // discharge_high / voltage_sag: detections with no Alert rule in Settings, so they are not
    // incidents; they appear only on the van's timeline.
    type: { type: String, required: true, enum: ['battery_warm', 'tyre_rotation', 'service', 'heat_event', 'bms_derate', 'discharge_high', 'voltage_sag'] },
    at: { type: Date, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false },
);
vanEventSchema.index({ v: 1, at: -1 });
export const VanEvent = model('VanEvent', vanEventSchema, 'vanEvents');

/** Raw 1 Hz telemetry, one document per message, kept 1 hour (TTL on t). */
const telemetryRawSchema = new Schema(
  {
    v: { type: String, required: true },
    t: { type: Date, required: true },
    lat: Number,
    lon: Number,
    hdg: Number,
    spd: Number,
    soc: Number,
    tp: Number,
    mt: [Number],
    kw: Number,
    volt: Number,
    odo: Number,
    ts: Number,
  },
  { versionKey: false },
);
telemetryRawSchema.index({ v: 1, t: 1 });
telemetryRawSchema.index({ t: 1 }, { expireAfterSeconds: 3600 });
export const TelemetryRaw = model('TelemetryRaw', telemetryRawSchema, 'telemetryRaw');

/** Per van per hour (kept, C2). Written with $inc once a minute. */
const telemetryHourSchema = new Schema(
  {
    v: { type: String, required: true },
    h: { type: Date, required: true },
    km: { type: Number, default: 0 },
    kwh: { type: Number, default: 0 }, // battery energy used driving
    kwhCharged: { type: Number, default: 0 }, // energy at the charger
    tSum: { type: Number, default: 0 }, // Σ per-minute mean pack °C (avg = tSum / n)
    n: { type: Number, default: 0 }, // minutes with data
    tMax: { type: Number, default: null },
    driveMin: { type: Number, default: 0 },
    idleMin: { type: Number, default: 0 },
    stopMin: { type: Number, default: 0 },
    chargeMin: { type: Number, default: 0 },
  },
  { versionKey: false },
);
telemetryHourSchema.index({ v: 1, h: 1 }, { unique: true });
export const TelemetryHour = model('TelemetryHour', telemetryHourSchema, 'telemetryHour');

/** Latest known state per van, snapshotted from the in-memory cache every 60 s. */
const vanStateSchema = new Schema(
  {
    v: { type: String, required: true, unique: true },
    last: { type: Schema.Types.Mixed, required: true }, // latest telemetry message
    status: { type: String, required: true, enum: ['moving', 'charging', 'depot', 'watch', 'critical'] },
    activity: { type: String, required: true },
    staleSince: { type: Date, default: null },
    kmToday: { type: Number, default: 0 },
    kwhPerKm14d: { type: Number, required: true },
    plugged: { type: Schema.Types.Mixed, default: null },
    derating: { type: Boolean, default: false },
    ocv: { type: Schema.Types.Mixed, default: null }, // rest-sample OCV fit sums (voltage sag)
    updatedAt: { type: Date, required: true },
  },
  { versionKey: false },
);
export const VanState = model('VanState', vanStateSchema, 'vanState');
