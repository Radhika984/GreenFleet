import { unproject, type Cmd, type Leg, type Telemetry } from '@greenfleet/shared';
import { Battery } from './battery.js';
import { SIM } from './config.js';
import type { ChargePoints } from './chargers.js';

/**
 * One simulated van. It only does what the server tells it (D1): follow the legs of the
 * current route, dwell at drops, plug in and charge where told. It reports the physical
 * world: position, speed, battery and events.
 */

export type VanState = 'idle' | 'driving' | 'dwelling' | 'charging' | 'queued';
export type Emit = (type: import('@greenfleet/shared').VanEventMsg['type'], data?: Record<string, string | number | boolean | null>) => void;

type RouteData = Extract<Cmd, { type: 'route' }>['data'];
type ChargeData = Extract<Cmd, { type: 'charge' }>['data'];

export interface VanInit {
  code: string;
  x: number;
  y: number;
  hdg: number;
  soc: number;
  odo: number;
  kwhPerKm: number;
  capacityKwh: number;
}

export class SimVan {
  readonly code: string;
  x: number;
  y: number;
  hdg: number;
  spd = 0;
  odo: number;
  ts = 1;
  state: VanState = 'idle';
  readonly battery: Battery;
  kw: number = SIM.auxParkedKw;
  private kwhPerKm: number;
  private route: RouteData | null = null;
  private legIdx = 0;
  private segIdx = 0;
  private segPos = 0;
  private traffic = 1;
  private dwellLeftS = 0;
  private idleLeftS = 0;
  private charge: ChargeData | null = null;
  private faultClearing = false;
  /** Open BMS derate episode (lowest limit and peak module °C so far), or null. */
  private derate: { minLimit: number; peakC: number } | null = null;
  /** Air temperature at the last tick: reported as the ambient sensor reading. */
  private airC: number;

  constructor(init: VanInit, airC: number, private readonly rand: () => number) {
    this.code = init.code;
    this.x = init.x;
    this.y = init.y;
    this.hdg = init.hdg;
    this.odo = init.odo;
    this.kwhPerKm = init.kwhPerKm;
    this.airC = airC;
    this.battery = new Battery(init.capacityKwh, init.soc, airC, rand);
  }

  get routeId(): string | null {
    return this.route?.routeId ?? null;
  }

  get pluggedAt(): ChargeData | null {
    return this.state === 'charging' ? this.charge : null;
  }

  /** Starts a route from the van's current position (a short connector is added if needed). */
  setRoute(route: RouteData, emit: Emit, chargers: ChargePoints): void {
    this.stopCharging(emit, chargers);
    const legs = route.legs.map((l) => ({ ...l, points: l.points.map((p) => [...p] as [number, number]) }));
    const first = legs[0]!;
    const [fx, fy] = first.points[0]!;
    if (Math.hypot(fx - this.x, fy - this.y) > 1) {
      first.points.unshift([this.x, this.y]);
      first.speeds.unshift(first.speeds[0] ?? 25);
    }
    this.route = { ...route, legs };
    this.legIdx = 0;
    this.segIdx = 0;
    this.segPos = 0;
    this.dwellLeftS = 0;
    this.idleLeftS = 0;
    this.traffic = this.trafficFactor();
    this.state = 'driving';
  }

  park(emit: Emit, chargers: ChargePoints): void {
    this.stopCharging(emit, chargers);
    this.route = null;
    this.state = 'idle';
    this.spd = 0;
  }

  startCharging(data: ChargeData, emit: Emit, chargers: ChargePoints): void {
    this.route = null;
    this.spd = 0;
    this.charge = data;
    if (chargers.plug(data, this.code)) {
      this.state = 'charging';
      emit('plugged', { where: data.where, bayN: data.bayN ?? null, chargerId: data.chargerId ?? null });
    } else {
      this.state = 'queued';
      emit('queued', { chargerId: data.chargerId ?? null });
    }
  }

  private stopCharging(emit: Emit, chargers: ChargePoints): void {
    if (this.charge && (this.state === 'charging' || this.state === 'queued')) {
      if (this.state === 'charging') emit('unplugged', { soc: Math.round(this.battery.soc * 10) / 10 });
      chargers.unplug(this.charge, this.code);
    }
    this.charge = null;
  }

