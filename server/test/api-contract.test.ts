import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { createMemoryLogger } from '../src/core/log.js';

/**
 * Phase 7: the common rules of the REST contract (docs/data-api.md §6) checked on every endpoint:
 * sessions (missing, forged, wrong secret, expired → 401), roles (403 FORBIDDEN / READ_ONLY),
 * strict validation (unknown query or body fields, operator keys, invalid JSON → 400), a service
 * that is not up yet (503 UNAVAILABLE) and the error shape. Every check here happens before a
 * service is called, so the app runs without a database or runtime; the endpoints' behaviour with
 * data is tested in their own files (auth, incidents, work, charging, carbon, rules, demo, fleet-api).
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const sign = (claims: Record<string, unknown>, secret = SECRET, expiresIn: number | string = '1h') =>
  `${SESSION_COOKIE}=${jwt.sign({ jti: new Types.ObjectId().toString(), ...claims }, secret, { algorithm: 'HS256', expiresIn } as jwt.SignOptions)}`;
const D = sign({ sub: new Types.ObjectId().toString(), role: 'dispatcher' });
const DR = sign({ sub: new Types.ObjectId().toString(), role: 'driver', vanId: 'EV-07' });

// Every service getter returns null: the runtime is "starting".
const app = createApp({
  env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
  log: createMemoryLogger(), version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 100_000,
  health: { isConnected: () => true, measureMb: async () => 1 },
  authRoutes: { service: { providers: () => ({ demo: true }) } as never, oauth: {}, oauthRedirectBase: 'http://localhost:4000' },
  incidents: () => null, work: () => null, charging: () => null, carbon: () => null, rules: () => null, demo: () => null, fleet: () => null,
});

type M = 'get' | 'post' | 'put' | 'patch';
interface Ep {
  m: M;
  p: string;
  /** Who may call it: D dispatcher, Dr driver, any both, public nobody needs a session. */
  who: 'D' | 'any' | 'Dr' | 'public';
  /** A valid body, for the 503 check (null: the endpoint takes none). */
  body?: Record<string, unknown> | null;
  /** Reaches a service (so a valid request answers 503 while the runtime starts). */
  svc?: boolean;
}

