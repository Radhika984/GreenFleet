import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import mongoose, { type Types } from 'mongoose';
import { AREA, DEPOT_POINT, haversineM, project } from '@greenfleet/shared';
import type { Logger } from '../core/log.js';
import { Charger } from '../modules/chargers/model.js';
import { MapLayer, RoadEdge, RoadNode } from '../modules/map/model.js';
import { AirMin, EpisodeLabel, FleetDaily, HealthMonthly, TelemetryMin, VanDaily, VanEvent } from '../modules/telemetry/model.js';
import { Baseline } from '../modules/anomaly/model.js';
import { Van } from '../modules/vans/model.js';
import { fetchOcm, fromOcm, fromOsm, hubDisplayNames, mergeChargers, nearestRoadName, OCM_ENDPOINT, type ChargerInput, type NamedPoint } from './chargers.js';
import { seedFleet } from './fleet.js';
import { buildGraph, nearestNode, type RoadGraph } from './graph.js';
import { generateHistory } from './history.js';
import { seedIncidents } from './incidents.js';
import { seedWorkOrders } from './workorders.js';
import { buildLayers, type LayerDoc } from './layers.js';
import { fetchOverpass, OSM_LICENCE, OVERPASS_QUERIES, type OsmWay, type OverpassLayer, type OverpassResponse } from './overpass.js';
import { vanProfiles } from './profiles.js';
import { WIKIDATA_LICENCE, WIKIDATA_PLACES } from './wikidata.js';

export const MAX_DEPOT_SNAP_M = 100;
export const MIN_SCC_PCT = 95;

export interface SeedOptions {
  log: Logger;
  dataDir: string;
  overpassUrl: string;
  ocmApiKey?: string | undefined;
  refresh: boolean;
  today: Date;
  demo: Parameters<typeof seedFleet>[0]['demo'];
  dispatchPhone?: string | undefined;
  /** Injected in tests instead of the network. */
  osm?: Partial<Record<OverpassLayer, OverpassResponse>>;
  ocmPois?: Parameters<typeof fromOcm>[0][];
}

export interface SeedReport {
  graph: RoadGraph['stats'] & { depotNodeId: number; depotSnapM: number; depotAccessWayId: number | null };
  layers: { docs: number; byZoomKb: number[] };
  chargers: ReturnType<typeof mergeChargers>['stats'] & { bySource: Record<string, number> };
  fleet: { vans: number; users: number };
  history: { periodStart: string; periodEnd: string; vanDaily: number; fleetDaily: number; health: number; events: number; labels: number; minuteBuckets: number };
  incidents: { codes: string[]; considered: number; belowRule: number };
  workOrders: { count: number; first: string | null; last: string | null };
}

interface Inserter {
  insertMany(docs: object[], opts: { ordered: boolean; lean: boolean }): Promise<unknown>;
}

async function insertChunks(model: Inserter, docs: object[], size = 5000) {
  for (let i = 0; i < docs.length; i += size) await model.insertMany(docs.slice(i, i + size), { ordered: false, lean: true });
}

interface Upserter {
  bulkWrite(ops: object[], opts: { ordered: boolean }): Promise<unknown>;
}

/**
 * Seeded rows never overwrite or collide with real (live) ones: each is inserted only if no
 * row with the same unique key exists. A re-seed after live runs keeps the live days.
 */
async function insertMissing(model: Upserter, docs: Record<string, unknown>[], keys: string[], size = 2000) {
  for (let i = 0; i < docs.length; i += size) {
    await model.bulkWrite(
      docs.slice(i, i + size).map((d) => ({ updateOne: { filter: Object.fromEntries(keys.map((k) => [k, d[k]])), update: { $setOnInsert: d }, upsert: true } })),
      { ordered: false },
    );
  }
}

async function osmLayer(layer: OverpassLayer, opts: SeedOptions): Promise<OverpassResponse> {
  const injected = opts.osm?.[layer];
  if (injected) return injected;
  return fetchOverpass(layer, { url: opts.overpassUrl, dataDir: opts.dataDir, refresh: opts.refresh, log: opts.log });
}

