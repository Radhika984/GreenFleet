import { factors } from './config/factors.js';

/**
 * Range left (EXT-FLT-05) = charge % × battery kWh ÷ the van's measured kWh/km.
 * Before any measurement the starting value (0.138 kWh/km, assumption) is used.
 */
export function rangeKm(socPct: number, kwhPerKm: number | null | undefined, capacityKwh: number = factors.batteryCapacity.value): number {
  const e = kwhPerKm && kwhPerKm > 0 ? kwhPerKm : factors.baselineEnergyUse.value;
  return Math.round(((Math.max(0, socPct) / 100) * capacityKwh) / e);
}
