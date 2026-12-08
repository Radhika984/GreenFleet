import { Schema, model, type InferSchemaType } from 'mongoose';

const userSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    role: { type: String, required: true, enum: ['dispatcher', 'driver'] },
    passwordHash: { type: String, default: null },
    vanId: { type: Schema.Types.ObjectId, ref: 'Van', default: null },
    status: { type: String, required: true, enum: ['active', 'invited'], default: 'active' },
    oauth: {
      google: { type: String, default: null },
      microsoft: { type: String, default: null },
    },
  },
  { timestamps: true, strict: 'throw' },
);

userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ orgId: 1, role: 1 });

export type UserDoc = InferSchemaType<typeof userSchema>;
export const User = model('User', userSchema, 'users');
