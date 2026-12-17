import { Schema, model } from 'mongoose';

/**
 * Demo state that must survive a server restart (module ⑪, ).
 *
 * `demoVans`: per van, its active injected fault (module, since, clearing) and its demo pacing
 * (the simulator's time scale for that van, 30 from reroute to close of an injected incident). A
 * restart or simulator re-init re-applies both. The document goes when neither is active.
 *
 * `demoState`: one document for the whole hosted demo (one simulation is shared by every
 * visitor): the last injection (the global cooldown), the injection in flight (`pending`, so two
 * dispatchers signing in at once inject once) and the day of the last daily reset.
 */
const demoVanSchema = new Schema(
  {
    v: { type: String, required: true },
    fault: {
      type: new Schema({ module: { type: Number, required: true }, since: { type: Date, required: true }, clearing: { type: Boolean, default: false } }, { _id: false }),
      default: null,
    },
    pace: { type: Number, default: 1 },
  },
  { versionKey: false },
);
demoVanSchema.index({ v: 1 }, { unique: true });
export const DemoVan = model('DemoVan', demoVanSchema, 'demoVans');

export const DEMO_STATE_ID = 'demo';
const demoStateSchema = new Schema(
  {
    _id: { type: String, required: true },
    lastInjectAt: { type: Date, default: null },
    lastInjectSource: { type: String, default: null },
    pending: {
      type: new Schema({ since: { type: Date, required: true }, source: { type: String, required: true }, van: { type: String, required: true } }, { _id: false }),
      default: null,
    },
    lastResetDay: { type: String, default: null },
  },
  { versionKey: false },
);
export const DemoState = model('DemoState', demoStateSchema, 'demoState');
