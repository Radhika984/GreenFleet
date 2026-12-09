import { describe, expect, it } from 'vitest';
import { assembleRings, clipLine, clipRing, pathData, ringArea, simplifyLine, simplifyRing, type Pt } from './geometry.js';

describe('geometry', () => {
  it('Douglas–Peucker removes points within tolerance and keeps corners', () => {
    const line: Pt[] = [[0, 0], [5, 0.4], [10, 0], [10, 10]];
    expect(simplifyLine(line, 1)).toEqual([[0, 0], [10, 0], [10, 10]]);
    expect(simplifyLine(line, 0.1)).toHaveLength(4);
  });
  it('simplifies a ring and keeps its area', () => {
    const ring: Pt[] = [[0, 0], [50, 0.2], [100, 0], [100, 100], [0, 100]];
    const s = simplifyRing(ring, 1);
    expect(s).toHaveLength(4);
    expect(ringArea(s)).toBe(10_000);
  });
  it('assembles a ring from unordered, reversed segments', () => {
    const rings = assembleRings([
      [[0, 0], [10, 0]],
      [[10, 10], [10, 0]],
      [[10, 10], [0, 10], [0, 0]],
    ]);
    expect(rings).toHaveLength(1);
    expect(ringArea(rings[0]!)).toBe(100);
  });
  it('drops segments that never close', () => {
    expect(assembleRings([[[0, 0], [10, 0]], [[50, 50], [60, 60]]])).toHaveLength(0);
  });
  it('clips rings and lines to a box', () => {
    const box = { x0: 0, y0: 0, x1: 10, y1: 10 };
    expect(ringArea(clipRing([[-5, -5], [5, -5], [5, 5], [-5, 5]], box))).toBe(25);
    expect(clipLine([[-5, 5], [15, 5]], box)).toEqual([[[0, 5], [10, 5]]]);
    expect(clipLine([[-5, 20], [15, 20]], box)).toEqual([]);
  });
  it('writes compact relative SVG paths without rounding drift', () => {
    expect(pathData([[[0.4, 0.4], [10.6, 0.4], [10.6, 10.6]]], true)).toBe('M0 0l11 0 0 11z');
    expect(pathData([[[1, 1], [1.2, 1.2]]], false)).toBe('');
  });
});
