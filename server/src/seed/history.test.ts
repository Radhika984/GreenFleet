import { describe, expect, it } from 'vitest';
import { dieselKgPerKm, gridKgForKwh } from '@greenfleet/shared';
import { generateHistory, localDay, periodStartFor, REAL_EVENT_C, SLIM_DAYS } from './history.js';
import { vanProfiles } from './profiles.js';

const today = new Date('2026-12-09T06:30:00Z'); // 12:00 IST
const profiles = vanProfiles(today);
const h = generateHistory(today, profiles);

describe('seeded history', () => {
  it('covers 13 calendar months up to yesterday, all flagged seeded', () => {
    expect(periodStartFor(today)).toBe('2025-12-01');
    expect(h.periodEnd).toBe('2026-12-08');
    for (const rows of [h.vanDaily, h.fleetDaily, h.health, h.events, h.minutes]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.seeded === true)).toBe(true);
    }
    expect(new Set(h.health.map((x) => x.m)).size).toBe(13);
  });

  it('is deterministic', () => {
    const again = generateHistory(today, vanProfiles(today));
    expect(again.fleetDaily).toEqual(h.fleetDaily);
    expect(again.minutes.length).toBe(h.minutes.length);
  });

  it('SoH never rises and ends at the profile value', () => {
    for (const p of profiles) {
      const rows = h.health.filter((x) => x.v === p.code);
      for (let i = 1; i < rows.length; i++) expect(rows[i]!.soh).toBeLessThanOrEqual(rows[i - 1]!.soh);
      expect(rows.at(-1)!.soh).toBeCloseTo(p.sohNow, 0);
    }
    expect(h.health.filter((x) => x.v === 'EV-21').at(-1)!.soh).toBe(86);
  });

  it('fleet totals equal the sum of van rows, with carbon from the cited factors', () => {
    const day = h.fleetDaily[200]!;
    const rows = h.vanDaily.filter((r) => r.d === day.d);
    const km = rows.reduce((s, r) => s + r.km, 0);
    const kwh = rows.reduce((s, r) => s + r.kwhDriven, 0);
    expect(day.vans).toBe(rows.length);
    expect(day.km).toBeCloseTo(km, 0);
    expect(day.dieselKg).toBeCloseTo(day.km * dieselKgPerKm(), 0);
    expect(day.gridKg).toBeCloseTo(gridKgForKwh(kwh), 0);
    expect(day.netKg).toBeCloseTo(day.dieselKg - day.gridKg, 1);
  });

  it('per-minute buckets: last 30 days, shift hours, 60 values, expiring 30 days after the hour', () => {
    const days = new Set(h.minutes.map((b) => localDay(b.h)));
    expect(days.size).toBeLessThanOrEqual(SLIM_DAYS);
    for (const b of h.minutes.slice(0, 50)) {
      expect(b.slim.t).toHaveLength(60);
      expect(b.expireAt.getTime() - b.h.getTime()).toBe(SLIM_DAYS * 86_400_000);
    }
  });

  it('heat events match the per-minute series, and EV-07 has 2 warm episodes in the last 30 days', () => {
    const warm = h.events.filter((e) => e.v === 'EV-07' && e.type === 'battery_warm');
    expect(warm.length).toBeGreaterThanOrEqual(2);
    for (const e of h.events.filter((x) => x.type === 'heat_event')) expect(e.data.peakC as number).toBeGreaterThanOrEqual(REAL_EVENT_C);
    expect(h.events.some((e) => e.type === 'heat_event')).toBe(true);
  });

  it('odometer and service schedule are consistent', () => {
    for (const u of h.vanUpdates) {
      expect(u.odoKmAtSeed).toBeGreaterThan(0);
      if (u.service.lastServiceKm !== null) expect(u.service.lastServiceKm).toBeLessThanOrEqual(u.odoKmAtSeed);
      if (u.service.lastTyreRotationKm !== null) expect(u.service.lastTyreRotationKm % 10_000).toBe(0);
    }
  });
});
