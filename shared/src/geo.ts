/**
 * Map area, depot and projection (CLAUDE.md §4, design-lock §7).
 * Projection: equirectangular, x scaled by cos(centre latitude); metres, origin at the
 * area's north-west corner, y pointing south (SVG orientation).
 */

export const AREA = { s: 28.605, w: 77.325, n: 28.68, e: 77.44 } as const;
export const DEPOT_POINT = { lat: 28.66585, lon: 77.35115 } as const;

/** Mean Earth radius (IUGG), metres. */
export const EARTH_R = 6_371_008.8;
const RAD = Math.PI / 180;
export const M_PER_DEG = EARTH_R * RAD;
export const LAT0 = (AREA.s + AREA.n) / 2;
const COS0 = Math.cos(LAT0 * RAD);

export const AREA_SIZE_M = {
  w: (AREA.e - AREA.w) * M_PER_DEG * COS0,
  h: (AREA.n - AREA.s) * M_PER_DEG,
} as const;

export interface LatLon {
  lat: number;
  lon: number;
}

export function project(lat: number, lon: number): [number, number] {
  return [(lon - AREA.w) * M_PER_DEG * COS0, (AREA.n - lat) * M_PER_DEG];
}

export function unproject(x: number, y: number): LatLon {
  return { lat: AREA.n - y / M_PER_DEG, lon: AREA.w + x / (M_PER_DEG * COS0) };
}

export function inArea(lat: number, lon: number, marginDeg = 0): boolean {
  return (
    lat >= AREA.s - marginDeg &&
    lat <= AREA.n + marginDeg &&
    lon >= AREA.w - marginDeg &&
    lon <= AREA.e + marginDeg
  );
}

/** Great-circle distance in metres. */
export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * RAD;
  const dLon = (b.lon - a.lon) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}
