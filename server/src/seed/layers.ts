import { AREA_SIZE_M, haversineM, project } from '@greenfleet/shared';
import {
  assembleRings,
  clipLine,
  clipRing,
  openRing,
  pathData,
  ringArea,
  simplifyLine,
  simplifyRing,
  type Box,
  type Pt,
} from './geometry.js';
import { MAJOR } from './graph.js';
import type { OsmElement, OsmNode, OsmPoint, OsmWay } from './overpass.js';
import type { WikidataPlace } from './wikidata.js';

/**
 * Map layers per zoom level (design-lock §7.2 and §7.4, D4).
 * Zoom factors ×1, ×1.5, ×2.25, ×3.4. At ×1 the 11.2 km area spans about 800 px, so one
 * screen pixel is about 14 m; the simplification tolerance is one screen pixel per level.
 */

export const ZOOM_FACTORS = [1, 1.5, 2.25, 3.4] as const;
export const BASE_PX = 800;
export const tolerance = (zoom: number) => AREA_SIZE_M.w / BASE_PX / ZOOM_FACTORS[zoom]!;

/** Clip box: the area plus 300 m, so strokes don't end visibly at the edge. */
const MARGIN = 300;
const BOX: Box = { x0: -MARGIN, y0: -MARGIN, x1: AREA_SIZE_M.w + MARGIN, y1: AREA_SIZE_M.h + MARGIN };

const MINOR = new Set(['tertiary', 'tertiary_link', 'unclassified', 'residential', 'living_street']);
/**
 * Generalisation by zoom, as real maps do, so the default zoom looks like design 02:
 * - at ×1 only the major and secondary roads (MAJOR: motorway … secondary) and the roads the vans are
 *   using (GET /map/in-use, drawn as minor streets, so no van sits off a road);
 * - tertiary, residential, unclassified, living and named service streets from the next level (×1.5) up;
 * - blocks at ×1: commercial and retail land and buildings of at least 1,000 m² (about 6 % of the area,
 *   as the design's scattered blocks); residential and industrial land (58 % of the area) and every
 *   building from ×1.5 up.
 */
export const LOCAL_FROM_ZOOM = 1;
const BIG_BUILDING_M2 = 1000;
const DEFAULT_BLOCK_LANDUSE = new Set(['commercial', 'retail']);
const BLOCK_LANDUSE = new Set(['residential', 'commercial', 'industrial', 'retail']);
const PARK_LANDUSE = new Set(['grass', 'recreation_ground']);

export interface LayerLabel {
  x: number;
  y: number;
  text: string;
  kind: 'place' | 'river' | 'road';
  angle: number;
  /** Where the label's name and position come from (Wikidata only for places OSM lacks). */
  source: 'osm' | 'wikidata';
}
export interface LayerDoc {
  zoom: number;
  layer: 'blocks' | 'parks' | 'water' | 'river' | 'major' | 'minor' | 'labels';
  chunk: number;
  paths: string[];
  labels: LayerLabel[];
}

export interface LayerInput {
  roads: OsmElement[];
  landuse: OsmElement[];
  parks: OsmElement[];
  water: OsmElement[];
  places: OsmElement[];
  buildings: OsmElement[];
  /** Wikidata fallback for design labels OSM does not map as a place. */
  extraPlaces?: readonly WikidataPlace[];
}

const proj = (pts: OsmPoint[]): Pt[] => pts.map((p) => project(p.lat, p.lon));

/** Rings (outer and inner) of a closed way or multipolygon relation, projected. */
export function polygonRings(el: OsmElement): Pt[][] {
  if (el.type === 'way') {
    const g = el.geometry ?? [];
    if (g.length < 4) return [];
    const f = g[0]!;
    const l = g[g.length - 1]!;
    if (f.lat !== l.lat || f.lon !== l.lon) return [];
    return [openRing(proj(g))];
  }
  if (el.type === 'relation') {
    const segs = (role: (r: string) => boolean) =>
      el.members.filter((m) => m.type === 'way' && m.geometry && role(m.role)).map((m) => proj(m.geometry!));
    return [...assembleRings(segs((r) => r !== 'inner')), ...assembleRings(segs((r) => r === 'inner'))];
  }
  return [];
}

