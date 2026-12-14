/**
 * Cited constants (docs/data-api.md §1). Every number the product shows or computes with
 * comes from here, with its source and an honest status label. The Sustainability
 * "How we count it" cards render from these entries.
 *
 * Status labels (as on the Sustainability screen):
 *   verified   – read in the primary source
 *   secondary  – from a reliable secondary source (press report, manufacturer figure)
 *   assumption – our assumption, labelled as such in the UI
 */

import { localHourOf } from '../time.js';

export type FactorStatus = 'verified' | 'secondary' | 'assumption';

export interface Factor {
  readonly value: number;
  readonly unit: string;
  readonly label: string;
  readonly source: string;
  readonly url?: string;
  readonly status: FactorStatus;
  /** Why this value was chosen, where a choice was made. */
  readonly note?: string;
}

export const FACTOR_STATUS_TEXT: Readonly<Record<FactorStatus, string>> = {
  verified: 'verified',
  secondary: 'secondary source',
  assumption: 'assumption',
};

export const factors = {
  gridEmission: {
    value: 0.675,
    unit: 't CO₂/MWh',
    label: 'Grid emission factor',
    source:
      'CEA, CO₂ Baseline Database for the Indian Power Sector, v22.0, FY 2025-26 weighted average (1,189.04 Mt ÷ 1,761.28 BU = 0.6751)',
    url: 'https://cea.nic.in/api/cdm-report-version/view-pdf/en/82',
    status: 'verified',
  },
  tdLosses: {
    value: 0.1763,
    unit: 'fraction',
    label: 'Transmission and distribution losses',
    source:
      'All-India T&D losses FY 2023-24, stated by the Minister of State for Power in Parliament; CEA General Review, via press summary',
    url: 'https://thenorthlines.com/jk-has-highest-power-losses-in-india-at-48-pc/',
    status: 'secondary',
  },
  chargerEfficiency: {
    value: 0.9,
    unit: 'fraction',
    label: 'Charger efficiency',
    source: 'Typical AC charging loss',
    status: 'assumption',
  },
  dieselTailpipe: {
    value: 2.68,
    unit: 'kg CO₂/l',
    label: 'Diesel tailpipe',
    source:
      'Owner brief. Cross-check: DESNZ 2025 Fuels, diesel (100% mineral) = 2.66155 kg CO₂e/l',
    status: 'secondary',
  },
  dieselEconomy: {
    value: 22,
    unit: 'km/l',
    label: 'Diesel van economy (Tata Ace diesel)',
    source: 'Owner brief, Tata Ace diesel',
    status: 'secondary',
  },
  dieselWellToTank: {
    value: 0.62409,
    unit: 'kg CO₂e/l',
    label: 'Diesel well-to-tank',
    source:
      'DESNZ, Greenhouse gas reporting: conversion factors 2025, full set, sheet "WTT- fuels", diesel (100% mineral diesel)',
    url: 'https://www.gov.uk/government/publications/greenhouse-gas-reporting-conversion-factors-2025',
    status: 'verified',
    note:
      'Owner decision C1 (8 Dec 2026): the 100% mineral diesel row is used instead of the UK average biofuel blend (0.61101), because Indian diesel is essentially unblended. This gives 0.150 kg/km instead of the design placeholder 0.149.',
  },
  tariffBase: {
    value: 7.7,
    unit: '₹/kWh',
    label: 'Charging tariff (energy charge)',
    source:
      'UPPCL public notice of the UPERC-approved rate schedule FY 2026-27, LMV-11(3) Public Charging Stations, LT supply, p. 5 (HT: ₹7.30). Demand charge: nil.',
    url: 'https://www.dvvnl.org/UploadFiles/tariffPlan/Press%20English_FY%202026-27.pdf',
    status: 'verified',
    note:
      'Owner decision C4: the depot is treated as an LMV-11(3) LT connection (assumption). Public-hub sessions are costed at the same rate (assumption), because operators’ prices are not published in the public charger data (OpenStreetMap; Open Charge Map has no station in the area).',
  },
  solarRebate: {
    value: 0.2,
    unit: 'fraction off, 09:00–16:00',
    label: 'Solar-hour rebate',
    source: 'Same notice, p. 5: ToD structure for LMV-11(3): −20% from 09:00 to 16:00, 0% otherwise',
    note:
      'A price window on grid electricity, not solar generation: kWh charged in it are grid kWh and use the same grid emission factor (no rooftop PV is modelled).',
    url: 'https://www.dvvnl.org/UploadFiles/tariffPlan/Press%20English_FY%202026-27.pdf',
    status: 'verified',
  },
  batteryCapacity: {
    value: 21.3,
    unit: 'kWh',
    label: 'Tata Ace EV battery capacity',
    source: 'Tata Motors, Tata Ace EV (manufacturer figure)',
    status: 'secondary',
  },
  baselineEnergyUse: {
    value: 0.138,
    unit: 'kWh/km',
    label: 'Starting energy use',
    source: '21.3 kWh ÷ 154 km claimed range; replaced by each van’s measured 14-day value',
    status: 'assumption',
  },
  depotBayPower: {
    value: 7.4,
    unit: 'kW',
    label: 'Depot bay power (AC, per bay)',
    source: 'Typical single-phase AC charger',
    status: 'assumption',
  },
  depotCleanShare: {
    value: 0,
    unit: 'fraction of depot charging',
    label: 'Clean-energy share of depot charging',
    source: 'No rooftop PV or green-power tariff at the depot is modelled, so all charging is grid electricity',
    status: 'assumption',
    note:
      'Owner rule (14 Dec 2026): the 09:00–16:00 tariff window is cheaper grid power, not solar generation, so it does not count here. The Sustainability scenario slider models rooftop PV as a what-if only.',
  },
  likelyAvoidedCost: {
    value: 15000,
    unit: '₹',
    label: 'Likely avoided cost (roadside stop and tow)',
    source: 'Estimate, always shown with "est."',
    status: 'assumption',
  },
} as const satisfies Record<string, Factor>;