const OID = new Types.ObjectId().toString();
const TOKEN = 'a'.repeat(43);
// The 60 endpoints of docs/data-api.md §6 (the OAuth redirects and /health are checked apart).
const EPS: Ep[] = [
  { m: 'post', p: '/api/auth/login', who: 'public', body: { email: 'a@b.co', password: 'x' } },
  { m: 'post', p: '/api/auth/demo', who: 'public', body: { role: 'driver' } },
  { m: 'get', p: '/api/auth/providers', who: 'public' },
  { m: 'get', p: `/api/invites/${TOKEN}`, who: 'public' },
  { m: 'post', p: `/api/invites/${TOKEN}/accept`, who: 'public', body: { password: 'long-enough-pw' } },
  { m: 'get', p: '/api/public/login-hero', who: 'public' }, // reads the database directly (tested in incidents.test)
  { m: 'get', p: '/api/me', who: 'any' },
  { m: 'get', p: '/api/users', who: 'D' },
  { m: 'post', p: '/api/users/invites', who: 'D', body: { email: 'n@b.co', name: 'New', role: 'dispatcher' } },
  { m: 'get', p: '/api/org', who: 'D', svc: true },
  { m: 'patch', p: '/api/org', who: 'D', body: { name: 'Org' }, svc: true },
  { m: 'put', p: '/api/org/autopilot', who: 'D', body: { enabled: true }, svc: true },
  { m: 'get', p: '/api/rules', who: 'D', svc: true },
  { m: 'put', p: '/api/rules', who: 'D', body: { rules: [] } },
  { m: 'post', p: '/api/rules/backtest', who: 'D', body: { z: 3, limitC: 50, windowMin: 15 }, svc: true },
  { m: 'get', p: '/api/charging-policy', who: 'D', svc: true },
  { m: 'put', p: '/api/charging-policy', who: 'D', body: { targetPct: 90, preferSolar: true, maxBays: 8, maxKw: 59.2 }, svc: true },
  { m: 'get', p: '/api/integrations', who: 'D', svc: true },
  { m: 'get', p: '/api/fleet/summary', who: 'D', svc: true },
  { m: 'get', p: '/api/vans', who: 'D', svc: true },
  { m: 'post', p: '/api/vans', who: 'D', body: { plate: 'UP16 EV 4821', model: 'Tata Ace EV', driverId: null }, svc: true },
  { m: 'get', p: '/api/vans/EV-07', who: 'any', svc: true },
  { m: 'get', p: '/api/vans/EV-07/health', who: 'D', svc: true },
  { m: 'get', p: '/api/vans/EV-07/temperature-today', who: 'D', svc: true },
  { m: 'get', p: '/api/vans/EV-07/trips', who: 'D', svc: true },
  { m: 'get', p: '/api/vans/EV-07/maintenance', who: 'D', svc: true },
  { m: 'get', p: '/api/drivers', who: 'D', svc: true },
  { m: 'get', p: '/api/map/meta', who: 'any', svc: true },
  { m: 'get', p: '/api/map/layers', who: 'any', svc: true },
  { m: 'get', p: '/api/map/in-use', who: 'D', svc: true },
  { m: 'get', p: '/api/chargers', who: 'D', svc: true },
  { m: 'get', p: '/api/incidents', who: 'D', svc: true },
  { m: 'get', p: '/api/incidents/attention', who: 'D', svc: true },
  { m: 'get', p: '/api/incidents/INC-2401', who: 'D', svc: true },
  { m: 'get', p: '/api/incidents/INC-2401/options', who: 'D', svc: true },
  { m: 'post', p: '/api/incidents/INC-2401/approve', who: 'D', body: {}, svc: true },
  { m: 'post', p: '/api/incidents/INC-2401/override', who: 'D', body: { optionId: 'depot' }, svc: true },
  { m: 'post', p: '/api/messages', who: 'D', body: { vanCode: 'EV-07', text: 'Hi' }, svc: true },
  { m: 'get', p: '/api/notifications', who: 'D', svc: true },
  { m: 'post', p: '/api/notifications/read', who: 'D', body: { ids: 'all' }, svc: true },
  { m: 'get', p: '/api/search?q=ev', who: 'D', svc: true },
  { m: 'get', p: '/api/vans/EV-07/work-orders/draft', who: 'D', svc: true },
  { m: 'post', p: '/api/work-orders', who: 'D', body: { vanCode: 'EV-07', task: 'Check', workshopId: OID, slotId: 'after_shift' }, svc: true },
  { m: 'get', p: '/api/vans/EV-07/work-orders', who: 'D', svc: true },
  { m: 'get', p: '/api/workshops', who: 'D', svc: true },
  { m: 'get', p: `/api/workshops/${OID}/queue`, who: 'D', svc: true },
  { m: 'get', p: '/api/charging/bays', who: 'D', svc: true },
  { m: 'get', p: '/api/charging/plan', who: 'D', svc: true },
  { m: 'get', p: '/api/charging/hubs', who: 'D', svc: true },
  { m: 'put', p: '/api/charging/smart', who: 'D', body: { enabled: true }, svc: true },
  { m: 'get', p: '/api/carbon', who: 'D', svc: true },
  { m: 'get', p: '/api/carbon/today', who: 'D', svc: true },
  { m: 'get', p: '/api/driver/state', who: 'any', svc: true },
  { m: 'get', p: '/api/driver/today', who: 'any', svc: true },
  { m: 'post', p: `/api/driver/messages/${OID}/read`, who: 'Dr', body: null, svc: true },
  { m: 'post', p: '/api/driver/reports', who: 'Dr', body: { type: 'Other', note: 'Flat tyre' }, svc: true },
  { m: 'post', p: '/api/demo/inject', who: 'D', body: {}, svc: true },
];
const authed = EPS.filter((e) => e.who !== 'public');
const withQ = (p: string, q: string) => `${p}${p.includes('?') ? '&' : '?'}${q}`;

