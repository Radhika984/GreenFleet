import type { OsmElement, OsmWay, OverpassResponse } from '../../src/seed/overpass.js';

/** A small street grid next to the depot (inside the area): 4 × 4 nodes, ~200 m apart. */
export const LAT0 = 28.664;
export const LON0 = 77.349;
const D = 0.0018;
export const nodeId = (r: number, c: number) => 1000 + r * 10 + c;
export const nodePos = (r: number, c: number) => ({ lat: LAT0 + r * D, lon: LON0 + c * D });

let wayId = 1;
export function way(ids: [number, number][], tags: Record<string, string>): OsmWay {
  return { type: 'way', id: wayId++, nodes: ids.map(([r, c]) => nodeId(r, c)), geometry: ids.map(([r, c]) => nodePos(r, c)), tags };
}

export function gridRoads(): OsmWay[] {
  const ways: OsmWay[] = [];
  for (let r = 0; r < 4; r++) ways.push(way([[r, 0], [r, 1], [r, 2], [r, 3]], { highway: r === 0 ? 'primary' : 'residential', name: `Street ${r}` }));
  for (let c = 0; c < 4; c++) ways.push(way([[0, c], [1, c], [2, c], [3, c]], { highway: 'residential' }));
  // One-way dead end leaving the grid: not strongly connected → dropped.
  ways.push(way([[3, 3], [4, 4]], { highway: 'residential', oneway: 'yes' }));
  // Private road and parking aisle: not drivable.
  ways.push(way([[0, 0], [5, 5]], { highway: 'service', access: 'private' }));
  ways.push(way([[1, 1], [5, 6]], { highway: 'service', service: 'parking_aisle' }));
  return ways;
}

const resp = (elements: OsmElement[]): OverpassResponse => ({
  osm3s: { timestamp_osm_base: '2026-12-08T00:00:00Z', copyright: 'OSM' },
  elements,
});

export function fixtureOsm(): Record<string, OverpassResponse> {
  const park = way([[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]], { leisure: 'park' });
  const block = way([[2, 2], [2, 3], [3, 3], [3, 2], [2, 2]], { landuse: 'residential' });
  return {
    roads: resp(gridRoads()),
    landuse: resp([block]),
    parks: resp([park]),
    water: resp([way([[0, 0], [3, 3]], { waterway: 'river', name: 'Hindon River' })]),
    places: resp([{ type: 'node', id: 9, lat: LAT0 + 0.002, lon: LON0 + 0.002, tags: { place: 'suburb', name: 'Sahibabad' } }]),
    buildings: resp([]),
    chargers: resp([
      { type: 'node', id: 77, lat: LAT0 + 0.0001, lon: LON0 + 0.0001, tags: { amenity: 'charging_station', name: 'OSM dup' } },
      { type: 'node', id: 78, lat: LAT0 + 0.004, lon: LON0 + 0.004, tags: { amenity: 'charging_station', name: 'FCS', capacity: '4' } },
    ]),
  };
}

export const fixtureOcm = [
  { ID: 1, AddressInfo: { Title: 'OCM Hub', AddressLine1: 'Main Rd', Town: 'Sahibabad', Latitude: LAT0, Longitude: LON0 }, Connections: [{ Quantity: 2, PowerKW: 30 }], DataProvider: { Title: 'Open Charge Map Contributors', License: 'CC BY 4.0' } },
  { ID: 2, AddressInfo: { Title: 'Outside', Latitude: 28.588, Longitude: 77.352 }, Connections: [{ PowerKW: 22 }] },
];
