/**
 * Simulation constants. Every value here is a simulation assumption (architecture §5),
 * chosen to be plausible for a Tata Ace EV in Ghaziabad; none is shown as a fact.
 */
export const SIM = {
  tickMs: 1000,
  /**
   * Pack voltage model (LFP): open-circuit 300 V empty → 345 V full; sag = R × current.
   * R = 0.27 Ω gives ≈ 0.85 V of sag per kW at ~320 V, the same relation as the seeded
   * history, so live data and the 30-day baseline agree.
   */
  ocvEmptyV: 300,
  ocvFullV: 345,
  packResistanceOhm: 0.27,
  /**
   * Auxiliary load while parked (kW). While driving, the auxiliary load is inside the van's
   * all-in kWh/km, so there is no separate driving term.
   */
  auxParkedKw: 0.05,
  /** Charging efficiency into the battery, and the taper above 90 %. */
  chargeEfficiency: 0.9,
  taperFromPct: 90,
  taperMinFraction: 0.3,
  /** Thermal: pack settles at air + 4 °C + 1.1 °C per kW of load, time constant 8 min (as the seeded history). */
  thermalBaseC: 4,
  thermalPerKwC: 1.1,
  thermalTauS: 480,
  /**
   * Injected cooling fault: a heat source in °C/min on the faulty module,
   * neighbours 0.8×, other modules 0.6×, and the cooling stops working: the faulty module
   * gets no cooling and its neighbours half, so the temperature keeps rising until the
   * fault is cleared. Other modules keep normal cooling. After clearing, cooling returns.
   * DEMO ASSUMPTION: 10 °C/min, chosen so a driving van alarms within
   * 60 s for the interview demo with margin (6 °C/min measured 62 s; 8 °C/min 55–61 s,
   * depending on the van). It sets how severe the simulated fault is, not how it is
   * detected; detection is unchanged. The BMS protection below still caps it at 65 °C.
   */
  faultRampCPerMin: 10,
  faultNeighbourShare: 0.8,
  faultOtherShare: 0.6,
  faultCoolingFaulty: 0,
  faultCoolingNeighbour: 0.5,
  /**
   * BMS thermal protection. SIMULATOR ASSUMPTION. When the hottest module
   * reaches 60 °C the BMS derates: the power limit falls linearly from 100 % at 60 °C to a
   * limp-home 30 % at 65 °C, capping the van's speed (so its drive power) and the charging
   * power. The BMS cutting current to the hot module is modelled as the fault's heat input
   * falling linearly to zero between 60 and 65 °C, so the faulty module levels off at or just
   * under 65 °C instead of climbing without limit. The derate ends below 58 °C (2 °C hysteresis).
   */
  bmsDerateStartC: 60,
  bmsCutoffC: 65,
  bmsDerateEndC: 58,
  bmsLimpFraction: 0.3,
  /** Acceleration (km/h per second) and a per-leg traffic factor range. */
  accelKphPerS: 6,
  trafficMin: 0.55,
  trafficMax: 1.0,
  /** Idle at a drop: probability per drop and its length (minutes). */
  idleChance: 0.04,
  idleMin: [11, 16] as [number, number],
  /** Simulated phone: confirmation delay, lognormal, median 20 s, clamped 6–90 s. */
  phoneMedianS: 20,
  phoneSigma: 0.6,
  phoneMinS: 6,
  phoneMaxS: 90,
  phoneDevice: 'driver app (simulated)',
  /** Public hubs: connectors when unknown (assumption, see module ④), arrivals and sessions of other drivers. */
  hubConnectorsWhenUnknown: 1,
  hubArrivalsPerHourDay: 0.9,
  hubArrivalsPerHourNight: 0.2,
  hubSessionMin: [25, 60] as [number, number],
  /** Depot bays: one hardware fault at start-up, repaired after 6–12 h (design shows 1 fault). */
  bayCount: 8,
  bayFaultRepairH: [6, 12] as [number, number],
} as const;

/** Approximate monthly mean daily max/min air temperature, Ghaziabad (°C), as the seeded history. */
export const CLIMATE: readonly [number, number][] = [
  [20, 7], [24, 10], [30, 15], [36, 21], [40, 26], [39, 28],
  [35, 27], [34, 27], [34, 25], [33, 19], [28, 13], [22, 8],
];

const IST_MS = 5.5 * 3_600_000;

/** Air temperature now (IST): daily minimum near 06:00, maximum mid-afternoon. */
export function airTempC(at: Date): number {
  const local = new Date(at.getTime() + IST_MS);
  const [mx, mn] = CLIMATE[local.getUTCMonth()]!;
  const hour = local.getUTCHours() + local.getUTCMinutes() / 60;
  return mn + (mx - mn) * Math.max(0, Math.sin((Math.PI * (hour - 6)) / 16));
}

export function localHour(at: Date): number {
  return new Date(at.getTime() + IST_MS).getUTCHours();
}