  injectHeat(module: number): void {
    this.battery.injectHeat(module);
    this.faultClearing = false;
  }

  clearHeat(): void {
    this.battery.clearHeat();
    this.faultClearing = true;
  }

  setKwhPerKm(v: number): void {
    this.kwhPerKm = v;
  }

  private trafficFactor(): number {
    return SIM.trafficMin + (SIM.trafficMax - SIM.trafficMin) * this.rand();
  }

  /** Advances the van by dtS simulated seconds. */
  tick(dtS: number, airC: number, emit: Emit, chargers: ChargePoints): void {
    this.airC = airC;
    switch (this.state) {
      case 'driving':
        this.drive(dtS, emit);
        break;
      case 'dwelling':
        this.dwell(dtS, emit);
        break;
      case 'queued':
        if (this.charge && chargers.plug(this.charge, this.code)) {
          this.state = 'charging';
          emit('plugged', { where: this.charge.where, bayN: this.charge.bayN ?? null, chargerId: this.charge.chargerId ?? null });
        }
        this.kw = SIM.auxParkedKw;
        break;
      case 'charging':
        this.chargeStep(emit, chargers);
        break;
      default:
        this.spd = 0;
        this.kw = SIM.auxParkedKw;
    }
    this.battery.step(this.kw, dtS, airC);
    this.bmsEvents(emit);
    if (this.faultClearing && this.battery.cooled(this.kw, airC)) {
      this.faultClearing = false;
      emit('fault_cleared', { packC: Math.round(this.battery.packC * 10) / 10 });
    }
  }

  /** BMS derate episodes for the van's timeline. */
  private bmsEvents(emit: Emit): void {
    const hot = this.battery.hottestC;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    if (this.derate === null && hot >= SIM.bmsDerateStartC) {
      this.derate = { minLimit: this.battery.powerLimit, peakC: hot };
      emit('bms_derate', { module: this.battery.modules.indexOf(hot) + 1, moduleC: r1(hot), limitPct: Math.round(this.battery.powerLimit * 100) });
    } else if (this.derate !== null) {
      this.derate.minLimit = Math.min(this.derate.minLimit, this.battery.powerLimit);
      this.derate.peakC = Math.max(this.derate.peakC, hot);
      if (hot < SIM.bmsDerateEndC) {
        emit('bms_derate_end', { moduleC: r1(hot), peakC: r1(this.derate.peakC), minLimitPct: Math.round(this.derate.minLimit * 100) });
        this.derate = null;
      }
    }
  }

  private drive(dtS: number, emit: Emit): void {
    const legs = this.route!.legs;
    let leg = legs[this.legIdx]!;
    // The BMS power limit caps speed, so drive power (kWh/km × km/h) falls with it.
    const target = (leg.speeds[this.segIdx] ?? 25) * this.traffic * this.battery.powerLimit;
    const dv = SIM.accelKphPerS * dtS;
    this.spd = this.spd < target ? Math.min(target, this.spd + dv) : Math.max(target, this.spd - dv);
    let remaining = (this.spd / 3.6) * dtS;
    const driven = remaining;
    while (remaining > 0) {
      const a = leg.points[this.segIdx]!;
      const b = leg.points[this.segIdx + 1];
      if (!b) {
        this.endLeg(emit);
        break;
      }
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      // Heading: degrees clockwise from north (y points south in the projection).
      if (segLen > 0.01) this.hdg = (Math.atan2(b[0] - a[0], -(b[1] - a[1])) * 180) / Math.PI;
      if (this.segPos + remaining < segLen) {
        this.segPos += remaining;
        remaining = 0;
        const f = this.segPos / segLen;
        this.x = a[0] + (b[0] - a[0]) * f;
        this.y = a[1] + (b[1] - a[1]) * f;
      } else {
        remaining -= segLen - this.segPos;
        this.segIdx++;
        this.segPos = 0;
        this.x = b[0];
        this.y = b[1];
        if (this.segIdx >= leg.points.length - 1) {
          this.endLeg(emit);
          break;
        }
        leg = legs[this.legIdx]!;
      }
    }
    this.hdg = ((this.hdg % 360) + 360) % 360;
    // Only the distance actually covered (a leg can end part-way through a tick).
    this.odo += (driven - Math.max(0, remaining)) / 1000;
    // kWh/km × km/h = kW. The van's kWh/km is all-in (auxiliary load included, as in the
    // seeded history; ). Stop-and-go traffic (low factor) costs more
    // per km and free-flowing traffic less, normalised so the average over traffic is exactly 1.
    this.kw = this.kwhPerKm * this.spd * trafficEnergyFactor(this.traffic);
  }

