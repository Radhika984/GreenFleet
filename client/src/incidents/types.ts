import type { ChartData } from './chart';

/** GET /incidents and GET /incidents/:code (docs/data-api.md §6.4; server modules/incidents/service.ts). */

export interface IncidentItem { code: string; kind: string; title: string; sub: string; status: string; when: string; tone: string }

export interface IncidentList { counts: { open: number; resolved: number }; items: IncidentItem[] }

export interface Candidate { optionId: string; kind: 'hub' | 'depot'; name: string; distanceKm: number; waitMin: number; arrivalPct: number; score: number; chosen: boolean }

export interface IncidentEvent { at: string; kind: string; text: string; sub: string; estimate: boolean }

export interface IncidentDetail {
  code: string;
  vanId: string;
  type: string;
  title: string;
  state: 'open' | 'resolved';
  managedBy: 'autopilot' | 'approval' | 'dispatcher' | 'alert';
  policyText: string;
  /** The van's driver now; the one at the time is facts.driverName (not recorded on seeded incidents). */
  driverNow: string | null;
  openedAt: string;
  detectedAt: string | null;
  facts: Record<string, unknown> | null;
  candidates: Candidate[];
  chart: ChartData | null;
  events: IncidentEvent[];
  costs: { detourMin: number | null; lateDrops: number | null } | null;
  avoidedCost: { value: number; unit: string; label: string; status: string } | null;
  reroute: { optionId: string | null; routeId: string | null; arrivedAt: string | null } | null;
  note: string | null;
}
