import { describe, expect, it } from 'vitest';
import { CHARGER_SCORE_CAPTION, chargerScore, hubWaitMin } from './routing.js';

describe('charger score (EXT-RTE-02, C8)', () => {
  it('weights distance 50 %, wait 30 %, arrival 20 % with the C8 normalisation', () => {
    expect(chargerScore({ distanceKm: 0, waitMin: 0, arrivalPct: 40 }).score).toBeCloseTo(1, 10);
    expect(chargerScore({ distanceKm: 8, waitMin: 30, arrivalPct: 10 }).score).toBeCloseTo(0, 10);
    // 1.6 km, 0 min, 39 %: 0.5·0.8 + 0.3·1 + 0.2·(29/30)
    expect(chargerScore({ distanceKm: 1.6, waitMin: 0, arrivalPct: 39 }).score).toBeCloseTo(0.4 + 0.3 + 0.2 * (29 / 30), 10);
    // Terms are clamped to 0–1.
    expect(chargerScore({ distanceKm: 20, waitMin: 90, arrivalPct: 95 })).toMatchObject({ distance: 0, wait: 0, arrival: 1 });
  });

  it('takes 0.2 off an option that arrives after the forecast crossing', () => {
    const a = chargerScore({ distanceKm: 2, waitMin: 5, arrivalPct: 30 });
    const b = chargerScore({ distanceKm: 2, waitMin: 5, arrivalPct: 30, late: true });
    expect(a.score - b.score).toBeCloseTo(0.2, 10);
    expect(b.penalty).toBe(0.2);
  });

  it('estimates the wait from the simulated queue', () => {
    expect(hubWaitMin({ connectors: 2, free: 1, queue: 3 })).toBe(0);
    expect(hubWaitMin({ connectors: 2, free: 0, queue: 0 })).toBe(12.5);
    expect(hubWaitMin({ connectors: 1, free: 0, queue: 2 })).toBe(75);
  });

  it('has the fixed caption', () => {
    expect(CHARGER_SCORE_CAPTION).toBe('Distance 50% · wait 30% · charge on arrival 20%');
  });
});
