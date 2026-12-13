import { Schema, model } from 'mongoose';

/** Dispatcher → driver messages (EXT-CMD-12; docs/data-api.md §2.4). Kept 30 days. */
const messageSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    vanId: { type: String, required: true, match: /^EV-\d{2,3}$/ },
    toUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fromUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fromName: { type: String, required: true, maxlength: 80 },
    text: { type: String, required: true, maxlength: 500 },
    pushId: { type: String, required: true },
    sentAt: { type: Date, required: true },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
  },
  { versionKey: false, strict: 'throw' },
);
messageSchema.index({ vanId: 1, sentAt: -1 });
messageSchema.index({ sentAt: 1 }, { expireAfterSeconds: 30 * 86400 });

export const Message = model('Message', messageSchema, 'messages');
