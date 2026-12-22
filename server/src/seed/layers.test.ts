import { describe, expect, it } from 'vitest';
import { AREA } from '@greenfleet/shared';
import { buildLayers, LOCAL_FROM_ZOOM } from './layers.js';
import type { OsmElement } from './overpass.js';

/** Generalisation by zoom: side streets and buildings only from ×1.5 up. */
describe('buildLayers: generalisation by zoom', () => {
  const lat = (AREA.s + AREA.n) / 2;
  const lon = (AREA.w + AREA.e) / 2;
  let id = 1;
  const road = (highway: string, dLat: number, name?: string): OsmElement => ({
    type: 'way', id: id++, nodes: [], tags: { highway, ...(name ? { name } : {}) },
    geometry: [{ lat: lat + dLat, lon }, { lat: lat + dLat, lon: lon + 0.01 }],
  });
  const square = (tags: Record<string, string>, size: number): OsmElement => ({
    type: 'way', id: id++, nodes: [], tags,
    geometry: [{ lat, lon }, { lat, lon: lon + size }, { lat: lat + size, lon: lon + size }, { lat: lat + size, lon }, { lat, lon }],
  });
  const docs = buildLayers({
    roads: [road('primary', 0), road('secondary', 0.002), road('tertiary', 0.004), road('residential', 0.006), road('service', 0.008, 'Market Lane'), road('unclassified', 0.01)],
    landuse: [square({ landuse: 'residential' }, 0.01), square({ landuse: 'industrial' }, 0.01), square({ landuse: 'commercial' }, 0.005)],
    // About 98 × 111 m (big) and 10 × 11 m (small).
    buildings: [square({ building: 'yes' }, 0.001), square({ building: 'yes' }, 0.0001)],
    parks: [], water: [], places: [],
  });
  const count = (zoom: number, layer: string) =>
    docs.filter((d) => d.zoom === zoom && d.layer === layer).flatMap((d) => d.paths).join('').split('M').length - 1;

  it('draws only the major and secondary roads at the default zoom', () => {
    expect(LOCAL_FROM_ZOOM).toBe(1);
    expect(count(0, 'major')).toBe(2);
    expect(count(0, 'minor')).toBe(0);
  });

  it('adds tertiary, residential, unclassified and named service streets from the next zoom up', () => {
    for (const z of [1, 2, 3]) {
      expect(count(z, 'major')).toBe(2);
      expect(count(z, 'minor')).toBe(4);
    }
  });

  it('draws commercial land and big buildings at the default zoom; residential and industrial land and every building from the next zoom up', () => {
    expect(count(0, 'blocks')).toBe(2);
    expect(count(1, 'blocks')).toBe(5);
    // The 10 m building is under a screen pixel squared at ×1.5 and ×2.25; drawn at ×3.4.
    expect(count(3, 'blocks')).toBeGreaterThanOrEqual(5);
  });
});
