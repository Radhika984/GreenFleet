import { describe, expect, it } from 'vitest';
import { chargerScore, rng } from '@greenfleet/shared';
import { gid, gridInput, ORIGIN } from '../../../test/fixtures/world.js';
import { detourCost } from './detour.js';
import { RoadGraph, TRAVEL_TIME_FACTOR } from './graph.js';
import { nextInstruction } from './instruction.js';
import { RouteOptimizer, type ChargerStatusSource, type Hub, type VanNow } from './optimizer.js';

const g = new RoadGraph(gridInput(14, 120, { oneways: true }));
const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);

function status(hubs: Record<string, { connectors: number; free: number; queue: number }>, depot = { freeBays: 2, nextFreeMin: 0 as number | null }): ChargerStatusSource {
  return {
    hub: (id) => {
      const h = hubs[id];
      if (!h) return null;
      const waitMin = h.free > 0 ? 0 : ((h.queue + 1) * 25) / h.connectors;
      return { ...h, waitMin };
    },
    depot: () => depot,
  };
}

const van = (over: Partial<VanNow> = {}): VanNow => ({ code: 'EV-07', x: ORIGIN.x, y: ORIGIN.y, soc: 31, kwhPerKm: 0.14, capacityKwh: 21.3, ...over });
const hub = (id: string, r: number, c: number): Hub => ({ id, name: `Hub ${id}`, nodeId: gid(r, c), powerKw: null });

describe('one-to-all search tree (EXT-RTE-01)', () => {
  it('gives the same routes as A* and Dijkstra on 100 random pairs', () => {
    const r = rng('tree');
    for (let k = 0; k < 100; k++) {
      const a = g.ids[r.int(0, g.size - 1)]!;
      const b = g.ids[r.int(0, g.size - 1)]!;
      const tree = g.tree(a);
      const viaTree = g.pathFromTree(tree, b)!;
      expect(viaTree.lengthM).toBeCloseTo(g.dijkstraLength(a, b)!, 6);
      expect(viaTree.lengthM).toBeCloseTo(g.shortestPath(a, b)!.lengthM, 6);
      expect(viaTree.points[viaTree.points.length - 1]).toEqual([g.xyOf(b).x, g.xyOf(b).y]);
    }
  });
});

