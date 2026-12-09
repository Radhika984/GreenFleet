import { haversineM, inArea, project, type LatLon } from '@greenfleet/shared';
import type { OsmWay } from './overpass.js';

/**
 * Road graph from OSM ways (EXT-MAP-03).
 * - Drivable ways only; private/no-access and parking aisles/driveways are excluded.
 * - Graph nodes = way ends and nodes shared by two or more drivable ways.
 * - Edges = the way between consecutive graph nodes, with its geometry.
 * - Only edges entirely inside the area are kept, so vans never leave the map.
 * - The graph is reduced to its largest strongly connected component (every node can
 *   reach every other, respecting one-way streets), so every route exists.
 */

export const MAJOR = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link',
]);

/** Default speeds (km/h) when maxspeed is missing: simulation assumption, labelled in config. */
export const DEFAULT_SPEED_KPH: Record<string, number> = {
  motorway: 80, motorway_link: 50, trunk: 60, trunk_link: 40, primary: 50, primary_link: 35,
  secondary: 40, secondary_link: 30, tertiary: 35, tertiary_link: 30, unclassified: 25,
  residential: 25, living_street: 15, service: 15,
};

export interface GraphNode {
  id: number;
  lat: number;
  lon: number;
  x: number;
  y: number;
}
export interface GraphEdge {
  from: number;
  to: number;
  wayId: number;
  lengthM: number;
  cls: 'major' | 'minor';
  highway: string;
  name: string | null;
  ref: string | null;
  oneway: boolean;
  speedKph: number;
  geom: [number, number][];
}
export interface RoadGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Depot vertex on its access road, when that road joins the main network. */
  depotNodeId: number | null;
  depotAccessWayId: number | null;
  stats: { drivableWays: number; nodesBeforeScc: number; nodesKept: number; keptPct: number; edges: number };
}

export function isDrivable(tags: Record<string, string> | undefined): boolean {
  if (!tags?.highway || !(tags.highway in DEFAULT_SPEED_KPH)) return false;
  if (tags.area === 'yes') return false;
  if (['private', 'no'].includes(tags.access ?? '') || ['private', 'no'].includes(tags.motor_vehicle ?? '')) return false;
  if (tags.highway === 'service' && ['parking_aisle', 'driveway', 'drive-through', 'emergency_access'].includes(tags.service ?? ''))
    return false;
  return true;
}

function onewayDir(tags: Record<string, string>): 0 | 1 | -1 {
  const o = tags.oneway;
  if (o === '-1' || o === 'reverse') return -1;
  if (o === 'yes' || o === '1' || o === 'true') return 1;
  if (o === 'no') return 0;
  if (tags.highway === 'motorway' || tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  return 0;
}

function speedOf(tags: Record<string, string>): number {
  const m = /^(\d+(\.\d+)?)/.exec(tags.maxspeed ?? '');
  const parsed = m ? Number(m[1]) : NaN;
  if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 120) return parsed;
  return DEFAULT_SPEED_KPH[tags.highway!] ?? 25;
}

export interface GraphOptions {
  /** The depot: its nearest road becomes its access road and its nearest vertex a graph node. */
  depot?: LatLon;
  maxDepotM?: number;
}

/**
 * The depot is a private site, so its own yard road is usually tagged access=private.
 * The single way nearest to the depot (within maxDepotM) is admitted as the depot's access
 * road even if private; no other private road is used.
 */
function depotAccess(ways: OsmWay[], depot: LatLon, maxM: number): { wayId: number; nodeId: number } | null {
  const [px, py] = project(depot.lat, depot.lon);
  let best: { d: number; way: OsmWay } | null = null;
  for (const w of ways) {
    if (!w.tags?.highway || !(w.tags.highway in DEFAULT_SPEED_KPH) || w.tags.area === 'yes' || w.geometry.length !== w.nodes.length) continue;
    const pts = w.geometry.map((g) => project(g.lat, g.lon));
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1]!;
      const [bx, by] = pts[i]!;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(ax + t * dx - px, ay + t * dy - py);
      if (!best || d < best.d) best = { d, way: w };
    }
  }
  if (!best || best.d > maxM) return null;
  let nodeId = best.way.nodes[0]!;
  let nd = Infinity;
  best.way.geometry.forEach((g, i) => {
    const d = haversineM(depot, g);
    if (d < nd) {
      nd = d;
      nodeId = best!.way.nodes[i]!;
    }
  });
  return nd <= maxM ? { wayId: best.way.id, nodeId } : null;
}

