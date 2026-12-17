import { Schema, model } from 'mongoose';

const vanSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    code: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    plate: { type: String, required: true, trim: true, uppercase: true },
    model: { type: String, required: true, enum: ['Tata Ace EV'] },
    capacityKwh: { type: Number, required: true },
    driverId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    inServiceSince: { type: Date, required: true },
    /** Odometer when the seed ran (the end of the seeded history). */
    odoKmAtSeed: { type: Number, required: true, min: 0 },
    service: {
      lastServiceAt: { type: Date, default: null },
      lastServiceKm: { type: Number, default: null },
      lastTyreRotationKm: { type: Number, default: null },
    },
    seeded: { type: Boolean, default: false },
    /** Added by a demo session: removed by the daily demo reset. */
    demoAdded: { type: Boolean, default: false },
  },
  { versionKey: false, timestamps: true },
);
vanSchema.index({ code: 1 }, { unique: true });
vanSchema.index({ plate: 1 }, { unique: true });
export const Van = model('Van', vanSchema, 'vans');
