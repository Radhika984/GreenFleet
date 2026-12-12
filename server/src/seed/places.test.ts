import { describe, expect, it } from 'vitest';
import { AREA } from '@greenfleet/shared';
import { buildLayers, placePoints, withWikidata } from './layers.js';
import { WIKIDATA_PLACES } from './wikidata.js';
import type { OsmElement } from './overpass.js';

describe('place labels from OSM nodes, ways and relations', () => {
  const mid = { lat: (AREA.s + AREA.n) / 2, lon: (AREA.w + AREA.e) / 2 };
  const els: OsmElement[] = [
    { type: 'node', id: 1, lat: mid.lat, lon: mid.lon, tags: { place: 'suburb', name: 'Vaishali' } },
    // The same place mapped as an area nearby: one label, at the node.
    { type: 'relation', id: 2, center: { lat: mid.lat + 0.003, lon: mid.lon }, tags: { place: 'suburb', name: 'Vaishali' } } as unknown as OsmElement,
    // An area-only place: labelled at its centre.
    { type: 'way', id: 3, center: { lat: mid.lat + 0.02, lon: mid.lon + 0.02 }, tags: { place: 'suburb', name: 'Crossings Republik' } } as unknown as OsmElement,
    // English name preferred.
    { type: 'way', id: 4, center: { lat: mid.lat - 0.02, lon: mid.lon }, tags: { place: 'neighbourhood', name: 'इंदिरापुरम', 'name:en': 'Windsor Park' } } as unknown as OsmElement,
    // Unnamed, outside the area, or without a centre: no label.
    { type: 'way', id: 5, center: { lat: mid.lat, lon: mid.lon + 0.01 }, tags: { place: 'neighbourhood' } } as unknown as OsmElement,
    { type: 'node', id: 6, lat: AREA.n + 0.01, lon: mid.lon, tags: { place: 'suburb', name: 'Raj Nagar' } },
    { type: 'way', id: 7, tags: { place: 'hamlet', name: 'No centre' } } as unknown as OsmElement,
    // Same name far away (> 1 km) is a different place.
    { type: 'node', id: 8, lat: mid.lat - 0.03, lon: mid.lon - 0.03, tags: { place: 'neighbourhood', name: 'Vaishali' } },
  ];
  const pts = placePoints(els);

  it('keeps named places inside the area, areas at their centre, one label per place', () => {
    expect(pts.map((p) => `${p.text}:${p.source}`).sort()).toEqual(
      ['Crossings Republik:way', 'Vaishali:node', 'Vaishali:node', 'Windsor Park:way'].sort(),
    );
    const cr = pts.find((p) => p.text === 'Crossings Republik')!;
    expect(cr).toMatchObject({ lat: mid.lat + 0.02, lon: mid.lon + 0.02, osmId: 3 });
    expect(pts.filter((p) => p.text === 'Vaishali').map((p) => p.osmId).sort()).toEqual([1, 8]);
  });

  it('never creates a label that is not in the data', () => {
    for (const p of pts) expect(els.some((e) => e.id === p.osmId && (e.tags?.['name:en'] ?? e.tags?.name) === p.text)).toBe(true);
  });
});

describe('Wikidata fallback for design place labels OSM lacks', () => {
  const mid = { lat: (AREA.s + AREA.n) / 2, lon: (AREA.w + AREA.e) / 2 };
  const osm = placePoints([
    { type: 'node', id: 1, lat: mid.lat, lon: mid.lon, tags: { place: 'suburb', name: 'Vaishali' } },
  ]);
  const extra = [
    { text: 'Indirapuram', qid: 'Q6025086', lat: 28.636758333333, lon: 77.363147222222, revision: 1, retrievedAt: '2026-12-11' },
    // OSM already has it: OSM wins, no second label.
    { text: 'vaishali', qid: 'Q1', lat: mid.lat + 0.01, lon: mid.lon, revision: 1, retrievedAt: '2026-12-11' },
    // Outside the area: never labelled.
    { text: 'Raj Nagar', qid: 'Q2', lat: AREA.n + 0.002, lon: mid.lon, revision: 1, retrievedAt: '2026-12-11' },
  ];

  it('adds only missing names inside the area, marked as Wikidata', () => {
    const pts = withWikidata(osm, extra);
    expect(pts.map((p) => `${p.text}:${p.source}`)).toEqual(['Vaishali:node', 'Indirapuram:wikidata']);
    expect(pts[1]).toMatchObject({ qid: 'Q6025086', lat: 28.636758333333, lon: 77.363147222222 });
  });

  it('marks the map label source in the layer documents', () => {
    const docs = buildLayers({ roads: [], landuse: [], parks: [], water: [], buildings: [],
      places: [{ type: 'node', id: 1, lat: mid.lat, lon: mid.lon, tags: { place: 'suburb', name: 'Vaishali' } }],
      extraPlaces: WIKIDATA_PLACES });
    const labels = docs.find((d) => d.zoom === 0 && d.layer === 'labels')!.labels;
    expect(labels.map((l) => `${l.text}:${l.source}`).sort()).toEqual(['Indirapuram:wikidata', 'Vaishali:osm']);
  });
});
