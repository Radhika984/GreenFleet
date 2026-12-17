import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { carbonOf, chargingCostInr, roundHalfEven, scorecard } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { CarbonService } from '../src/modules/carbon/service.js';
import type { Ingest } from '../src/modules/telemetry/ingest.js';
import { FleetDaily } from '../src/modules/telemetry/model.js';
import { generateHistory } from '../src/seed/history.js';
import { vanProfiles } from '../src/seed/profiles.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑨ on the database: GET /carbon for the three periods over the seeded 13-month history
 * (the seed's own generator) plus today's live totals, GET /carbon/today, negative results, and
 * the owner's rule that charging in the 09:00–16:00 tariff window changes cost, never CO₂.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
// Fixed clock (standing test rule): Wednesday 13 Mar 2030, 12:00 IST.
const clock = fixedClock(new Date('2030-03-13T12:00:00+05:30'));
const TODAY = '2030-03-13';
const cookie = (role: 'dispatcher' | 'driver') =>
  `${SESSION_COOKIE}=${jwt.sign({ sub: new Types.ObjectId().toString(), role, jti: new Types.ObjectId().toString() }, SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;

/** Today's live per-van totals, as the ingest holds them. */
const live = new Map<string, { day: Record<string, number | string | null> }>();
const setLive = (rows: { km: number; kwhDriven: number; kwhCharged: number; kwhOffPeak: number; idleMin?: number; routeMin?: number }[]) => {
  live.clear();
  rows.forEach((r, i) => live.set(`EV-${String(i + 1).padStart(2, '0')}`, { day: { d: TODAY, idleMin: 0, routeMin: 0, ...r } }));
};
const carbon = new CarbonService({ clock, ingest: { vans: live } as unknown as Ingest });
const app = createApp({
  env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
  log: createMemoryLogger(), version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 10_000, carbon: () => carbon,
});
const D = cookie('dispatcher');

let db: Awaited<ReturnType<typeof startTestDb>>;
const history = generateHistory(clock.now(), vanProfiles(clock.now()));
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await FleetDaily.deleteMany({});
  await FleetDaily.insertMany(history.fleetDaily);
  setLive([
    { km: 42.5, kwhDriven: 5.9, kwhCharged: 3, kwhOffPeak: 1, idleMin: 6, routeMin: 120 },
    { km: 30, kwhDriven: 4.1, kwhCharged: 0, kwhOffPeak: 0, idleMin: 3, routeMin: 90 },
  ]);
});

const sumOf = (rows: typeof history.fleetDaily) => ({
  km: rows.reduce((a, r) => a + r.km, 0),
  kwh: rows.reduce((a, r) => a + r.kwhDriven, 0),
  charged: rows.reduce((a, r) => a + r.kwhCharged, 0),
  offPeak: rows.reduce((a, r) => a + r.kwhOffPeak, 0),
});

describe('GET /carbon (FR-04, EXT-SUS-01, 02)', () => {
  it('last month: the seeded February 2030, carbon from the summed km and kWh with the cited factors', async () => {
    const res = await request(app).get('/api/carbon?period=last').set('Cookie', D).expect(200);
    const feb = history.fleetDaily.filter((r) => r.d.startsWith('2030-02'));
    expect(feb).toHaveLength(28);
    const s = sumOf(feb);
    const c = carbonOf(s.km, s.kwh);
    expect(res.body).toMatchObject({
      period: 'last', from: '2030-02-01', to: '2030-02-28', label: 'February 2030', heroLabel: 'Net CO₂ avoided last month',
      km: Math.round(s.km), vans: Math.max(...feb.map((r) => r.vans)), days: 28, seededDays: 28,
      dieselT: roundHalfEven(c.dieselKg / 1000, 2), gridT: roundHalfEven(c.gridKg / 1000, 2), netT: roundHalfEven(c.netKg / 1000, 2),
    });
    // The waterfall's bars: diesel − grid = net (to the rounding of each).
    expect(Math.abs(res.body.dieselT - res.body.gridT - res.body.netT)).toBeLessThanOrEqual(0.01 + 1e-9);
    // The scenario inputs reproduce the real net at the cited factor and no solar.
    const sc = res.body.scenario;
    expect((sc.dieselKgPerKm - sc.evKgPerKm) * sc.km).toBeCloseTo(c.netKg, 6);
    // Scorecard from the documented formula over the same sums.
    const idle = feb.reduce((a, r) => a + r.idlePct, 0) / feb.length;
    expect(res.body.scorecard).toEqual(scorecard({ kwhPerKm: s.kwh / s.km, offPeakShare: s.offPeak / s.charged, cleanShare: 0, idlePct: idle }));
    expect(res.body.factors.map((f: { label: string }) => f.label)).toEqual(['Grid emission factor', 'Grid losses', 'Charger efficiency', 'Diesel baseline']);
    expect(res.body.methodNotes).toEqual([]); // demo time only in demo mode
  });

  it('this month: the seeded days of March plus today\'s live totals; year to date from 1 January', async () => {
    const res = await request(app).get('/api/carbon').set('Cookie', D).expect(200);
    const march = history.fleetDaily.filter((r) => r.d.startsWith('2030-03'));
    expect(march.map((r) => r.d).at(-1)).toBe('2030-03-12'); // the seed ends yesterday
    const s = sumOf(march);
    const km = s.km + 72.5;
    const kwh = s.kwh + 10;
    expect(res.body).toMatchObject({ period: 'month', from: '2030-03-01', to: TODAY, label: 'March 2030', heroLabel: 'Net CO₂ avoided this month', days: 13, seededDays: 12 });
    expect(res.body.km).toBe(Math.round(km));
    expect(res.body.netT).toBe(roundHalfEven(carbonOf(km, kwh).netKg / 1000, 2));

    const ytd = await request(app).get('/api/carbon?period=ytd').set('Cookie', D).expect(200);
    const y = sumOf(history.fleetDaily.filter((r) => r.d >= '2030-01-01'));
    expect(ytd.body).toMatchObject({ from: '2030-01-01', to: TODAY, label: '2030 to date', heroLabel: 'Net CO₂ avoided this year' });
    expect(ytd.body.netT).toBe(roundHalfEven(carbonOf(y.km + 72.5, y.kwh + 10).netKg / 1000, 2));
  });

  it('a live day replaces nothing it should not: today counts once, from the ingest, even if a fleetDaily row for today exists', async () => {
    await FleetDaily.create({ ...history.fleetDaily.at(-1)!, d: TODAY, km: 9999, seeded: false });
    const res = await request(app).get('/api/carbon').set('Cookie', D).expect(200);
    const s = sumOf(history.fleetDaily.filter((r) => r.d.startsWith('2030-03')));
    expect(res.body.km).toBe(Math.round(s.km + 72.5));
  });

  it('keeps a negative net negative (EXT-CO2-04) and has no scorecard for a period without km', async () => {
    // February with a grid side larger than the diesel side: 0.2 kWh/km.
    await FleetDaily.deleteMany({ d: /^2030-02/ });
    await FleetDaily.insertMany(Array.from({ length: 28 }, (_, i) => ({
      d: `2030-02-${String(i + 1).padStart(2, '0')}`, vans: 30, km: 1000, kwhDriven: 200, kwhCharged: 230, kwhOffPeak: 100, idlePct: 8,
      dropsDone: 0, dropsOnTime: 0, dieselKg: 0, gridKg: 0, netKg: 0, seeded: true,
    })));
    const res = await request(app).get('/api/carbon?period=last').set('Cookie', D).expect(200);
    const c = carbonOf(28_000, 5600);
    expect(c.netKg).toBeLessThan(0);
    expect(res.body.netT).toBe(roundHalfEven(c.netKg / 1000, 2));
    expect(res.body.netT).toBeLessThan(0);

    await FleetDaily.deleteMany({ d: /^2030-02/ });
    const empty = await request(app).get('/api/carbon?period=last').set('Cookie', D).expect(200);
    expect(empty.body).toMatchObject({ km: 0, dieselT: 0, gridT: 0, netT: 0, scorecard: null, days: 0 });
  });

  it('moving charging into the 09:00–16:00 window lowers cost but leaves CO₂ unchanged', async () => {
    const feb = history.fleetDaily.filter((r) => r.d.startsWith('2030-02'));
    const read = async () => (await request(app).get('/api/carbon?period=last').set('Cookie', D).expect(200)).body;
    // All of February's charging outside the window, then all of it inside: same km, same kWh.
    await FleetDaily.updateMany({ d: /^2030-02/ }, [{ $set: { kwhOffPeak: 0 } }], { updatePipeline: true });
    const outside = await read();
    await FleetDaily.updateMany({ d: /^2030-02/ }, [{ $set: { kwhOffPeak: '$kwhCharged' } }], { updatePipeline: true });
    const inside = await read();
    const charged = sumOf(feb).charged;
    expect(chargingCostInr(charged, charged)).toBeLessThan(chargingCostInr(charged, 0));
    for (const k of ['dieselT', 'gridT', 'netT', 'km'] as const) expect(inside[k]).toBe(outside[k]);
    // The scenario's inputs (the only other CO₂ source on the page) are unchanged too.
    expect(inside.scenario).toEqual(outside.scenario);
    const metric = (b: typeof inside, key: string) => b.scorecard.metrics.find((m: { key: string }) => m.key === key);
    expect(metric(outside, 'solarHours').score).toBe(0);
    expect(metric(inside, 'solarHours').score).toBe(100);
    // It is labelled a cost metric in the scorecard and the methodology, not a carbon one.
    expect(metric(inside, 'solarHours').basis).toBe('cost');
    expect(inside.scorecard.note).toMatch(/not a CO₂ figure/);
    // Window kWh are grid kWh: the clean-energy share is 0 either way.
    expect(metric(inside, 'clean').score).toBe(0);
  });

  it('validates the period and requires a dispatcher', async () => {
    await request(app).get('/api/carbon?period=week').set('Cookie', D).expect(400);
    await request(app).get('/api/carbon').expect(401);
    await request(app).get('/api/carbon').set('Cookie', cookie('driver')).expect(403);
  });
});

describe('GET /carbon/today (EXT-CMD-13)', () => {
  it('is today\'s net from the live totals, negative when the grid side is larger', async () => {
    const res = await request(app).get('/api/carbon/today').set('Cookie', D).expect(200);
    const c = carbonOf(72.5, 10);
    expect(res.body).toEqual({ km: 72.5, kwh: 10, dieselKg: roundHalfEven(c.dieselKg, 1), gridKg: roundHalfEven(c.gridKg, 1), netKg: roundHalfEven(c.netKg, 1) });
    setLive([{ km: 10, kwhDriven: 3, kwhCharged: 0, kwhOffPeak: 0 }]);
    const neg = await request(app).get('/api/carbon/today').set('Cookie', D).expect(200);
    expect(neg.body.netKg).toBeLessThan(0);
    expect(neg.body.netKg).toBe(roundHalfEven(carbonOf(10, 3).netKg, 1));
  });
});