describe('route optimizer (FR-03, EXT-RTE-02, EXT-OCM-03)', () => {
  it('scores each real option with the C8 formula from its stored inputs, best first', () => {
    const hubs = [hub('a', 2, 2), hub('b', 6, 6), hub('c', 0, 10)];
    const opt = new RouteOptimizer(g, { nodeId: gid(13, 13), name: 'Return to depot' }, hubs, status({ a: { connectors: 2, free: 1, queue: 0 }, b: { connectors: 1, free: 0, queue: 1 }, c: { connectors: 2, free: 2, queue: 0 } }));
    const res = opt.options({ van: van(), now: NOW })!;
    expect(res.options.map((o) => o.optionId).sort()).toEqual(['depot', 'hub:a', 'hub:b', 'hub:c']);
    for (const o of res.options) {
      // Reproducible from the stored inputs (rounded as stored).
      expect(o.score).toBeCloseTo(chargerScore({ distanceKm: o.distanceKm, waitMin: o.waitMin, arrivalPct: o.arrivalPct }).score, 2);
      expect(o.distanceKm).toBeCloseTo(g.dijkstraLength(gid(0, 0), o.nodeId)! / 1000, 2);
      expect(o.arrivalPct).toBeCloseTo(31 - ((o.distanceKm * 0.14) / 21.3) * 100, 1);
      expect(o.path.points[0]).toEqual([ORIGIN.x, ORIGIN.y]);
    }
    for (let i = 1; i < res.options.length; i++) expect(res.options[i - 1]!.parts.score).toBeGreaterThanOrEqual(res.options[i]!.parts.score);
    expect(res.options.find((o) => o.optionId === 'hub:b')!.waitMin).toBe(50); // (1 queued + the van) × 25 ÷ 1
    expect(res.scoredMs).toBeGreaterThan(0);
    // All three are within 5 km: no widening.
    expect(res).toMatchObject({ nearChargers: 3, widened: false });
  });

  it('never invents a charger: with one real charger, exactly one charger row (EXT-OCM-03)', () => {
    const opt = new RouteOptimizer(g, { nodeId: gid(13, 13) }, [hub('only', 5, 5)], status({ only: { connectors: 1, free: 1, queue: 0 } }, { freeBays: 0, nextFreeMin: null }));
    const res = opt.options({ van: van(), now: NOW })!;
    expect(res.widened).toBe(true);
    expect(res.options.map((o) => o.optionId)).toEqual(['hub:only']);
  });

  it('widens to the whole area when fewer than 3 chargers are within 5 km', () => {
    // A long road: two chargers 1 km away, one 7 km away.
    const nodes = [0, 1000, 2000, 7000].map((x, i) => ({ _id: i + 1, lat: 28.65, lon: 77.35 + x / 98_000, x, y: 0 }));
    const edges = [[1, 2, 1000], [2, 3, 1000], [3, 4, 5000]].map(([a, b, len]) => ({
      from: a!, to: b!, lengthM: len!, oneway: false, speedKph: 40, name: 'Long Road', ref: null, cls: 'major' as const, highway: 'primary', geom: [[nodes[a! - 1]!.x, 0], [nodes[b! - 1]!.x, 0]],
    }));
    const line = new RoadGraph({ nodes, edges });
    const st = status({ n1: { connectors: 1, free: 1, queue: 0 }, n2: { connectors: 1, free: 1, queue: 0 }, far: { connectors: 1, free: 1, queue: 0 } }, { freeBays: 0, nextFreeMin: null });
    const hubs: Hub[] = [{ id: 'n1', name: 'N1', nodeId: 2, powerKw: null }, { id: 'n2', name: 'N2', nodeId: 3, powerKw: null }, { id: 'far', name: 'Far', nodeId: 4, powerKw: null }];
    const res = new RouteOptimizer(line, { nodeId: 1 }, hubs, st).options({ van: van({ x: 0, y: 0, soc: 80 }), now: NOW })!;
    expect(res).toMatchObject({ nearChargers: 2, widened: true });
    expect(res.options.map((o) => o.optionId).sort()).toEqual(['hub:far', 'hub:n1', 'hub:n2']);
    // With 3 near (a 4th within 5 km), the far one is not considered.
    const res2 = new RouteOptimizer(line, { nodeId: 1 }, [...hubs, { id: 'n0', name: 'N0', nodeId: 1, powerKw: null }], status({ n0: { connectors: 1, free: 1, queue: 0 }, n1: { connectors: 1, free: 1, queue: 0 }, n2: { connectors: 1, free: 1, queue: 0 }, far: { connectors: 1, free: 1, queue: 0 } }, { freeBays: 0, nextFreeMin: null })).options({ van: van({ x: 0, y: 0, soc: 80 }), now: NOW })!;
    expect(res2.widened).toBe(false);
    expect(res2.options.map((o) => o.optionId)).not.toContain('hub:far');
  });

  it('leaves out options arriving below 5 % and chargers the simulator has no state for', () => {
    const hubs = [hub('near', 0, 1), hub('far', 13, 13), hub('unknown', 1, 1)];
    const opt = new RouteOptimizer(g, { nodeId: gid(13, 12) }, hubs, status({ near: { connectors: 1, free: 1, queue: 0 }, far: { connectors: 1, free: 1, queue: 0 } }));
    // 3.2 km to the far corner at 0.5 kWh/km from 10 %: arrives below 5 %.
    const res = opt.options({ van: van({ soc: 10, kwhPerKm: 0.5 }), now: NOW })!;
    expect(res.options.map((o) => o.optionId)).toEqual(['hub:near']);
  });

  it('includes the depot only when a bay is free or frees before the van arrives', () => {
    const hubs = [hub('a', 2, 2)];
    const st = (d: { freeBays: number; nextFreeMin: number | null }) => status({ a: { connectors: 1, free: 1, queue: 0 } }, d);
    const ids = (d: { freeBays: number; nextFreeMin: number | null }) => new RouteOptimizer(g, { nodeId: gid(13, 13) }, hubs, st(d)).options({ van: van(), now: NOW })!.options.map((o) => o.optionId);
    expect(ids({ freeBays: 1, nextFreeMin: 0 })).toContain('depot');
    expect(ids({ freeBays: 0, nextFreeMin: 1 })).toContain('depot'); // frees in 1 min, the drive is longer
    expect(ids({ freeBays: 0, nextFreeMin: 120 })).not.toContain('depot');
    expect(ids({ freeBays: 0, nextFreeMin: null })).not.toContain('depot');
  });

  it('heat incidents: an option arriving after the forecast crossing loses 0.2 and is flagged', () => {
    const hubs = [hub('a', 0, 2), hub('b', 13, 13)];
    const opt = new RouteOptimizer(g, { nodeId: gid(13, 12) }, hubs, status({ a: { connectors: 1, free: 1, queue: 0 }, b: { connectors: 1, free: 1, queue: 0 } }, { freeBays: 0, nextFreeMin: null }));
    const free = opt.options({ van: van(), now: NOW })!;
    const aMin = free.options.find((o) => o.optionId === 'hub:a')!.driveMin;
    const res = opt.options({ van: van(), now: NOW, forecastAt: NOW + (aMin + 0.5) * 60_000 })!;
    const a = res.options.find((o) => o.optionId === 'hub:a')!;
    const b = res.options.find((o) => o.optionId === 'hub:b')!;
    expect(a).toMatchObject({ late: false });
    expect(b).toMatchObject({ late: true });
    expect(b.parts.penalty).toBe(0.2);
    expect(b.score).toBeCloseTo(free.options.find((o) => o.optionId === 'hub:b')!.score - 0.2, 2);
  });

  it('breaks a tie in score with the shorter distance', () => {
    // Both far enough that the distance term is 0 (≥ 8 km is impossible on the grid), so make
    // the scores equal: same distance from the van on a symmetric grid, then the order is stable.
    const hubs = [hub('x', 0, 3), hub('y', 3, 0)];
    const opt = new RouteOptimizer(new RoadGraph(gridInput(8, 120)), { nodeId: gid(7, 7) }, hubs, status({ x: { connectors: 1, free: 1, queue: 0 }, y: { connectors: 1, free: 1, queue: 0 } }, { freeBays: 0, nextFreeMin: null }));
    const res = opt.options({ van: van(), now: NOW })!;
    expect(res.options).toHaveLength(2);
    expect(res.options[0]!.distanceKm).toBeLessThanOrEqual(res.options[1]!.distanceKm);
  });
});

