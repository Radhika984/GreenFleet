import { describe, expect, it } from 'vitest';
import { dropsThatFit } from './operations.js';

describe('demo dispatch: a trip shortened to the drops its charge covers (decisions D-001)', () => {
  const kwh = (m: number) => (m / 1000) * 0.2; // 0.2 kWh/km

  it('keeps every drop when the whole trip and the way back fit', () => {
    expect(dropsThatFit([{ lenM: 2000, backM: 3000 }, { lenM: 2000, backM: 4000 }], kwh, 10)).toBe(2);
  });

  it('keeps the longest prefix that fits, counting the way back from its last drop', () => {
    // 1 drop: 2 + 3 km = 1.0 kWh; 2 drops: 4 + 6 km = 2.0 kWh; 3 drops: 9 + 9 km = 3.6 kWh.
    const steps = [{ lenM: 2000, backM: 3000 }, { lenM: 2000, backM: 6000 }, { lenM: 5000, backM: 9000 }];
    expect(dropsThatFit(steps, kwh, 2.5)).toBe(2);
    expect(dropsThatFit(steps, kwh, 1.5)).toBe(1);
  });

  it('a later drop nearer the depot can fit where an earlier one did not', () => {
    // 1 drop: 1 + 9 km = 2.0 kWh (no); 2 drops: 2 + 1 km = 0.6 kWh (yes).
    expect(dropsThatFit([{ lenM: 1000, backM: 9000 }, { lenM: 1000, backM: 1000 }], kwh, 1)).toBe(2);
  });

  it('returns 1 when nothing fits (the caller then keeps the van in)', () => {
    expect(dropsThatFit([{ lenM: 5000, backM: 5000 }], kwh, 0.5)).toBe(1);
  });
});
