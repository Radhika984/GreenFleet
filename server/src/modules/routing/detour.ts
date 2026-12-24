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
    /**
     * The stop the van was already going to make without the reroute: a van on its
     * way to charge at the depot. The old chain goes there first, so the detour is only the extra time of
     * the chosen stop, not the charge it was going to make anyway.
     */
    base?: { nodeId: number; stopMin: number } | null;
  },
): DetourResult | null {
  let oldEtas: number[] | null;
  if (r.base) {
    const toBase = driveMin(graph, r.fromNodeId, r.base.nodeId);
    if (toBase === null) return null;
    oldEtas = chain(graph, r.base.nodeId, r.now + (toBase + r.base.stopMin) * 60_000, r.drops);
  } else oldEtas = chain(graph, r.fromNodeId, r.now, r.drops);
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

/**
 * The charge (%) a reroute stop tops up to: the energy for the drops still left
 * after the stop and the way back to the depot, plus a reserve on arrival there, never above the
 * charging-policy target. Before, every stop charged to the full target, so a low-charge stop at 14 %
 * with 3 drops left showed "adds 160 min" and a heat reroute made every later drop late.
 * A missing road falls back to the policy target (the old, safe behaviour).
 */
export function topUpPct(
  graph: RoadGraph,
  r: { fromNodeId: number; drops: readonly DropStop[]; depotNodeId: number; kwhPerKm: number; capacityKwh: number; reservePct: number; targetPct: number },
): { toPct: number; km: number | null } {
  let m = 0;
  let at = r.fromNodeId;
  for (const nodeId of [...r.drops.map((d) => d.nodeId), r.depotNodeId]) {
    if (at !== nodeId) {
      const p = graph.shortestPath(at, nodeId);
      if (!p) return { toPct: r.targetPct, km: null };
      m += p.lengthM;
    }
    at = nodeId;
  }
  const km = m / 1000;
  const need = r.reservePct + ((km * r.kwhPerKm) / r.capacityKwh) * 100;
  return { toPct: Math.min(r.targetPct, Math.ceil(need)), km: Math.round(km * 10) / 10 };
}
