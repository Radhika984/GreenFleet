import { describe, expect, it } from 'vitest';
import { rng } from '@greenfleet/shared';
import { gid, gridInput, ORIGIN } from '../../../test/fixtures/world.js';
import { MinHeap, RoadGraph } from './graph.js';

describe('road graph routing (EXT-RTE-01)', () => {
  const g = new RoadGraph(gridInput(14, 120, { oneways: true }));

  it('A* finds the same shortest length as Dijkstra on random pairs', () => {
    const r = rng('astar');
    for (let k = 0; k < 200; k++) {
      const a = g.ids[r.int(0, g.size - 1)]!;
      const b = g.ids[r.int(0, g.size - 1)]!;
      const p = g.shortestPath(a, b);
      const d = g.dijkstraLength(a, b);
      expect(p).not.toBeNull();
      expect(p!.lengthM).toBeCloseTo(d!, 6);
    }
  });

  it('respects one-way streets', () => {
    // Row 1 is one-way eastbound (r % 4 === 1): west along row 1 must detour.
    const east = g.shortestPath(gid(1, 3), gid(1, 4))!;
    const west = g.shortestPath(gid(1, 4), gid(1, 3))!;
    expect(east.lengthM).toBe(120);
    expect(west.lengthM).toBeGreaterThan(120);
  });

  it('builds a continuous polyline with one speed per segment, reversed on reverse arcs', () => {
    const p = g.shortestPath(gid(0, 5), gid(0, 2))!; // westward along Row 0 (two-way, bent)
    expect(p.nodeIds).toEqual([gid(0, 5), gid(0, 4), gid(0, 3), gid(0, 2)]);
    expect(p.points[0]).toEqual([ORIGIN.x + 600, ORIGIN.y]);
    expect(p.points[p.points.length - 1]).toEqual([ORIGIN.x + 240, ORIGIN.y]);
    expect(p.points).toHaveLength(7); // 3 edges × (mid + end) + start
    expect(p.speeds).toHaveLength(p.points.length - 1);
    for (let i = 1; i < p.points.length; i++) expect(p.points[i]![0]).toBeLessThan(p.points[i - 1]![0]);
    expect(p.streets).toEqual([{ name: 'Row 0', ref: null, lengthM: p.lengthM }]);
    expect(p.durationS).toBeCloseTo(p.lengthM / (40 / 3.6), 6);
  });

  it('snaps a point to the nearest routable node', () => {
    expect(g.nearest(ORIGIN.x + 245, ORIGIN.y + 130)).toEqual({ osmId: gid(1, 2), distM: Math.hypot(5, 10) });
    expect(g.nearest(ORIGIN.x - 5000, ORIGIN.y, 1000)).toBeNull();
  });

  it('returns null when there is no path', () => {
    const iso = new RoadGraph({
      nodes: [
        { _id: 1, lat: 28.65, lon: 77.35, x: 0, y: 0 },
        { _id: 2, lat: 28.65, lon: 77.351, x: 100, y: 0 },
        { _id: 3, lat: 28.66, lon: 77.36, x: 1000, y: 1000 },
        { _id: 4, lat: 28.66, lon: 77.361, x: 1100, y: 1000 },
      ],
      edges: [
        { from: 1, to: 2, lengthM: 100, oneway: false, speedKph: 30, name: null, ref: null, cls: 'minor', highway: 'residential', geom: [[0, 0], [100, 0]] },
        { from: 3, to: 4, lengthM: 100, oneway: false, speedKph: 30, name: null, ref: null, cls: 'minor', highway: 'residential', geom: [[1000, 1000], [1100, 1000]] },
      ],
    });
    expect(iso.shortestPath(1, 4)).toBeNull();
    expect(iso.shortestPath(1, 1)!.lengthM).toBe(0);
  });

  it('min-heap pops in key order', () => {
    const h = new MinHeap();
    const r = rng('heap');
    const keys = Array.from({ length: 500 }, () => r.next());
    keys.forEach((k, i) => h.push(k, i));
    let prev = -Infinity;
    while (h.size) {
      const k = h.peekKey();
      h.pop();
      expect(k).toBeGreaterThanOrEqual(prev);
      prev = k;
    }
  });
});
