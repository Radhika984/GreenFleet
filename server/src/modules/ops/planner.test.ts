import { describe, expect, it } from 'vitest';
import { rng } from '@greenfleet/shared';
import { gid, gridInput, PLACES } from '../../../test/fixtures/world.js';
import { RoadGraph } from '../routing/graph.js';
import { PLAN, Planner } from './planner.js';

describe('delivery planner (D1)', () => {
  const g = new RoadGraph(gridInput());
  const r = rng('planner');
  const planner = new Planner(g, PLACES, () => r.next());
  const startAt = new Date('2026-12-09T03:30:00Z'); // 09:00 IST

  it('plans 15–20 spaced drops on real nodes, in trips of 4–6, with due times after the ETA', () => {
    for (let k = 0; k < 20; k++) {
      const drops = planner.plan({ startNodeId: gid(0, 0), startAt });
      expect(drops.length).toBeGreaterThanOrEqual(PLAN.dropsMin);
      expect(drops.length).toBeLessThanOrEqual(PLAN.dropsMax);
      expect(drops.map((d) => d.n)).toEqual(drops.map((_, i) => i + 1));
      for (const d of drops) {
        expect(g.has(d.nodeId)).toBe(true);
        expect(d.parcels).toBeGreaterThanOrEqual(1);
        expect(d.parcels).toBeLessThanOrEqual(4);
        expect(d.due.getTime()).toBeGreaterThanOrEqual(startAt.getTime() + PLAN.slackMinMin * 60_000);
        expect(d.due.getTime() % 300_000).toBe(0);
        expect(PLACES.map((p) => p.text)).toContain(d.place);
      }
      for (let i = 0; i < drops.length; i++)
        for (let j = i + 1; j < drops.length; j++)
          expect(Math.hypot(drops[i]!.x - drops[j]!.x, drops[i]!.y - drops[j]!.y)).toBeGreaterThanOrEqual(PLAN.minSpacingM - 1);
      const sizes = new Map<number, number>();
      for (const d of drops) sizes.set(d.trip, (sizes.get(d.trip) ?? 0) + 1);
      const trips = [...sizes.keys()];
      expect(trips).toEqual(trips.map((_, i) => i + 1));
      for (const [trip, size] of sizes) {
        expect(size).toBeGreaterThanOrEqual(PLAN.tripMin);
        // Only the last trip may absorb a short remainder.
        if (trip < trips.length) expect(size).toBeLessThanOrEqual(PLAN.tripMax);
        else expect(size).toBeLessThanOrEqual(PLAN.tripMax + PLAN.tripMin - 1);
      }
      // Trips are delivered in order, so drops are grouped by trip.
      expect(drops.map((d) => d.trip)).toEqual([...drops.map((d) => d.trip)].sort((a, b) => a - b));
    }
  });

  it('names streets only from the map', () => {
    const drops = planner.plan({ startNodeId: gid(0, 0), startAt });
    for (const d of drops) expect(d.street === null || /^(Row|Col) \d+$/.test(d.street)).toBe(true);
    // Every node touches a named "Col" street in this grid.
    expect(drops.every((d) => d.street !== null)).toBe(true);
  });

  it('labels a point with the nearest place within 3 km', () => {
    expect(planner.placeOf(PLACES[0]!.x + 10, PLACES[0]!.y)).toBe('Test Nagar');
    expect(planner.placeOf(PLACES[1]!.x, PLACES[1]!.y + 50)).toBe('Sample Vihar');
    expect(planner.placeOf(PLACES[0]!.x + 9000, PLACES[0]!.y)).toBeNull();
  });
});
