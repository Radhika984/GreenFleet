import { describe, expect, it } from 'vitest';
import { besideX, EDGE, overlaps, placeCallout, textWidth, type Box } from './place';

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

describe('placeCallout: reroute-target labels never cover other markers or each other', () => {
  const hit = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
  it('takes the designed spot (left of the anchor, same height) when it is free', () => {
    const at = placeCallout(300, 200, 120, 600, 400, 20, 'left', []);
    expect(at).toMatchObject({ lx: 160, ty: 200 });
  });
  it('moves to the right when a charger tile is on the left', () => {
    const tile: Box = { x0: 236, y0: 186, x1: 264, y1: 214 };
    expect(placeCallout(300, 200, 120, 600, 400, 20, 'left', [tile])).toMatchObject({ lx: 320, ty: 200 });
  });
  it('moves up or down when both sides are taken (two labels on one spot, the depot caption)', () => {
    const left: Box = { x0: 150, y0: 180, x1: 290, y1: 212 };
    const right: Box = { x0: 310, y0: 180, x1: 450, y1: 212 };
    const at = placeCallout(300, 200, 120, 600, 400, 20, 'left', [left, right]);
    expect(at.ty).not.toBe(200);
    expect(hit(at.box, left) || hit(at.box, right)).toBe(false);
  });
  it('a second label placed with the first as an obstacle never overlaps it', () => {
    const a = placeCallout(300, 200, 140, 600, 400, 20, 'left', []);
    const b = placeCallout(305, 205, 140, 600, 400, 20, 'left', [a.box]);
    expect(hit(a.box, b.box)).toBe(false);
  });
  it('with no free spot it stays whole inside the map at the anchor height', () => {
    const all: Box = { x0: 0, y0: 0, x1: 600, y1: 400 };
    const at = placeCallout(30, 200, 120, 600, 400, 20, 'left', [all]);
    expect(at.ty).toBe(200);
    expect(at.lx).toBeGreaterThanOrEqual(EDGE);
    expect(at.lx + 120).toBeLessThanOrEqual(600 - EDGE);
  });
  it('on a narrow map with hubs on both sides of the depot it finds a free spot above or below (390 px case)', () => {
    // depot at (180, 200) with its caption; hubs 40 px left and right; a 150 px label on a 358 px map
    const obstacles: Box[] = [{ x0: 163, y0: 183, x1: 197, y1: 236 }, { x0: 126, y0: 186, x1: 154, y1: 214 }, { x0: 206, y0: 186, x1: 234, y1: 214 }];
    const at = placeCallout(180, 200, 150, 358, 500, 20, 'left', obstacles);
    expect(obstacles.some((o) => hit(at.box, o))).toBe(false);
    expect(at.box.x0).toBeGreaterThanOrEqual(EDGE - 2);
    expect(at.box.x1).toBeLessThanOrEqual(358 - EDGE + 2);
  });
  it('when nothing is free it takes the spot that covers the least', () => {
    const big: Box = { x0: 0, y0: 0, x1: 600, y1: 190 };
    const at = placeCallout(300, 200, 120, 600, 400, 20, 'left', [big]);
    expect(at.box.y0).toBeGreaterThanOrEqual(190); // moved down, clear of it
  });
  it('never leaves the map vertically', () => {
    for (let y = -50; y <= 450; y += 13) {
      const at = placeCallout(300, y, 120, 600, 400, 20, 'left', []);
      expect(at.box.y0).toBeGreaterThanOrEqual(EDGE - 2);
      expect(at.box.y1).toBeLessThanOrEqual(400 - EDGE + 2);
    }
  });
});
