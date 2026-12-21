/**
 * Module ⑨: net carbon, the scenario and the scorecard (FR-04, EXT-CO2-01…04, EXT-SUS-03/04).
 * Pure functions on the cited factors (config/factors.ts), shared by the server (the API) and the
 * client (the scenario sliders move without a round trip).
 *
 * Energy model (owner decision C5, "all-in kWh/km"): the EV side is the battery energy the
 * period's km used (all-in kWh/km, auxiliaries included), taken back to the grid through the
 * charger efficiency and the T&D losses. Every kWh is grid electricity at the CEA factor,
 * whenever it was charged: the 09:00–16:00 "solar hours" are a cheaper tariff, not solar
 * generation, so moving charging into them changes cost, never CO₂.
 * Negative results stay negative (EXT-CO2-04); rounding is half-even, never up-biased.
 */
import { FACTOR_STATUS_TEXT, dieselKgPerKm, factors, gridKgForKwh, type FactorStatus } from './config/factors.js';

/** Today's CEA grid factor (t CO₂/MWh): the scenario slider starts here. */
export const GRID_FACTOR_NOW = factors.gridEmission.value;

/** Half-even rounding to `dp` decimals (banker's rounding: no upward bias on ties). */
export function roundHalfEven(x: number, dp = 2): number {
  if (!Number.isFinite(x)) return x;
  const m = 10 ** dp;
  const y = x * m;
  const r = Math.round(y);
  // A tie (within floating-point noise) goes to the even neighbour.
  const tie = Math.abs(Math.abs(y - Math.trunc(y)) - 0.5) < 1e-9;
  const v = tie ? 2 * Math.round(y / 2) : r;
  return (v === 0 ? 0 : v) / m;
}

export interface Carbon {
  /** The same km driven by the diesel van: tailpipe + well-to-tank, kg CO₂. */
  dieselKg: number;
  /** Grid emissions of the energy those km used, kg CO₂. */
  gridKg: number;
  /** diesel − grid; negative when the grid side is larger (kept negative). */
  netKg: number;
}

/** Net carbon of driving `km` with `kwh` of battery energy (unrounded). */
export function carbonOf(km: number, kwh: number): Carbon {
  const dieselKg = km * dieselKgPerKm();
  const gridKg = gridKgForKwh(kwh);
  return { dieselKg, gridKg, netKg: dieselKg - gridKg };
}

/** Scenario slider ranges (design 19). */
export const SCENARIO = {
  solar: { min: 0, max: 0.6, step: 0.05 },
  grid: { min: 0.45, max: factors.gridEmission.value, step: 0.025 },
} as const;

/**
 * "What would move the number" (EXT-SUS-03): the period's net CO₂ (kg) if a share of the depot's
 * charging came from rooftop PV (modelled here as zero-emission, a what-if only: no PV exists)
 * and the grid emitted `gridFactor` t/MWh instead of the cited factor. Same km, same kWh.
 */
export function scenarioNetKg(o: { km: number; dieselKgPerKm: number; evKgPerKm: number; solarShare: number; gridFactor: number }): number {
  const ev = o.evKgPerKm * (o.gridFactor / factors.gridEmission.value) * (1 - o.solarShare);
  return (o.dieselKgPerKm - ev) * o.km;
}

// ---- scorecard (requirements §5, approved) ------------------------------------------------------

export type ScoreKey = 'energy' | 'solarHours' | 'clean' | 'idle';

/**
 * What a metric measures. Only `carbon` metrics describe something that changes the CO₂ figures
 * (and even they are not inputs to them: CO₂ comes from km and kWh only, carbonOf). `cost`: the
 * solar-hours share is a cheaper grid tariff and grid-friendly (daytime) charging, never a CO₂
 * benefit. `operations`: idle time (its energy is already in the all-in kWh/km).
 */
export type ScoreBasis = 'carbon' | 'cost' | 'operations';

export interface ScoreMetric {
  key: ScoreKey;
  label: string;
  basis: ScoreBasis;
  /** One line for the methodology / the metric's tooltip. */
  note: string;
  /** The value as shown (e.g. "0.14 kWh", "71%"). */
  text: string;
  /** 0–100; the bar width is max(score, 2) %. */
  score: number;
  tone: 'ok' | 'watch';
}

export interface Scorecard {
  grade: 'A' | 'B' | 'C' | 'D' | 'E';
  mean: number;
  metrics: ScoreMetric[];
  lever: { key: ScoreKey; text: string };
  /** SCORECARD_NOTE, for the methodology. */
  note: string;
}

const clamp = (x: number) => Math.max(0, Math.min(100, x));

/** Basis and methodology line of each metric (shown in the methodology and as the metric's tooltip). */
export const SCORE_METHOD: Record<ScoreKey, { basis: ScoreBasis; note: string }> = {
  energy: { basis: 'carbon', note: 'Battery kWh per km (all-in). Fewer kWh per km means less grid energy and less CO₂.' },
  solarHours: {
    basis: 'cost',
    note: 'Cost and grid-friendly charging: the share of charged kWh in the 09:00–16:00 cheaper tariff window. These are grid kWh at the same CEA factor, so this metric lowers cost, not CO₂.',
  },
  clean: { basis: 'carbon', note: 'Share of depot charging from a clean source such as rooftop PV. None is installed, so it is 0 %.' },
  idle: { basis: 'operations', note: 'Idle time as a share of route time. Its energy is already counted in kWh per km.' },
};

