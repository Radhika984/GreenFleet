import { Schema, model } from 'mongoose';

const migrationSchema = new Schema(
  {
    name: { type: String, required: true },
    appliedAt: { type: Date, required: true },
    ms: { type: Number, required: true },
  },
  { versionKey: false },
);
migrationSchema.index({ name: 1 }, { unique: true });

export const Migration = model('Migration', migrationSchema, 'migrations');
