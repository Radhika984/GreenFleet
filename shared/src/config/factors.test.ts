import { describe, expect, it } from 'vitest';
import { FACTOR_STATUS_TEXT, dieselKgPerKm, factors, gridKgForKwh } from './factors.js';

describe('cited factors', () => {
  it('every factor has a source and a valid status', () => {
    for (const [key, f] of Object.entries(factors)) {
      expect(f.source.length, key).toBeGreaterThan(10);
      expect(Object.keys(FACTOR_STATUS_TEXT), key).toContain(f.status);
      expect(Number.isFinite(f.value), key).toBe(true);
    }
  });

  it('uses 100% mineral diesel well-to-tank (C1) and records why', () => {
    expect(factors.dieselWellToTank.value).toBe(0.62409);
    expect(factors.dieselWellToTank.note).toMatch(/unblended/);
  });

  it('diesel per km = (2.68 + 0.62409) / 22 = 0.15019 kg', () => {
    expect(dieselKgPerKm()).toBeCloseTo(0.15019, 5);
  });

  it('EV grid CO2 for 0.14 kWh = 0.1275 kg (÷0.90 ÷0.8237 ×0.675)', () => {
    expect(gridKgForKwh(0.14)).toBeCloseTo(0.12747, 4);
  });

  it('tariff and rebate match LMV-11(3) FY 2026-27', () => {
    expect(factors.tariffBase.value).toBe(7.7);
    expect(factors.solarRebate.value).toBe(0.2);
    expect(factors.tariffBase.status).toBe('verified');
  });
});
