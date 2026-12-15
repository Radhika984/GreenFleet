import { Schema, model } from 'mongoose';

/**
 * Bell notifications (EXT-CMD-06; docs/data-api.md §2.4). One document per event for the
 * org; `readBy` holds the dispatchers who have read it. Kept 30 days (TTL).
 */
const notificationSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    kind: {
      type: String,
      required: true,
      enum: ['incident_opened', 'incident_resolved', 'work_order', 'van_added'],
    },
    refType: { type: String, required: true, enum: ['incident', 'van', 'work_order'] },
    refId: { type: String, required: true, maxlength: 40 },
    title: { type: String, required: true, maxlength: 120 },
    sub: { type: String, required: true, maxlength: 200 },
    tone: { type: String, required: true, enum: ['critical', 'watch', 'ok', 'charging', 'accent'] },
    href: { type: String, required: true, maxlength: 80 },
    at: { type: Date, required: true },
    readBy: { type: [Schema.Types.ObjectId], default: [] },
    /**
     * Who sees it (module ⑩, Alert rules "Who hears about it", Q4): null = every dispatcher;
     * otherwise the dispatchers on duty (signed in, with the app open) when it happened.
     */
    to: { type: [Schema.Types.ObjectId], default: null },
  },
  { versionKey: false, strict: 'throw' },
);
notificationSchema.index({ orgId: 1, at: -1 });
notificationSchema.index({ at: 1 }, { expireAfterSeconds: 30 * 86400 });

export const Notification = model('Notification', notificationSchema, 'notifications');