/** The OSM downloads the map layers are built from. */
export const MAP_SOURCES = ['roads', 'landuse', 'parks', 'water', 'places', 'buildings'] as const;

/**
 * npm run seed:map: rebuilds only the map layers from the local OSM cache, in one
 * transaction (the old layers stay if anything fails). Reads nothing from the network and writes only
 * the mapLayers collection: users, incidents, history, settings and the road graph are not touched.
 */
export async function rebuildMapLayers(opts: { log: Logger; dataDir: string }): Promise<{ docs: number; byZoomKb: number[] }> {
  const osm = {} as Record<(typeof MAP_SOURCES)[number], OverpassResponse>;
  for (const name of MAP_SOURCES) {
    osm[name] = await fetchOverpass(name, { url: 'cache-only', dataDir: opts.dataDir, refresh: false, log: opts.log, cacheOnly: true });
  }
  const layers = buildLayers({
    roads: osm.roads.elements, landuse: osm.landuse.elements, parks: osm.parks.elements,
    water: osm.water.elements, places: osm.places.elements, buildings: osm.buildings.elements,
    extraPlaces: WIKIDATA_PLACES,
  });
  const session = await MapLayer.startSession();
  try {
    await session.withTransaction(async () => {
      await MapLayer.deleteMany({}, { session });
      for (let i = 0; i < layers.length; i += 20) await MapLayer.insertMany(layers.slice(i, i + 20), { session, ordered: true, lean: true });
    });
  } finally {
    await session.endSession();
  }
  const byZoomKb = [0, 1, 2, 3].map((z) =>
    Math.round(layers.filter((l) => l.zoom === z).reduce((sum, l) => sum + l.paths.reduce((a, p) => a + p.length, 0), 0) / 1024));
  return { docs: layers.length, byZoomKb };
}

