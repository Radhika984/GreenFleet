import { describe, expect, it } from 'vitest';
import { rng, telemetrySchema, type Cmd } from '@greenfleet/shared';
import { Battery } from './battery.js';
import { ChargePoints } from './chargers.js';
import { SIM } from './config.js';
import { confirmDelayMs } from './phones.js';
import { SimVan, trafficEnergyFactor, type Emit } from './van.js';

const r = rng('test');
const rand = () => r.next();
type Route = Extract<Cmd, { type: 'route' }>['data'];

function recorder() {
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const emit: Emit = (type, data = {}) => void events.push({ type, data });
  return { events, emit };
}
const noHubs = () => new ChargePoints([], rand, 0);

describe('battery', () => {
  it('discharges by energy ÷ capacity and charges with losses', () => {
    const b = new Battery(21.3, 50, 25, rand);
    b.step(21.3, 3600 * 0.1, 25); // 2.13 kWh out → −10 %
    expect(b.soc).toBeCloseTo(40, 6);
    b.step(-21.3, 3600 * 0.1, 25); // 2.13 kWh in × 0.9 → +9 %
    expect(b.soc).toBeCloseTo(49, 6);
  });

  it('pack temperature is the mean of the 12 modules (A1) and follows load', () => {
    const b = new Battery(21.3, 50, 20, rand);
    for (let i = 0; i < 3600; i++) b.step(6, 1, 20);
    expect(b.packC).toBeCloseTo(b.modules.reduce((s, t) => s + t, 0) / 12, 9);
    expect(b.packC).toBeCloseTo(20 + SIM.thermalBaseC + SIM.thermalPerKwC * 6, 0);
  });

  it('an injected cooling fault heats the faulty module most, then cools after clearing', () => {
    const b = new Battery(21.3, 50, 20, rand);
    for (let i = 0; i < 600; i++) b.step(5, 1, 20);
    const before = b.packC;
    b.injectHeat(6);
    for (let i = 0; i < 180; i++) b.step(5, 1, 20);
    expect(b.packC - before).toBeGreaterThan(3); // ≈ 2 °C/min on the pack average
    expect(b.modules.indexOf(Math.max(...b.modules))).toBe(6);
    b.clearHeat();
    expect(b.cooled(5, 20)).toBe(false);
    for (let i = 0; i < 3600; i++) b.step(5, 1, 20);
    expect(b.cooled(5, 20)).toBe(true);
  });

  it('voltage sags under load and rises with charge', () => {
    const b = new Battery(21.3, 50, 20, rand);
    expect(b.voltage(10)).toBeLessThan(b.voltage(0));
    expect(b.voltage(-7)).toBeGreaterThan(b.voltage(0));
  });
});

