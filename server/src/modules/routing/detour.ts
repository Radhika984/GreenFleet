import { TRAVEL_TIME_FACTOR, type RoadGraph } from './graph.js';

/**
 * Cost of a detour (EXT-INC-09, data-api §7): the remaining drops' ETA chain from the van's
 * position, without and with a stop at a charger. Detour = the last drop's new ETA − its old
 * ETA (with no drops left: the extra time to get back to the depot is not counted; the detour
 * is the stop itself). Late drops = drops whose new ETA is past their due time and whose old
 * ETA was not, so "deliveries late" is what the detour costs, not drops that were already late.
 * ETAs use the same driving times as the planner (free-flow ÷ the traffic factor) plus the
 * dwell at each drop.
 */

export interface DropStop {
  n: number;
  nodeId: number;
  dueAt: number;
  dwellS: number;
}

export interface DetourResult {
  /** ETA of each remaining drop, epoch ms, in order. */
  oldEtas: number[];
  newEtas: number[];
  /** Minutes the detour adds (to the last drop; with no drops, the stop's drive + wait + charge). */
  detourMin: number;
  /** Drops made late by the detour. */
  lateDrops: number;
}

/** Driving minutes between two graph nodes (null if there is no route). */
function driveMin(graph: RoadGraph, a: number, b: number): number | null {
  if (a === b) return 0;
  const p = graph.shortestPath(a, b);
  return p ? p.durationS / TRAVEL_TIME_FACTOR / 60 : null;
}

function chain(graph: RoadGraph, from: number, start: number, drops: readonly DropStop[]): number[] | null {
  const etas: number[] = [];
  let t = start;
  let at = from;
  for (const d of drops) {
    const m = driveMin(graph, at, d.nodeId);
    if (m === null) return null;
    t += m * 60_000;
    etas.push(Math.round(t));
    t += d.dwellS * 1000;
    at = d.nodeId;
  }
  return etas;
}

export function detourCost(
  graph: RoadGraph,
  r: { fromNodeId: number; now: number; drops: readonly DropStop[]; via: { nodeId: number; stopMin: number } },
): DetourResult | null {
  const oldEtas = chain(graph, r.fromNodeId, r.now, r.drops);
  const toVia = driveMin(graph, r.fromNodeId, r.via.nodeId);
  if (!oldEtas || toVia === null) return null;
  const leave = r.now + (toVia + r.via.stopMin) * 60_000;
  const newEtas = chain(graph, r.via.nodeId, leave, r.drops);
  if (!newEtas) return null;
  const detourMs = r.drops.length ? newEtas[newEtas.length - 1]! - oldEtas[oldEtas.length - 1]! : leave - r.now;
  const lateDrops = r.drops.filter((d, i) => newEtas[i]! > d.dueAt && oldEtas[i]! <= d.dueAt).length;
  return { oldEtas, newEtas, detourMin: Math.round(detourMs / 6_000) / 10, lateDrops };
}
