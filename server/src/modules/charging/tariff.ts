import { IST_OFFSET_MS, factors } from '@greenfleet/shared';

/**
 * Tariff over an interval (EXT-TAR-01…03). UPERC FY 2026-27, LMV-11(3): ₹7.70/kWh, 20 % off
 * from 09:00 to 16:00 local (end exclusive). Energy drawn at a constant power over an interval
 * that crosses 09:00 or 16:00 is prorated by time on each side (EXT-TAR-03 fixture).
 *
 * Naming: the 09:00–16:00 window is a cheaper GRID tariff (the order calls
 * it the solar hours), not solar generation. "Off-peak" kWh here are grid kWh charged in that
 * window at the lower rate; they carry the same CEA grid emission factor as any other kWh (no
 * rooftop PV is modelled), so moving charging into the window changes cost, never CO₂.
 */

export const SOLAR_START_H = 9;
export const SOLAR_END_H = 16;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const baseRate = (): number => factors.tariffBase.value;
export const offPeakRate = (): number => factors.tariffBase.value * (1 - factors.solarRebate.value);

/** Local (IST) solar-hours tariff windows overlapping [a, b), as epoch-ms intervals. */
function offPeakWindows(a: number, b: number): [number, number][] {
  const out: [number, number][] = [];
  const firstMidnight = Math.floor((a + IST_OFFSET_MS) / DAY) * DAY - IST_OFFSET_MS;
  for (let m = firstMidnight; m < b; m += DAY) {
    const s = Math.max(a, m + SOLAR_START_H * HOUR);
    const e = Math.min(b, m + SOLAR_END_H * HOUR);
    if (e > s) out.push([s, e]);
  }
  return out;
}

export interface EnergyCost {
  kwh: number;
  offPeakKwh: number;
  costRs: number;
}

/** kWh, the part in the tariff's off-peak (solar-hours) window, and cost of drawing `kw` from `startMs` to `endMs`. */
export function intervalCost(startMs: number, endMs: number, kw: number): EnergyCost {
  if (!(endMs > startMs) || !(kw > 0)) return { kwh: 0, offPeakKwh: 0, costRs: 0 };
  const hours = (endMs - startMs) / HOUR;
  const offPeakHours = offPeakWindows(startMs, endMs).reduce((s, [a, b]) => s + (b - a) / HOUR, 0);
  const kwh = kw * hours;
  const offPeakKwh = kw * offPeakHours;
  return { kwh, offPeakKwh, costRs: (kwh - offPeakKwh) * baseRate() + offPeakKwh * offPeakRate() };
}

/** Cost of a known split of energy (measured: total kWh, of which charged in the off-peak tariff window). */
export function splitCost(kwh: number, offPeakKwh: number): number {
  return (kwh - offPeakKwh) * baseRate() + offPeakKwh * offPeakRate();
}

export function addCost(a: EnergyCost, b: EnergyCost): EnergyCost {
  return { kwh: a.kwh + b.kwh, offPeakKwh: a.offPeakKwh + b.offPeakKwh, costRs: a.costRs + b.costRs };
}