export function buildGraph(ways: OsmWay[], opts: GraphOptions = {}): RoadGraph {
  const access = opts.depot ? depotAccess(ways, opts.depot, opts.maxDepotM ?? 100) : null;
  const drivable = ways.filter(
    (w) => (isDrivable(w.tags) || w.id === access?.wayId) && w.nodes.length >= 2 && w.geometry.length === w.nodes.length,
  );

  const use = new Map<number, number>();
  const coord = new Map<number, LatLon>();
  for (const w of drivable) {
    w.nodes.forEach((id, i) => {
      use.set(id, (use.get(id) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 2 : 1));
      coord.set(id, w.geometry[i]!);
    });
  }
  if (access) use.set(access.nodeId, (use.get(access.nodeId) ?? 0) + 2);
  const isGraphNode = (id: number) => (use.get(id) ?? 0) >= 2;

  let edges: GraphEdge[] = [];
  for (const w of drivable) {
    const tags = w.tags!;
    const dir = onewayDir(tags);
    const base = {
      wayId: w.id,
      cls: (MAJOR.has(tags.highway!) ? 'major' : 'minor') as 'major' | 'minor',
      highway: tags.highway!,
      name: tags.name ?? null,
      ref: tags.ref ?? null,
      oneway: dir !== 0,
      speedKph: speedOf(tags),
    };
    let start = 0;
    for (let i = 1; i < w.nodes.length; i++) {
      if (!isGraphNode(w.nodes[i]!) && i !== w.nodes.length - 1) continue;
      const pts = w.geometry.slice(start, i + 1);
      if (pts.every((p) => inArea(p.lat, p.lon)) && w.nodes[start] !== w.nodes[i]) {
        let lengthM = 0;
        for (let k = 1; k < pts.length; k++) lengthM += haversineM(pts[k - 1]!, pts[k]!);
        let from = w.nodes[start]!;
        let to = w.nodes[i]!;
        let geom = pts.map((p) => project(p.lat, p.lon).map((v) => Math.round(v * 10) / 10) as [number, number]);
        if (dir === -1) {
          [from, to] = [to, from];
          geom = geom.reverse();
        }
        edges.push({ ...base, from, to, lengthM: Math.round(lengthM * 10) / 10, geom });
      }
      start = i;
    }
  }

  // Largest strongly connected component (iterative Tarjan).
  const adj = new Map<number, number[]>();
  const addArc = (a: number, b: number) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a)!.push(b);
  };
  for (const e of edges) {
    addArc(e.from, e.to);
    if (!e.oneway) addArc(e.to, e.from);
  }
  const nodesBeforeScc = adj.size;
  const component = largestScc(adj);
  edges = edges.filter((e) => component.has(e.from) && component.has(e.to));

  const nodes: GraphNode[] = [...component].map((id) => {
    const c = coord.get(id)!;
    const [x, y] = project(c.lat, c.lon);
    return { id, lat: c.lat, lon: c.lon, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  });
  return {
    nodes,
    edges,
    depotNodeId: access && component.has(access.nodeId) ? access.nodeId : null,
    depotAccessWayId: access && component.has(access.nodeId) ? access.wayId : null,
    stats: {
      drivableWays: drivable.length,
      nodesBeforeScc,
      nodesKept: nodes.length,
      keptPct: nodesBeforeScc ? Math.round((nodes.length / nodesBeforeScc) * 1000) / 10 : 0,
      edges: edges.length,
    },
  };
}

export function largestScc(adj: Map<number, number[]>): Set<number> {
  let index = 0;
  const idx = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  let best: number[] = [];
  for (const root of adj.keys()) {
    if (idx.has(root)) continue;
    const work: [number, number][] = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1]!;
      const [v, i] = frame;
      if (i === 0) {
        idx.set(v, index);
        low.set(v, index);
        index++;
        stack.push(v);
        onStack.add(v);
      }
      const out = adj.get(v)!;
      if (i < out.length) {
        frame[1] = i + 1;
        const w = out[i]!;
        if (!idx.has(w)) work.push([w, 0]);
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1]![0];
        low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
      }
      if (low.get(v) === idx.get(v)) {
        const comp: number[] = [];
        let w: number;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > best.length) best = comp;
      }
    }
  }
  return new Set(best);
}

/** Nearest graph node to a point (linear scan; the seed runs once). */
export function nearestNode(nodes: GraphNode[], p: LatLon): { node: GraphNode; distM: number } {
  let best = nodes[0]!;
  let bestD = Infinity;
  for (const n of nodes) {
    const d = haversineM(p, n);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return { node: best, distM: bestD };
}
