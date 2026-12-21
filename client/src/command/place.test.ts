import { describe, expect, it } from 'vitest';
import { besideX, EDGE, overlaps, textWidth } from './place';

// A 600 px map; boxes 150 px wide; 20 px gap (the reroute-target label) or 14 px (the critical tag).
describe('besideX: map callouts are never cut off by the map edge', () => {
  it('takes the preferred side when it fits', () => {
    expect(besideX(300, 150, 600, 20, 'left')).toBe(130); // right-aligned 20 px left of the charger
    expect(besideX(300, 150, 600, 14, 'right')).toBe(314);
  });

  it('flips to the other side near an edge (the "eturn to depot" and "V-" cases)', () => {
    expect(besideX(100, 150, 600, 20, 'left')).toBe(120); // would start at -70
    expect(besideX(560, 150, 600, 14, 'right')).toBe(396); // would end at 724
  });

  it('slides along the map when neither side fits, and stays whole', () => {
    // anchor past the left edge (a target or van just off the visible map)
    expect(besideX(-40, 150, 600, 20, 'left')).toBe(EDGE);
    expect(besideX(-40, 150, 600, 14, 'right')).toBe(EDGE);
    // anchor past the right edge
    expect(besideX(640, 150, 600, 20, 'left')).toBe(600 - EDGE - 150);
    // narrow map: both sides fail; the box ends inside the map
    const x = besideX(150, 200, 300, 20, 'left');
    expect(x).toBeGreaterThanOrEqual(EDGE);
    expect(x + 200).toBeLessThanOrEqual(300 - EDGE);
  });

  it('a box wider than the map starts at the margin', () => {
    expect(besideX(100, 500, 300, 20, 'left')).toBe(EDGE);
  });

  it('every result is inside the map for anchors across and beyond it', () => {
    for (const prefer of ['left', 'right'] as const) {
      for (let ax = -100; ax <= 700; ax += 7) {
        const lx = besideX(ax, 150, 600, 20, prefer);
        expect(lx).toBeGreaterThanOrEqual(EDGE);
        expect(lx + 150).toBeLessThanOrEqual(600 - EDGE);
      }
    }
  });
});

describe('textWidth', () => {
  it('without a canvas (no DOM) estimates from the character count', () => {
    expect(textWidth('Return to depot', '600 11px sans-serif', 6.4)).toBeCloseTo(15 * 6.4);
  });
});

describe('besideX avoids covering the depot marker', () => {
  // depot marker at x 80–114 (a hub just right of the depot, as at 768 px)
  const depot = (w: number) => (lx: number) => lx < 114 && 80 < lx + w;
  it('takes the other side when the preferred one covers the marker', () => {
    expect(besideX(150, 100, 600, 20, 'left', depot(100))).toBe(170);
  });
  it('keeps the preferred side when the other side does not fit either', () => {
    expect(besideX(150, 100, 260, 20, 'left', depot(100))).toBe(30); // right side would end at 270 > 252
  });
  it('NaN marker (no depot yet) blocks nothing', () => {
    expect(besideX(150, 100, 600, 20, 'left', (lx) => overlaps(lx, 100, NaN, 34))).toBe(30);
  });
});
