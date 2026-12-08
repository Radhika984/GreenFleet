import { Schema, model } from 'mongoose';

/** Last run of each background job (one document per job). */
const jobRunSchema = new Schema(
  {
    _id: { type: String, required: true },
    at: { type: Date, required: true },
    result: { type: Schema.Types.Mixed, default: {} },
  },
  { versionKey: false },
);

export const JobRun = model('JobRun', jobRunSchema, 'jobRuns');
