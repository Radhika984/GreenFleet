import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AREA } from '@greenfleet/shared';
import { createMemoryLogger } from '../src/core/log.js';
import { MapLayer } from '../src/modules/map/model.js';
import { MAP_SOURCES, rebuildMapLayers } from '../src/seed/run.js';
import { osmCacheFile } from '../src/seed/overpass.js';
import { startTestDb } from './mongo.js';

/**
 * npm run seed:map: only the map layers are rebuilt, from the local OSM cache;
 * users, incidents, history and settings stay exactly as they were.
 */
let db: Awaited<ReturnType<typeof startTestDb>>;
const dirs: string[] = [];
const log = createMemoryLogger();

const lat = (AREA.s + AREA.n) / 2;
const lon = (AREA.w + AREA.e) / 2;
const way = (id: number, tags: Record<string, string>, dLat: number) => ({
  type: 'way', id, nodes: [], tags, geometry: [{ lat: lat + dLat, lon }, { lat: lat + dLat, lon: lon + 0.01 }],
});

/** A data dir with a small cached download for every map source (or all but `skip`). */
function cache(skip?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-seedmap-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'osm'));
  const elements: Record<string, unknown[]> = {
    roads: [way(1, { highway: 'primary' }, 0), way(2, { highway: 'residential' }, 0.004)],
    places: [{ type: 'node', id: 9, lat, lon, tags: { place: 'suburb', name: 'Vaishali' } }],
  };
  for (const s of MAP_SOURCES) {
    if (s === skip) continue;
    writeFileSync(osmCacheFile(dir, s), JSON.stringify({ elements: elements[s] ?? [] }));
  }
  return dir;
}

/** Every collection but the map layers', as JSON: the "nothing else changed" check. */
async function everythingElse(): Promise<string> {
  const out: Record<string, unknown[]> = {};
  for (const c of (await mongoose.connection.db!.listCollections().toArray()).map((x) => x.name).sort()) {
    if (c === MapLayer.collection.collectionName) continue;
    out[c] = await mongoose.connection.db!.collection(c).find({}).sort({ _id: 1 }).toArray();
  }
  return JSON.stringify(out);
}

beforeAll(async () => {
  db = await startTestDb();
  const raw = mongoose.connection.db!;
  // The organization's own data (raw documents: the check is that they are untouched, whatever their shape).
  await raw.collection('users').insertOne({ email: 'admin@example.test', role: 'dispatcher', passwordHash: 'x' });
  await raw.collection('incidents').insertOne({ code: 'INC-2401', state: 'resolved' });
  await raw.collection('telemetrymins').insertOne({ v: 'EV-07', t: new Date(0), tp: 31 });
  await raw.collection('orgs').insertOne({ name: 'GreenFleet', autopilot: true });
  await raw.collection('alertrules').insertOne({ key: 'heat', enabled: true });
  await raw.collection('roadedges').insertOne({ from: 1, to: 2 });
  await MapLayer.create({ zoom: 0, layer: 'minor', chunk: 0, paths: ['M0 0l1 1'], labels: [] });
}, 120_000);

afterAll(async () => {
  await db?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('npm run seed:map', () => {
  it('replaces the map layers and changes nothing else', async () => {
    const before = await everythingElse();
    const r = await rebuildMapLayers({ log, dataDir: cache() });
    expect(await everythingElse()).toBe(before);
    expect(r.docs).toBe(await MapLayer.countDocuments());
    expect(await MapLayer.countDocuments({ paths: 'M0 0l1 1' })).toBe(0); // the old layer is gone
    // Generalised by zoom: the primary road at ×1, the residential street only from ×1.5.
    const paths = async (zoom: number, layer: 'major' | 'minor') => (await MapLayer.find({ zoom, layer }).lean()).flatMap((d) => d.paths).join('');
    expect(await paths(0, 'major')).not.toBe('');
    expect(await paths(0, 'minor')).toBe('');
    expect(await paths(1, 'minor')).not.toBe('');
    const labels = (await MapLayer.findOne({ zoom: 0, layer: 'labels' }).lean())!.labels.map((l) => l.text);
    expect(labels).toContain('Vaishali');
  });

  it('with a download missing from the cache: fails before writing, and calls no server', async () => {
    const before = await MapLayer.find({}).sort({ _id: 1 }).lean();
    const realFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = (() => { called++; throw new Error('no network in seed:map'); }) as typeof fetch;
    try {
      await expect(rebuildMapLayers({ log, dataDir: cache('buildings') })).rejects.toThrow(/no cached OSM download for "buildings"/);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(called).toBe(0);
    expect(JSON.stringify(await MapLayer.find({}).sort({ _id: 1 }).lean())).toBe(JSON.stringify(before));
  });

  // The real cache (server/data/osm, which the e2e stack also needs): the full-size layers in one transaction.
  const dataDir = fileURLToPath(new URL('../data', import.meta.url));
  it('rebuilds from the real OSM cache in one transaction', async () => {
    expect(MAP_SOURCES.every((s) => existsSync(osmCacheFile(dataDir, s))), 'server/data/osm holds every map download').toBe(true);
    const before = await everythingElse();
    const r = await rebuildMapLayers({ log, dataDir });
    expect(await everythingElse()).toBe(before);
    expect(r.docs).toBe(await MapLayer.countDocuments());
    expect(r.byZoomKb[0]!).toBeGreaterThan(0);
    expect(r.byZoomKb[0]!).toBeLessThan(r.byZoomKb[1]!); // generalised: less at ×1
    console.info(`[seed:map] ${r.docs} documents; KB per zoom ${r.byZoomKb.join(' / ')}`);
  }, 180_000);
});
