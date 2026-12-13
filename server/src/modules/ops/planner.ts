import { TRAVEL_TIME_FACTOR, type RoadGraph } from '../routing/graph.js';

/**
 * Delivery planner (D1, EXT-SIM-03). Every name comes from OpenStreetMap: drops are real
 * road nodes on residential streets near a real place label; the street is the OSM name of
 * the road at the drop (or the nearest named road within 300 m; otherwise none).
 * Parcel counts, dwell times and slack are simulation assumptions (PLAN constants).
 */

export const PLAN = {
  dropsMin: 15,
  dropsMax: 20,
  tripMin: 4,
  tripMax: 6,
  zoneRadiusM: 1500,
  minSpacingM: 120,
  parcelsMin: 1,
  parcelsMax: 4,
  /** Dwell at a drop: base + per parcel (seconds). */
  dwellBaseS: 60,
  dwellPerParcelS: 45,
  /** Average traffic factor of the simulator (0.55–1.0), used for ETAs. */
  trafficAvg: TRAVEL_TIME_FACTOR,
  slackMinMin: 20,
  slackMaxMin: 60,
  /** A place needs this many candidate nodes to anchor a plan. */
  minCandidates: 40,
} as const;

const RESIDENTIAL = new Set(['residential', 'living_street', 'unclassified', 'tertiary']);

export interface Place {
  text: string;
  x: number;
  y: number;
}

export interface PlannedDrop {
  n: number;
  nodeId: number;
  x: number;
  y: number;
  place: string | null;
  street: string | null;
  parcels: number;
  due: Date;
  trip: number;
}

export class Planner {
  /** Candidate drop nodes (graph indices) per place. */
  private readonly byPlace = new Map<string, number[]>();
  private readonly anchors: Place[];
  private readonly nodeStreet = new Map<number, string>();
  private readonly namedGrid = new Map<string, { x: number; y: number; name: string }[]>();

  constructor(
    private readonly graph: RoadGraph,
    private readonly places: Place[],
    private readonly rand: () => number,
  ) {
    const residentialNodes = new Set<number>();
    graph.edges.forEach((e) => {
      if (!graph.has(e.from) || !graph.has(e.to)) return;
      const a = graph.idx(e.from);
      const b = graph.idx(e.to);
      if (RESIDENTIAL.has(e.highway)) {
        residentialNodes.add(a);
        residentialNodes.add(b);
      }
      if (e.name) {
        for (const i of [a, b]) {
          const prev = this.nodeStreet.get(i);
          // Prefer the residential street name at a junction (where a parcel is delivered).
          if (!prev || RESIDENTIAL.has(e.highway)) this.nodeStreet.set(i, e.name);
        }
        const mid = e.geom[Math.floor(e.geom.length / 2)]!;
        const key = `${Math.floor(mid[0]! / 300)}:${Math.floor(mid[1]! / 300)}`;
        const cell = this.namedGrid.get(key);
        const item = { x: mid[0]!, y: mid[1]!, name: e.name };
        if (cell) cell.push(item);
        else this.namedGrid.set(key, [item]);
      }
    });
    for (const p of places) {
      const near: number[] = [];
      for (const i of residentialNodes) {
        if (graph.adj[i]!.length === 0) continue;
        if (Math.hypot(graph.x[i]! - p.x, graph.y[i]! - p.y) <= PLAN.zoneRadiusM) near.push(i);
      }
      this.byPlace.set(p.text, near);
    }
    this.anchors = places.filter((p) => (this.byPlace.get(p.text)?.length ?? 0) >= PLAN.minCandidates);
    if (this.anchors.length === 0) throw new Error('planner: no place has enough residential road nodes');
  }

  get anchorPlaces(): string[] {
    return this.anchors.map((a) => a.text);
  }

  /** Nearest OSM place label (within 3 km). */
  placeOf(x: number, y: number): string | null {
    let best: Place | null = null;
    let bestD = 3000;
    for (const p of this.places) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best?.text ?? null;
  }

  /** OSM street name at a node, else the nearest named road within 300 m. */
  streetOf(nodeIdx: number): string | null {
    const own = this.nodeStreet.get(nodeIdx);
    if (own) return own;
    const x = this.graph.x[nodeIdx]!;
    const y = this.graph.y[nodeIdx]!;
    const cx = Math.floor(x / 300);
    const cy = Math.floor(y / 300);
    let best: string | null = null;
    let bestD = 300;
    for (let i = cx - 1; i <= cx + 1; i++)
      for (let j = cy - 1; j <= cy + 1; j++)
        for (const s of this.namedGrid.get(`${i}:${j}`) ?? []) {
          const d = Math.hypot(s.x - x, s.y - y);
          if (d < bestD) {
            bestD = d;
            best = s.name;
          }
        }
    return best;
  }