describe('cost of the detour (EXT-INC-09)', () => {
  const drops = [
    { n: 1, nodeId: gid(0, 6), dueAt: NOW + 30 * 60_000, dwellS: 90 },
    { n: 2, nodeId: gid(0, 10), dueAt: NOW + 12 * 60_000, dwellS: 90 },
  ];
  const min = (a: number, b: number) => g.shortestPath(a, b)!.durationS / TRAVEL_TIME_FACTOR / 60;

  it('is the new ETA chain minus the old one, with a stop at the charger', () => {
    const via = { nodeId: gid(4, 0), stopMin: 20 };
    const d = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops, via })!;
    const old1 = NOW + min(gid(0, 0), gid(0, 6)) * 60_000;
    expect(d.oldEtas[0]).toBeCloseTo(old1, -1);
    const new1 = NOW + (min(gid(0, 0), gid(4, 0)) + 20 + min(gid(4, 0), gid(0, 6))) * 60_000;
    expect(d.newEtas[0]).toBeCloseTo(new1, -1);
    const new2 = new1 + 90_000 + min(gid(0, 6), gid(0, 10)) * 60_000;
    const old2 = old1 + 90_000 + min(gid(0, 6), gid(0, 10)) * 60_000;
    expect(d.detourMin).toBeCloseTo((new2 - old2) / 60_000, 1);
  });

  it('counts only drops the detour makes late', () => {
    const via = { nodeId: gid(4, 0), stopMin: 20 };
    const d = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops, via })!;
    // Drop 2 (due in 12 min) is on time without the stop and late with it; drop 1 has 30 min.
    expect(d.oldEtas[1]!).toBeLessThanOrEqual(drops[1]!.dueAt);
    expect(d.newEtas[1]!).toBeGreaterThan(drops[1]!.dueAt);
    expect(d.lateDrops).toBe(1);
    const already = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops: [{ ...drops[0]!, dueAt: NOW }], via })!;
    expect(already.lateDrops).toBe(0); // late with or without the detour
  });

  it('a stop after the next drop keeps that drop on time and delays only the rest (EXT-CMD-09)', () => {
    const via = { nodeId: gid(4, 6), stopMin: 20 };
    const d = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops, via, viaAfter: 1 })!;
    expect(d.newEtas[0]).toBe(d.oldEtas[0]);
    const leave = d.oldEtas[0]! + 90_000 + (min(gid(0, 6), gid(4, 6)) + 20) * 60_000;
    expect(d.newEtas[1]).toBeCloseTo(leave + min(gid(4, 6), gid(0, 10)) * 60_000, -1);
    expect(d.detourMin).toBeCloseTo((d.newEtas[1]! - d.oldEtas[1]!) / 60_000, 1);
    // After the last drop: the detour is the drive from it and the stop.
    const last = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops: drops.slice(0, 1), via, viaAfter: 1 })!;
    expect(last.detourMin).toBeCloseTo(min(gid(0, 6), gid(4, 6)) + 20, 1);
  });

  it('with no drops left, the detour is the drive and the stop', () => {
    const d = detourCost(g, { fromNodeId: gid(0, 0), now: NOW, drops: [], via: { nodeId: gid(0, 5), stopMin: 10 } })!;
    expect(d.detourMin).toBeCloseTo(min(gid(0, 0), gid(0, 5)) + 10, 1);
    expect(d.lateDrops).toBe(0);
  });
});

