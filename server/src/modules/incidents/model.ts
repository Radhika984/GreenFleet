import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * Incidents and driver pushes (docs/data-api.md §2.4, module ⑤).
 * An incident is opened from a detection (module ③) or a driver report; its state changes use
 * conditional updates (§8), so a concurrent approve and override cannot both win.
 */

export const INCIDENT_TYPES = ['battery_heat', 'pack_hot', 'low_charge', 'idle', 'telemetry_delay', 'driver_report', 'charger_fault'] as const;
export type IncidentType = (typeof INCIDENT_TYPES)[number];
export const MANAGED_BY = ['autopilot', 'approval', 'dispatcher', 'alert'] as const;
export type ManagedBy = (typeof MANAGED_BY)[number];
export const EVENT_KINDS = ['rising', 'detected', 'reroute', 'approval', 'acknowledged', 'planned', 'arrived', 'derate', 'derate_end', 'fault_cleared', 'resolved', 'note'] as const;

const candidateSchema = new Schema(
  {
    optionId: { type: String, required: true },
    kind: { type: String, required: true, enum: ['hub', 'depot'] },
    chargerId: { type: String, default: null },
    name: { type: String, required: true },
    distanceKm: { type: Number, required: true },
    driveMin: { type: Number, required: true },
    waitMin: { type: Number, required: true },
    arrivalPct: { type: Number, required: true },
    score: { type: Number, required: true },
    parts: { distance: Number, wait: Number, arrival: Number, penalty: Number },
    late: { type: Boolean, default: false },
    free: { type: Number, default: null },
    chosen: { type: Boolean, default: false },
    /** Module ⑧ (EXT-CMD-09): a low-charge stop after this drop (null: now), and the minutes it adds. */
    afterDrop: { type: Number, default: null },
    addsMin: { type: Number, default: null },
  },
  { _id: false },
);

const eventSchema = new Schema(
  {
    at: { type: Date, required: true },
    kind: { type: String, required: true, enum: EVENT_KINDS },
    text: { type: String, required: true, maxlength: 160 },
    sub: { type: String, default: '', maxlength: 240 },
    /** "~" in the UI: a planned or estimated time. */
    estimate: { type: Boolean, default: false },
  },
  { _id: false },
);

const incidentSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    code: { type: String, required: true, match: /^INC-\d{4,}$/ },
    vanId: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    type: { type: String, required: true, enum: INCIDENT_TYPES },
    severity: { type: String, required: true, enum: ['critical', 'warning'] },
    state: { type: String, required: true, enum: ['open', 'resolved'] },
    managedBy: { type: String, required: true, enum: MANAGED_BY },
    /** The dispatcher who approved or overrode (managedBy approval → dispatcher). */
    handledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    ruleKey: { type: String, default: null },
    injected: { type: Boolean, default: false },
    seeded: { type: Boolean, default: false },
    openedAt: { type: Date, required: true },
    detectedAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    resolution: { type: String, default: null, maxlength: 160 },
    facts: { type: Schema.Types.Mixed, default: {} },
    candidates: { type: [candidateSchema], default: [] },
    chart: { type: Schema.Types.Mixed, default: null },
    events: { type: [eventSchema], default: [] },
    costs: {
      detourMin: { type: Number, default: null },
      lateDrops: { type: Number, default: null },
    },
    /** The active reroute: re-sent after a simulator re-init while the incident is open. */
    reroute: {
      optionId: { type: String, default: null },
      routeId: { type: String, default: null },
      pushId: { type: String, default: null },
      sentAt: { type: Date, default: null },
      arrivedAt: { type: Date, default: null },
      /** Module ⑧: the stop comes after this drop (low charge), and the depot bay reserved for it. */
      afterDrop: { type: Number, default: null },
      bayN: { type: Number, default: null },
    },
    /** Resolution conditions: fault cleared, derate ended, hottest module < 50 °C. */
    resolve: {
      faultCleared: { type: Boolean, default: false },
      derate: { type: Boolean, default: false },
      hottestC: { type: Number, default: null },
      detectionOpen: { type: Boolean, default: true },
    },
    note: { type: String, default: null, maxlength: 500 },
    /** Set while a dispatcher action runs, so two concurrent actions cannot both win (§8). */
    actionLock: { type: String, default: null },
  },
  { versionKey: false, timestamps: true },
);
incidentSchema.index({ code: 1 }, { unique: true });
incidentSchema.index({ state: 1, openedAt: -1 });
incidentSchema.index({ vanId: 1, openedAt: -1 });

export type IncidentDoc = InferSchemaType<typeof incidentSchema>;
export const Incident = model('Incident', incidentSchema, 'incidents');

const pushSchema = new Schema(
  {
    pushId: { type: String, required: true },
    vanId: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    incidentId: { type: Schema.Types.ObjectId, ref: 'Incident', default: null },
    kind: { type: String, required: true, enum: ['reroute', 'plan', 'message', 'work_order'] },
    payload: { type: Schema.Types.Mixed, default: {} },
    sentAt: { type: Date, required: true },
    acks: { type: [{ _id: false, at: Date, device: String, userId: { type: Schema.Types.ObjectId, default: null } }], default: [] },
    firstAckAt: { type: Date, default: null },
    firstAckDevice: { type: String, default: null },
  },
  { versionKey: false },
);
pushSchema.index({ pushId: 1 }, { unique: true });
pushSchema.index({ vanId: 1, sentAt: -1 });

export const Push = model('Push', pushSchema, 'pushes');
