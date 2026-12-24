import { describe, expect, it } from 'vitest';
import { gid, gridInput } from '../../../test/fixtures/world.js';
import { detourCost, topUpPct, type DropStop } from './detour.js';
import { RoadGraph } from './graph.js';

// A 31 × 31 grid, 300 m apart; row 0 is two-way. The depot is at (0, 0).
const g = new RoadGraph(gridInput(31, 300));
const DEPOT = gid(0, 0);
const drop = (n: number, c: number, dueAt = Number.MAX_SAFE_INTEGER): DropStop => ({ n, nodeId: gid(0, c), dueAt, dwellS: 180 });
const VAN = { kwhPerKm: 0.14, capacityKwh: 21.3, reservePct: 20, targetPct: 100 };

describe('a reroute stop tops up only what the van still needs', () => {
  it('the design case: EV-12 at 14 % with 3 drops left gets a short top-up, not a charge to 100 %', () => {
    // Drops 3, 6 and 9 km out along row 0, then back: 18 km × 0.14 kWh/km = 2.52 kWh = 11.8 % of 21.3 kWh.
    const drops = [drop(9, 10), drop(10, 20), drop(11, 30)];
    const t = topUpPct(g, { fromNodeId: DEPOT, drops, depotNodeId: DEPOT, ...VAN });
    expect(t.km).toBeCloseTo(18, 1);
    expect(t.toPct).toBe(Math.ceil(20 + (18 * 0.14 / 21.3) * 100)); // 32 %
    const minutes = (toPct: number) => ((toPct - 14) / 100) * 21.3 / 7.4 * 60; // at a 7.4 kW depot bay
    expect(minutes(t.toPct)).toBeLessThan(35); // ≈ 31 min
    expect(minutes(VAN.targetPct)).toBeGreaterThan(140); // the old charge to the target: ≈ 148 min
  });

  it('never above the policy target, and nothing to add when the van already has enough', () => {
    const far = [drop(1, 30)];
    expect(topUpPct(g, { fromNodeId: DEPOT, drops: far, depotNodeId: DEPOT, ...VAN, kwhPerKm: 4 }).toPct).toBe(100);
    const near = topUpPct(g, { fromNodeId: DEPOT, drops: [drop(1, 1)], depotNodeId: DEPOT, ...VAN });
    expect(near.toPct).toBe(21); // 0.6 km: the reserve and a little; a van at 40 % charges nothing
  });

  it('the detour of a heat stop counts the top-up, and only drops it makes late', () => {
    // The van is at the depot node, its 3 drops to the east; the stop is a hub 2 rows south.
    const hub = gid(2, 0);
    const now = Date.parse('2026-12-24T09:00:00Z');
    const drops = [drop(1, 10, now + 30 * 60_000), drop(2, 20, now + 5 * 60_000), drop(3, 30, now + 3 * 3_600_000)];
    const plain = detourCost(g, { fromNodeId: DEPOT, now, drops, via: { nodeId: hub, stopMin: 0 } })!;
    // Drop 2 is already late without any detour: it is not counted as made late by it.
    expect(plain.oldEtas[1]!).toBeGreaterThan(drops[1]!.dueAt);
    const top = topUpPct(g, { fromNodeId: hub, drops, depotNodeId: DEPOT, ...VAN });
    const short = detourCost(g, { fromNodeId: DEPOT, now, drops, via: { nodeId: hub, stopMin: ((top.toPct - 30) / 100) * 21.3 / 7.4 * 60 } })!;
    const full = detourCost(g, { fromNodeId: DEPOT, now, drops, via: { nodeId: hub, stopMin: ((100 - 30) / 100) * 21.3 / 7.4 * 60 } })!;
    expect(short.detourMin).toBeLessThan(full.detourMin - 100);
    expect(short.lateDrops).toBeLessThanOrEqual(full.lateDrops);
    expect(full.lateDrops).toBeLessThanOrEqual(2); // never drop 2, which was late anyway
  });

  it('a van already on its way to charge at the depot: that charge is the baseline, not part of the detour', () => {
    // EV-07 at (4, 10) heading to the depot (0, 0) to charge; its drops are along row 0; the hub is at (4, 20).
    const now = Date.parse('2026-12-24T11:00:00+05:30');
    const drops = [drop(1, 12, now + 2 * 3_600_000), drop(2, 18, now + 2.5 * 3_600_000)];
    const from = gid(4, 10);
    const hub = { nodeId: gid(4, 20), stopMin: 45 };
    const none = detourCost(g, { fromNodeId: from, now, drops, via: hub })!;
    const base = detourCost(g, { fromNodeId: from, now, drops, via: hub, base: { nodeId: DEPOT, stopMin: 45 } })!;
    // The old chain now includes the drive to the depot and its 45 min charge, so only the extra time is left.
    expect(base.oldEtas[0]!).toBeGreaterThan(none.oldEtas[0]! + 45 * 60_000);
    expect(base.newEtas).toEqual(none.newEtas);
    expect(base.detourMin).toBeLessThan(none.detourMin - 45);
    expect(base.lateDrops).toBeLessThanOrEqual(none.lateDrops);
  });
});