function call(e: Ep, path = e.p) {
  return request(app)[e.m](path);
}

function expectError(res: request.Response, status: number, code: string) {
  const r = (res as unknown as { req: { method: string; path: string } }).req;
  expect(res.status, `${r.method} ${r.path}`).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body.error.code, `${r.method} ${r.path}`).toBe(code);
  expect(typeof res.body.error.message).toBe('string');
  expect(JSON.stringify(res.body)).not.toMatch(/at .+\.ts:\d+|stack/i); // no stack traces leak
}

describe('the endpoint list', () => {
  it('covers the 57 endpoints checked here (+ the 2 OAuth redirects, logout and /health: app and auth tests) = 61', () => {
    expect(new Set(EPS.map((e) => `${e.m} ${e.p}`)).size).toBe(EPS.length);
    expect(EPS.length).toBe(57);
  });
});

describe('sessions (401 UNAUTHENTICATED)', () => {
  it('no cookie', async () => {
    for (const e of authed) expectError(await call(e).send(e.body ?? undefined), 401, 'UNAUTHENTICATED');
  });
  it('a malformed token, a token signed with another secret, an expired token, a token without a role', async () => {
    const bad = [
      `${SESSION_COOKIE}=not-a-jwt`,
      sign({ sub: OID, role: 'dispatcher' }, 'another-secret-'.padEnd(40, 'y')),
      sign({ sub: OID, role: 'dispatcher' }, SECRET, -10),
      sign({ sub: OID }),
      sign({ sub: OID, role: 'admin' }),
    ];
    for (const e of authed) for (const c of bad) expectError(await call(e).set('Cookie', c).send(e.body ?? undefined), 401, 'UNAUTHENTICATED');
  });
  it('a token with alg none is refused', async () => {
    const none = `${SESSION_COOKIE}=${jwt.sign({ sub: OID, role: 'dispatcher', jti: OID }, '', { algorithm: 'none' })}`;
    expectError(await request(app).get('/api/vans').set('Cookie', none), 401, 'UNAUTHENTICATED');
  });
});

describe('roles (403)', () => {
  it('a driver is refused every dispatcher endpoint (FORBIDDEN)', async () => {
    for (const e of authed.filter((x) => x.who === 'D')) expectError(await call(e).set('Cookie', DR).send(e.body ?? undefined), 403, 'FORBIDDEN');
  });
  it('a dispatcher in the read-only Driver view cannot act for the driver (READ_ONLY)', async () => {
    for (const e of authed.filter((x) => x.who === 'Dr')) expectError(await call(e).set('Cookie', D).send(e.body ?? undefined), 403, 'READ_ONLY');
  });
});

