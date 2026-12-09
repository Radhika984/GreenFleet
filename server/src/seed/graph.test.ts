import { describe, expect, it } from 'vitest';
import { buildGraph, isDrivable, largestScc, nearestNode } from './graph.js';
import { gridRoads, nodeId, nodePos } from '../../test/fixtures/osm.js';

describe('road graph', () => {
  it('filters non-drivable ways', () => {
    expect(isDrivable({ highway: 'residential' })).toBe(true);
    expect(isDrivable({ highway: 'footway' })).toBe(false);
    expect(isDrivable({ highway: 'service', service: 'parking_aisle' })).toBe(false);
    expect(isDrivable({ highway: 'primary', access: 'private' })).toBe(false);
    expect(isDrivable({ highway: 'primary', area: 'yes' })).toBe(false);
  });

  it('splits ways at intersections, keeps the strongly connected grid only', () => {
    const g = buildGraph(gridRoads());
    // 16 grid nodes; the one-way dead end (4,4) and non-drivable ways are gone.
    expect(g.nodes).toHaveLength(16);
    expect(g.nodes.some((n) => n.id === nodeId(4, 4))).toBe(false);
    // 4 rows × 3 + 4 columns × 3 segments.
    expect(g.edges).toHaveLength(24);
    expect(g.stats.keptPct).toBeCloseTo((16 / 17) * 100, 0);
    const e = g.edges.find((x) => x.from === nodeId(0, 0) && x.to === nodeId(0, 1))!;
    expect(e).toMatchObject({ cls: 'major', name: 'Street 0', oneway: false, speedKph: 50 });
    expect(e.lengthM).toBeGreaterThan(170);
    expect(e.lengthM).toBeLessThan(180);
    expect(e.geom).toHaveLength(2);
  });

  it('respects oneway=-1 by reversing the edge', () => {
    const ways = gridRoads();
    ways[1]!.tags!.oneway = '-1';
    const g = buildGraph(ways);
    expect(g.edges.some((x) => x.from === nodeId(1, 1) && x.to === nodeId(1, 0) && x.oneway)).toBe(true);
  });

  it('admits only the depot access road (nearest private way) and snaps the depot to its nearest vertex', () => {
    const ways = gridRoads(); // includes a private service way from (0,0) out to (5,5)
    const p = nodePos(5, 5);
    const g = buildGraph(ways, { depot: { lat: p.lat - 0.0002, lon: p.lon - 0.0002 }, maxDepotM: 100 });
    expect(g.depotNodeId).toBe(nodeId(5, 5));
    expect(g.edges.some((e) => e.to === nodeId(5, 5) || e.from === nodeId(5, 5))).toBe(true);
    // The other non-drivable way (parking aisle) is still excluded.
    expect(g.nodes.some((n) => n.id === nodeId(5, 6))).toBe(false);
    // Far from any road: no access road is admitted.
    expect(buildGraph(ways, { depot: { lat: 28.62, lon: 77.43 }, maxDepotM: 100 }).depotNodeId).toBeNull();
  });

  it('Tarjan finds the largest SCC', () => {
    const adj = new Map<number, number[]>([[1, [2]], [2, [3]], [3, [1, 4]], [4, [5]], [5, []]]);
    expect([...largestScc(adj)].sort()).toEqual([1, 2, 3]);
  });

  it('snaps a point to the nearest node', () => {
    const g = buildGraph(gridRoads());
    const p = nodePos(2, 1);
    const { node, distM } = nearestNode(g.nodes, { lat: p.lat + 0.0001, lon: p.lon });
    expect(node.id).toBe(nodeId(2, 1));
    expect(distM).toBeLessThan(15);
  });
});
