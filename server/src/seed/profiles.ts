import { rng } from '@greenfleet/shared';
import { roster } from './fleetData.js';

/**
 * Per-van seed profile (deterministic): plate, in-service date, the seeded battery-health
 * starting point, the service schedule and driving habits used for the seeded history.
 * All of these are labelled seed assumptions; live data replaces them.
 */

export const DAY_MS = 86_400_000;
export const SERVICE_INTERVAL_DAYS = 182; // scheduled service every 6 months (rule constant)

export interface VanProfile {
  code: string;
  plate: string;
  driver: string | null;
  inServiceSince: Date;
  sohNow: number;
  lastServiceAt: Date;
  avgKmPerDay: number;
  kwhPerKmBase: number;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function vanProfiles(today: Date): VanProfile[] {
  const usedPlates = new Set<string>();
  const list = roster();
  for (const v of list) if (v.plate) usedPlates.add(v.plate);
  return list.map((v) => {
    const r = rng(`profile:${v.code}`);
    let plate = v.plate;
    while (!plate || (!v.plate && usedPlates.has(plate))) {
      plate = `${r.chance(0.55) ? 'UP16' : 'UP14'} EV ${String(r.int(100, 9999)).padStart(4, '0')}`;
    }
    usedPlates.add(plate);
    const sohNow = v.sohNow ?? Math.round(r.range(89, 99));
    // About 0.3 percentage points of SoH per month in service (seed assumption).
    const months = Math.min(44, Math.max(6, Math.round((100 - sohNow) / 0.3)));
    const since = v.inServiceSince
      ? new Date(`${v.inServiceSince}T00:00:00Z`)
      : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - months, r.int(1, 28)));
    const nextDays = v.nextServiceDays ?? r.int(10, 150);
    const lastServiceAt = new Date(Date.parse(iso(today)) + (nextDays - SERVICE_INTERVAL_DAYS) * DAY_MS);
    return {
      code: v.code,
      plate,
      driver: v.driver,
      inServiceSince: since,
      sohNow,
      lastServiceAt,
      avgKmPerDay: Math.round(r.range(70, 100)),
      kwhPerKmBase: Math.round(r.range(0.128, 0.145) * 1000) / 1000,
    };
  });
}