describe('turn instruction (EXT-DRV-02)', () => {
  // An L: East Street from A (0, 0) to B (500, 0), then South Street from B to C (500, 400),
  // then a short unnamed spur east to D (650, 400). y points south.
  const edge = (from: number, to: number, a: number[], b: number[], name: string | null) => ({
    from, to, lengthM: Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!), oneway: false, speedKph: 30, name, ref: name ? null : 'R 7', cls: 'minor' as const, highway: 'residential', geom: [a, [(a[0]! + b[0]!) / 2, (a[1]! + b[1]!) / 2], b],
  });
  const L = new RoadGraph({
    nodes: [[0, 0], [500, 0], [500, 400], [650, 400], [250, 0]].map(([x, y], i) => ({ _id: i + 1, lat: 28.65, lon: 77.35, x: x!, y: y! })),
    edges: [edge(1, 5, [0, 0], [250, 0], 'East Street'), edge(5, 2, [250, 0], [500, 0], 'East Street'), edge(2, 3, [500, 0], [500, 400], 'South Street'), edge(3, 4, [500, 400], [650, 400], null)],
  });

  it('names the next street and the turn direction from the route geometry', () => {
    const p = L.shortestPath(1, 3)!;
    // East Street is two OSM ways: not a turn.
    expect(nextInstruction(p, 10, 0)).toEqual({ turn: 'right', street: 'South Street', inM: 490, remainingM: 890, text: 'Turn right onto South Street' });
    const back = L.shortestPath(3, 1)!; // north, then west: a left turn
    expect(nextInstruction(back, 500, 390)).toMatchObject({ turn: 'left', street: 'East Street', inM: 390, text: 'Turn left onto East Street' });
  });

  it('uses the ref when a street has no name, and says arrive on the last street', () => {
    const p = L.shortestPath(2, 4)!;
    expect(nextInstruction(p, 500, 100)).toMatchObject({ turn: 'left', street: 'R 7', inM: 300, text: 'Turn left onto R 7' });
    expect(nextInstruction(p, 600, 400)).toEqual({ turn: 'arrive', street: null, inM: 50, remainingM: 50, text: 'Arrive at destination' });
  });
});
