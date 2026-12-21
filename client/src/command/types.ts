/** Command API shapes (docs/data-api.md §5, §6.3–6.5; server modules read for the exact fields). */

export type VanStatus = 'moving' | 'charging' | 'depot' | 'watch' | 'critical';

export interface Position { id: string; x: number; y: number; hdg: number; spd: number; status: VanStatus; stale: boolean }

export interface Counts { all: number; moving: number; charging: number; attention: number; depot: number }

export interface Summary {
  counts: Counts;
  kpis: {
    onRoad: number; fleetSize: number; charging: number; atDepot: number; fleetSocPct: number | null; rangeKm: number | null;
    drops: { done: number; total: number; onTimePct: number | null }; co2TodayKg: number | null;
  };
}

export interface MapMeta {
  size: { w: number; h: number };
  depot: { x: number; y: number } | null;
  zooms: { level: number; factor: number | null }[];
  attribution: string;
}

export interface MapLabel { x: number; y: number; text: string; kind: string; angle: number; source: string }

export interface MapLayers {
  zoom: number;
  layers: { blocks: string[]; parks: string[]; water: string[]; river: string[]; major: string[]; minor: string[]; labels: MapLabel[] };
}

export interface Charger { id: string; name: string; x: number; y: number; free: number; queue: number; waitMin: number }

export interface AttentionCard {
  code: string; kind: string; title: string; sub: string; status: string; when: string; tone: string;
  severity: 'critical' | 'warning' | string; vanId: string; managedBy: 'autopilot' | 'approval' | 'dispatcher' | 'alert' | string;
  injected: boolean; openedAt: string;
  facts: Record<string, unknown> | null;
  live: { soc: number; tp: number; hottestC: number; forecastAt: number | null } | null;
  reroute: { name: string; km: number; free: number; arrivedAt: string | null } | null;
  best: { optionId: string; name: string; km: number; waitMin: number; kind: 'hub' | 'depot' | string; afterDrop: number | null; addsMin: number | null; bayN: number | null } | null;
}

export interface Option { optionId: string; kind: string; name: string; km: number; waitMin: number; arrivalPct: number; score: number; free: number; late: boolean }

export interface NotificationRow { id: string; kind: string; title: string; sub: string; tone: string; href: string; at: string; read: boolean }

/** GET /driver/state?van= (dispatcher read-only): only the route is used on Command. */
export interface DriverRoute { route: { paths: [number, number][][]; target: { kind: string; name: string; x: number; y: number } } | null }
