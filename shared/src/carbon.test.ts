import { describe, expect, it } from 'vitest';
import { carbonOf, demoTimeNote, methodCards, roundHalfEven, scenarioNetKg, scorecard } from './carbon.js';
import { chargingCostInr, dieselKgPerKm, factors, gridKgForKwh } from './config/factors.js';

describe('net carbon (EXT-CO2-01, 02, 04)', () => {
  it('diesel side = km ÷ 22 × (2.68 + WTT); grid side = kWh ÷ 0.90 ÷ (1 − 0.1763) × 0.675', () => {
    const c = carbonOf(1000, 140);
    // Hand calculation: 1000 ÷ 22 × 3.30409 = 150.186 kg; 140 ÷ 0.9 ÷ 0.8237 × 0.675 = 127.474 kg.
    expect(c.dieselKg).toBeCloseTo(150.186, 3);
    expect(c.gridKg).toBeCloseTo(127.474, 3);
    expect(c.netKg).toBeCloseTo(22.712, 3);
  });

  it('keeps a negative net negative and never rounds it toward zero or up', () => {
    // 0.2 kWh/km: the grid side (0.182 kg/km) exceeds the diesel side (0.150 kg/km).
    const c = carbonOf(100, 20);
    expect(c.netKg).toBeLessThan(0);
    expect(c.netKg).toBeCloseTo(15.0186 - 18.2106, 3);
    expect(roundHalfEven(c.netKg / 1000, 4)).toBe(-0.0032);
  });

  it('moving charging into the 09:00–16:00 window lowers cost but leaves CO₂ unchanged', () => {
    // The same day: 300 km on 42 kWh of battery energy, 50 kWh charged at the depot.
    const evening = { kwhCharged: 50, kwhOffPeak: 0 };
    const midday = { kwhCharged: 50, kwhOffPeak: 50 };
    expect(chargingCostInr(midday.kwhCharged, midday.kwhOffPeak)).toBeLessThan(chargingCostInr(evening.kwhCharged, evening.kwhOffPeak));
    // CO₂ depends on km and energy only: no input says when the energy was charged.
    expect(carbonOf.length).toBe(2);
    expect(carbonOf(300, 42)).toEqual(carbonOf(300, 42));
    // The window's kWh are grid kWh: the clean-energy share stays 0 however much is charged in it.
    expect(factors.depotCleanShare.value).toBe(0);
    const s1 = scorecard({ kwhPerKm: 0.14, offPeakShare: 0, cleanShare: factors.depotCleanShare.value, idlePct: 6 });
    const s2 = scorecard({ kwhPerKm: 0.14, offPeakShare: 1, cleanShare: factors.depotCleanShare.value, idlePct: 6 });
    expect(s2.metrics.find((m) => m.key === 'clean')!.score).toBe(0);
    expect(s1.metrics.find((m) => m.key === 'clean')!.score).toBe(0);
  });

  it('rounds half to even', () => {
    expect(roundHalfEven(0.125, 2)).toBe(0.12);
    expect(roundHalfEven(0.135, 2)).toBe(0.14);
    expect(roundHalfEven(-0.125, 2)).toBe(-0.12);
    expect(roundHalfEven(2.5, 0)).toBe(2);
    expect(roundHalfEven(3.5, 0)).toBe(4);
    expect(roundHalfEven(1.4849, 2)).toBe(1.48);
  });
});

describe('solar-hours share is a cost metric, not a carbon benefit', () => {
  it('a higher solar-hours share changes cost and the scorecard charging metric, but no CO₂ value', () => {
    // One period: 5,000 km on 700 kWh of battery energy, 850 kWh charged; only the window share differs.
    const km = 5000;
    const kwh = 700;
    const charged = 850;
    const at = (share: number) => {
      const c = carbonOf(km, kwh);
      const scenario = (solarShare: number, gridFactor: number) =>
        scenarioNetKg({ km, dieselKgPerKm: dieselKgPerKm(), evKgPerKm: c.gridKg / km, solarShare, gridFactor });
      return {
        cost: chargingCostInr(charged, charged * share),
        co2: { ...c, scenarioToday: scenario(0, factors.gridEmission.value), scenario30: scenario(0.3, 0.55) },
        card: scorecard({ kwhPerKm: kwh / km, offPeakShare: share, cleanShare: factors.depotCleanShare.value, idlePct: 8 }),
      };
    };
    const low = at(0.2);
    const high = at(0.8);
    // Cost and the charging metric move.
    expect(high.cost).toBeLessThan(low.cost);
    const charging = (s: ReturnType<typeof scorecard>) => s.metrics.find((m) => m.key === 'solarHours')!;
    expect(charging(low.card).score).toBe(20);
    expect(charging(high.card).score).toBe(80);
    // Every CO₂ value is identical: diesel, grid, net and the scenario outputs.
    expect(high.co2).toEqual(low.co2);
    // The other metrics are untouched, and the charging metric is labelled as cost, not carbon.
    for (const k of ['energy', 'clean', 'idle'] as const)
      expect(high.card.metrics.find((m) => m.key === k)).toEqual(low.card.metrics.find((m) => m.key === k));
    expect(charging(high.card).basis).toBe('cost');
    expect(charging(high.card).note).toMatch(/lowers cost, not CO₂/);
    expect(high.card.note).toMatch(/not a CO₂ figure/);
    expect(high.card.metrics.map((m) => m.basis)).toEqual(['carbon', 'cost', 'carbon', 'operations']);
  });
});