describe('strict validation (400 VALIDATION)', () => {
  it('an unknown query field is rejected on every endpoint', async () => {
    for (const e of EPS) {
      const res = await call(e, withQ(e.p, 'zz=1')).set('Cookie', e.who === 'Dr' ? DR : D).send(e.body ?? undefined);
      expectError(res, 400, 'VALIDATION');
      expect(res.body.error.fields, `${e.m} ${e.p}`).toBeTruthy();
    }
  });
  it('an unknown body field is rejected on every endpoint that takes a body (and on one that takes none)', async () => {
    for (const e of EPS.filter((x) => x.m !== 'get')) {
      const res = await call(e).set('Cookie', e.who === 'Dr' ? DR : D).send({ ...(e.body ?? {}), zz: 1 });
      expectError(res, 400, 'VALIDATION');
    }
  });
  it('MongoDB operator keys are rejected in bodies and queries', async () => {
    for (const e of EPS.filter((x) => x.m !== 'get')) {
      expectError(await call(e).set('Cookie', e.who === 'Dr' ? DR : D).send({ ...(e.body ?? {}), $where: '1' }), 400, 'VALIDATION');
      expectError(await call(e).set('Cookie', e.who === 'Dr' ? DR : D).send({ nested: { 'a.b': 1 } }), 400, 'VALIDATION');
    }
    expectError(await request(app).get('/api/incidents?state[$ne]=open').set('Cookie', D), 400, 'VALIDATION');
  });
  it('invalid JSON and an oversized body', async () => {
    const res = await request(app).post('/api/messages').set('Cookie', D).set('Content-Type', 'application/json').send('{"vanCode": "EV-07",');
    expectError(res, 400, 'VALIDATION');
    expect(res.body.error.message).toBe('Request body is not valid JSON.');
    const big = await request(app).post('/api/messages').set('Cookie', D).send({ vanCode: 'EV-07', text: 'x'.repeat(40_000) });
    expectError(big, 400, 'VALIDATION');
    expect(big.body.error.message).toBe('Request body is too large.');
  });
  it('wrong types and missing required fields', async () => {
    const cases: [M, string, unknown][] = [
      ['put', '/api/org/autopilot', { enabled: 'yes' }], ['put', '/api/org/autopilot', {}], ['post', '/api/messages', { vanCode: 'EV-07' }],
      ['post', '/api/messages', { vanCode: 'EV-07', text: '' }], ['post', '/api/messages', { vanCode: 'EV-07', text: 'x'.repeat(501) }],
      ['post', '/api/work-orders', { vanCode: 'EV-07', task: 'ab', workshopId: OID, slotId: 'after_shift' }],
      ['post', '/api/work-orders', { vanCode: 'EV-07', task: 'Check', workshopId: 'nope', slotId: 'after_shift' }],
      ['post', '/api/work-orders', { vanCode: 'EV-07', task: 'Check', workshopId: OID, slotId: 'someday' }],
      ['post', '/api/vans', { plate: 'UP16 EV 4821', model: 'Other', driverId: null }], ['post', '/api/notifications/read', { ids: [] }],
      ['post', '/api/incidents/INC-2401/override', {}], ['put', '/api/charging/smart', { enabled: 1 }],
      ['post', '/api/rules/backtest', { z: 2, limitC: 50, windowMin: 15 }], ['patch', '/api/org', { depot: { lat: 'north', lon: 77.3 } }],
      ['post', '/api/demo/inject', { vanCode: 'van 7' }],
    ];
    for (const [m, p, body] of cases) expectError(await request(app)[m](p).set('Cookie', D).send(body as object), 400, 'VALIDATION');
    for (const p of ['/api/incidents/INC-1', '/api/incidents/abc/options', '/api/vans/EV-7', '/api/workshops/123/queue', '/api/search?q=', `/api/search?q=${'x'.repeat(65)}`, '/api/carbon?period=week', '/api/notifications?limit=0'])
      expectError(await request(app).get(p).set('Cookie', D), 400, 'VALIDATION');
  });
});

describe('dependencies not up yet (503 UNAVAILABLE)', () => {
  it('a valid request to an endpoint whose service is starting answers 503 with the starting message', async () => {
    for (const e of EPS.filter((x) => x.svc)) {
      const res = await call(e).set('Cookie', e.who === 'Dr' ? DR : D).send(e.body ?? undefined);
      expectError(res, 503, 'UNAVAILABLE');
      expect(res.body.error.message).toBe('GreenFleet is starting. Try again in a moment.');
    }
  });
});

describe('unknown routes', () => {
  it('404 NOT_FOUND as JSON', async () => {
    expectError(await request(app).get('/api/nope').set('Cookie', D), 404, 'NOT_FOUND');
    expectError(await request(app).delete('/api/vans/EV-07').set('Cookie', D), 404, 'NOT_FOUND');
  });
});
