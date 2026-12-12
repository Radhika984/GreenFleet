import { SIM } from './config.js';

/**
 * Battery: state of charge, voltage under load, and 12 module temperatures.
 * Pack temperature = mean of the modules (A1). An injected cooling fault is a heat source
 * that is strongest in one module, with the cooling lost on that module and reduced on its
 * neighbours, so the pack keeps heating until the fault is cleared, up to the BMS
 * protection: from 60 °C the BMS derates power and the faulty module levels off at ≤ 65 °C.
 */
export class Battery {
  soc: number;
  readonly modules: number[];
  private readonly offsets: number[];
  faultModule: number | null = null;

  constructor(
    readonly capacityKwh: number,
    socPct: number,
    airC: number,
    rand: () => number,
  ) {
    this.soc = socPct;
    this.offsets = Array.from({ length: 12 }, () => (rand() - 0.5) * 1.6);
    this.modules = this.offsets.map((o) => airC + SIM.thermalBaseC / 2 + o);
  }

  get packC(): number {
    return this.modules.reduce((s, t) => s + t, 0) / 12;
  }

  private share(i: number): number {
    if (this.faultModule === null) return 0;
    const d = Math.abs(i - this.faultModule);
    return d === 0 ? 1 : d === 1 ? SIM.faultNeighbourShare : SIM.faultOtherShare;
  }

  /** Share of normal cooling a module still gets (1 without a fault). */
  private cooling(i: number): number {
    if (this.faultModule === null) return 1;
    const d = Math.abs(i - this.faultModule);
    return d === 0 ? SIM.faultCoolingFaulty : d === 1 ? SIM.faultCoolingNeighbour : 1;
  }

  get hottestC(): number {
    return Math.max(...this.modules);
  }

  /** Fault heat still reaching the modules under BMS protection: 1 below 60 °C → 0 at 65 °C. */
  private bmsHeatFactor(): number {
    const h = this.hottestC;
    if (h < SIM.bmsDerateStartC) return 1;
    return Math.min(1, Math.max(0, (SIM.bmsCutoffC - h) / (SIM.bmsCutoffC - SIM.bmsDerateStartC)));
  }

  /** BMS power limit as a fraction of normal: 1 below 60 °C → the limp-home 0.3 at 65 °C. */
  get powerLimit(): number {
    return SIM.bmsLimpFraction + (1 - SIM.bmsLimpFraction) * this.bmsHeatFactor();
  }

  private target(i: number, kw: number, airC: number): number {
    const load = Math.abs(kw) * (kw < 0 ? 0.5 : 1);
    return airC + SIM.thermalBaseC + SIM.thermalPerKwC * load + this.offsets[i]!;
  }

  /** Battery power in kW: + discharge, − charge. Updates SoC and temperatures over dtS. */
  step(kw: number, dtS: number, airC: number): void {
    const kwh = (kw * dtS) / 3600;
    const intoCells = kw < 0 ? kwh * SIM.chargeEfficiency : kwh;
    this.soc = Math.min(100, Math.max(0, this.soc - (intoCells / this.capacityKwh) * 100));
    const a = 1 - Math.exp(-dtS / SIM.thermalTauS);
    const bms = this.bmsHeatFactor();
    for (let i = 0; i < 12; i++) {
      const t = this.modules[i]!;
      // Fault heat, reduced by the BMS; never past the cutoff, even with 30 s steps (30× clock).
      const raw = t + this.share(i) * SIM.faultRampCPerMin * bms * (dtS / 60);
      const heated = this.faultModule === null ? raw : Math.min(raw, Math.max(t, SIM.bmsCutoffC));
      this.modules[i] = heated + (this.target(i, kw, airC) - heated) * a * this.cooling(i);
    }
  }

  injectHeat(module: number): void {
    this.faultModule = module;
  }

  /** Removes the heat source; the pack then cools naturally. */
  clearHeat(): void {
    this.faultModule = null;
  }

  /** True when no module is more than 1 °C above where normal operation would put it. */
  cooled(kw: number, airC: number): boolean {
    return this.faultModule === null && this.modules.every((t, i) => t - this.target(i, kw, airC) < 1);
  }

  /** Terminal voltage: open-circuit voltage at this SoC minus R × current. */
  voltage(kw: number): number {
    const ocv = SIM.ocvEmptyV + ((SIM.ocvFullV - SIM.ocvEmptyV) * this.soc) / 100;
    const current = (kw * 1000) / ocv;
    return ocv - SIM.packResistanceOhm * current;
  }
}
