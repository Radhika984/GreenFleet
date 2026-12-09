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

  it('at the seeded 0.138 kWh/km an EV emits less CO₂ per km than diesel, by what the cited factors give', () => {
    // Hand-computed from the cited values:
    // diesel = (2.68 + 0.62409) ÷ 22 = 0.150186 kg/km
    // EV     = 0.138 ÷ 0.90 ÷ (1 − 0.1763) × 0.675 = 0.125653 kg/km
    // saving = 0.024533 kg/km (16.34 % of diesel)
    expect(factors.baselineEnergyUse.value).toBe(0.138);
    const diesel = dieselKgPerKm();
    const ev = gridKgForKwh(factors.baselineEnergyUse.value);
    expect(diesel).toBeCloseTo(0.150186, 6);
    expect(ev).toBeCloseTo(0.125653, 6);
    expect(ev).toBeLessThan(diesel);
    expect(diesel - ev).toBeCloseTo(0.024533, 6);
    expect(((diesel - ev) / diesel) * 100).toBeCloseTo(16.34, 2);
  });
});
