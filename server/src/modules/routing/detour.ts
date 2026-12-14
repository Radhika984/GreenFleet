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
  r: {
    fromNodeId: number; now: number; drops: readonly DropStop[]; via: { nodeId: number; stopMin: number };
    /** Module ⑧ (EXT-CMD-09): the stop comes after this many of the drops (default 0: now). */
    viaAfter?: number;
  },
): DetourResult | null {
  const oldEtas = chain(graph, r.fromNodeId, r.now, r.drops);
  if (!oldEtas) return null;
  const k = Math.max(0, Math.min(r.viaAfter ?? 0, r.drops.length));
  // Up to the stop the ETAs are unchanged; then from the last drop before it (or the van) to the charger.
  const before = oldEtas.slice(0, k);
  const fromNode = k === 0 ? r.fromNodeId : r.drops[k - 1]!.nodeId;
  const fromAt = k === 0 ? r.now : oldEtas[k - 1]! + r.drops[k - 1]!.dwellS * 1000;
  const toVia = driveMin(graph, fromNode, r.via.nodeId);
  if (toVia === null) return null;
  const leave = fromAt + (toVia + r.via.stopMin) * 60_000;
  const after = chain(graph, r.via.nodeId, leave, r.drops.slice(k));
  if (!after) return null;
  const newEtas = [...before, ...after];
  const detourMs = r.drops.length > k ? newEtas[newEtas.length - 1]! - oldEtas[oldEtas.length - 1]! : leave - fromAt;
  const lateDrops = r.drops.filter((d, i) => newEtas[i]! > d.dueAt && oldEtas[i]! <= d.dueAt).length;
  return { oldEtas, newEtas, detourMin: Math.round(detourMs / 6_000) / 10, lateDrops };
}
