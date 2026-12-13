import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * Sign-in sessions and team invites (docs/data-api.md §2, module ⑥).
 *
 * `logins`: one document per issued session cookie, keyed by the JWT's `jti`. A session is
 * valid only while its document exists, so signing out (or removing a user) revokes it at
 * once; the TTL index deletes it when the session expires. `autoInjectDone` is the
 * "once per dispatcher sign-in" flag of the demo auto-inject (module ⑪).
 *
 * `invites`: only the SHA-256 hash of the one-time token is stored (Q8); the link is shown
 * to the inviting dispatcher once.
 */

const loginSchema = new Schema(
  {
    jti: { type: String, required: true, maxlength: 64 },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    method: { type: String, required: true, enum: ['password', 'demo', 'google', 'microsoft', 'invite'] },
    remember: { type: Boolean, required: true },
    autoInjectDone: { type: Boolean, required: true, default: false },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false, strict: 'throw' },
);

loginSchema.index({ jti: 1 }, { unique: true });
loginSchema.index({ userId: 1 });
loginSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type LoginDoc = InferSchemaType<typeof loginSchema>;
export const Login = model('Login', loginSchema, 'logins');

const inviteSchema = new Schema(
  {
    tokenHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { versionKey: false, strict: 'throw' },
);

inviteSchema.index({ tokenHash: 1 }, { unique: true });
inviteSchema.index({ userId: 1 });
inviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type InviteDoc = InferSchemaType<typeof inviteSchema>;
export const Invite = model('Invite', inviteSchema, 'invites');
