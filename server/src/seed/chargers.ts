import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AREA, haversineM, inArea, LAT0 } from '@greenfleet/shared';
import type { Logger } from '../core/log.js';
import { OSM_LICENCE, type OsmElement } from './overpass.js';

/**
 * Real public chargers inside the area (EXT-OCM-01/03, ):
 * Open Charge Map, merged with OpenStreetMap amenity=charging_station. Records within
 * 50 m of each other are one station; the OCM record wins. Missing facts stay null.
 */

export const OCM_ENDPOINT = 'https://api.openchargemap.io/v3/poi/';
export const DEDUPE_M = 50;

export interface OcmPoi {
  ID: number;
  AddressInfo: {
    Title?: string;
    AddressLine1?: string | null;
    Town?: string | null;
    Latitude: number;
    Longitude: number;
  };
  OperatorInfo?: { Title?: string | null } | null;
  Connections?: { Quantity?: number | null; PowerKW?: number | null }[] | null;
  DataProvider?: { Title?: string | null; License?: string | null } | null;
}

export interface ChargerInput {
  source: 'ocm' | 'osm';
  sourceId: string;
  name: string;
  operator: string | null;
  lat: number;
  lon: number;
  connectors: number | null;
  powerKw: number | null;
  address: string | null;
  licence: string;
}

/** Radius search (the OCM bounding-box filter returned nothing for this area in testing). */
export function ocmUrl(): string {
  const lat = LAT0;
  const lon = (AREA.w + AREA.e) / 2;
  const q = new URLSearchParams({
    output: 'json',
    latitude: String(lat),
    longitude: String(lon),
    distance: '10',
    distanceunit: 'KM',
    maxresults: '500',
    compact: 'false',
    verbose: 'false',
  });
  return `${OCM_ENDPOINT}?${q.toString()}`;
}

