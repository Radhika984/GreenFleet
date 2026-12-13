import { haversineM } from '@greenfleet/shared';
import { RoadEdge, RoadNode } from '../map/model.js';

/**
 * In-memory road graph for routing (EXT-RTE-01). Loaded once from roadNodes/roadEdges.
 * Nodes are indexed 0..n-1; arcs are directed (two-way edges give two arcs, the reverse arc
 * walks the stored geometry backwards). Costs are metres (shortest path).
 */

/**
 * Driving time = free-flow time ÷ 0.775, the simulator's average traffic factor (0.55–1.0 of
 * the edge speed). Used for every ETA (planner, operations, optimizer, detour).
 */
export const TRAVEL_TIME_FACTOR = 0.775;

export interface GraphInput {
  nodes: { _id: number; lat: number; lon: number; x: number; y: number }[];
  edges: { from: number; to: number; lengthM: number; oneway: boolean; speedKph: number; name: string | null; ref: string | null; cls: 'major' | 'minor'; highway: string; geom: number[][] }[];
}

export interface Arc {
  to: number;
  edge: number; // index into edges
  forward: boolean;
}

export interface PathResult {
  nodeIds: number[];
  lengthM: number;
  /** Polyline in projected metres. */
  points: [number, number][];
  /** km/h per polyline segment (points.length − 1). */
  speeds: number[];
  /** Free-flow driving time in seconds. */
  durationS: number;
  /** Street names along the way, merged (for turn instructions and labels). */
  streets: { name: string | null; ref: string | null; lengthM: number }[];
  /** Index into points where each entry of streets begins. */
  streetStarts: number[];
}

/** One-to-all shortest-path tree (Dijkstra), for scoring many targets from one search. */
export interface PathTree {
  from: number;
  dist: Float64Array;
  prevNode: Int32Array;
  prevArc: (Arc | undefined)[];
}

export class RoadGraph {
  readonly ids: number[];
  readonly lat: Float64Array;
  readonly lon: Float64Array;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly adj: Arc[][];
  readonly edges: GraphInput['edges'];
  private readonly index = new Map<number, number>();
  private readonly grid = new Map<string, number[]>();
  private static readonly CELL = 250; // m

  constructor(input: GraphInput) {
    const n = input.nodes.length;
    this.ids = new Array<number>(n);
    this.lat = new Float64Array(n);
    this.lon = new Float64Array(n);
    this.x = new Float64Array(n);
    this.y = new Float64Array(n);
    this.adj = Array.from({ length: n }, () => [] as Arc[]);
    input.nodes.forEach((nd, i) => {
      this.ids[i] = nd._id;
      this.lat[i] = nd.lat;
      this.lon[i] = nd.lon;
      this.x[i] = nd.x;
      this.y[i] = nd.y;
      this.index.set(nd._id, i);
    });
    this.edges = input.edges;
    input.edges.forEach((e, k) => {
      const a = this.index.get(e.from);
      const b = this.index.get(e.to);
      if (a === undefined || b === undefined) return;
      this.adj[a]!.push({ to: b, edge: k, forward: true });
      if (!e.oneway) this.adj[b]!.push({ to: a, edge: k, forward: false });
    });
    for (let i = 0; i < n; i++) {
      if (this.adj[i]!.length === 0) continue; // only routable nodes are snap targets
      const key = this.cellKey(this.x[i]!, this.y[i]!);
      const cell = this.grid.get(key);
      if (cell) cell.push(i);
      else this.grid.set(key, [i]);
    }
  }

  get size(): number {
    return this.ids.length;
  }

  has(osmId: number): boolean {
    return this.index.has(osmId);
  }

  idx(osmId: number): number {
    const i = this.index.get(osmId);
    if (i === undefined) throw new Error(`node ${osmId} is not in the road graph`);
    return i;
  }

  private cellKey(x: number, y: number): string {
    return `${Math.floor(x / RoadGraph.CELL)}:${Math.floor(y / RoadGraph.CELL)}`;
  }