function polygonsPath(els: OsmElement[], zoom: number, minAreaM2: number): string[] {
  const tol = tolerance(zoom);
  const rings: Pt[][] = [];
  for (const el of els) {
    for (const ring of polygonRings(el)) {
      const clipped = clipRing(ring, BOX);
      if (clipped.length < 3) continue;
      const s = simplifyRing(clipped, tol);
      if (s.length >= 3 && ringArea(s) >= minAreaM2) rings.push(s);
    }
  }
  return splitPath(rings, true);
}

function linesPath(ways: OsmWay[], zoom: number): string[] {
  const tol = tolerance(zoom);
  const lines: Pt[][] = [];
  for (const w of ways) {
    for (const piece of clipLine(proj(w.geometry ?? []), BOX)) {
      const s = simplifyLine(piece, tol);
      if (s.length >= 2) lines.push(s);
    }
  }
  return splitPath(lines, false);
}

/** Path strings of at most ~200k characters each (one SVG <path> per string). */
function splitPath(parts: Pt[][], closed: boolean, maxChars = 200_000): string[] {
  const out: string[] = [];
  let cur = '';
  for (const p of parts) {
    const d = pathData([p], closed);
    if (!d) continue;
    if (cur.length + d.length > maxChars && cur) {
      out.push(cur);
      cur = '';
    }
    cur += d;
  }
  if (cur) out.push(cur);
  return out;
}

const isWay = (e: OsmElement): e is OsmWay => e.type === 'way';

/** "Hindon River" / "Hindon Nadi" → "Hindon". */
export function riverLabel(tags: Record<string, string> | undefined): string | null {
  const n = tags?.['name:en'] ?? tags?.name;
  if (!n) return null;
  return n.replace(/\s+(river|nadi|canal)$/i, '').trim() || null;
}

function riverLabels(rivers: OsmWay[]): LayerLabel[] {
  // One label per named river, at the middle of its longest in-area piece, along its direction.
  const best = new Map<string, { len: number; label: LayerLabel }>();
  for (const w of rivers) {
    const text = riverLabel(w.tags);
    if (!text) continue;
    for (const piece of clipLine(proj(w.geometry ?? []), { x0: 0, y0: 0, x1: AREA_SIZE_M.w, y1: AREA_SIZE_M.h })) {
      let len = 0;
      for (let i = 1; i < piece.length; i++) len += Math.hypot(piece[i]![0] - piece[i - 1]![0], piece[i]![1] - piece[i - 1]![1]);
      if (len <= (best.get(text)?.len ?? 0)) continue;
      let acc = 0;
      for (let i = 1; i < piece.length; i++) {
        const a = piece[i - 1]!;
        const b = piece[i]!;
        const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (acc + seg >= len / 2) {
          const t = seg ? (len / 2 - acc) / seg : 0;
          let angle = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
          if (angle > 90) angle -= 180;
          if (angle < -90) angle += 180;
          best.set(text, {
            len,
            label: { x: Math.round(a[0] + t * (b[0] - a[0])), y: Math.round(a[1] + t * (b[1] - a[1])), text, kind: 'river', angle: Math.round(angle), source: 'osm' },
          });
          break;
        }
        acc += seg;
      }
    }
  }
  return [...best.values()].map((b) => b.label);
}

