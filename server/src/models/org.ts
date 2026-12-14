import { Schema, model, type InferSchemaType } from 'mongoose';

const orgSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    depot: {
      name: { type: String, required: true, trim: true, maxlength: 80 },
      lat: { type: Number, required: true, min: -90, max: 90 },
      lon: { type: Number, required: true, min: -180, max: 180 },
      nodeId: { type: Number, default: null },
    },
    timeZone: { type: String, required: true, default: 'Asia/Kolkata' },
    autopilot: {
      enabled: { type: Boolean, required: true, default: false },
      changedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      changedAt: { type: Date, default: null },
    },
    chargingPolicy: {
      // Values are set by the seed (module ①) and edited in Settings › Charging policy.
      targetPct: { type: Number, required: true, min: 50, max: 100 },
      preferSolar: { type: Boolean, required: true },
      maxBays: { type: Number, required: true, min: 1, max: 8 },
      maxKw: { type: Number, required: true, min: 1 },
    },
    /** Smart scheduling switch on Charging (EXT-CHS-03, module ⑧); on unless turned off. */
    smartCharging: {
      enabled: { type: Boolean, required: true, default: true },
      changedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      changedAt: { type: Date, default: null },
    },
    dispatchPhone: { type: String, trim: true, maxlength: 20, default: null },
  },
  { timestamps: true, strict: 'throw' },
);

export type OrgDoc = InferSchemaType<typeof orgSchema>;
export const Org = model('Org', orgSchema, 'orgs');