  /** Nearest routable node to a projected point (grid search, widening rings). */
  nearest(x: number, y: number, maxM = 3000): { osmId: number; distM: number } | null {
    const cx = Math.floor(x / RoadGraph.CELL);
    const cy = Math.floor(y / RoadGraph.CELL);
    let best = -1;
    let bestD = Infinity;
    const rings = Math.ceil(maxM / RoadGraph.CELL);
    for (let r = 0; r <= rings; r++) {
      for (let i = cx - r; i <= cx + r; i++) {
        for (let j = cy - r; j <= cy + r; j++) {
          if (Math.max(Math.abs(i - cx), Math.abs(j - cy)) !== r) continue;
          for (const k of this.grid.get(`${i}:${j}`) ?? []) {
            const d = Math.hypot(this.x[k]! - x, this.y[k]! - y);
            if (d < bestD) {
              bestD = d;
              best = k;
            }
          }
        }
      }
      // A node in ring r is at least (r − 1) cells away; stop once nothing closer can exist.
      if (best >= 0 && bestD <= r * RoadGraph.CELL) break;
    }
    return best >= 0 && bestD <= maxM ? { osmId: this.ids[best]!, distM: bestD } : null;
  }

  /**
   * A* shortest path by length, with a haversine heuristic (admissible: no road is shorter
   * than the great-circle distance; 0.999 guards against rounding of stored lengths).
   */
  shortestPath(fromId: number, toId: number): PathResult | null {
    const s = this.idx(fromId);
    const t = this.idx(toId);
    if (s === t) return this.build([s], []);
    const n = this.size;
    const g = new Float64Array(n).fill(Infinity);
    const prevNode = new Int32Array(n).fill(-1);
    const prevArc = new Array<Arc | undefined>(n);
    const closed = new Uint8Array(n);
    const h = (i: number) => 0.999 * haversineM({ lat: this.lat[i]!, lon: this.lon[i]! }, { lat: this.lat[t]!, lon: this.lon[t]! });
    const heap = new MinHeap();
    g[s] = 0;
    heap.push(h(s), s);
    while (heap.size > 0) {
      const u = heap.pop();
      if (closed[u]) continue;
      if (u === t) break;
      closed[u] = 1;
      for (const arc of this.adj[u]!) {
        const v = arc.to;
        if (closed[v]) continue;
        const nd = g[u]! + this.edges[arc.edge]!.lengthM;
        if (nd < g[v]!) {
          g[v] = nd;
          prevNode[v] = u;
          prevArc[v] = arc;
          heap.push(nd + h(v), v);
        }
      }
    }
    if (g[t] === Infinity) return null;
    const nodes: number[] = [];
    const arcs: Arc[] = [];
    for (let v = t; v !== -1; v = prevNode[v]!) {
      nodes.push(v);
      if (prevArc[v]) arcs.push(prevArc[v]!);
    }
    nodes.reverse();
    arcs.reverse();
    return this.build(nodes, arcs);
  }

  /**
   * Dijkstra from one node to every node (EXT-RTE-01, the reference algorithm): one search
   * gives the shortest route to every charger at once.
   */
  tree(fromId: number): PathTree {
    const s = this.idx(fromId);
    const n = this.size;
    const dist = new Float64Array(n).fill(Infinity);
    const prevNode = new Int32Array(n).fill(-1);
    const prevArc = new Array<Arc | undefined>(n);
    const heap = new MinHeap();
    dist[s] = 0;
    heap.push(0, s);
    while (heap.size > 0) {
      const d = heap.peekKey();
      const u = heap.pop();
      if (d > dist[u]!) continue;
      for (const arc of this.adj[u]!) {
        const nd = d + this.edges[arc.edge]!.lengthM;
        if (nd < dist[arc.to]!) {
          dist[arc.to] = nd;
          prevNode[arc.to] = u;
          prevArc[arc.to] = arc;
          heap.push(nd, arc.to);
        }
      }
    }
    return { from: s, dist, prevNode, prevArc };
  }

  /** The shortest path to a node from a tree, or null if it cannot be reached. */
  pathFromTree(tree: PathTree, toId: number): PathResult | null {
    const t = this.idx(toId);
    if (tree.dist[t] === Infinity) return null;
    const nodes: number[] = [];
    const arcs: Arc[] = [];
    for (let v = t; v !== -1; v = tree.prevNode[v]!) {
      nodes.push(v);
      if (tree.prevArc[v]) arcs.push(tree.prevArc[v]!);
    }
    nodes.reverse();
    arcs.reverse();
    return this.build(nodes, arcs);
  }