export function buildLayers(input: LayerInput): LayerDoc[] {
  const roadWays = input.roads.filter(isWay);
  const major = roadWays.filter((w) => MAJOR.has(w.tags?.highway ?? ''));
  const minor = roadWays.filter((w) => {
    const h = w.tags?.highway ?? '';
    return MINOR.has(h) || (h === 'service' && !!w.tags?.name);
  });
  const blocks = [...input.landuse.filter((e) => BLOCK_LANDUSE.has(e.tags?.landuse ?? '')), ...input.buildings];
  const defaultBlocks = input.landuse.filter((e) => DEFAULT_BLOCK_LANDUSE.has(e.tags?.landuse ?? ''));
  const parks = [...input.parks, ...input.landuse.filter((e) => PARK_LANDUSE.has(e.tags?.landuse ?? ''))];
  const waterPolys = input.water.filter((e) => e.tags?.natural === 'water' || e.tags?.waterway === 'riverbank');
  const rivers = input.water.filter(isWay).filter((w) => w.tags?.waterway === 'river');

  const placeLabels: LayerLabel[] = withWikidata(placePoints(input.places), input.extraPlaces ?? []).map((p) => {
    const [x, y] = project(p.lat, p.lon);
    return { x: Math.round(x), y: Math.round(y), text: p.text, kind: 'place' as const, angle: 0, source: p.source === 'wikidata' ? 'wikidata' as const : 'osm' as const };
  });
  const labels = [...placeLabels, ...riverLabels(rivers)];

  const docs: LayerDoc[] = [];
  for (let zoom = 0; zoom < ZOOM_FACTORS.length; zoom++) {
    const tol = tolerance(zoom);
    // Drop features smaller than about one screen pixel squared at this zoom.
    const minArea = tol * tol;
    const layers: [LayerDoc['layer'], string[]][] = [
      ['blocks', zoom >= LOCAL_FROM_ZOOM
        ? polygonsPath(blocks, zoom, minArea)
        : [...polygonsPath(defaultBlocks, zoom, minArea), ...polygonsPath(input.buildings, zoom, BIG_BUILDING_M2)]],
      ['parks', polygonsPath(parks, zoom, minArea)],
      ['water', polygonsPath(waterPolys, zoom, minArea)],
      ['river', linesPath(rivers, zoom)],
      ['major', linesPath(major, zoom)],
      ['minor', zoom >= LOCAL_FROM_ZOOM ? linesPath(minor, zoom) : []],
    ];
    for (const [layer, paths] of layers) {
      // Up to 3 strings (≈ 600 KB) per document, under MongoDB's 16 MB and our 1 MB target.
      for (let c = 0; c * 3 < Math.max(paths.length, 1); c++) {
        docs.push({ zoom, layer, chunk: c, paths: paths.slice(c * 3, c * 3 + 3), labels: [] });
      }
    }
    docs.push({ zoom, layer: 'labels', chunk: 0, paths: [], labels });
  }
  return docs;
}

export interface PlacePoint {
  text: string;
  lat: number;
  lon: number;
  source: 'node' | 'way' | 'relation' | 'wikidata';
  /** OSM element id; 0 for a Wikidata place. */
  osmId: number;
  qid?: string;
}

/**
 * Adds Wikidata places whose name OSM has no place for (case-insensitive), inside the
 * area only. OSM always wins; nothing is added that is not in either source.
 */
export function withWikidata(osm: PlacePoint[], extra: readonly WikidataPlace[]): PlacePoint[] {
  const names = new Set(osm.map((p) => p.text.toLowerCase()));
  const added = extra
    .filter((w) => !names.has(w.text.toLowerCase()))
    .filter((w) => {
      const [x, y] = project(w.lat, w.lon);
      return x >= 0 && y >= 0 && x <= AREA_SIZE_M.w && y <= AREA_SIZE_M.h;
    })
    .map((w) => ({ text: w.text, lat: w.lat, lon: w.lon, source: 'wikidata' as const, osmId: 0, qid: w.qid }));
  return [...osm, ...added];
}

/**
 * OSM places → label points: nodes at their position, ways and
 * relations at their centre. Only named places inside the agreed area. The same name
 * within 1 km is one place (a node and its area): the node, placed by mappers, wins.
 */
export function placePoints(elements: OsmElement[]): PlacePoint[] {
  const all: PlacePoint[] = [];
  for (const e of elements) {
    const text = e.tags?.['name:en'] ?? e.tags?.name;
    if (!text) continue;
    const at = e.type === 'node' ? { lat: e.lat, lon: e.lon } : e.center;
    if (!at) continue;
    const [x, y] = project(at.lat, at.lon);
    if (x < 0 || y < 0 || x > AREA_SIZE_M.w || y > AREA_SIZE_M.h) continue;
    all.push({ text, lat: at.lat, lon: at.lon, source: e.type, osmId: e.id });
  }
  const rank = { node: 0, way: 1, relation: 2, wikidata: 3 } as const;
  all.sort((a, b) => rank[a.source] - rank[b.source] || a.osmId - b.osmId);
  const kept: PlacePoint[] = [];
  for (const p of all) {
    const dup = kept.some((k) => k.text.toLowerCase() === p.text.toLowerCase() && haversineM(k, p) < 1000);
    if (!dup) kept.push(p);
  }
  return kept;
}
