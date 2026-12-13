import { Schema, model } from 'mongoose';

const workshopSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    name: { type: String, required: true },
    kind: { type: String, required: true, enum: ['oem', 'depot'] },
  },
  { versionKey: false },
);
workshopSchema.index({ orgId: 1, name: 1 }, { unique: true });
export const Workshop = model('Workshop', workshopSchema, 'workshops');

/** Work orders (EXT-VEH-08; docs/data-api.md §2.4). Numbered WO-0001… from the `WO` counter (A9). */
const workOrderSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    code: { type: String, required: true, match: /^WO-\d{4,}$/ },
    vanId: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    task: { type: String, required: true, minlength: 3, maxlength: 120 },
    workshopId: { type: Schema.Types.ObjectId, ref: 'Workshop', required: true },
    workshopName: { type: String, required: true },
    slot: {
      id: { type: String, required: true },
      label: { type: String, required: true },
      at: { type: Date, required: true },
    },
    incidentId: { type: Schema.Types.ObjectId, ref: 'Incident', default: null },
    incidentCode: { type: String, default: null },
    coverVanId: { type: String, default: null },
    driverPushId: { type: String, default: null },
    /** When the order was written to the workshop's in-app queue ("Sent to {workshop}"). */
    sentToWorkshopAt: { type: Date, default: null },
    status: { type: String, required: true, enum: ['open', 'completed'], default: 'open' },
    completedAt: { type: Date, default: null },
    /** Null for seeded orders (made from the seeded maintenance history). */
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    createdAt: { type: Date, required: true },
    seeded: { type: Boolean, default: false },
    /** Seeded orders: what was assumed when building them from the history. */
    seededAssumptions: { type: [String], default: undefined },
  },
  { versionKey: false, strict: 'throw' },
);
workOrderSchema.index({ code: 1 }, { unique: true });
workOrderSchema.index({ vanId: 1, createdAt: -1 });
// Kept one year (docs/data-api.md §3), except seeded history, which the seed owns.
workOrderSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 86400, partialFilterExpression: { seeded: false } });
export const WorkOrder = model('WorkOrder', workOrderSchema, 'workOrders');

/**
 * Each workshop's in-app queue: creating a work order writes it here in the
 * same transaction, so "workshop notified" is true without an email service.
 */
const workshopQueueSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    workshopId: { type: Schema.Types.ObjectId, ref: 'Workshop', required: true },
    workOrderId: { type: Schema.Types.ObjectId, ref: 'WorkOrder', required: true },
    code: { type: String, required: true, match: /^WO-\d{4,}$/ },
    vanId: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    task: { type: String, required: true, maxlength: 120 },
    slotLabel: { type: String, required: true },
    slotAt: { type: Date, required: true },
    sentAt: { type: Date, required: true },
    status: { type: String, required: true, enum: ['queued', 'done'], default: 'queued' },
    seeded: { type: Boolean, default: false },
  },
  { versionKey: false, strict: 'throw' },
);
workshopQueueSchema.index({ workOrderId: 1 }, { unique: true });
workshopQueueSchema.index({ workshopId: 1, status: 1, slotAt: 1 });
export const WorkshopQueue = model('WorkshopQueue', workshopQueueSchema, 'workshopQueue');
