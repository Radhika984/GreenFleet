import { createHash } from 'node:crypto';
import { AREA, AREA_SIZE_M, LAT0, M_PER_DEG } from '@greenfleet/shared';
import { Org } from '../../models/org.js';
import type { RoadGraph } from '../routing/graph.js';
import { tolerance, ZOOM_FACTORS } from '../../seed/layers.js';
import { pathData, simplifyLine, type Pt } from '../../seed/geometry.js';
import { Route } from '../ops/model.js';
import { MAP_LAYERS, MapLayer } from './model.js';

/**
 * The map (EXT-MAP-01…04; docs/data-api.md §6.3, design-lock §7): pre-projected, simplified SVG
 * geometry per zoom level from the seeded OpenStreetMap layers. The layers do not change until the
 * next seed, so each zoom is read once per process and served with a strong ETag.
 */

type Layers = Record<(typeof MAP_LAYERS)[number], string[]> & { labels: unknown[] };

export class MapService {
  private readonly cache = new Map<number, { body: { zoom: number; layers: Layers }; etag: string }>();

  constructor(private readonly d: { graph: RoadGraph; positions?: () => { x: number; y: number }[] }) {}

  async meta() {
    const org = await Org.findOne({}, { 'depot.nodeId': 1 }).lean();
    const nodeId = org?.depot?.nodeId ?? null;
    const depot = nodeId !== null && this.d.graph.has(nodeId) ? this.d.graph.xyOf(nodeId) : null;
    const zooms = (await MapLayer.distinct('zoom')) as number[];
    return {
      bbox: { s: AREA.s, w: AREA.w, n: AREA.n, e: AREA.e },
      projection: { type: 'equirectangular', lat0: LAT0, k: M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180), mPerDegLat: M_PER_DEG },
      size: { w: Math.round(AREA_SIZE_M.w * 10) / 10, h: Math.round(AREA_SIZE_M.h * 10) / 10 },
      depot: depot ? { x: Math.round(depot.x * 10) / 10, y: Math.round(depot.y * 10) / 10 } : null,
      zooms: zooms.sort((a, b) => a - b).map((z) => ({ level: z, factor: ZOOM_FACTORS[z] ?? null })),
      attribution: '© OpenStreetMap contributors',
    };
  }

  /**
   * The roads the vans are using now, for the default zoom, where the side
   * streets are not drawn (seed/layers.ts LOCAL_FROM_ZOOM): the active routes' geometry, and the
   * streets meeting at the road node nearest each reporting van (a van parked at a drop has no
   * route). Simplified at one screen pixel of zoom 0. Command draws them as minor streets, so no
   * van sits off a road.
   */
  async inUse(): Promise<{ paths: string[] }> {
    const routes = await Route.find({ active: true, geom: { $exists: true } }, { geom: 1 }).lean();
    const lines: Pt[][] = routes.map((r) => (r.geom ?? []) as Pt[]);
    const g = this.d.graph;
    const seen = new Set<number>();
    for (const p of this.d.positions?.() ?? []) {
      const near = g.nearest(p.x, p.y, 200);
      if (!near) continue;
      for (const arc of g.adj[g.idx(near.osmId)] ?? []) {
        if (seen.has(arc.edge)) continue;
        seen.add(arc.edge);
        lines.push(g.edges[arc.edge]!.geom as Pt[]);
      }
    }
    const tol = tolerance(0);
    const paths = lines
      .map((l) => simplifyLine(l, tol))
      .filter((l) => l.length >= 2)
      .map((l) => pathData([l], false))
      .filter((d) => d.length > 0);
    return { paths };
  }

  async layers(zoom: number): Promise<{ body: { zoom: number; layers: Layers }; etag: string }> {
    const hit = this.cache.get(zoom);
    if (hit) return hit;
    const docs = await MapLayer.find({ zoom }, { layer: 1, chunk: 1, paths: 1, labels: 1 }).sort({ layer: 1, chunk: 1 }).lean();
    const layers = Object.fromEntries(MAP_LAYERS.map((l) => [l, [] as unknown[]])) as unknown as Layers;
    for (const doc of docs) {
      const key = doc.layer as (typeof MAP_LAYERS)[number];
      if (key === 'labels') layers.labels.push(...(doc.labels ?? []).map((l) => ({ x: l.x, y: l.y, text: l.text, kind: l.kind, angle: l.angle ?? 0, source: l.source ?? 'osm' })));
      else (layers[key] as string[]).push(...doc.paths);
    }
    const body = { zoom, layers };
    const etag = `"map-${zoom}-${createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 20)}"`;
    const entry = { body, etag };
    if (docs.length > 0) this.cache.set(zoom, entry);
    return entry;
  }
}
