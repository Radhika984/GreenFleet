import { Schema, model, type ClientSession } from 'mongoose';

/** Atomic sequences for human IDs (INC-…, WO-…, EV-…). */
const counterSchema = new Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);

export const Counter = model('Counter', counterSchema, 'counters');

export async function nextSeq(id: string, session?: ClientSession): Promise<number> {
  const doc = await Counter.findOneAndUpdate(
    { _id: id },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session: session ?? null },
  ).lean();
  if (!doc) throw new Error(`counter ${id} missing`);
  return doc.seq;
}