describe('van', () => {
  const init = { code: 'EV-07', x: 0, y: 0, hdg: 0, soc: 80, odo: 1000, kwhPerKm: 0.14, capacityKwh: 21.3 };
  const route: Route = {
    routeId: 'r1',
    purpose: 'drops',
    legs: [
      { kind: 'drop', dropN: 1, points: [[0, 0], [300, 0]], speeds: [36], dwellS: 60 },
      { kind: 'depot', points: [[300, 0], [300, -200]], speeds: [36], dwellS: 0 },
    ],
  };

  it('drives the legs on the given polyline, dwells at drops and reports events in order', () => {
    const van = new SimVan(init, 20, rand);
    const { events, emit } = recorder();
    van.setRoute(route, emit, noHubs());
    const positions: [number, number][] = [];
    for (let i = 0; i < 400 && van.state !== 'idle'; i++) {
      van.tick(1, 20, emit, noHubs());
      positions.push([van.x, van.y]);
    }
    // Every position lies on one of the two segments.
    for (const [x, y] of positions) expect((Math.abs(y) < 1e-6 && x >= 0 && x <= 300) || (Math.abs(x - 300) < 1e-6 && y <= 0 && y >= -200)).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['arrived', 'drop_delivered', 'arrived', 'plan_complete']);
    expect(van.odo - 1000).toBeCloseTo(0.5, 2);
    expect(van.battery.soc).toBeLessThan(80);
    expect(telemetrySchema.safeParse(van.telemetry(Date.now())).success).toBe(true);
  });

  it('energy per km is all-in: a delivery round uses the kWh/km of the van', () => {
    // Mean of the traffic multiplier over the simulator's uniform traffic range is exactly 1.
    let sum = 0;
    for (let i = 0; i <= 1000; i++) sum += trafficEnergyFactor(SIM.trafficMin + ((SIM.trafficMax - SIM.trafficMin) * i) / 1000);
    expect(sum / 1001).toBeCloseTo(1, 9);
    // 18 drops 450 m apart with dwell, driven 40 times with random traffic: energy as the
    // ingest counts it (Σ positive kW × dt) divided by the odometer distance.
    const rr = rng('energy');
    const legs = Array.from({ length: 18 }, (_, i) => ({
      kind: 'drop' as const, dropN: i + 1, points: [[i * 450, 0], [(i + 1) * 450, 0]] as [number, number][], speeds: [30], dwellS: 150,
    }));
    let kwh = 0;
    let km = 0;
    for (let run = 0; run < 40; run++) {
      const van = new SimVan({ ...init, kwhPerKm: 0.138 }, 20, () => rr.next());
      const { emit } = recorder();
      van.setRoute({ routeId: `e${run}`, purpose: 'drops', legs }, emit, noHubs());
      for (let i = 0; i < 20_000 && van.state !== 'idle'; i++) {
        van.tick(1, 20, emit, noHubs());
        if (van.kw > 0) kwh += van.kw / 3600;
      }
      km += van.odo - 1000;
    }
    expect(km).toBeCloseTo(40 * 8.1, 1);
    expect(kwh / km).toBeGreaterThan(0.138 * 0.98);
    expect(kwh / km).toBeLessThan(0.138 * 1.02);
  });

  it('heading is clockwise from north (y points south)', () => {
    const van = new SimVan(init, 20, rand);
    const { emit } = recorder();
    van.setRoute({ ...route, legs: [{ kind: 'depot', points: [[0, 0], [0, -500]], speeds: [30], dwellS: 0 }] }, emit, noHubs());
    van.tick(2, 20, emit, noHubs());
    expect(van.hdg).toBeCloseTo(0, 6);
    van.setRoute({ ...route, legs: [{ kind: 'depot', points: [[van.x, van.y], [van.x + 500, van.y]], speeds: [30], dwellS: 0 }] }, emit, noHubs());
    van.tick(2, 20, emit, noHubs());
    expect(van.hdg).toBeCloseTo(90, 6);
  });

  it('time scale 30 covers 30× the distance per tick', () => {
    const a = new SimVan(init, 20, () => 0.5);
    const b = new SimVan(init, 20, () => 0.5);
    const { emit } = recorder();
    const long: Route = { ...route, legs: [{ kind: 'depot', points: [[0, 0], [100_000, 0]], speeds: [30], dwellS: 0 }] };
    a.setRoute(long, emit, noHubs());
    b.setRoute(long, emit, noHubs());
    for (let i = 0; i < 20; i++) a.tick(1, 20, emit, noHubs());
    b.tick(20, 20, emit, noHubs());
    b.ts = 30;
    const xb = b.x;
    a.tick(1, 20, emit, noHubs());
    b.tick(30, 20, emit, noHubs());
    expect(b.x - xb).toBeGreaterThan(25 * (a.spd / 3.6));
  });

  it('charges at a bay to the target with taper, then unplugs', () => {
    const cp = noHubs();
    const bay = cp.bays.find((x) => x.hw === 'ok')!;
    const van = new SimVan({ ...init, soc: 85 }, 20, rand);
    const { events, emit } = recorder();
    van.startCharging({ where: 'bay', bayN: bay.n, powerKw: 7.4, targetPct: 100 }, emit, cp);
    expect(bay.plugged).toBe('EV-07');
    for (let i = 0; i < 4 * 3600 && van.state === 'charging'; i++) van.tick(1, 20, emit, cp);
    expect(van.battery.soc).toBeGreaterThan(99.99); // aux load continues after unplugging
    expect(events.map((e) => e.type)).toEqual(['plugged', 'charge_complete', 'unplugged']);
    expect(bay.plugged).toBeNull();
  });

  it('queues at a full hub and plugs in when a connector frees', () => {
    const cp = new ChargePoints([{ chargerId: 'h1', connectors: null }], rand, 0);
    const { events, emit } = recorder();
    const a = new SimVan({ ...init, code: 'EV-01' }, 20, rand);
    const b = new SimVan({ ...init, code: 'EV-02' }, 20, rand);
    a.startCharging({ where: 'hub', chargerId: 'h1', powerKw: 7.4, targetPct: 100 }, emit, cp);
    b.startCharging({ where: 'hub', chargerId: 'h1', powerKw: 7.4, targetPct: 100 }, emit, cp);
    expect(cp.snapshot(0).hubs[0]).toMatchObject({ connectors: SIM.hubConnectorsWhenUnknown, free: 0 });
    expect(b.state).toBe('queued');
    a.park(emit, cp);
    b.tick(1, 20, emit, cp);
    expect(b.state).toBe('charging');
    expect(events.map((e) => e.type)).toEqual(['plugged', 'queued', 'unplugged', 'plugged']);
  });
});

describe('chargers', () => {
  it('starts with exactly one faulty bay that is repaired later, and never double-plugs a bay', () => {
    const cp = new ChargePoints([], rand, 0);
    expect(cp.bays.filter((b) => b.hw === 'fault')).toHaveLength(1);
    const faulty = cp.bays.find((b) => b.hw === 'fault')!;
    expect(cp.plug({ where: 'bay', bayN: faulty.n, powerKw: 7.4, targetPct: 100 }, 'EV-01')).toBe(false);
    const ok = cp.bays.find((b) => b.hw === 'ok')!;
    expect(cp.plug({ where: 'bay', bayN: ok.n, powerKw: 7.4, targetPct: 100 }, 'EV-01')).toBe(true);
    expect(cp.plug({ where: 'bay', bayN: ok.n, powerKw: 7.4, targetPct: 100 }, 'EV-02')).toBe(false);
    cp.tick(1, 13 * 3_600_000);
    expect(cp.bays.every((b) => b.hw === 'ok')).toBe(true);
  });
});

describe('phones', () => {
  it('confirmation delay: median about 20 s, always 6–90 s', () => {
    const d = Array.from({ length: 2000 }, () => confirmDelayMs(rand)).sort((a, b) => a - b);
    expect(d[0]).toBeGreaterThanOrEqual(6000);
    expect(d.at(-1)).toBeLessThanOrEqual(90_000);
    expect(d[1000]! / 1000).toBeGreaterThan(17);
    expect(d[1000]! / 1000).toBeLessThan(23);
  });
});
