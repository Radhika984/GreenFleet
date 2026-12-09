import { describe, expect, it } from 'vitest';
import { AREA, AREA_SIZE_M, haversineM, inArea, project, unproject } from './geo.js';

describe('geo', () => {
  it('area is about 11.2 km × 8.3 km (aspect ≈ 1.35)', () => {
    expect(AREA_SIZE_M.w / 1000).toBeCloseTo(11.22, 1);
    expect(AREA_SIZE_M.h / 1000).toBeCloseTo(8.34, 1);
  });
  it('projects corners to the frame and round-trips', () => {
    expect(project(AREA.n, AREA.w)).toEqual([0, 0]);
    const [x, y] = project(AREA.s, AREA.e);
    expect(x).toBeCloseTo(AREA_SIZE_M.w, 6);
    expect(y).toBeCloseTo(AREA_SIZE_M.h, 6);
    const p = unproject(...project(28.66585, 77.35115));
    expect(p.lat).toBeCloseTo(28.66585, 9);
    expect(p.lon).toBeCloseTo(77.35115, 9);
  });
  it('projected distance matches haversine within 0.1 % over the area', () => {
    const a = { lat: 28.61, lon: 77.33 };
    const b = { lat: 28.675, lon: 77.435 };
    const [x1, y1] = project(a.lat, a.lon);
    const [x2, y2] = project(b.lat, b.lon);
    const flat = Math.hypot(x2 - x1, y2 - y1);
    expect(Math.abs(flat - haversineM(a, b)) / haversineM(a, b)).toBeLessThan(0.001);
  });
  it('inArea', () => {
    expect(inArea(28.66585, 77.35115)).toBe(true);
    expect(inArea(28.588, 77.352)).toBe(false);
  });
});