export async function runSeed(opts: SeedOptions): Promise<SeedReport> {
  const { log } = opts;

  // ① OSM → road graph + map layers
  const layerNames = Object.keys(OVERPASS_QUERIES) as OverpassLayer[];
  const osm: Partial<Record<OverpassLayer, OverpassResponse>> = {};
  for (const name of layerNames) osm[name] = await osmLayer(name, opts);

  const graph = buildGraph(osm.roads!.elements.filter((e) => e.type === 'way') as OsmWay[], {
    depot: DEPOT_POINT,
    maxDepotM: MAX_DEPOT_SNAP_M,
  });
  if (graph.nodes.length === 0) throw new Error('road graph is empty');
  const depotVertex = graph.nodes.find((n) => n.id === graph.depotNodeId);
  const depot = depotVertex
    ? { node: depotVertex, distM: haversineM(DEPOT_POINT, depotVertex) }
    : nearestNode(graph.nodes, DEPOT_POINT);
  if (depot.distM > MAX_DEPOT_SNAP_M) throw new Error(`depot is ${Math.round(depot.distM)} m from the nearest road node (max ${MAX_DEPOT_SNAP_M})`);
  if (graph.stats.keptPct < MIN_SCC_PCT) log.warn('road graph: depot component below target', { keptPct: graph.stats.keptPct, target: MIN_SCC_PCT });

  await RoadNode.deleteMany({});
  await RoadEdge.deleteMany({});
  await insertChunks(RoadNode, graph.nodes.map((n) => ({ _id: n.id, lat: n.lat, lon: n.lon, x: n.x, y: n.y, loc: { type: 'Point', coordinates: [n.lon, n.lat] } })));
  await insertChunks(RoadEdge, graph.edges);

  const layers: LayerDoc[] = buildLayers({
    roads: osm.roads!.elements, landuse: osm.landuse!.elements, parks: osm.parks!.elements,
    water: osm.water!.elements, places: osm.places!.elements, buildings: osm.buildings!.elements,
    extraPlaces: WIKIDATA_PLACES,
  });
  await MapLayer.deleteMany({});
  await insertChunks(MapLayer, layers, 20);
  const byZoomKb = [0, 1, 2, 3].map((z) =>
    Math.round(layers.filter((l) => l.zoom === z).reduce((s, l) => s + l.paths.reduce((a, p) => a + p.length, 0), 0) / 1024),
  );
  log.info('seed map', { ...graph.stats, depotAccessWayId: graph.depotAccessWayId, depotNodeId: depot.node.id, depotSnapM: Math.round(depot.distM), layerDocs: layers.length, byZoomKb });

  // ② Org, bays, workshops, users, vans
  const fleet = await seedFleet({ log, today: opts.today, depotNodeId: depot.node.id, demo: opts.demo, dispatchPhone: opts.dispatchPhone });

  // ③ Chargers: OCM + OSM, real records only
  let ocmPois = opts.ocmPois;
  let ocmFetchedAt: string | null = null;
  if (!ocmPois) {
    if (!opts.ocmApiKey) throw new Error('OCM_API_KEY is not set');
    const res = await fetchOcm({ apiKey: opts.ocmApiKey, dataDir: opts.dataDir, refresh: opts.refresh, log });
    ocmPois = res.pois;
    ocmFetchedAt = res.fetchedAt;
  }
  const merged = mergeChargers(
    ocmPois.map(fromOcm),
    osm.chargers!.elements.map(fromOsm).filter((c): c is ChargerInput => c !== null),
  );
  const wikidataUsed = WIKIDATA_PLACES.filter((w) =>
    (layers.find((l) => l.zoom === 0 && l.layer === 'labels')?.labels ?? []).some((l) => l.source === 'wikidata' && l.text === w.text));
  log.info('seed labels from Wikidata', { labels: wikidataUsed.map((w) => w.text) });
  const placeLabels = (layers.find((l) => l.zoom === 0 && l.layer === 'labels')?.labels ?? []).filter((l) => l.kind === 'place');
  await seedChargers(fleet.orgId, merged.chargers, graph, placeLabels);
  const bySource = merged.chargers.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c.source]: (acc[c.source] ?? 0) + 1 }), {});
  log.info('seed chargers', { ...merged.stats, bySource });

  // ④ History (seeded: true)
  const history = generateHistory(opts.today, vanProfiles(opts.today));
  await VanDaily.deleteMany({ seeded: true });
  await FleetDaily.deleteMany({ seeded: true });
  await HealthMonthly.deleteMany({ seeded: true });
  await VanEvent.deleteMany({ seeded: true });
  await TelemetryMin.deleteMany({ seeded: true });
  await AirMin.deleteMany({ seeded: true });
  await EpisodeLabel.deleteMany({ seeded: true });
  // Never overwrite or collide with a real (live) row: daily, fleet-daily, health and minute rows.
  await insertMissing(VanDaily, history.vanDaily as unknown as Record<string, unknown>[], ['v', 'd']);
  await insertMissing(FleetDaily, history.fleetDaily as unknown as Record<string, unknown>[], ['d']);
  await insertMissing(HealthMonthly, history.health as unknown as Record<string, unknown>[], ['v', 'm']);
  await insertChunks(VanEvent, history.events);
  await insertMissing(TelemetryMin, history.minutes as unknown as Record<string, unknown>[], ['v', 'h']);
  await insertMissing(AirMin, history.air as unknown as Record<string, unknown>[], ['h']);
  await insertMissing(EpisodeLabel, history.labels as unknown as Record<string, unknown>[], ['v', 'from']);
  // The anomaly baselines were learnt from the replaced minutes: rebuilt from the new history at
  // the next server start (seeded hub sessions give every β from day one).
  const { deletedCount: baselinesReset } = await Baseline.deleteMany({});
  log.info('anomaly baselines reset; rebuilt from the seeded history at the next start', { baselinesReset });
  await Van.bulkWrite(
    history.vanUpdates.map((u) => ({
      updateOne: { filter: { code: u.code, seeded: true }, update: { $set: { odoKmAtSeed: u.odoKmAtSeed, service: u.service } } },
    })),
  );
  log.info('seed history', { periodStart: history.periodStart, periodEnd: history.periodEnd, minuteBuckets: history.minutes.length });

  // ⑤ Seeded resolved incidents from the history's heat and warm episodes, numbered from INC-2401.
  const incidents = await seedIncidents({ log, orgId: fleet.orgId, today: opts.today, depotNodeId: depot.node.id });
  // ⑥ Completed work orders from the history's maintenance events, numbered backwards from WO-0192 (since 15 Dec), so the first live order is WO-0193.
  const workOrders = await seedWorkOrders({ log, orgId: fleet.orgId });

  // sources.json (committed): what was downloaded, when, from where, under which licence. No keys.
  await mkdir(opts.dataDir, { recursive: true });
  const sources = {
    generatedAt: new Date().toISOString(),
    area: { bbox: { south: AREA.s, west: AREA.w, north: AREA.n, east: AREA.e }, depot: DEPOT_POINT },
    openStreetMap: {
      server: opts.osm ? 'test fixture' : opts.overpassUrl,
      dataTimestamp: osm.roads!.osm3s?.timestamp_osm_base ?? null,
      licence: OSM_LICENCE,
      layers: Object.fromEntries(layerNames.map((n) => [n, { elements: osm[n]!.elements.length, query: OVERPASS_QUERIES[n] }])),
      note: 'overpass-api.de refused this machine (IP banned), so a public Overpass mirror was used.',
    },
    openChargeMap: {
      endpoint: OCM_ENDPOINT,
      query: 'radius 10 km around the area centre, filtered to the area',
      fetchedAt: ocmFetchedAt,
      stationsReturned: ocmPois.length,
      licence: 'Open Charge Map data: Creative Commons Attribution 4.0 (CC BY 4.0) unless a data provider states otherwise; see https://openchargemap.org/site/about/terms',
    },
    chargers: { ...merged.stats, bySource, dedupeMetres: 50, rule: 'OCM record preferred within 50 m; never invented' },
    wikidata: {
      licence: WIKIDATA_LICENCE,
      rule: 'Only for a design place label that OSM does not map as a place; OSM always wins. Label source: wikidata.',
      usedFor: wikidataUsed.map((w) => ({ label: w.text, item: `https://www.wikidata.org/wiki/${w.qid}`, property: 'P625 coordinate location', lat: w.lat, lon: w.lon, revision: w.revision, retrievedAt: w.retrievedAt })),
    },
  };
  if (!opts.osm) await writeFile(join(opts.dataDir, 'sources.json'), JSON.stringify(sources, null, 2) + '\n');

  return {
    graph: { ...graph.stats, depotNodeId: depot.node.id, depotSnapM: Math.round(depot.distM), depotAccessWayId: graph.depotAccessWayId },
    layers: { docs: layers.length, byZoomKb },
    chargers: { ...merged.stats, bySource },
    fleet: { vans: fleet.vans, users: fleet.users },
    history: {
      periodStart: history.periodStart, periodEnd: history.periodEnd, vanDaily: history.vanDaily.length,
      fleetDaily: history.fleetDaily.length, health: history.health.length, events: history.events.length, labels: history.labels.length, minuteBuckets: history.minutes.length,
    },
    incidents,
    workOrders,
  };
}