export type FactorKey = keyof typeof factors;

/** Solar window from the tariff order, in org local time (hours, end exclusive). */
export const SOLAR_WINDOW = { startHour: 9, endHour: 16 } as const;

/**
 * True when a moment falls in the tariff's solar-hours window (09:00–16:00 local, end exclusive).
 * A cheaper grid price, not solar generation: energy charged then is grid energy (same CO₂).
 */
export function inSolarWindow(at: Date | number): boolean {
  const h = localHourOf(at);
  return h >= SOLAR_WINDOW.startHour && h < SOLAR_WINDOW.endHour;
}

/** Energy charge in ₹/kWh at a moment: the LMV-11(3) base rate, 20 % off in the solar window. */
export function tariffRateAt(at: Date | number): number {
  return factors.tariffBase.value * (inSolarWindow(at) ? 1 - factors.solarRebate.value : 1);
}

/** Cost in ₹ of a day's charging, given total kWh at the charger and the part charged in the off-peak (solar-hours tariff) window. */
export function chargingCostInr(kwhCharged: number, kwhOffPeak: number): number {
  const base = factors.tariffBase.value;
  return (kwhCharged - kwhOffPeak) * base + kwhOffPeak * base * (1 - factors.solarRebate.value);
}

/** Diesel CO₂ per km = (tailpipe + well-to-tank) ÷ economy. */
export function dieselKgPerKm(): number {
  return (
    (factors.dieselTailpipe.value + factors.dieselWellToTank.value) / factors.dieselEconomy.value
  );
}

/** Grid CO₂ (kg) for a battery energy use in kWh: ÷ charger efficiency ÷ (1 − T&D) × grid factor. */
export function gridKgForKwh(kwh: number): number {
  return (
    (kwh / factors.chargerEfficiency.value / (1 - factors.tdLosses.value)) *
    factors.gridEmission.value
  );
}