  private int(lo: number, hi: number): number {
    return lo + Math.floor(this.rand() * (hi - lo + 1));
  }

  /** A random anchor place (optionally the one nearest to a point, for vans already out). */
  pickAnchor(near?: { x: number; y: number }): Place {
    if (near) {
      const sorted = [...this.anchors].sort((a, b) => Math.hypot(a.x - near.x, a.y - near.y) - Math.hypot(b.x - near.x, b.y - near.y));
      return sorted[Math.min(sorted.length - 1, Math.floor(this.rand() * 2))]!;
    }
    return this.anchors[Math.floor(this.rand() * this.anchors.length)]!;
  }

  /** A random drop-like node in a place's zone (initial positions of vans already out). */
  randomNodeIn(place: Place): number {
    const c = this.byPlace.get(place.text)!;
    return this.graph.ids[c[Math.floor(this.rand() * c.length)]!]!;
  }

  /**
   * A shift plan from a start node: drops in one anchor zone (plus a neighbouring zone when
   * the first is small), nearest-neighbour order, trips of 4–6 drops, due = ETA + slack.
   */
  plan(opts: { startNodeId: number; startAt: Date; anchor?: Place }): PlannedDrop[] {
    const g = this.graph;
    const anchor = opts.anchor ?? this.pickAnchor();
    const count = this.int(PLAN.dropsMin, PLAN.dropsMax);
    let pool = [...this.byPlace.get(anchor.text)!];
    if (pool.length < count * 4) {
      const next = this.anchors
        .filter((a) => a !== anchor)
        .sort((a, b) => Math.hypot(a.x - anchor.x, a.y - anchor.y) - Math.hypot(b.x - anchor.x, b.y - anchor.y))[0];
      if (next) pool = pool.concat(this.byPlace.get(next.text)!);
    }
    // Random sample with minimum spacing.
    const chosen: number[] = [];
    for (let tries = 0; chosen.length < count && tries < count * 60 && pool.length > 0; tries++) {
      const i = pool[Math.floor(this.rand() * pool.length)]!;
      if (chosen.some((c) => Math.hypot(g.x[c]! - g.x[i]!, g.y[c]! - g.y[i]!) < PLAN.minSpacingM)) continue;
      chosen.push(i);
    }
    // Nearest-neighbour order from the start.
    const ordered: number[] = [];
    let cur = g.idx(opts.startNodeId);
    const left = new Set(chosen);
    while (left.size > 0) {
      let best = -1;
      let bestD = Infinity;
      for (const i of left) {
        const d = Math.hypot(g.x[i]! - g.x[cur]!, g.y[i]! - g.y[cur]!);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      ordered.push(best);
      left.delete(best);
      cur = best;
    }
    // Trips of 4–6 drops (a short remainder joins the last trip).
    const tripOf: number[] = [];
    let trip = 1;
    for (let k = 0; k < ordered.length; ) {
      let size = this.int(PLAN.tripMin, PLAN.tripMax);
      if (ordered.length - (k + size) < PLAN.tripMin) size = ordered.length - k;
      for (let j = 0; j < size; j++) tripOf.push(trip);
      k += size;
      trip++;
    }
    // ETAs along the real roads, then due times.
    let t = opts.startAt.getTime();
    let prev = opts.startNodeId;
    const out: PlannedDrop[] = [];
    ordered.forEach((i, k) => {
      const nodeId = g.ids[i]!;
      const path = g.shortestPath(prev, nodeId);
      t += ((path?.durationS ?? 0) / PLAN.trafficAvg) * 1000;
      const parcels = this.int(PLAN.parcelsMin, PLAN.parcelsMax);
      const slack = this.int(PLAN.slackMinMin, PLAN.slackMaxMin) * 60_000;
      const due = Math.ceil((t + slack) / 300_000) * 300_000; // rounded up to 5 min
      out.push({
        n: k + 1, nodeId, x: Math.round(g.x[i]!), y: Math.round(g.y[i]!), place: this.placeOf(g.x[i]!, g.y[i]!),
        street: this.streetOf(i), parcels, due: new Date(due), trip: tripOf[k]!,
      });
      t += (PLAN.dwellBaseS + PLAN.dwellPerParcelS * parcels) * 1000;
      prev = nodeId;
    });
    return out;
  }

  dwellS(parcels: number): number {
    return PLAN.dwellBaseS + PLAN.dwellPerParcelS * parcels;
  }
}
