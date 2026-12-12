import { describe, expect, it } from 'vitest';
import { OcvFit } from './ingest.js';

// The simulator's open-circuit voltage: 300 V empty → 345 V full, linear in SoC.
const trueOcv = (soc: number) => 300 + 0.45 * soc;

describe('OCV fit is used only near the SoC range it was fitted on (M3 re-run fix)', () => {
  // EV-08's real fit at the first false voltage-sag alarm (03:47:46 UTC, 11 Dec 2026):
  // 2,115 rest samples at 66.0 ± 2.2 % SoC, voltages rounded to 0.1 V.
  const ev08 = OcvFit.from({ n: 2115, sx: 139663.72, sy: 697316.8, sxx: 9232926.68, sxy: 46051711.931 });

  it('reads accurately inside the fitted range', () => {
    for (const soc of [62, 66, 70]) expect(Math.abs(ev08.at(soc)! - trueOcv(soc))).toBeLessThan(0.1);
  });

  it('gives no OCV (so no sag) far outside it, where it read 0.33 V high', () => {
    expect(ev08.at(35.97)).toBeNull();
    expect(ev08.at(80)).toBeNull();
  });

  it('a wide fit covers the whole range', () => {
    const f = new OcvFit();
    for (let soc = 20; soc <= 90; soc += 0.05) f.add(soc, Math.round(trueOcv(soc) * 10) / 10);
    for (const soc of [15, 36, 95]) expect(Math.abs(f.at(soc)! - trueOcv(soc))).toBeLessThan(0.1);
  });
});