  /** Route length in metres from a tree (Infinity if unreachable). */
  distFromTree(tree: PathTree, toId: number): number {
    return tree.dist[this.idx(toId)]!;
  }

  /** Plain Dijkstra distances from one node (used by tests to check A*). */
  dijkstraLength(fromId: number, toId: number): number | null {
    const s = this.idx(fromId);
    const t = this.idx(toId);
    const g = new Float64Array(this.size).fill(Infinity);
    const heap = new MinHeap();
    g[s] = 0;
    heap.push(0, s);
    while (heap.size > 0) {
      const d = heap.peekKey();
      const u = heap.pop();
      if (d > g[u]!) continue;
      if (u === t) return d;
      for (const arc of this.adj[u]!) {
        const nd = d + this.edges[arc.edge]!.lengthM;
        if (nd < g[arc.to]!) {
          g[arc.to] = nd;
          heap.push(nd, arc.to);
        }
      }
    }
    return null;
  }

  private build(nodes: number[], arcs: Arc[]): PathResult {
    const points: [number, number][] = [[this.x[nodes[0]!]!, this.y[nodes[0]!]!]];
    const speeds: number[] = [];
    const streets: PathResult['streets'] = [];
    const streetStarts: number[] = [];
    let lengthM = 0;
    let durationS = 0;
    for (const arc of arcs) {
      const e = this.edges[arc.edge]!;
      const startIdx = points.length - 1;
      const geom = arc.forward ? e.geom : [...e.geom].reverse();
      for (let i = 1; i < geom.length; i++) {
        const p: [number, number] = [geom[i]![0]!, geom[i]![1]!];
        const last = points[points.length - 1]!;
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.5) continue;
        points.push(p);
        speeds.push(e.speedKph);
      }
      lengthM += e.lengthM;
      durationS += e.lengthM / (e.speedKph / 3.6);
      const prev = streets[streets.length - 1];
      if (prev && prev.name === e.name && prev.ref === e.ref) prev.lengthM += e.lengthM;
      else {
        streets.push({ name: e.name, ref: e.ref, lengthM: e.lengthM });
        streetStarts.push(startIdx);
      }
    }
    if (points.length === 1) {
      points.push([points[0]![0] + 0.5, points[0]![1]]);
      speeds.push(10);
    }
    return { nodeIds: nodes.map((i) => this.ids[i]!), lengthM, points, speeds, durationS, streets, streetStarts };
  }

  latLonOf(osmId: number): { lat: number; lon: number } {
    const i = this.idx(osmId);
    return { lat: this.lat[i]!, lon: this.lon[i]! };
  }

  xyOf(osmId: number): { x: number; y: number } {
    const i = this.idx(osmId);
    return { x: this.x[i]!, y: this.y[i]! };
  }
}

/** Binary min-heap of (key, value) pairs. */
export class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size(): number {
    return this.keys.length;
  }
  peekKey(): number {
    return this.keys[0]!;
  }
  push(key: number, val: number): void {
    const k = this.keys;
    const v = this.vals;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p]! <= key) break;
      k[i] = k[p]!;
      v[i] = v[p]!;
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop(): number {
    const k = this.keys;
    const v = this.vals;
    const top = v[0]!;
    const lastK = k.pop()!;
    const lastV = v.pop()!;
    if (k.length > 0) {
      let i = 0;
      const n = k.length;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= n) break;
        const r = l + 1;
        const c = r < n && k[r]! < k[l]! ? r : l;
        if (k[c]! >= lastK) break;
        k[i] = k[c]!;
        v[i] = v[c]!;
        i = c;
      }
      k[i] = lastK;
      v[i] = lastV;
    }
    return top;
  }
}

/** Loads the graph from MongoDB (≈ 18 k nodes, 25 k edges: a few MB in memory). */
export async function loadRoadGraph(): Promise<RoadGraph> {
  const [nodes, edges] = await Promise.all([
    RoadNode.find({}, { _id: 1, lat: 1, lon: 1, x: 1, y: 1 }).lean(),
    RoadEdge.find({}, { _id: 0, from: 1, to: 1, lengthM: 1, oneway: 1, speedKph: 1, name: 1, ref: 1, cls: 1, highway: 1, geom: 1 }).lean(),
  ]);
  return new RoadGraph({ nodes: nodes as GraphInput['nodes'], edges: edges as unknown as GraphInput['edges'] });
}