export async function fetchOcm(opts: {
  apiKey: string;
  dataDir: string;
  refresh: boolean;
  log: Logger;
  fetchImpl?: typeof fetch;
}): Promise<{ pois: OcmPoi[]; fetchedAt: string }> {
  const file = join(opts.dataDir, 'ocm.json');
  if (!opts.refresh && existsSync(file)) {
    return JSON.parse(await readFile(file, 'utf8')) as { pois: OcmPoi[]; fetchedAt: string };
  }
  const res = await (opts.fetchImpl ?? fetch)(ocmUrl(), {
    headers: { 'X-API-Key': opts.apiKey, 'User-Agent': 'GreenFleet-seed/0.1' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Open Charge Map request failed: HTTP ${res.status}`);
  const pois = (await res.json()) as OcmPoi[];
  const out = { pois, fetchedAt: new Date().toISOString() };
  await mkdir(opts.dataDir, { recursive: true });
  await writeFile(file, JSON.stringify(out));
  opts.log.info('ocm downloaded', { stations: pois.length });
  return out;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function fromOcm(p: OcmPoi): ChargerInput {
  const conns = p.Connections ?? [];
  const powers = conns.map((c) => c.PowerKW).filter((v): v is number => typeof v === 'number' && v > 0);
  const address = [text(p.AddressInfo.AddressLine1), text(p.AddressInfo.Town)].filter(Boolean).join(', ');
  return {
    source: 'ocm',
    sourceId: String(p.ID),
    name: text(p.AddressInfo.Title) ?? 'Charging station',
    operator: text(p.OperatorInfo?.Title),
    lat: p.AddressInfo.Latitude,
    lon: p.AddressInfo.Longitude,
    connectors: conns.length ? conns.reduce((s, c) => s + (c.Quantity && c.Quantity > 0 ? c.Quantity : 1), 0) : null,
    powerKw: powers.length ? Math.max(...powers) : null,
    address: address || null,
    licence: `Open Charge Map, ${text(p.DataProvider?.Title) ?? 'contributors'}: ${text(p.DataProvider?.License) ?? 'see openchargemap.org'}`,
  };
}

export function fromOsm(e: OsmElement): ChargerInput | null {
  const point = e.type === 'node' ? { lat: e.lat, lon: e.lon } : e.center;
  if (!point) return null;
  const t = e.tags ?? {};
  const capacity = Number.parseInt(t.capacity ?? '', 10);
  const outputs = Object.entries(t)
    .filter(([k]) => /^socket:[^:]+:output$/.test(k))
    .map(([, v]) => Number.parseFloat(v))
    .filter((v) => Number.isFinite(v) && v > 0);
  const address = [t['addr:housenumber'], t['addr:street'], t['addr:city']].filter(Boolean).join(', ');
  return {
    source: 'osm',
    sourceId: `${e.type}/${e.id}`,
    name: text(t.name) ?? text(t.operator) ?? 'Charging station',
    operator: text(t.operator) ?? text(t.network),
    lat: point.lat,
    lon: point.lon,
    connectors: Number.isFinite(capacity) && capacity > 0 ? capacity : null,
    powerKw: outputs.length ? Math.max(...outputs) : null,
    address: address || null,
    licence: OSM_LICENCE,
  };
}

/** Inside the area only; OCM first, then OSM records not within 50 m of a kept record. */
export function mergeChargers(ocm: ChargerInput[], osm: ChargerInput[]): {
  chargers: ChargerInput[];
  stats: { ocmInArea: number; osmInArea: number; duplicatesDropped: number; kept: number };
} {
  const ocmIn = ocm.filter((c) => inArea(c.lat, c.lon));
  const osmIn = osm.filter((c) => inArea(c.lat, c.lon));
  const kept: ChargerInput[] = [];
  let dropped = 0;
  for (const c of [...ocmIn, ...osmIn]) {
    if (kept.some((k) => haversineM(k, c) <= DEDUPE_M)) {
      dropped++;
      continue;
    }
    kept.push(c);
  }
  return {
    chargers: kept,
    stats: { ocmInArea: ocmIn.length, osmInArea: osmIn.length, duplicatesDropped: dropped, kept: kept.length },
  };
}

export interface NamedPoint {
  x: number;
  y: number;
  text: string;
}
export interface RoadLine {
  name: string | null;
  ref: string | null;
  geom: [number, number][];
}

/** Nearest named road (name, else ref) within maxM of a projected point. */
export function nearestRoadName(roads: RoadLine[], x: number, y: number, maxM = 400): string | null {
  let best: { d: number; name: string } | null = null;
  for (const r of roads) {
    const name = r.name ?? r.ref;
    if (!name) continue;
    for (let i = 1; i < r.geom.length; i++) {
      const [ax, ay] = r.geom[i - 1]!;
      const [bx, by] = r.geom[i]!;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
      if (d <= maxM && (!best || d < best.d)) best = { d, name };
    }
  }
  return best?.name ?? null;
}

/**
 * Display names: "<real name> · <nearest OSM place label>".
 * If two hubs share a display name, the nearest named road is appended to each of them.
 * The raw source name is never changed; nothing is invented.
 */
export function hubDisplayNames(
  hubs: { name: string; x: number; y: number }[],
  places: NamedPoint[],
  roadName: (x: number, y: number) => string | null,
): { displayName: string; placeLabel: string | null; roadName: string | null }[] {
  const base = hubs.map((h) => {
    let place: NamedPoint | null = null;
    let pd = Infinity;
    for (const p of places) {
      const d = Math.hypot(p.x - h.x, p.y - h.y);
      if (d < pd) {
        pd = d;
        place = p;
      }
    }
    const placeLabel = place?.text ?? null;
    return { displayName: placeLabel ? `${h.name} · ${placeLabel}` : h.name, placeLabel, roadName: null as string | null };
  });
  const counts = new Map<string, number>();
  for (const b of base) counts.set(b.displayName, (counts.get(b.displayName) ?? 0) + 1);
  return base.map((b, i) => {
    if ((counts.get(b.displayName) ?? 0) < 2) return b;
    const road = roadName(hubs[i]!.x, hubs[i]!.y);
    return road ? { ...b, displayName: `${b.displayName} · ${road}`, roadName: road } : b;
  });
}