/**
 * The grade is a fleet scorecard (the approved formula, requirements §5), not a CO₂ figure: no
 * tonne on the Sustainability page depends on it or on any of its metrics.
 */
export const SCORECARD_NOTE =
  'The grade is the mean of the four scores (A ≥ 75, B ≥ 55, C ≥ 40, D ≥ 25). It mixes carbon, cost and operations metrics and is not a CO₂ figure; the CO₂ figures come from km and kWh only.';

/** Lever sentences. Only "clean" is in the design (18); the others follow its pattern. */
const LEVER: Record<ScoreKey, string> = {
  energy: 'Biggest lever: less energy per km (speed, load and tyre pressure).',
  solarHours: 'Biggest lever: more charging in the cheaper solar-hours tariff (lowers cost, not CO₂).',
  clean: 'Biggest lever: a clean-energy source for depot charging.',
  idle: 'Biggest lever: less idle time at drops.',
};

/**
 * Inputs: kWh/km (battery, all-in), the share of charged kWh in the 09:00–16:00 tariff window
 * (0–1), the clean-energy share (0–1, config: 0) and idle as a % of route time.
 */
export function scorecard(i: { kwhPerKm: number; offPeakShare: number; cleanShare: number; idlePct: number }): Scorecard {
  const pct = (x: number) => Math.round(x * 100);
  const raw: [ScoreKey, string, string, number][] = [
    ['energy', 'Energy per km', `${roundHalfEven(i.kwhPerKm, 2).toFixed(2)} kWh`, clamp(((0.3 - i.kwhPerKm) / (0.3 - 0.1)) * 100)],
    ['solarHours', 'Charged in solar hours', `${pct(i.offPeakShare)}%`, clamp(i.offPeakShare * 100)],
    ['clean', 'Clean-energy share', `${pct(i.cleanShare)}%`, clamp(i.cleanShare * 100)],
    ['idle', 'Idle time', `${Math.round(i.idlePct)}%`, clamp((1 - i.idlePct / 60) * 100)],
  ];
  const metrics = raw.map(([key, label, text, score]) => ({ key, label, ...SCORE_METHOD[key], text, score: roundHalfEven(score, 2), tone: score >= 50 ? ('ok' as const) : ('watch' as const) }));
  const mean = metrics.reduce((a, m) => a + m.score, 0) / metrics.length;
  const grade = mean >= 75 ? 'A' : mean >= 55 ? 'B' : mean >= 40 ? 'C' : mean >= 25 ? 'D' : 'E';
  // The lowest score; on a tie, the first in the card's order.
  const low = metrics.reduce((a, m) => (m.score < a.score ? m : a));
  return { grade, mean: roundHalfEven(mean, 2), metrics, lever: { key: low.key, text: LEVER[low.key] }, note: SCORECARD_NOTE };
}

// ---- "How we count it" (EXT-CO2-03, EXT-SUS-05) --------------------------------------------------

export interface MethodCard {
  label: string;
  value: string;
  status: FactorStatus;
  statusText: string;
  source: string;
}

const worst = (...s: FactorStatus[]): FactorStatus => (s.includes('assumption') ? 'assumption' : s.includes('secondary') ? 'secondary' : 'verified');
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** The four cards of design 18, rendered from config (values, status labels, short sources). */
export function methodCards(): MethodCard[] {
  const f = factors;
  const card = (label: string, value: string, status: FactorStatus, source: string): MethodCard => ({ label, value, status, statusText: cap(FACTOR_STATUS_TEXT[status]), source });
  return [
    card('Grid emission factor', `${f.gridEmission.value} ${f.gridEmission.unit}`, f.gridEmission.status, 'CEA CO₂ Baseline Database v22.0'),
    card('Grid losses', `${roundHalfEven(f.tdLosses.value * 100, 2)}%`, f.tdLosses.status, 'CEA General Review, via press summary'),
    card('Charger efficiency', `${Math.round(f.chargerEfficiency.value * 100)}%`, f.chargerEfficiency.status, f.chargerEfficiency.source),
    card(
      'Diesel baseline',
      `${f.dieselEconomy.value} km/l · ${f.dieselTailpipe.value} kg/l + well-to-tank`,
      worst(f.dieselEconomy.status, f.dieselTailpipe.status, f.dieselWellToTank.status),
      'Tata Ace diesel; UK DESNZ factors',
    ),
  ];
}

/**
 * One line inside the "How we count it" card, below its four factor cards, only in demo mode
 * (no fifth card): an injected incident's van runs on accelerated demo time.
 */
export function demoTimeNote(pace: number): string {
  return `Demo time: in demo mode an injected incident's van runs ${pace}× from reroute to close, so its km and kWh accrue at that pace. Decision and acknowledgement times are measured in real time.`;
}
