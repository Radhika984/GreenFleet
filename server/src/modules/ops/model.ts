import { Schema, model } from 'mongoose';

/**
 * Delivery plans (planner D1). One document per van per shift; with around-the-clock
 * operations a van can run several shifts a day (seq 1, 2, …).
 */
const dropSchema = new Schema(
  {
    n: { type: Number, required: true },
    nodeId: { type: Number, required: true },
    x: { type: Number, required: true },
    y: { type: Number, required: true },
    place: { type: String, default: null }, // nearest OSM place label
    street: { type: String, default: null }, // OSM street name (null if none nearby)
    parcels: { type: Number, required: true },
    due: { type: Date, required: true },
    trip: { type: Number, required: true },
    status: { type: String, required: true, enum: ['pending', 'delivered', 'skipped'], default: 'pending' },
    deliveredAt: { type: Date, default: null },
  },
  { _id: false },
);

const dayPlanSchema = new Schema(
  {
    v: { type: String, required: true },
    d: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // org-local date of the shift start
    seq: { type: Number, required: true },
    shift: { start: { type: Date, required: true }, end: { type: Date, default: null } },
    drops: { type: [dropSchema], default: [] },
    state: { type: String, required: true, enum: ['active', 'done'], default: 'active' },
  },
  { versionKey: false },
);
dayPlanSchema.index({ v: 1, d: 1, seq: 1 }, { unique: true });
dayPlanSchema.index({ v: 1, state: 1 });
dayPlanSchema.index({ 'shift.start': 1 }, { expireAfterSeconds: 30 * 86400 });
export const DayPlan = model('DayPlan', dayPlanSchema, 'dayPlans');

/**
 * Routes the simulator drives (EXT-RTE-03). The geometry is kept only while the route is
 * active (it is removed on completion); the rest is the trip record (EXT-VEH-07), kept 30 days.
 */
const routeSchema = new Schema(
  {
    v: { type: String, required: true },
    routeId: { type: String, required: true, unique: true },
    purpose: { type: String, required: true, enum: ['drops', 'charge', 'depot', 'reroute'] },
    planId: { type: Schema.Types.ObjectId, default: null },
    trip: { type: Number, default: null },
    from: { type: String, required: true },
    to: { type: String, required: true },
    drops: { type: [Number], default: [] },
    nodeIds: { type: [Number], default: undefined },
    geom: { type: [[Number]], default: undefined },
    lengthM: { type: Number, required: true },
    startedAt: { type: Date, required: true },
    etaAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    targetId: { type: String, default: null },
    createdBy: { type: String, required: true }, // 'operations' | 'autopilot' | user id
    active: { type: Boolean, required: true },
    startOdo: { type: Number, default: null },
    endOdo: { type: Number, default: null },
    kwh: { type: Number, default: 0 },
  },
  { versionKey: false },
);
routeSchema.index({ v: 1, active: 1 });
routeSchema.index({ v: 1, startedAt: -1 });
routeSchema.index({ startedAt: 1 }, { expireAfterSeconds: 30 * 86400 });
export const Route = model('Route', routeSchema, 'routes');
