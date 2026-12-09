import { AREA_SIZE_M, project } from '@greenfleet/shared';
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
const BLOCK_LANDUSE = new Set(['residential', 'commercial', 'industrial', 'retail']);
const PARK_LANDUSE = new Set(['grass', 'recreation_ground']);

export interface LayerLabel {
  x: number;
  y: number;
  text: string;
  kind: 'place' | 'river' | 'road';
  angle: number;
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
            label: { x: Math.round(a[0] + t * (b[0] - a[0])), y: Math.round(a[1] + t * (b[1] - a[1])), text, kind: 'river', angle: Math.round(angle) },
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
  const blocks = [
    ...input.landuse.filter((e) => BLOCK_LANDUSE.has(e.tags?.landuse ?? '')),
    ...input.buildings,
  ];
  const parks = [...input.parks, ...input.landuse.filter((e) => PARK_LANDUSE.has(e.tags?.landuse ?? ''))];
  const waterPolys = input.water.filter((e) => e.tags?.natural === 'water' || e.tags?.waterway === 'riverbank');
  const rivers = input.water.filter(isWay).filter((w) => w.tags?.waterway === 'river');

  const placeLabels: LayerLabel[] = input.places
    .filter((e): e is OsmNode => e.type === 'node' && !!(e.tags?.['name:en'] ?? e.tags?.name))
    .map((n) => {
      const [x, y] = project(n.lat, n.lon);
      return { x: Math.round(x), y: Math.round(y), text: (n.tags!['name:en'] ?? n.tags!.name)!, kind: 'place' as const, angle: 0 };
    })
    .filter((l) => l.x >= 0 && l.y >= 0 && l.x <= AREA_SIZE_M.w && l.y <= AREA_SIZE_M.h);
  const labels = [...placeLabels, ...riverLabels(rivers)];

  const docs: LayerDoc[] = [];
  for (let zoom = 0; zoom < ZOOM_FACTORS.length; zoom++) {
    const tol = tolerance(zoom);
    // Drop features smaller than about one screen pixel squared at this zoom.
    const minArea = tol * tol;
    const layers: [LayerDoc['layer'], string[]][] = [
      ['blocks', polygonsPath(blocks, zoom, minArea)],
      ['parks', polygonsPath(parks, zoom, minArea)],
      ['water', polygonsPath(waterPolys, zoom, minArea)],
      ['river', linesPath(rivers, zoom)],
      ['major', linesPath(major, zoom)],
      ['minor', linesPath(minor, zoom)],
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
