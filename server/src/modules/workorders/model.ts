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
