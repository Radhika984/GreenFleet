import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { AREA } from '@greenfleet/shared';
import type { Logger } from '../core/log.js';

/** Raw OSM element shapes as returned by Overpass `out geom` / `out center`. */
export interface OsmPoint {
  lat: number;
  lon: number;
}
export interface OsmNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}
export interface OsmWay {
  type: 'way';
  id: number;
  nodes: number[];
  geometry: OsmPoint[];
  tags?: Record<string, string>;
  center?: OsmPoint;
}
export interface OsmMember {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role: string;
  geometry?: OsmPoint[];
}
export interface OsmRelation {
  type: 'relation';
  id: number;
  members: OsmMember[];
  tags?: Record<string, string>;
  center?: OsmPoint;
}
export type OsmElement = OsmNode | OsmWay | OsmRelation;
export interface OverpassResponse {
  osm3s: { timestamp_osm_base: string; copyright: string };
  elements: OsmElement[];
}

const BBOX = `${AREA.s},${AREA.w},${AREA.n},${AREA.e}`;

const DRIVABLE =
  'motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service';

/** One query per layer, so each stays small enough for public Overpass instances. */
export const OVERPASS_QUERIES = {
  roads: `way["highway"~"^(${DRIVABLE})$"](${BBOX});out geom;`,
  landuse: `(way["landuse"~"^(residential|commercial|industrial|retail|grass|recreation_ground)$"](${BBOX});relation["landuse"~"^(residential|commercial|industrial|retail|grass|recreation_ground)$"](${BBOX}););out geom;`,
  parks: `(way["leisure"~"^(park|garden)$"](${BBOX});relation["leisure"~"^(park|garden)$"](${BBOX}););out geom;`,
  water: `(way["natural"="water"](${BBOX});relation["natural"="water"](${BBOX});way["waterway"="riverbank"](${BBOX});relation["waterway"="riverbank"](${BBOX});way["waterway"~"^(river|canal)$"](${BBOX}););out geom;`,
  // Places are mapped as points or as areas (ways, relations): all three, areas at their centre.
  // Settlement types only; city-level labels are not drawn.
  places: `nwr["place"~"^(suburb|quarter|neighbourhood|village|hamlet)$"](${BBOX});out center tags;`,
  buildings: `way["building"](${BBOX});out geom;`,
  chargers: `nwr["amenity"="charging_station"](${BBOX});out center tags;`,
} as const;

export type OverpassLayer = keyof typeof OVERPASS_QUERIES;

export const OSM_LICENCE =
  '© OpenStreetMap contributors. Data available under the Open Database License (ODbL) 1.0: https://www.openstreetmap.org/copyright';

export interface FetchOptions {
  url: string;
  dataDir: string;
  refresh: boolean;
  log: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  /** Read the cached download only; never call Overpass (npm run seed:map). */
  cacheOnly?: boolean;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Returns the layer's Overpass response, from server/data/osm/<layer>.json when cached
 * (downloaded once), otherwise from the network with exponential backoff on 429/5xx/timeouts.
 */
/** The cache file of a download; its name carries a hash of the query, so a changed query downloads again. */
export function osmCacheFile(dataDir: string, layer: OverpassLayer): string {
  const hash = createHash('sha256').update(OVERPASS_QUERIES[layer]).digest('hex').slice(0, 8);
  return join(dataDir, 'osm', `${layer}-${hash}.json`);
}

export async function fetchOverpass(layer: OverpassLayer, opts: FetchOptions): Promise<OverpassResponse> {
  const dir = join(opts.dataDir, 'osm');
  const file = osmCacheFile(opts.dataDir, layer);
  if (!opts.refresh && existsSync(file)) {
    return JSON.parse(await readFile(file, 'utf8')) as OverpassResponse;
  }
  if (opts.cacheOnly) throw new Error(`no cached OSM download for "${layer}" (${file}): run the full seed once to download it`);
  await mkdir(dir, { recursive: true });
  const query = `[out:json][timeout:170];${OVERPASS_QUERIES[layer]}`;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? wait;
  const max = opts.maxAttempts ?? 6;
  let delay = 5_000;
  for (let attempt = 1; ; attempt++) {
    let problem: string;
    try {
      const res = await doFetch(opts.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'GreenFleet-seed/0.1 (one-time download)' },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout(200_000),
      });
      const text = await res.text();
      if (res.ok) {
        try {
          const json = JSON.parse(text) as OverpassResponse;
          if (Array.isArray(json.elements)) {
            await writeFile(file, text);
            opts.log.info('overpass downloaded', { layer, elements: json.elements.length, bytes: text.length, attempt });
            return json;
          }
          problem = 'no elements';
        } catch {
          problem = 'not JSON';
        }
      } else {
        problem = `HTTP ${res.status}`;
      }
    } catch (err) {
      problem = (err as Error).name === 'TimeoutError' ? 'timeout' : (err as Error).message;
    }
    if (attempt >= max) throw new Error(`Overpass ${layer} failed after ${attempt} attempts: ${problem}`);
    opts.log.warn('overpass retry', { layer, attempt, problem, waitMs: delay });
    await sleep(delay);
    delay *= 2;
  }
}
