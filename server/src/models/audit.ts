import { Schema, model, type InferSchemaType } from 'mongoose';

/** Append-only audit trail. Updates and deletes are refused at the model level. */
const auditSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', default: null },
    actor: {
      type: { type: String, required: true, enum: ['user', 'autopilot', 'system'] },
      id: { type: String, default: null },
    },
    action: { type: String, required: true, maxlength: 80 },
    target: {
      type: { type: String, required: true, maxlength: 40 },
      id: { type: String, default: null },
    },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    at: { type: Date, required: true },
    requestId: { type: String, default: null },
  },
  { versionKey: false, strict: 'throw' },
);

auditSchema.index({ at: -1 });
auditSchema.index({ 'target.type': 1, 'target.id': 1 });

const refuse = () => {
  throw new Error('audits are append-only');
};
for (const op of [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
] as const) {
  auditSchema.pre(op, refuse);
}

export type AuditDoc = InferSchemaType<typeof auditSchema>;
export const Audit = model('Audit', auditSchema, 'audits');
