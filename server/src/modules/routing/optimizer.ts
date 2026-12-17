import { performance } from 'node:perf_hooks';
import { CHARGER_SEARCH, chargerScore, type ScoreParts } from '@greenfleet/shared';
import { TRAVEL_TIME_FACTOR, type PathResult, type RoadGraph } from './graph.js';

/**
 * Route optimizer (module ④; FR-03, EXT-RTE-01/02, EXT-OCM-03, data-api §7).
 *
 * From the van's position: one Dijkstra over the real road graph gives the route to every
 * candidate. Candidates are the depot (when a bay is free, or frees before the van arrives) and
 * the real public chargers within 5 km by road; if fewer than 3 chargers are that near, every
 * charger in the area. Only real chargers are ever used (never invented). Options arriving
 * below 5 % charge are unreachable and left out. Each option gets the C8 score; for a heat
 * incident an option arriving after the forecast crossing loses 0.2 and is flagged. Sorted by
 * score, ties to the shorter distance.
 */

export interface Hub {
  /** charger _id as a string (the simulator's chargerId). */
  id: string;
  name: string;
  nodeId: number;
  powerKw: number | null;
}

/** Live charger state (simulated: the public charger data, OSM in this area, has no queues, so it is "estimated"). */
export interface ChargerStatusSource {
  hub(id: string): { connectors: number; free: number; queue: number; waitMin: number } | null;
  /** Free working bays now, and minutes until the next bay frees (null: none will). */
  depot(): { freeBays: number; nextFreeMin: number | null };
}

export interface VanNow {
  code: string;
  x: number;
  y: number;
  soc: number;
  kwhPerKm: number;
  capacityKwh: number;
}

export interface OptionsRequest {
  van: VanNow;
  now: number;
  /** Heat incidents: the forecast crossing time (epoch ms), for the late-arrival penalty. */
  forecastAt?: number | null;
}

export interface ChargeOption {
  /** "depot" or "hub:<chargerId>". */
  optionId: string;
  kind: 'depot' | 'hub';
  chargerId: string | null;
  name: string;
  nodeId: number;
  distanceKm: number;
  driveMin: number;
  /** Estimated wait at the charger, minutes. */
  waitMin: number;
  arrivalPct: number;
  arriveAt: number;
  /** Arrives after the forecast crossing (heat incidents). */
  late: boolean;
  /** Free connectors or bays now. */
  free: number;
  score: number;
  parts: ScoreParts;
  path: PathResult;
}

export interface OptionsResult {
  options: ChargeOption[];
  /** Chargers within 5 km by road (before widening). */
  nearChargers: number;
  /** Fewer than 3 were near, so every charger in the area was considered. */
  widened: boolean;
  /** Measured time to route and score every candidate, ms. */
  scoredMs: number;
  /** Start node the van was snapped to. */
  fromNodeId: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

export class RouteOptimizer {
  constructor(
    private readonly graph: RoadGraph,
    private depot: { nodeId: number; name?: string },
    private hubs: Hub[],
    private readonly status: ChargerStatusSource,
  ) {}

  /** The depot moved (Settings › Organization): its option is scored at the new road node. */
  setDepotNode(nodeId: number): void {
    this.depot = { ...this.depot, nodeId };
  }

  setHubs(hubs: Hub[]): void {
    this.hubs = hubs;
  }

  /** Every usable option, best first. */
  options(req: OptionsRequest): OptionsResult | null {
    const t0 = performance.now();
    const { van } = req;
    const start = this.graph.nearest(van.x, van.y);
    if (!start) return null;
    const tree = this.graph.tree(start.osmId);
    const reachable = this.hubs.filter((h) => this.graph.has(h.nodeId) && Number.isFinite(this.graph.distFromTree(tree, h.nodeId)));
    const nearKm = (h: Hub) => this.graph.distFromTree(tree, h.nodeId) / 1000;
    const near = reachable.filter((h) => nearKm(h) <= CHARGER_SEARCH.nearKm);
    const widened = near.length < CHARGER_SEARCH.minNear;
    const hubs = widened ? reachable : near;

    const out: ChargeOption[] = [];
    const make = (kind: 'depot' | 'hub', nodeId: number, name: string, chargerId: string | null, waitMin: number, free: number): void => {
      const path = this.graph.pathFromTree(tree, nodeId);
      if (!path) return;
      const distanceKm = path.lengthM / 1000;
      const driveMin = path.durationS / TRAVEL_TIME_FACTOR / 60;
      const arrivalPct = van.soc - ((distanceKm * van.kwhPerKm) / van.capacityKwh) * 100;
      if (arrivalPct < CHARGER_SEARCH.minArrivalPct) return; // unreachable
      const arriveAt = req.now + driveMin * 60_000;
      const late = req.forecastAt !== undefined && req.forecastAt !== null && arriveAt > req.forecastAt;
      const parts = chargerScore({ distanceKm, waitMin, arrivalPct, late });
      out.push({
        optionId: kind === 'depot' ? 'depot' : `hub:${chargerId}`, kind, chargerId, name, nodeId,
        distanceKm: r2(distanceKm), driveMin: r1(driveMin), waitMin: r1(waitMin), arrivalPct: r1(arrivalPct), arriveAt: Math.round(arriveAt),
        late, free, score: r2(parts.score), parts, path,
      });
    };

    for (const h of hubs) {
      const st = this.status.hub(h.id);
      // A hub the simulator does not know yet: no queue data, so its wait is unknown and it is skipped.
      if (!st) continue;
      make('hub', h.nodeId, h.name, h.id, st.waitMin, st.free);
    }
    // The depot, when a bay is free or frees before the van gets there.
    const d = this.status.depot();
    const depotPath = this.graph.has(this.depot.nodeId) ? this.graph.distFromTree(tree, this.depot.nodeId) : Infinity;
    if (Number.isFinite(depotPath)) {
      const driveMin = (this.graph.pathFromTree(tree, this.depot.nodeId)!.durationS / TRAVEL_TIME_FACTOR) / 60;
      if (d.freeBays > 0 || (d.nextFreeMin !== null && d.nextFreeMin <= driveMin)) make('depot', this.depot.nodeId, this.depot.name ?? 'Depot', null, 0, d.freeBays);
    }

    out.sort((a, b) => b.parts.score - a.parts.score || a.distanceKm - b.distanceKm);
    return { options: out, nearChargers: near.length, widened, scoredMs: r2(performance.now() - t0), fromNodeId: start.osmId };
  }
}
