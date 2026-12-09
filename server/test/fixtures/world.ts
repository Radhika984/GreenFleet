import { Types } from 'mongoose';
import { unproject } from '@greenfleet/shared';
import { Org } from '../../src/models/org.js';
import { Bay } from '../../src/modules/chargers/model.js';
import { MapLayer, RoadEdge, RoadNode } from '../../src/modules/map/model.js';
import type { GraphInput } from '../../src/modules/routing/graph.js';
import { Van } from '../../src/modules/vans/model.js';

/**
 * A synthetic street grid for routing, planner and pipeline tests: n × n nodes, `spacing`
 * metres apart, residential streets named "Row r" / "Col c", plus one-way and unnamed
 * streets so every code path is used. Positions are inside the real map area.
 */
export const ORIGIN = { x: 2000, y: 1500 };

export const gid = (r: number, c: number) => 500_000 + r * 100 + c;

export function gridInput(n = 14, spacing = 120, opts: { oneways?: boolean } = {}): GraphInput {
  const nodes: GraphInput['nodes'] = [];
  const edges: GraphInput['edges'] = [];
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const x = ORIGIN.x + c * spacing;
      const y = ORIGIN.y + r * spacing;
      const { lat, lon } = unproject(x, y);
      nodes.push({ _id: gid(r, c), lat, lon, x, y });
    }
  const xy = (r: number, c: number) => [ORIGIN.x + c * spacing, ORIGIN.y + r * spacing];
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      if (c + 1 < n) {
        // A bend in some horizontal streets, so geometry has interior points.
        const mid = [ORIGIN.x + (c + 0.5) * spacing, ORIGIN.y + r * spacing + (r % 3 === 0 ? 10 : 0)];
        const len = r % 3 === 0 ? 2 * Math.hypot(spacing / 2, 10) : spacing;
        edges.push({
          from: gid(r, c), to: gid(r, c + 1), lengthM: len, oneway: !!opts.oneways && r % 4 === 1, speedKph: r % 5 === 0 ? 40 : 25,
          name: r % 2 === 0 ? `Row ${r}` : null, ref: null, cls: r % 5 === 0 ? 'major' : 'minor', highway: r % 5 === 0 ? 'secondary' : 'residential',
          geom: [xy(r, c), mid, xy(r, c + 1)],
        });
      }
      if (r + 1 < n) {
        edges.push({
          from: gid(r, c), to: gid(r + 1, c), lengthM: spacing, oneway: !!opts.oneways && c % 4 === 2, speedKph: 25,
          name: `Col ${c}`, ref: null, cls: 'minor', highway: 'residential', geom: [xy(r, c), xy(r + 1, c)],
        });
      }
    }
  return { nodes, edges };
}

export const PLACES = [
  { text: 'Test Nagar', x: ORIGIN.x + 400, y: ORIGIN.y + 400 },
  { text: 'Sample Vihar', x: ORIGIN.x + 1300, y: ORIGIN.y + 1300 },
];

export interface World {
  orgId: Types.ObjectId;
  depotNodeId: number;
  vans: { code: string; driver: boolean }[];
}

/** Inserts the grid, place labels, an org with its depot, 8 bays and five vans. */
export async function seedWorld(n = 14): Promise<World> {
  const g = gridInput(n);
  await RoadNode.insertMany(g.nodes.map((nd) => ({ ...nd, loc: { type: 'Point', coordinates: [nd.lon, nd.lat] } })));
  await RoadEdge.insertMany(g.edges.map((e) => ({ ...e, wayId: e.from })));
  await MapLayer.create({
    zoom: 0, layer: 'labels', chunk: 0, paths: [],
    labels: PLACES.map((p) => ({ ...p, kind: 'place', angle: 0 })),
  });
  const depotNodeId = gid(0, 0);
  const depot = g.nodes.find((nd) => nd._id === depotNodeId)!;
  const org = await Org.create({
    name: 'Test fleet', depot: { name: 'Test depot', lat: depot.lat, lon: depot.lon, nodeId: depotNodeId },
    timeZone: 'Asia/Kolkata', autopilot: { enabled: true },
    chargingPolicy: { targetPct: 100, preferSolar: true, maxBays: 8, maxKw: 59.2 },
  });
  await Bay.insertMany(Array.from({ length: 8 }, (_, i) => ({ orgId: org._id, n: i + 1, state: 'free', powerKw: 7.4 })));
  const vans = [
    { code: 'EV-07', driver: true },
    { code: 'EV-12', driver: true },
    { code: 'EV-03', driver: true },
    { code: 'EV-16', driver: true },
    { code: 'EV-09', driver: false },
  ];
  await Van.insertMany(
    vans.map((v, i) => ({
      orgId: org._id, code: v.code, plate: `UP16 T ${1000 + i}`, model: 'Tata Ace EV', capacityKwh: 21.3,
      driverId: v.driver ? new Types.ObjectId() : null, inServiceSince: new Date('2025-03-01'), odoKmAtSeed: 10_000 + i * 1000,
    })),
  );
  return { orgId: org._id, depotNodeId, vans };
}
