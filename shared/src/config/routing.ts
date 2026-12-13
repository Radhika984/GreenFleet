/**
 * Route optimizer constants (module ④; data-api §7 and decision C8, approved 8 Dec 2026).
 * The "Why" table caption shows the weights only, as designed.
 */
export const CHARGER_SCORE = {
  weights: { distance: 0.5, wait: 0.3, arrival: 0.2 },
  /** Distance term: 1 at 0 km, 0 at 8 km or more (route distance on the road graph). */
  distanceKm: 8,
  /** Wait term: 1 at 0 min, 0 at 30 min or more (estimated wait). */
  waitMin: 30,
  /** Arrival term: 0 at 10 % or less, 1 at 40 % or more (state of charge on arrival). */
  arrivalLoPct: 10,
  arrivalSpanPct: 30,
  /** Heat incidents: options arriving after the forecast crossing lose 0.2 and are flagged. */
  lateArrivalPenalty: 0.2,
} as const;

/** The weights caption on the "Why" table (fixed). */
export const CHARGER_SCORE_CAPTION = 'Distance 50% · wait 30% · charge on arrival 20%';

export const CHARGER_SEARCH = {
  /** Chargers within this route distance are "near"; fewer than 3 near → the whole area. */
  nearKm: 5,
  minNear: 3,
  /** Options arriving below this state of charge are unreachable and excluded. */
  minArrivalPct: 5,
  /** Estimated wait per queued driver, divided by the connectors (data-api §7). */
  minutesPerQueued: 25,
} as const;

/**
 * Charging power at a public hub whose power Open Charge Map / OSM does not give (all three
 * hubs in the area today). Assumption: 7.4 kW, the same AC power as the depot bays, so a hub
 * never looks faster than the data says. Used only to simulate the session; it is not a score
 * input.
 */
export const HUB_POWER_WHEN_UNKNOWN_KW = { value: 7.4, status: 'assumption' } as const;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export interface ScoreInput {
  distanceKm: number;
  waitMin: number;
  arrivalPct: number;
  /** Heat incidents: arrives after the forecast crossing. */
  late?: boolean;
}

export interface ScoreParts {
  distance: number;
  wait: number;
  arrival: number;
  penalty: number;
  score: number;
}

/** Charger score (EXT-RTE-02): reproducible from the stored inputs. */
export function chargerScore(i: ScoreInput): ScoreParts {
  const c = CHARGER_SCORE;
  const distance = clamp01(1 - i.distanceKm / c.distanceKm);
  const wait = clamp01(1 - i.waitMin / c.waitMin);
  const arrival = clamp01((i.arrivalPct - c.arrivalLoPct) / c.arrivalSpanPct);
  const penalty = i.late ? c.lateArrivalPenalty : 0;
  const score = c.weights.distance * distance + c.weights.wait * wait + c.weights.arrival * arrival - penalty;
  return { distance, wait, arrival, penalty, score };
}

/**
 * Estimated wait in minutes (EXT-OCM-02, labelled "estimated"): 0 when a connector is free on
 * arrival; otherwise (queue + 1) × 25 min ÷ connectors. data-api §7 says queue × 25 ÷
 * connectors; with no connector free and nobody queued that gave 0 min although the van must
 * wait for a session to end, so the van itself is counted in the queue.
 */
export function hubWaitMin(h: { connectors: number; free: number; queue: number }): number {
  if (h.free > 0) return 0;
  return ((h.queue + 1) * CHARGER_SEARCH.minutesPerQueued) / Math.max(1, h.connectors);
}
