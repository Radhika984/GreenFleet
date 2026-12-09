import { describe, expect, it } from 'vitest';
import { fromOcm, fromOsm, hubDisplayNames, mergeChargers, nearestRoadName } from './chargers.js';
import { fixtureOcm, fixtureOsm } from '../../test/fixtures/osm.js';

describe('chargers', () => {
  const ocm = fixtureOcm.map(fromOcm);
  const osm = fixtureOsm().chargers!.elements.map(fromOsm).filter((c) => c !== null);

  it('maps OCM records without inventing missing facts', () => {
    expect(ocm[0]).toMatchObject({ source: 'ocm', sourceId: '1', name: 'OCM Hub', connectors: 2, powerKw: 30, address: 'Main Rd, Sahibabad' });
    expect(ocm[1]).toMatchObject({ connectors: 1, powerKw: 22, operator: null, address: null });
  });

  it('maps OSM records, keeping unknown power as null', () => {
    expect(osm[1]).toMatchObject({ source: 'osm', sourceId: 'node/78', name: 'FCS', connectors: 4, powerKw: null });
    expect(osm[1]!.licence).toContain('ODbL');
  });

  it('keeps only in-area stations and prefers OCM within 50 m', () => {
    const m = mergeChargers(ocm, osm);
    expect(m.stats).toEqual({ ocmInArea: 1, osmInArea: 2, duplicatesDropped: 1, kept: 2 });
    expect(m.chargers.map((c) => c.name)).toEqual(['OCM Hub', 'FCS']);
  });

  it('returns nothing rather than inventing when there are no real stations', () => {
    expect(mergeChargers([], []).chargers).toEqual([]);
  });
});

describe('hub display names', () => {
  const places = [{ x: 0, y: 0, text: 'Indirapuram' }, { x: 5000, y: 0, text: 'Vaishali' }];
  const roads = [
    { name: 'Ambedkar Road', ref: null, geom: [[0, 100], [400, 100]] as [number, number][] },
    { name: null, ref: 'NH 9', geom: [[0, -300], [400, -300]] as [number, number][] },
  ];
  it('appends the nearest OSM place label to the raw name', () => {
    expect(hubDisplayNames([{ name: 'FCS -2', x: 4800, y: 10 }], places, () => null)[0]).toEqual({
      displayName: 'FCS -2 · Vaishali', placeLabel: 'Vaishali', roadName: null,
    });
  });
  it('adds the nearest road name when two display names collide', () => {
    const names = hubDisplayNames(
      [{ name: 'FCS', x: 100, y: 120 }, { name: 'FCS', x: 100, y: -280 }],
      places,
      (x, y) => nearestRoadName(roads, x, y),
    );
    expect(names.map((n) => n.displayName)).toEqual(['FCS · Indirapuram · Ambedkar Road', 'FCS · Indirapuram · NH 9']);
  });
  it('never invents a place when none exist', () => {
    expect(hubDisplayNames([{ name: 'FCS', x: 0, y: 0 }], [], () => null)[0]!.displayName).toBe('FCS');
  });
});