describe('scenario (EXT-SUS-03)', () => {
  // The design's inputs (19): 64,200 km, 0.149 kg/km diesel, 0.126 kg/km EV at 0.675 t/MWh.
  const design = { km: 64_200, dieselKgPerKm: 0.149, evKgPerKm: 0.126 };
  it('30 % rooftop solar with the design inputs → 3.90 t, 2.6× today', () => {
    const today = scenarioNetKg({ ...design, solarShare: 0, gridFactor: 0.675 });
    const s = scenarioNetKg({ ...design, solarShare: 0.3, gridFactor: 0.675 });
    expect(roundHalfEven(today / 1000, 2)).toBe(1.48);
    expect(roundHalfEven(s / 1000, 2)).toBe(3.9);
    expect(roundHalfEven(s / today, 1)).toBe(2.6);
  });
  it('uses the cited grid factor as the base: at 0.675 and no solar it equals the real net', () => {
    const km = 5000;
    const kwh = 700;
    const real = carbonOf(km, kwh).netKg;
    const s = scenarioNetKg({ km, dieselKgPerKm: dieselKgPerKm(), evKgPerKm: gridKgForKwh(kwh) / km, solarShare: 0, gridFactor: factors.gridEmission.value });
    expect(s).toBeCloseTo(real, 9);
    // A cleaner grid raises the net; 0.45 t/MWh scales the grid side by 0.45 ÷ 0.675.
    const g = scenarioNetKg({ km, dieselKgPerKm: dieselKgPerKm(), evKgPerKm: gridKgForKwh(kwh) / km, solarShare: 0, gridFactor: 0.45 });
    expect(g).toBeCloseTo(carbonOf(km, 0).dieselKg - gridKgForKwh(kwh) * (0.45 / 0.675), 9);
  });
});

describe('scorecard (EXT-SUS-04, requirements §5)', () => {
  it('the design inputs (80, 71, 0, 90) give a mean of 60.25 ⇒ B, biggest lever clean energy', () => {
    const s = scorecard({ kwhPerKm: 0.14, offPeakShare: 0.71, cleanShare: 0, idlePct: 6 });
    expect(s.metrics.map((m) => m.score)).toEqual([80, 71, 0, 90]);
    expect(s.metrics.map((m) => m.text)).toEqual(['0.14 kWh', '71%', '0%', '6%']);
    expect(s.metrics.map((m) => m.tone)).toEqual(['ok', 'ok', 'watch', 'ok']);
    expect(s.mean).toBe(60.25);
    expect(s.grade).toBe('B');
    expect(s.lever).toEqual({ key: 'clean', text: 'Biggest lever: a clean-energy source for depot charging.' });
  });
  it('grade boundaries and clamping', () => {
    expect(scorecard({ kwhPerKm: 0.1, offPeakShare: 1, cleanShare: 1, idlePct: 0 }).grade).toBe('A');
    const worst = scorecard({ kwhPerKm: 0.5, offPeakShare: 0, cleanShare: 0, idlePct: 90 });
    expect(worst.metrics.every((m) => m.score === 0)).toBe(true);
    expect(worst.grade).toBe('E');
    // Mean exactly 40 → C; 25 → D.
    expect(scorecard({ kwhPerKm: 0.3, offPeakShare: 0.6, cleanShare: 0, idlePct: 0 }).grade).toBe('C');
    expect(scorecard({ kwhPerKm: 0.3, offPeakShare: 0, cleanShare: 0, idlePct: 0 }).grade).toBe('D');
  });
});

describe('"How we count it" from config (EXT-CO2-03)', () => {
  it('renders the design\'s four cards with values and status labels', () => {
    expect(methodCards()).toEqual([
      { label: 'Grid emission factor', value: '0.675 t CO₂/MWh', status: 'verified', statusText: 'Verified', source: 'CEA CO₂ Baseline Database v22.0' },
      { label: 'Grid losses', value: '17.63%', status: 'secondary', statusText: 'Secondary source', source: 'CEA General Review, via press summary' },
      { label: 'Charger efficiency', value: '90%', status: 'assumption', statusText: 'Assumption', source: 'Typical AC charging loss' },
      { label: 'Diesel baseline', value: '22 km/l · 2.68 kg/l + well-to-tank', status: 'secondary', statusText: 'Secondary source', source: 'Tata Ace diesel; UK DESNZ factors' },
    ]);
  });

  it('keeps the four cards; demo time is one line of text, not a fifth card', () => {
    expect(methodCards()).toHaveLength(4);
    expect(demoTimeNote(30)).toBe("Demo time: in demo mode an injected incident's van runs 30× from reroute to close, so its km and kWh accrue at that pace. Decision and acknowledgement times are measured in real time.");
  });
});