  private endLeg(emit: Emit): void {
    const leg: Leg = this.route!.legs[this.legIdx]!;
    this.spd = 0;
    emit('arrived', { routeId: this.route!.routeId, leg: this.legIdx, kind: leg.kind, dropN: leg.dropN ?? null });
    this.dwellLeftS = leg.kind === 'drop' ? leg.dwellS : 0;
    if (leg.kind === 'drop' && !leg.noIdle && this.rand() < SIM.idleChance) {
      const [lo, hi] = SIM.idleMin;
      this.idleLeftS = (lo + (hi - lo) * this.rand()) * 60;
      emit('idle_start', { dropN: leg.dropN ?? null });
    }
    this.state = 'dwelling';
  }

  private dwell(dtS: number, emit: Emit): void {
    this.spd = 0;
    // Handing over parcels: ignition off, so a stop adds nothing beyond the all-in kWh/km.
    // A driver idling at a drop (the idle alert) keeps the parked auxiliary load on.
    this.kw = this.idleLeftS > 0 ? SIM.auxParkedKw : 0;
    if (this.idleLeftS > 0) {
      this.idleLeftS -= dtS;
      if (this.idleLeftS <= 0) emit('idle_end', {});
      return;
    }
    this.dwellLeftS -= dtS;
    if (this.dwellLeftS > 0) return;
    const leg = this.route!.legs[this.legIdx]!;
    if (leg.kind === 'drop') emit('drop_delivered', { routeId: this.route!.routeId, dropN: leg.dropN ?? null });
    this.legIdx++;
    this.segIdx = 0;
    this.segPos = 0;
    if (this.legIdx >= this.route!.legs.length) {
      emit('plan_complete', { routeId: this.route!.routeId, purpose: this.route!.purpose });
      this.route = null;
      this.state = 'idle';
      return;
    }
    this.traffic = this.trafficFactor();
    this.state = 'driving';
  }

  private chargeStep(emit: Emit, chargers: ChargePoints): void {
    const c = this.charge!;
    const soc = this.battery.soc;
    const taper = soc <= SIM.taperFromPct ? 1 : 1 - ((1 - SIM.taperMinFraction) * (soc - SIM.taperFromPct)) / (100 - SIM.taperFromPct);
    this.spd = 0;
    this.kw = -c.powerKw * taper * this.battery.powerLimit;
    if (soc >= c.targetPct) {
      emit('charge_complete', { soc: Math.round(soc * 10) / 10, where: c.where, bayN: c.bayN ?? null, chargerId: c.chargerId ?? null });
      this.stopCharging(emit, chargers);
      this.state = 'idle';
      this.kw = SIM.auxParkedKw;
    }
  }

  telemetry(now: number): Telemetry {
    const { lat, lon } = unproject(this.x, this.y);
    const r1 = (n: number) => Math.round(n * 10) / 10;
    return {
      v: 1,
      id: this.code,
      t: now,
      lat: Math.round(lat * 1e6) / 1e6,
      lon: Math.round(lon * 1e6) / 1e6,
      hdg: Math.round(this.hdg) % 360,
      spd: r1(this.spd),
      soc: Math.round(this.battery.soc * 100) / 100,
      tp: r1(this.battery.packC),
      mt: this.battery.modules.map(r1),
      kw: Math.round(this.kw * 100) / 100,
      volt: r1(this.battery.voltage(this.kw)),
      odo: Math.round(this.odo * 1000) / 1000,
      ts: this.ts,
      amb: Math.round(this.airC * 10) / 10,
    };
  }
}

/** Energy-per-km multiplier for a traffic factor; its mean over the simulator's traffic range is 1. */
export function trafficEnergyFactor(traffic: number): number {
  const raw = (t: number) => 1.15 - 0.15 * t;
  return raw(traffic) / raw((SIM.trafficMin + SIM.trafficMax) / 2);
}