async function seedChargers(orgId: Types.ObjectId, chargers: ChargerInput[], graph: RoadGraph, places: NamedPoint[]) {
  const seededAt = new Date();
  const located = chargers.map((c) => {
    const snap = nearestNode(graph.nodes, c);
    const [x, y] = project(c.lat, c.lon);
    return { ...c, orgId, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, nodeId: snap.node.id, snapM: Math.round(haversineM(c, snap.node)), seededAt };
  });
  const names = hubDisplayNames(located, places, (x, y) => nearestRoadName(graph.edges, x, y));
  const docs = located.map((c, i) => ({ ...c, ...names[i]! }));
  await Charger.deleteMany({});
  if (docs.length) await Charger.insertMany(docs);
}

/** Collection sizes (data + indexes, uncompressed) for the size report. */
export async function collectionSizes(): Promise<{ name: string; count: number; dataMb: number; indexMb: number }[]> {
  const db = mongoose.connection.db!;
  const out = [];
  for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
    const [s] = await db.collection(c.name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    const st = s?.storageStats ?? {};
    out.push({ name: c.name, count: Number(st.count ?? 0), dataMb: Number(st.size ?? 0) / 1048576, indexMb: Number(st.totalIndexSize ?? 0) / 1048576 });
  }
  return out.sort((a, b) => b.dataMb + b.indexMb - (a.dataMb + a.indexMb));
}
