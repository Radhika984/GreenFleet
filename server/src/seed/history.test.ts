import { describe, expect, it } from 'vitest';
import { dieselKgPerKm, gridKgForKwh } from '@greenfleet/shared';
import { episodeLengthMin, generateHistory, localDay, MILD, NORMAL, periodStartFor, planEpisodes, REAL_EVENT_C, SHIFT_HOURS, SLIM_DAYS } from './history.js';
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

  it('per-minute buckets: last 31 days (30 scored + the warm-up day), shift hours, 60 values, expiring 31 days after the hour', () => {
    expect(SLIM_DAYS).toBe(31);
    const days = new Set(h.minutes.map((b) => localDay(b.h)));
    expect(days.size).toBeLessThanOrEqual(SLIM_DAYS);
    expect(days.has('2026-11-08')).toBe(true); // today − 31 days
    expect(days.has('2026-11-07')).toBe(false);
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

  describe('ground-truth labels and normal variation (module ⑩, )', () => {
    const at = (v: string, t: number) => {
      const b = h.minutes.find((m) => m.v === v && m.h.getTime() <= t && t < m.h.getTime() + 3_600_000);
      return b ? b.slim.t[Math.floor((t - b.h.getTime()) / 60_000)]! / 10 : null;
    };

    it('every severe or warm episode is labelled and on the van record; mild ones are labelled only', () => {
      const kinds = new Set(h.labels.map((l) => l.kind));
      expect(kinds).toEqual(new Set(['severe', 'warm', 'mild']));
      const recorded = h.events.filter((e) => e.type === 'heat_event' || e.type === 'battery_warm');
      // One event per severe / warm label, inside its window; mild ones leave no event.
      expect(recorded).toHaveLength(h.labels.filter((l) => l.kind !== 'mild').length);
      for (const e of recorded) expect(h.labels.some((l) => l.v === e.v && l.kind !== 'mild' && e.at >= l.from && e.at <= l.to)).toBe(true);
      for (const l of h.labels) {
        expect(l.seeded).toBe(true);
        expect(l.expireAt.getTime() - l.from.getTime()).toBe(SLIM_DAYS * 86_400_000);
        if (l.kind === 'mild') expect(l.extraC).toBeGreaterThanOrEqual(MILD.minC - 0.05);
        if (l.kind === 'mild') expect(l.extraC).toBeLessThanOrEqual(MILD.maxC + 0.05);
        // The label covers the heat the generator added: the pack peaks inside the window.
        const inside = [];
        for (let t = l.from.getTime(); t <= l.to.getTime(); t += 60_000) inside.push(at(l.v, t) ?? -99);
        expect(Math.max(...inside)).toBeCloseTo(l.peakC, 0);
      }
    });

    it('episodes have their own random stream: the same van-day always gets the same episodes', () => {
      expect(planEpisodes('EV-03', '2026-11-20', false)).toEqual(planEpisodes('EV-03', '2026-11-20', false));
      const forced = planEpisodes('EV-07', '2026-11-20', true);
      expect(forced[0]!.kind).toBe('warm');
    });

    it('normal variation: about NORMAL.rate of van-days, about 1 °C, never inside a label, never labelled', () => {
      let days = 0;
      const normal: { v: string; from: number; to: number; extraC: number }[] = [];
      for (const p of profiles) {
        for (let d = 0; d < 400; d++) {
          const day = new Date(Date.UTC(2026, 0, 1) + d * 86_400_000).toISOString().slice(0, 10);
          days++;
          const eps = planEpisodes(p.code, day, false);
          for (const e of eps.filter((x) => x.kind === 'normal')) {
            normal.push({ v: p.code, from: e.startMin, to: e.startMin + episodeLengthMin(e), extraC: e.extraC });
            for (const o of eps.filter((x) => x.kind !== 'normal')) {
              const clear = e.startMin > o.startMin + episodeLengthMin(o) + 30 || e.startMin + 60 < o.startMin;
              expect(clear).toBe(true);
            }
          }
        }
      }
      const rate = normal.length / days;
      expect(rate).toBeGreaterThan(NORMAL.rate * 0.8);
      expect(rate).toBeLessThan(NORMAL.rate * 1.05);
      const mean = normal.reduce((s, x) => s + x.extraC, 0) / normal.length;
      expect(mean).toBeCloseTo(NORMAL.baseC + NORMAL.tailC, 1);
      expect(normal.every((x) => x.extraC >= NORMAL.baseC)).toBe(true);
      // Inside the seeded shifts the episodes start after the first half hour.
      expect(normal.every((x) => x.from >= 30 && x.from <= (SHIFT_HOURS.end - SHIFT_HOURS.start) * 60)).toBe(true);
    });
  });

  it('odometer and service schedule are consistent', () => {
    for (const u of h.vanUpdates) {
      expect(u.odoKmAtSeed).toBeGreaterThan(0);
      if (u.service.lastServiceKm !== null) expect(u.service.lastServiceKm).toBeLessThanOrEqual(u.odoKmAtSeed);
      if (u.service.lastTyreRotationKm !== null) expect(u.service.lastTyreRotationKm % 10_000).toBe(0);
    }
  });
});
