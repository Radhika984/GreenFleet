import { Schema, model } from 'mongoose';

/**
 * Anomaly baselines (EXT-ANM-04): per van (`v` = code, or "*" for the fleet) and mode, the
 * exponentially weighted mean and variance of each metric. Saved every 60 s and on shutdown,
 * so a restart continues without re-warming.
 */
const stat = { mean: Number, variance: Number, n: Number };
const baselineSchema = new Schema(
  {
    v: { type: String, required: true },
    mode: { type: String, required: true, enum: ['drive', 'charge', 'idle'] },
    packExcess: stat, // °C above the fleet median pack temperature, same mode and minute, minus β · load difference
    discharge: stat, // kWh/km while driving ≥ 10 km/h
    sagPerKw: stat, // V of sag per kW of load ≥ 2 kW
    // Load fit (two loads since 12 Dec, fix D): EW least squares of the
    // per-minute excess on the driving (d) and charging (c) load differences, giving β_drive and
    // β_charge in °C per kW. Means md, mc, my and the (co)variances about them.
    fit: { md: Number, mc: Number, my: Number, cdd: Number, cdc: Number, ccc: Number, cdy: Number, ccy: Number, cyy: Number, n: Number },
    // Last precise β per load and when it was last precise, kept when the current fit is
    // imprecise; an own β older than 14 days gives way to the fleet's.
    heldBeta: {
      drive: { type: Number, default: null }, charge: { type: Number, default: null },
      driveAt: { type: Date, default: null }, chargeAt: { type: Date, default: null },
    },
    lastMinute: { type: Date, default: null }, // last minute folded in (bootstrap resumes after it)
    updatedAt: { type: Date, required: true },
  },
  { versionKey: false },
);
baselineSchema.index({ v: 1, mode: 1 }, { unique: true });
export const Baseline = model('Baseline', baselineSchema, 'baselines');
