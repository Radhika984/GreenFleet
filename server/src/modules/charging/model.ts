import { Schema, model } from 'mongoose';

/**
 * Charging sessions (data-api §2, module ⑧): planned by the scheduler, then started and ended
 * by the vans (plugged / unplugged events).
 * - `planned`: the scheduler's current plan (replaced on every re-plan, `planVersion`);
 * - `active`: the van is plugged in (actualStart);
 * - `done`: unplugged (actualEnd, kWh at the charger from the SoC change ÷ charge efficiency);
 * - `cancelled`: an urgent stop that was replaced or never reached.
 * Urgent sessions come from incident reroutes (heat, low charge) and never move. Sessions that
 * nobody planned (the operations rule sending a van to charge) are recorded as `source: ops`.
 */
const sessionSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    /** Org-local date of the (planned or actual) start. */
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    vanId: { type: String, required: true },
    where: { type: String, required: true, enum: ['bay', 'hub'] },
    bayN: { type: Number, default: null },
    chargerId: { type: String, default: null },
    plannedStart: { type: Date, default: null },
    plannedEnd: { type: Date, default: null },
    actualStart: { type: Date, default: null },
    actualEnd: { type: Date, default: null },
    kwh: { type: Number, default: 0 },
    offPeakKwh: { type: Number, default: 0 },
    urgent: { type: Boolean, required: true, default: false },
    movable: { type: Boolean, required: true, default: true },
    fromPct: { type: Number, default: null },
    toPct: { type: Number, default: null },
    powerKw: { type: Number, default: null },
    planVersion: { type: Number, default: null },
    /** A planned top-up operations has acted on (the van is on its way): it no longer moves. */
    dispatchedAt: { type: Date, default: null },
    mode: { type: String, enum: ['smart', 'unmanaged', null], default: null },
    status: { type: String, required: true, enum: ['planned', 'active', 'done', 'cancelled'] },
    source: { type: String, required: true, enum: ['plan', 'urgent', 'ops'] },
    reason: { type: String, enum: ['heat', 'low', null], default: null },
    incidentCode: { type: String, default: null },
    label: { type: String, default: null },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false },
);
sessionSchema.index({ date: 1, vanId: 1 });
sessionSchema.index({ status: 1, vanId: 1 });
sessionSchema.index({ plannedStart: 1 });
// 30 days, like routes and day plans (the daily aggregates keep the energy for longer).
sessionSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86400 });
export const ChargingSession = model('ChargingSession', sessionSchema, 'chargingSessions');
